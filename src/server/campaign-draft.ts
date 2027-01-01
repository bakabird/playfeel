import MarkdownIt from 'markdown-it';
import type { CampaignDraft, CampaignProblem, CampaignSource } from '../campaign.js';
import { isProblemVersion } from '../contracts.js';
import type { CommentaryReport, ExperienceProblem, Report } from '../contracts.js';
import { InputError, record } from './process.js';

const markdown = new MarkdownIt({ html: true });
const sentences = new Intl.Segmenter('zh-CN', { granularity: 'sentence' });
const maxClipMs = 30_000;
export const campaignProblemLimit = 9;

function lines(text: string) {
  return markdown.parse(text, {}).flatMap(block => {
    if (!block.children) return [];
    const plain = block.children.map(token => {
      if (token.type === 'softbreak' || token.type === 'hardbreak') return '\n';
      return token.type === 'text' || token.type === 'code_inline' ? token.content : '';
    }).join('');
    return plain.replace(/\[\[.*?\]\]/gu, '').split('\n').map(line => line.trim()).filter(Boolean);
  });
}

function splitSummary(text: string) {
  const parts = lines(text);
  if (parts.length > 1) return { overview: parts.slice(1).join('\n'), shortReview: parts[0] };
  const [overview = '', ...rest] = Array.from(sentences.segment(parts[0] ?? ''), item => item.segment.trim());
  return { overview, shortReview: rest.join('\n') };
}

function problemText(item: ExperienceProblem) {
  const description = lines(item.description).join('\n');
  if ('title' in item) return { title: item.title, type: item.type, description };
  const [first = '', ...rest] = Array.from(sentences.segment(description), part => part.segment.trim());
  const title = [...first].length > 60 ? [...first].slice(0, 59).join('') + '…' : first;
  return { title, type: item.importance === 'major' ? '重点问题' : '一般问题',
    description: rest.length && title === first ? rest.join('\n') : description };
}

function clip(item: ExperienceProblem, report: CommentaryReport, durationMs: number) {
  const points = new Set<number>();
  const frames = [...(item.videoFrames ?? []), ...(item.citations ?? []).map(ref => ref.frame)];
  for (const frame of frames) {
    if (!Number.isSafeInteger(frame) || frame < 0) continue;
    const us = report.reviewFrameTimesUs?.[frame];
    if (us !== undefined && Number.isSafeInteger(us) && us >= 0 && us < durationMs * 1000) {
      points.add(Math.min(durationMs - 1, Math.round(us / 1000)));
    }
  }
  for (const sound of report.evidence ?? []) {
    if (!item.evidenceIds?.includes(sound.id) || !Number.isSafeInteger(sound.startMs)
      || sound.startMs < 0 || sound.startMs >= durationMs) continue;
    points.add(sound.startMs);
    if (Number.isSafeInteger(sound.endMs) && sound.endMs > sound.startMs) points.add(Math.min(durationMs, sound.endMs) - 1);
  }
  const times = [...points].sort((a, b) => a - b);
  if (!times.length) return;
  let first = times[0], span = 0, count = 1;
  for (let left = 0, right = 1; right < times.length; right++) {
    while (times[right] - times[left] >= maxClipMs) left++;
    const size = right - left + 1;
    const width = times[right] - times[left];
    if (size > count || (size === count && width < span)) {
      first = times[left];
      span = width;
      count = size;
    }
  }
  const length = Math.min(durationMs, maxClipMs, span + 6000);
  const startMs = Math.max(0, Math.min(first - Math.floor((length - span) / 2), durationMs - length));
  return { startMs, endMs: startMs + length };
}

