import type { EventEntry, Recommendation, VideoReviewFinding } from '../contracts.js';
import { samplingIssues } from './testbench-events.js';

export type EvidenceClaim = Pick<Recommendation, 'current' | 'citations' | 'evidenceKind' | 'videoFrames' | 'evidenceIds'>;

export function overviewProblem(text: string) {
  if (/\b(?:R\d{3,}|EV\d{3,}|UI\d{2,}|evidenceIds|videoFrames|materialId|citations|INDEX\.md)\b|(?:confirmed|hypothesis|support)\s*(?:规则|帧|事件)|(?:规则|物料|事件|证据).{0,8}(?:无法配对|配对失败|支持帧|未关联)|(?:子审|审查代理|空列表|可收录建议)/iu.test(text)) {
    return 'overview 含内部诊断或证据编号。仅重写概述，描述实际可见的玩法与设计体验，保留已通过的建议原文。';
  }
}

function continuous(frames: number[], last: number) {
  return (frames.length >= 3 || (frames.length === 2 && (frames[0] === 0 || frames[1] === last)))
    && frames.every((frame, i) => !i || frame === frames[i - 1] + 1);
}

export function evidenceProblem(item: EvidenceClaim, finding: VideoReviewFinding | undefined, events: EventEntry[],
  support: number[], author: Set<number>, last: number) {
  const { evidenceKind: kind, videoFrames: direct = [], citations = [], evidenceIds, current } = item;
  const missing = direct.filter(frame => !author.has(frame));
  if (missing.length) return '作者在派发前没有成功读取帧 ' + missing.join('、') + '。请先 read 再提交新稿。';
  if (finding) {
    const frames = new Set(finding.frames);
    const uncovered = [...new Set([...direct, ...citations.map(ref => ref.frame)])].filter(frame => !frames.has(frame));
    if (uncovered.length) return '子审须独立读取并在 frames 中列出全部引用帧。当前缺少帧 ' + uncovered.join('、') + '。';
    if (evidenceIds.some(id => !finding.evidenceIds.includes(id))) return '子审没有覆盖全部声音线索。';
    if (kind !== 'audio' && kind !== 'visual' && (finding.basis !== 'sequence' || frames.size < 2)) {
      return '须用 sequence 独立核对并列出不同位置的证据。';
    }
  }
  if (kind === 'audio') {
    if (!evidenceIds.length || (finding && finding.basis !== 'audio') || direct.length || citations.length) {
      return '纯声音建议只引用本次真实声音线索，须用 audio 裁决。涉及画面时改用画面类型并另附声音线索。';
    }
    return;
  }
  if (!direct.length && !citations.length) return '请提供亲自取到的 videoFrames 或对应的物料 citations。';
  const sampled = samplingIssues([current]);
  const instant = sampled.needsContinuous || /无反馈|没(?:有)?(?:任何)?反馈|反馈延迟|没有响应|未(?:作出|给出)(?:任何)?反馈/.test(current);
  if (instant && kind !== 'timing') return '瞬时变化或缺少反馈须用 timing 补看连续帧，无法核实就缩小主张。';
  if (kind === 'visual') {
    if ((finding && finding.basis !== 'frame') || sampled.issues.length || /(?:从|由).{1,15}(?:变为|变成|切换到|升至|降至)|按下.{0,8}后|反复操作/.test(current)) {
      return 'visual 只描述单帧可见状态，不能断言操作、变化或持续过程。';
    }
    return;
  }
  if (kind !== 'timing' && events.length && events.every(entry => entry.evidenceMode === 'sampled') && sampled.issues.length) {
    return sampled.issues[0];
  }
  if (kind === 'mechanic') {
    if (!support.length || (!events.length && !direct.some(frame => !support.includes(frame)))) {
      return '机制判断须有已确认规则和相符实例。引用关联事件或亲自读取规则支持帧以外的实例。';
    }
    return;
  }
  if (kind === 'pattern') {
    const occurrences = new Set(events.map(entry => entry.timeUs));
    const separatePairs = direct.length >= 4 && direct.at(-2)! > direct[1] + 1;
    if (occurrences.size < 2 && !separatePairs) {
      return '重复或节奏判断须核实多个独立实例。请引用至少两次事件，或亲取两次表现各自的前后帧，两组之间须有间隔。';
    }
    return;
  }
  if (kind === 'timing') {
    if (!continuous(direct, last) && !events.some(entry => entry.evidenceMode === 'continuous')) {
      return 'timing 须提供变化前中后局部连续的实帧或 continuous 事件，录像边界可用相邻两帧。';
    }
    return;
  }
  if (direct.length < 2 && !events.length) return 'sequence 须引用关键事件或至少两个亲自读取的位置。';
  if (!events.some(entry => entry.evidenceMode === 'continuous') && sampled.issues.length) return sampled.issues[0];
}
