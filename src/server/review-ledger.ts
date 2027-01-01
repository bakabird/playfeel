import { isThinkingLevel } from '../contracts.js';
import type { AnalysisModel, Evidence, ReviewCheck, VideoReviewIssue, VideoReviewRound } from '../contracts.js';
import type { CommentaryMaterials } from './commentary-materials.js';
import { record } from './process.js';

export const reviewBatchLimit = 9;

function validIssue(issue: unknown): issue is VideoReviewIssue {
  const value = record(issue);
  return value !== undefined && (value.kind === 'fact' || value.kind === 'grammar')
    && (value.severity === 'major' || value.severity === 'moderate' || value.severity === 'minor')
    && typeof value.reason === 'string' && value.reason.trim().length > 0;
}

export class ReviewLedger {
  readonly rounds: VideoReviewRound[] = [];
  readonly authorReads: { call: string; frames: { frame: number; timeUs: number }[] }[] = [];
  readonly checks: ReviewCheck[] = [];
  protected readonly held = new Map<string, string>();
  protected readonly authorFrames = new Set<number>();
  protected readonly reviewerFrames = new Set<number>();
  protected draftFrames = new Set<number>();
  outcome?: string;

  constructor(readonly model: AnalysisModel, readonly evidence: Evidence[],
    protected readonly update: (round: number, reviewing: boolean, role?: VideoReviewRound['role']) => void, readonly research?: CommentaryMaterials,
    readonly definition?: string, readonly grammar?: { model: AnalysisModel; definition: string }) {}

  event(event: Record<string, unknown>) {
    if (event.kind === 'authorImage' && typeof event.call === 'string' && Array.isArray(event.frames)) {
      const frames = event.frames.filter(item => Number.isSafeInteger(item?.frame) && item.frame >= 0 && Number.isSafeInteger(item?.timeUs)
        && this.research?.timeline[item.frame] === item.timeUs);
      for (const { frame } of frames) this.authorFrames.add(frame);
      this.authorReads.push({ call: event.call, frames });
      return true;
    }
    const round = this.rounds.at(-1);
    if (event.kind === 'draft' && typeof event.call === 'string' && (!round || round.findings || round.grammarFindings || round.error)) {
      const repeated = this.rounds.some(item => item.call === event.call);
      this.draftFrames = new Set(this.authorFrames);
      this.reviewerFrames.clear();
      const items = record(event.draft)?.recommendations;
      if (Array.isArray(items)) for (const item of items) this.held.delete(item?.id);
      this.rounds.push({ call: event.call, draft: event.draft, frames: [],
        ...(this.grammar ? { role: event.role as VideoReviewRound['role'], dispatch: event.dispatch } : {}),
        ...(repeated || event.readError ? { error: repeated ? '重复的审查调用。' : '起草前未读完指定物料。' } : {}) });
    } else if (!round || round.findings || round.grammarFindings || round.error) {
      return false;
    } else if (event.kind === 'child' && this.grammar && round.call === event.call && typeof event.child === 'string') {
      if (event.role !== round.role || (round.child && round.child !== event.child)) round.error = '审查会话与派发不匹配。';
      else round.child = event.child;
      return true;
    } else if (event.kind === 'frames' && typeof event.child === 'string' && Array.isArray(event.frames)) {
      if (round.role === 'grammar' || !event.child || (round.child && round.child !== event.child)) {
        round.error = '审查取帧会话不一致。';
        return true;
      }
      let changed = !round.child;
      round.child = event.child;
      for (const frame of event.frames) {
        if (!Number.isSafeInteger(frame?.frame) || frame.frame < 0 || !Number.isSafeInteger(frame.timeUs) || frame.timeUs < 0
          || (this.research && this.research.timeline[frame.frame] !== frame.timeUs)) continue;
        if (this.research?.evidenceVersion === 2) {
          round.frameCount = (round.frameCount ?? 0) + 1;
          changed = true;
        }
        if (this.reviewerFrames.has(frame.frame)) continue;
        this.reviewerFrames.add(frame.frame);
        round.frames.push({ frame: frame.frame, timeUs: frame.timeUs });
        changed = true;
      }
      return changed;
    } else if (event.kind === 'verdict' && event.call === round.call) {
      this.recordVerdict(round, event);
    } else return false;
    this.update(this.rounds.length, event.kind === 'draft', this.rounds.at(-1)?.role);
    return true;
  }