export function campaignDraft(report: Report, source: CampaignSource): CampaignDraft | undefined {
  if (report.kind !== 'commentary' || !Number.isSafeInteger(source.durationMs) || source.durationMs <= 0) return;
  const { commentary } = report;
  if (commentary.status !== 'complete' || !('problems' in commentary) || !isProblemVersion(commentary.version)
    || !Array.isArray(commentary.problems) || typeof commentary.overview !== 'string') return;
  const summary = splitSummary(commentary.overview);
  if (!summary.overview) return;
  const game = commentary.overview.match(/《([^《》\n]+)》/u)?.[1].trim()
    || source.fileName.split(/[\\/]/u).at(-1)!.replace(/\.[^.]+$/u, '').replace(/\.R\d+$/iu, '').trim();
  const problems = commentary.problems.flatMap(item => {
    const range = clip(item, report, source.durationMs);
    return range ? [{ ...problemText(item), ...range }] : [];
  });
  if (!problems.length) return;
  problems.sort((a, b) => a.startMs - b.startMs);
  return { game, ...summary, problems, framing: 'fit', center: 50 };
}

function field(value: unknown, name: string, limit: number, multiline = false) {
  if (typeof value !== 'string') throw new InputError('请填写' + name + '。');
  const normalized = value.replace(/\r\n?|[\u2028\u2029]/gu, '\n');
  if (!multiline && normalized.includes('\n')) throw new InputError(name + '只允许一行文字。');
  const text = normalized.split('\n').map(line => line.trim()).filter(Boolean).join('\n');
  if (!text || [...text].length > limit) throw new InputError(name + '请填写 1 至 ' + limit + ' 个字。');
  if (/[\p{Cc}\p{Cs}\p{Bidi_Control}]|\[\[|\]\]|-->|<\/?[a-z][^>]*>/iu.test(text.replaceAll('\n', ''))) {
    throw new InputError(name + '含有控制字符或标记，请使用纯文本。');
  }
  return text;
}

function center(value: unknown) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 100) {
    throw new InputError('画面中心须在 0% 至 100% 之间。');
  }
  return value;
}

function problem(value: unknown, index: number, durationMs: number): CampaignProblem {
  const item = record(value);
  const name = '问题 ' + (index + 1) + ' 的';
  if (!item || Object.keys(item).some(key => !['title', 'type', 'description', 'startMs', 'endMs', 'center'].includes(key))) {
    throw new InputError(name + '格式无效。');
  }
  const { startMs, endMs } = item;
  if (typeof startMs !== 'number' || !Number.isSafeInteger(startMs) || startMs < 0
    || typeof endMs !== 'number' || !Number.isSafeInteger(endMs) || endMs > durationMs
    || endMs - startMs < Math.min(1000, durationMs) || endMs - startMs > maxClipMs) {
    throw new InputError(name + '片段须在原片内，时长为 1 至 30 秒。原片不足 1 秒时请选整段。');
  }
  return {
    title: field(item.title, name + '标题', 60),
    type: field(item.type, name + '类型', 32),
    description: field(item.description, name + '正文', 400, true),
    startMs, endMs, ...(item.center === undefined ? {} : { center: center(item.center) }),
  };
}

export function validateCampaignDraft(value: unknown, source: CampaignSource): CampaignDraft {
  const draft = record(value);
  if (!draft || Object.keys(draft).some(key => !['game', 'overview', 'shortReview', 'headline', 'framing', 'center', 'problems'].includes(key))
    || !Number.isSafeInteger(source.durationMs) || source.durationMs <= 0) throw new InputError('活动视频草稿无效。');
  const { framing, problems } = draft;
  if (framing !== 'fit' && framing !== 'crop') throw new InputError('请选择画面显示方式。');
  if (!Array.isArray(problems) || problems.length < 1 || problems.length > campaignProblemLimit) {
    throw new InputError('请保留 1 至 ' + campaignProblemLimit + ' 条问题。');
  }
  const headline = draft.headline;
  return {
    game: field(draft.game, '游戏名', 50),
    overview: field(draft.overview, '概述', 300, true),
    shortReview: field(draft.shortReview, '短评', 300, true),
    ...(headline === undefined || (typeof headline === 'string' && !headline.trim()) ? {} : { headline: field(headline, '短评标题', 24) }),
    framing, center: center(draft.center),
    problems: Array.from(problems, (item, index) => problem(item, index, source.durationMs)),
  };
}
