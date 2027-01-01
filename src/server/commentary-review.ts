import { isDeepStrictEqual } from 'node:util';
import type { CommentaryMaterials } from './commentary-materials.js';
import { RECOMMENDATION_EVIDENCE_KINDS, RECOMMENDATION_TIERS } from '../contracts.js';
import { overviewProblem } from './commentary-evidence.js';
import type { AnalysisModel, Evidence, Recommendation, RecommendationSummary, ReviewCheck, VideoReviewRound } from '../contracts.js';
import { ReviewLedger } from './review-ledger.js';
import { parseAnswer } from './omp.js';
import { InputError, record } from './process.js';

function cleanText(value: unknown, field: string, limit: number, issues: string[], exact = false) {
  const text = typeof value === 'string' ? exact ? value : value.replace(/\s+/g, ' ').trim() : '';
  const length = [...text].length;
  if (!text.trim()) issues.push(field + ' 必须是非空文本。');
  else if (length > limit) issues.push(field + ' 有 ' + length + ' 个字符，须缩短到 ' + limit + ' 个以内。');
  return text;
}

export function recommendationOutput(reply: string, evidence: readonly Evidence[], research?: CommentaryMaterials,
  citationProblems?: Map<number, string>) {
  let output: ReturnType<typeof record>;
  try {
    output = record(parseAnswer(reply));
  } catch {
    return { error: '回复无法解析为 JSON。' } as const;
  }
  if (!output) return { error: '回复的 JSON 根值必须是对象。' } as const;
  const issues: string[] = [];
  if (research && Object.keys(output).some(key => !['overview', 'recommendations'].includes(key))) {
    issues.push('评论根对象含有额外字段。');
  }
  const overview = cleanText(output.overview, 'overview', 260, issues, Boolean(research));
  const leak = research?.evidenceVersion === 2 && overviewProblem(overview);
  if (leak) issues.push(leak);
  const recommendations = recommendationList(output.recommendations, evidence, issues, research, false, citationProblems);
  if (issues.length) return { error: issues.join('\n') } as const;
  return { overview, recommendations };
}