  private recordVerdict(round: VideoReviewRound, event: Record<string, unknown>) {
    const model = round.role === 'grammar' ? this.grammar!.model : this.model;
    const matchingChild = typeof event.child === 'string' && (!round.child || event.child === round.child);
    if (matchingChild) round.child = event.child as string;
    round.model = typeof event.model === 'string' ? event.model : undefined;
    round.level = typeof event.level === 'string' ? event.level : undefined;
    if (event.error || !matchingChild || !round.child || round.model !== model.modelId || !isThinkingLevel(round.level)
      || !Array.isArray(event.findings) || event.findings.length > reviewBatchLimit) {
      round.error = typeof event.error === 'string' ? event.error : '审查模型、档位或返回的裁决无效。';
      return;
    }
    if (this.grammar && (round.role !== event.role || this.rounds.slice(0, -1).some(prior => prior.child === round.child))) {
      round.error = '审查角色不符或重复使用了子会话。';
      return;
    }
    if (model.thinkingLevel !== 'auto' && round.level !== model.thinkingLevel) {
      const role = round.role === 'grammar' ? '文法审查' : round.role === 'fact' ? '事实审查' : '录像审查';
      round.error = role + '要求使用 ' + model.thinkingLevel + ' 档，实际使用 ' + round.level + ' 档。';
      return;
    }
    if (round.role === 'grammar') {
      const valid = event.findings.every(row => row && typeof row.id === 'string' && Array.isArray(row.issues)
        && row.issues.every((issue: VideoReviewIssue) => issue?.kind === 'grammar' && validIssue(issue)));
      if (!valid || round.frames.length) round.error = '文法审查裁决无效。';
      else round.grammarFindings = event.findings;
      return;
    }
    round.findings = [];
    if (this.research?.evidenceVersion === 2 && event.corrections !== undefined) {
      const corrections = Array.isArray(event.corrections) && event.corrections.length <= 36
        ? event.corrections.map(value => this.research!.correction(value, this.reviewerFrames)) : undefined;
      if (!corrections) round.error = '纠错须为数组，最多 36 条。';
      else {
        round.corrections = corrections.filter(item => item !== undefined);
        const invalid = corrections.flatMap((item, index) => item ? [] : ['corrections[' + index + ']']);
        if (invalid.length) round.error = invalid.join('、') + ' 无效。纠错须对应本次物料的版本、条目和原登记帧，且本轮子审已读该帧。其他帧的反证写入 findings。';
      }
    }
    for (const row of event.findings) {
      if (!row || typeof row.id !== 'string' || !['supported', 'contradicted', 'insufficient'].includes(row.verdict)
        || typeof row.reason !== 'string' || !row.reason.trim() || !['sequence', 'frame', 'audio'].includes(row.basis)
        || !Array.isArray(row.frames) || !Array.isArray(row.evidenceIds) || !Array.isArray(row.issues)) continue;
      const issues: VideoReviewIssue[] = row.issues.filter((issue: unknown): issue is VideoReviewIssue => {
        return validIssue(issue) && (round.role !== 'fact' || issue.kind === 'fact');
      });
      if (issues.length !== row.issues.length
        || (!round.role && row.verdict !== 'supported' && !issues.some(issue => issue.kind === 'fact'))) continue;
      const frames = [...new Set<number>(row.frames)].filter(n => this.reviewerFrames.has(n));
      const evidenceIds = row.evidenceIds.filter((id: unknown) => this.evidence.some(e => e.kind !== 'frame' && e.id === id));
      const missing = evidenceIds.length !== row.evidenceIds.length || frames.length !== row.frames.length
        || (row.basis === 'audio' ? !evidenceIds.length : frames.length < (row.basis === 'sequence' ? 2 : 1));
      const problem = evidenceIds.length !== row.evidenceIds.length
        ? '审查的 evidenceIds 含无效声音编号。没有声音依据时须填 []，物料编号只写在 citations。'
        : '审查引用了重复、未成功读取或数量不足的画面或声音证据。';
      if (missing && !round.role) round.error = problem;
      round.findings.push({ id: row.id, basis: row.basis, frames, evidenceIds, issues,
        verdict: missing ? 'insufficient' : row.verdict, reason: (missing ? problem : '') + row.reason });
    }
    if (round.findings.length !== event.findings.length) round.error = '审查包含无效裁决。';
  }
}