function recommendationList(rows: unknown, evidence: readonly Evidence[], issues: string[], research?: CommentaryMaterials,
  draft = false, citationProblems?: Map<number, string>) {
  if (!Array.isArray(rows)) issues.push('recommendations 必须是数组，允许为空。');
  else if (rows.length > 9) issues.push('recommendations 有 ' + rows.length + ' 项，最多保留 9 项。');
  const graded = research?.evidenceVersion === 2;
  const evidenceIds = new Set(evidence.filter(item => !graded || item.kind !== 'frame').map(item => item.id));
  const recommendations: Recommendation[] = [];
  for (const [index, row] of (Array.isArray(rows) ? rows.slice(0, 9) : []).entries()) {
    const field = 'recommendations[' + index + ']';
    const item = record(row);
    if (!item) {
      issues.push(field + ' 必须是对象。');
      continue;
    }
    const tier = RECOMMENDATION_TIERS.find(value => value === item.tier);
    const title = cleanText(item.title, field + '.title', 70, issues, Boolean(research));
    const current = cleanText(item.current, field + '.current', 260, issues, Boolean(research));
    const target = cleanText(item.target, field + '.target', 260, issues, Boolean(research));
    const solution = cleanText(item.solution, field + '.solution', 260, issues, Boolean(research));
    const tradeoff = cleanText(item.tradeoff, field + '.tradeoff', 260, issues, Boolean(research));
    const references = item.evidenceIds;
    if (!tier) issues.push(field + '.tier 必须是 strong、explore 或 low。');
    if (!Array.isArray(references)) issues.push(field + '.evidenceIds 必须是数组，允许为空。');
    const ids = (Array.isArray(references) ? references : []).filter((id): id is string => typeof id === 'string' && evidenceIds.has(id));
    const kind = graded ? RECOMMENDATION_EVIDENCE_KINDS.find(value => value === item.evidenceKind) : undefined;
    const failures = research?.citationIssues(item.citations, kind) ?? [];
    const citations = research && !failures.length ? item.citations as Recommendation['citations'] : undefined;
    const videoFrames = item.videoFrames;
    if (research) {
      const fields = ['tier', 'title', 'current', 'target', 'solution', 'tradeoff', 'evidenceIds', 'citations'];
      if (graded) {
        fields.push('evidenceKind', 'videoFrames');
        if (!kind) issues.push(field + '.evidenceKind 须选择 visual、sequence、timing、mechanic、pattern 或 audio。');
        if (!Array.isArray(videoFrames) || videoFrames.length > 12 || videoFrames.some((frame, i) =>
          !Number.isSafeInteger(frame) || frame < 0 || research.timeline[frame] === undefined || (i > 0 && frame <= videoFrames[i - 1]))) {
          issues.push(field + '.videoFrames 须按递增顺序列出亲自读取的 0 至 12 个有效帧号。');
        }
      }
      if (draft) fields.push('id');
      if (Object.keys(item).some(key => !fields.includes(key))) issues.push(field + ' 含有额外字段。');
      if (failures.length) {
        const reason = failures.map(problem => field + '.citations' + problem).join('\n');
        if (graded && citationProblems) citationProblems.set(index, reason);
        else issues.push(reason);
      }
      if (Array.isArray(references) && (ids.length !== references.length || new Set(ids).size !== ids.length || ids.length > 3)) {
        issues.push(field + '.evidenceIds 须为本次不重复的声音线索编号，最多三个。');
      }
    } else if (item.citations !== undefined) issues.push(field + ' 不能引用未提供的研究物料。');
    if (tier) recommendations.push({ tier, title, current, target, solution, tradeoff, evidenceIds: [...new Set(ids)].slice(0, 3),
      ...(citations ? { citations } : {}), ...(kind && Array.isArray(videoFrames) ? { evidenceKind: kind, videoFrames } : {}) });
  }
  return recommendations;
}

export function reviewInstructions(graded = false) {
  return [
    '在本次会话完成起草、审查、修改和概述。评论模板或请求中的写作顺序有出入时，以本流程为准。',
    '先只起草建议。在原生 task 中调用 totolook-video-review，solutionSpace 为“核验录像草稿”。task 字段填仅含 recommendations 的完整 JSON 字符串。每条建议额外加稳定 id（r1 至 r9）。此时不要写 overview。',
    '等待子代理分别做事实核查和文法检查。每个问题按重（major）、中（moderate）、轻（minor）分级。',
    '只有每条建议的事实裁决均为 supported，且没有事实问题和重度或中度文法问题，才能继续。零问题或仅有轻度文法问题均可通过。',
    '发现阻断问题时修改建议，无法证实的建议可删除。改写或删除后再次派发完整的新稿复核，沿用原编号。裁决缺失或无效也须复核。',
    ...(graded ? [
      '派发前系统检查整稿引用。未派发时按返回的问题一次修正，无法修正的条目可删除，保留其余编号。visual 不得引用玩法规则，即使规则转述屏幕文字也请改用界面原文或亲取帧。',
      '收到系统确认审查通过时立即停止派发 task，直接写短评并提交。不得重复送审已通过的草稿。只修正格式或概述时沿用原裁决。概述不得沿用已剔除建议中的判断。',
    ] : []),
    graded
      ? '审查后再写 overview。用简体中文，从能核实的一幕切入，写清玩法、可见反馈和设计体验，区分观察与推测。核实概述中新增的事实。即便建议为空也写游戏本身；无需解释内部原因。不得写物料编号、技术字段、审查过程或配对诊断。这条要求优先于模板中说明空建议原因的指令。'
      : '通过后才写 overview。依据核准建议和已核实的录像观察写概述。新增的录像事实先核实。若没有建议通过并已审查确认空列表，说明本次没有可收录的建议。',
    '最后按规定格式返回 JSON。recommendations 保留已核准的文字和顺序，去掉审查编号。',
  ].join('\n');
}

export class CommentaryReview extends ReviewLedger {
  private accepted?: VideoReviewRound;
  published?: RecommendationSummary;

  constructor(model: AnalysisModel, evidence: Evidence[], update: (round: number, reviewing: boolean) => void,
    research?: CommentaryMaterials, definition?: string, private readonly retryLimit?: 1 | 3) {
    super(model, evidence, update, research, definition);
  }

  get recoveryLimit() {
    return this.retryLimit && Math.max(1, this.retryLimit - this.rounds.length);
  }

  private correctionProblem(item: Recommendation) {
    const corrected = item.citations?.find(ref => this.rounds.some(pass => pass.corrections?.some(fix => this.research!.affectedBy(ref, fix))));
    if (corrected) return '该物料已被纠错，请回看并更换依据：' + corrected.entryId;
  }

  guard(event: Record<string, unknown>, verifyReads?: () => void, deadline?: number) {
    const call = event.call;
    const round = this.rounds.at(-1);
    const stop = '本稿已通过审查。停止调用 task，直接撰写概述并交稿。建议仅去掉 id，原样保留其余字段和顺序。';
    if (!this.research || this.research.evidenceVersion !== 2 || typeof call !== 'string') return { block: '无效的审查请求。' };
    const remaining = deadline === undefined ? undefined : Math.max(0, Math.floor((deadline - Date.now()) / 1000));
    const budget = remaining === undefined ? '' : '作者、复核和最终交稿共剩约 ' + remaining + ' 秒。';
    const limit = this.recoveryLimit;
    const focus = limit ? '上次评论超时，本次送审最多 ' + limit + ' 条。保留最有依据的条目，沿用原编号。' : '';
    if (event.kind === 'decision') {
      if (!round || round.call !== call) return { block: '审查记录与本次派发不匹配。' };
      const issue = this.evidenceProblem();
      if (issue) {
        const narrow = this.rounds.length >= 2 || (remaining !== undefined && remaining <= 600);
        const action = narrow
          ? '优先删除有争议的建议，保留最有把握的原文，立即把删减后的完整稿重新送审。不要继续扩写。'
          : '仅修改、补证或删除下列问题涉及的建议，保留其余原文和编号，整稿重新送审。';
        const next = this.retryLimit === 1 && this.rounds.length >= 3
          ? '连续复核仍有争议，请删除未通过的建议，立即派发 {"recommendations":[]} 独立审查。不要把争议主张写入概述。'
          : focus + action + '如无可靠建议，仍须送审空列表。';
        return { message: '本稿未通过。' + budget + next + '\n' + issue };
      }
      this.accepted = round;
      return { message: stop };
    }
    const draft = record(event.draft);
    if (event.kind !== 'preflight' || !draft || !Array.isArray(draft.recommendations)) return { block: '无效的审查草稿。' };
    const block = (kind: ReviewCheck['kind'], reason: string) => {
      this.checks.push({ kind, call, reason });
      return { block: reason };
    };
    if (round && round === this.accepted && isDeepStrictEqual(draft, round.draft)) return block('duplicate', stop);
    const issues: string[] = [];
    if (limit && draft.recommendations.length > limit) issues.push(focus);
    try { verifyReads?.(); } catch (error) {
      issues.push(error instanceof InputError ? error.message : '起草前须读完指定物料的每一页。');
    }
    if (Object.keys(draft).length !== 1) issues.push('草稿只能包含 recommendations。');
    const ids = draft.recommendations.map(item => item?.id);
    if (ids.some(id => typeof id !== 'string' || !/^r[1-9]$/.test(id)) || new Set(ids).size !== ids.length) {
      return block('invalid', '请使用不重复的建议编号 r1 至 r9。');
    }
    const citations = new Map<number, string>();
    const items = recommendationList(draft.recommendations, this.evidence, issues, this.research, true, citations);
    for (const [index, reason] of citations) {
      issues.push(reason);
      this.held.set(ids[index], reason);
      const frames = draft.recommendations[index]?.videoFrames;
      if (Array.isArray(frames)) {
        const missing = frames.filter(n => Number.isSafeInteger(n) && !this.authorFrames.has(n));
        if (missing.length) issues.push('recommendations[' + index + '].videoFrames 作者尚未读取帧 ' + missing.join('、') + '。');
      }
    }
    if (items.length === ids.length) {
      for (const [index, item] of items.entries()) {
        if (citations.has(index) || !Array.isArray(item.videoFrames) || !item.evidenceKind) continue;
        const problem = this.correctionProblem(item) ?? this.research.draftProblem(item, this.authorFrames);
        if (problem) issues.push('recommendations[' + index + '] ' + ids[index] + ' ' + problem);
      }
    }
    if (issues.length) return block('invalid', '本次未派发。' + budget + '请一次修正以下问题，无法补正的建议可删除，保留其余编号再送审。\n' + issues.join('\n'));
    return {};
  }

  evidenceProblem() {
    const round = this.rounds.at(-1);
    if (!this.research) return;
    if (this.research.evidenceVersion === 2) {
      if (!round) return '尚未派发录像审查。即使没有建议，也要派发空列表并回看原片。';
      if (!round.findings) return round.error ??= '没有收到独立审查的裁决。';
      if (round.error) return round.error;
      const invalid = new Map<number, string>();
      const blocked = new Map<string, string>();
      if (!this.approvedRecommendations(round, invalid, blocked)) {
        if (round.error) return round.error;
        if (!blocked.size) return '草稿的建议编号与审查裁决未能逐条对应。';
        const keep = round.findings.map(row => row.id).filter(id => !blocked.has(id));
        return [keep.length ? '可原样保留 ' + keep.join('、') + '，整稿仍须复核。' : '本稿没有独立通过的建议。',
          ...blocked.values()].join('\n');
      }
      if (invalid.size) return [...invalid.values()].join('\n');
      return;
    }
    if (!round?.findings) return;
    const issues: string[] = [];
    recommendationList(record(round.draft)?.recommendations, this.evidence, issues, this.research, true);
    if (round.error) issues.push(round.error);
    if (!issues.length && round.findings.every(row => row.verdict === 'supported')) {
      this.approvedRecommendations(round);
      if (round.error) issues.push(round.error);
    }
    return issues.join('\n') || undefined;
  }

  changedAfterReview(reply: string, excluded?: ReadonlyMap<number, string>) {
    const round = this.rounds.at(-1);
    if (!round) return true;
    const original = (round.draft as { recommendations: Record<string, unknown>[] }).recommendations;
    const final = (parseAnswer(reply) as { recommendations: Record<string, unknown>[] }).recommendations;
    return original.length !== final.length || original.some(({ id, ...item }, i) => {
      const { id: finalId, ...returned } = final[i];
      if (finalId !== undefined && finalId !== id) return true;
      if (excluded?.has(i)) {
        delete item.citations;
        delete returned.citations;
      }
      return !isDeepStrictEqual(item, returned);
    });
  }

  publish(reply: string | undefined, modelId: string): RecommendationSummary {
    this.published = this.select(reply, modelId);
    return this.published;
  }

  private select(reply: string | undefined, modelId: string): RecommendationSummary {
    const round = this.rounds.at(-1);
    const invalid = new Map<number, string>();
    const approved = round && this.approvedRecommendations(round, invalid);
    if (!approved) {
      this.outcome = round ? '审查未完成，建议尚未达到收录条件。' : '原评论代理没有派发录像审查。';
      return { status: 'failed' };
    }
    const finalProblems = new Map<number, string>();
    const submitted = reply && recommendationOutput(reply, this.evidence, this.research, finalProblems);
    if (!submitted || submitted.error !== undefined) {
      this.outcome = '建议已通过审查，最终评论未能生成。';
      return { status: 'failed' };
    }
    if (this.changedAfterReview(reply!, finalProblems)) {
      this.outcome = '最终回复的改动建议与通过审查的草稿不一致。';
      return { status: 'failed' };
    }
    for (const [index, reason] of finalProblems) invalid.set(index, reason);
    const ids = (round.draft as { recommendations: { id: string }[] }).recommendations.map(item => item.id);
    const omitted = new Map([...this.held].filter(([id]) => !ids.includes(id)));
    for (const [index, reason] of invalid) omitted.set(ids[index], reason);
    if (approved.length && omitted.size) {
      const recommendations = approved.filter((_, index) => !invalid.has(index));
      const overview = recommendations.find(item => !overviewProblem(item.current))?.current;
      if (!overview) {
        if (invalid.size) round.error = [...invalid.values()].join('\n');
        this.outcome = '没有可独立收录的建议。';
        return { status: 'failed' };
      }
      this.outcome = '仅收录通过引用校验和录像审查的建议，概述摘自已收录的现状。';
      return { status: 'complete', modelId, overview, recommendations, omitted: [...omitted].map(([id, reason]) => ({ id, reason })) };
    }
    this.outcome = approved.length ? '审查结束，已收录通过审查的建议。' : '审查结束，本次没有收录建议。';
    return { status: 'complete', modelId, overview: submitted.overview, recommendations: approved };
  }

  private approvedRecommendations(round: VideoReviewRound, invalid?: Map<number, string>, feedback?: Map<string, string>) {
    const draft = record(round.draft);
    const findings = round.findings;
    if (round.error || !findings || !draft || Object.keys(draft).length !== 1 || !Array.isArray(draft.recommendations)) return;
    const ids = draft.recommendations.map(row => row?.id);
    if (ids.length !== findings.length || new Set(ids).size !== ids.length || !ids.every(id => typeof id === 'string' && /^r[1-9]$/.test(id))) return;
    const byId = new Map(findings.map(row => [row.id, row]));
    if (byId.size !== ids.length || ids.some(id => !byId.has(id))) return;
    const blocked = new Map<string, string>();
    for (const row of findings) {
      if (!row.issues) return;
      const problems = row.issues.filter(issue => issue.kind === 'fact' || issue.severity !== 'minor');
      if (row.verdict !== 'supported' || problems.length) {
        blocked.set(row.id, row.id + ' ' + row.verdict + ' ' + [...problems.map(problem => problem.reason), row.reason].join('；').slice(0, 500));
      }
    }
    const issues: string[] = [];
    const recommendations = recommendationList(draft.recommendations, this.evidence, issues, this.research, true, invalid);
    if (this.research) {
      if (this.rounds.slice(0, -1).some(prior => prior.child === round.child)) {
        if (this.research.evidenceVersion === 2) round.error = '复核须使用独立的新审查会话。';
        return;
      }
      if (!round.frames.length && (this.research.evidenceVersion !== 2 || !recommendations.length
        || recommendations.some(item => item.evidenceKind !== 'audio'))) {
        if (this.research.evidenceVersion === 2) round.error = '本轮审查没有成功读取录像，请独立取帧核对。';
        return;
      }
      if (issues.length) {
        round.error = issues.join('\n');
        return;
      }
      for (const [index, item] of recommendations.entries()) {
        if (invalid?.has(index)) continue;
        const id = ids[index];
        const problem = this.correctionProblem(item) ?? this.research.reviewProblem(item, byId.get(id)!, this.draftFrames);
        if (problem) blocked.set(id, (blocked.get(id) ?? id) + ' ' + problem);
      }
    }
    if (blocked.size) {
      for (const [id, reason] of blocked) feedback?.set(id, reason);
      for (const [index, reason] of invalid ?? []) feedback?.set(ids[index], reason);
      if (!feedback && this.research?.evidenceVersion === 2) round.error = [...blocked.values()].join('\n');
      return;
    }
    if (!issues.length) return recommendations;
  }
}
