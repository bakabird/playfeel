import { isDeepStrictEqual } from 'node:util';
import MarkdownIt from 'markdown-it';
import { RECOMMENDATION_EVIDENCE_KINDS } from '../contracts.js';
import type { AnalysisModel, Evidence, ExperienceProblem, ProblemSummary, ProblemVersion, VideoReviewRound } from '../contracts.js';
import { overviewProblem } from './commentary-evidence.js';
import { commentaryStyle, proseIssue } from './commentary-style.js';
import type { CommentaryStyle } from './commentary-style.js';
import type { CommentaryMaterials } from './commentary-materials.js';
import { parseAnswer } from './omp.js';
import { record } from './process.js';
import { reviewBatchLimit, ReviewLedger } from './review-ledger.js';

const commonFields = ['id', 'description', 'evidenceKind', 'videoFrames', 'citations', 'evidenceIds'];
const fields = {
  2: new Set([...commonFields, 'importance']),
  3: new Set([...commonFields, 'title', 'type']),
};
const markdown = new MarkdownIt({ html: false, breaks: true });
const finish = '问题均已通过。停止派发 task，原样保留这些问题及证据，撰写概述，提交最终 JSON。';
const factStep = '请用 totolook-fact-review 核实当前完整问题稿。';
const grammarStep = '请用 totolook-grammar-review 检查当前完整问题稿的表达。';
type Draft = { problems: ExperienceProblem[] };
type Role = NonNullable<VideoReviewRound['role']>;
type Decision = { block?: string; message?: string; dispatch?: unknown };

function internalText(text: string, wholeGame = false) {
  return overviewProblem(text) || (wholeGame && /\bp[1-9]\d+\b/u.test(text)) || /\b(?:totolook-(?:fact|grammar)-review|evidenceKind|grammarFindings|reviewVersion|p[1-9])\b|(?:事实|文法)审查(?:员|未|通过|失败)|(?:没有|无)可收录(?:的)?(?:体验)?问题|(?:送审|双审)(?:前校验|未通过|通过|失败)/u.test(text);
}

function readMarkdown(body: string) {
  const tokens = markdown.parse(body, {});
  const paragraphs = tokens.map(token => token.children
    ? token.children.map(child => child.type === 'softbreak' || child.type === 'hardbreak' ? '\n' : child.content).join('')
    : token.content).filter(Boolean);
  const forbidden = /<\/?[a-z][^>]*>|<!--/i.test(body)
    || tokens.some(token => token.children?.some(child => child.type === 'image' || child.type === 'link_open'));
  return { text: paragraphs.join('\n'), paragraphs, forbidden, tokens };
}

function bulletIssue(source: string, parsed: ReturnType<typeof readMarkdown>, wholeGame: boolean) {
  const { tokens, paragraphs, forbidden, text } = parsed;
  const lines = source.split(/\r?\n/).filter(line => line.trim());
  if (forbidden) return '不得包含链接、图片或 HTML。';
  if (internalText(text, wholeGame)) return '不可含内部编号或诊断信息。';
  if (!lines.length || !lines.every(line => /^- +\S/u.test(line) && !/[\r\u2028\u2029]|\\n/u.test(line))
    || paragraphs.length !== lines.length || tokens.filter(token => token.type === 'paragraph_open' && token.level === 2).length !== lines.length) {
    return '必须使用项目符号列表。每项单独一行，以「- 」开头，不得混入段落、标题、编号或嵌套列表。';
  }
  return proseIssue(paragraphs, true);
}

function checkLabel(value: unknown, key: 'title' | 'type', limit: number, issues: string[], wholeGame: boolean) {
  const parsed = typeof value === 'string' && [...value].length <= limit ? readMarkdown(value) : undefined;
  if (typeof value !== 'string' || !value.trim() || /[\r\n\u2028\u2029]/.test(value)
    || !parsed || parsed.text !== value.trim() || parsed.forbidden) {
    issues.push(key + ' 须填写 1 至 ' + limit + ' 字的单行纯文本。');
  } else if (internalText(value, wholeGame)) issues.push(key + ' 不可含内部编号或诊断信息。');
  else if (key === 'type' && (!/\p{Script=Han}/u.test(value) || /^(?:重点|一般|重要|次要|主要|严重|轻微)(?:问题)?$/.test(value.trim()))) {
    issues.push('type 须填写中文体验类型，如「信息辨识」或「挑战节奏」，不要填写重要程度。');
  }
}

function validateProblem(row: unknown, research: CommentaryMaterials, sounds: Set<string>, version: ProblemVersion, style: CommentaryStyle | undefined, wholeGame: boolean) {
  const value = record(row);
  if (!value) return ['须为问题对象。'];
  const issues: string[] = [];
  const extra = Object.keys(value).filter(key => !fields[version].has(key));
  if (extra.length) issues.push('删除多余字段 ' + extra.join('、'));
  if (version === 3) {
    checkLabel(value.title, 'title', 40, issues, wholeGame);
    checkLabel(value.type, 'type', 16, issues, wholeGame);
    const description = typeof value.description === 'string' ? value.description : '';
    const body = [...description].length <= 800 ? readMarkdown(description) : undefined;
    if (!body?.text.trim()) issues.push('description 须填写 1 至 800 字的 Markdown 正文。');
    else if (style === commentaryStyle) {
      const issue = bulletIssue(description, body, wholeGame);
      if (issue) issues.push('description ' + issue);
    } else if (body.forbidden) issues.push('description 不得包含链接、图片或 HTML。');
    else if (internalText(body.text, wholeGame)) issues.push('description 不可含内部编号或诊断信息。');
    else if (style === 'ste-zh') {
      const issue = proseIssue(body.paragraphs);
      if (issue) issues.push('description ' + issue);
    }
  } else {
    if (value.importance !== 'major' && value.importance !== 'minor') issues.push('importance 须为 major 或 minor。');
    if (typeof value.description !== 'string' || !value.description.trim() || [...value.description].length > 260) {
      issues.push('description 须填写 1 至 260 字的问题描述。');
    } else if (internalText(value.description)) issues.push('description 不可含内部编号或诊断信息。');
    else if (/[\r\n]/.test(value.description.trim())) issues.push('description 只写一段完整的问题描述。');
  }
  const kind = RECOMMENDATION_EVIDENCE_KINDS.find(kind => kind === value.evidenceKind);
  if (!kind) issues.push('evidenceKind 须为 visual、sequence、timing、mechanic、pattern 或 audio。');
  const frames = value.videoFrames;
  if (!Array.isArray(frames) || frames.length > 12 || frames.some((n, i) =>
    !Number.isSafeInteger(n) || n < 0 || research.timeline[n] === undefined || (i && n <= frames[i - 1]))) {
    issues.push('videoFrames 须递增列出 0 至 12 个有效帧号。');
  }
  const ids = value.evidenceIds;
  if (!Array.isArray(ids) || ids.length > 3 || new Set(ids).size !== ids.length || ids.some(id => !sounds.has(id))) {
    issues.push('evidenceIds 须为最多 3 个不重复的本次声音编号，无声音依据填 []。');
  }
  return issues.concat(research.citationIssues(value.citations, kind).map(reason => 'citations' + reason));
}

function claim(item: ExperienceProblem, wholeGame: boolean) {
  if (!('title' in item)) return { ...item, current: item.description };
  const { paragraphs } = readMarkdown(item.description);
  const observations = wholeGame ? paragraphs.filter(text => !/^(?:建议|可以试试|复测时)[^，,；;：:]+$/u.test(text)) : paragraphs;
  return { ...item, current: [item.title, item.type, ...observations].join('\n') };
}

function wording(item: ExperienceProblem) {
  const { id, description } = item;
  return 'title' in item ? { id, title: item.title, type: item.type, description } : { id, description };
}

function reviewBatch(role: Role, items: ExperienceProblem[], research: CommentaryMaterials) {
  const batch = [];
  const frames = new Set<number>();
  for (const item of items) {
    if (batch.length === reviewBatchLimit) break;
    if (role === 'fact') {
      for (const frame of research.reviewFrames(item)) frames.add(frame);
      if (batch.length && frames.size > 24) break;
    }
    batch.push(item);
  }
  return batch;
}

function sameFacts(a: ExperienceProblem | undefined, b: ExperienceProblem) {
  return !!a && isDeepStrictEqual(wording(a), wording(b)) && a.evidenceKind === b.evidenceKind
    && isDeepStrictEqual(a.videoFrames, b.videoFrames) && isDeepStrictEqual(a.citations, b.citations)
    && isDeepStrictEqual(a.evidenceIds, b.evidenceIds);
}

export class ProblemReview extends ReviewLedger {
  declare readonly research: CommentaryMaterials;
  published?: ProblemSummary;
  verifyReads?: () => void;
  private readonly facts = new Map<string, ExperienceProblem>();
  private readonly grammarText = new Map<string, ReturnType<typeof wording>>();
  private readonly versions = new Map<string, { item: ExperienceProblem; version: number }>();
  private readonly sounds: Set<string>;
  private active?: Draft;
  private emptyChecked = false;
  private pending?: { call: string; role: Role; draft: Draft; items: ExperienceProblem[]; dispatch: unknown };

  constructor(model: AnalysisModel, evidence: Evidence[], update: ConstructorParameters<typeof ReviewLedger>[2],
    research: CommentaryMaterials, definition: string, grammar: { model: AnalysisModel; definition: string },
    private readonly version: ProblemVersion = 2, private readonly style?: CommentaryStyle, readonly wholeGame = false,
    readonly skip: readonly Role[] = []) {
    super(model, evidence, update, research, definition, grammar);
    this.sounds = new Set(evidence.filter(item => item.kind !== 'frame').map(item => item.id));
  }

  private corrected(item: ExperienceProblem) {
    return item.citations.find(ref => this.rounds.some(pass => pass.corrections?.some(fix => this.research.affectedBy(ref, fix))));
  }

  private draftErrors(value: unknown) {
    const rows = record(value)?.problems;
    if (!Array.isArray(rows)) return ['problems 须为数组。'];
    if (!this.wholeGame && rows.length > 9) return ['problems 须为数组，最多 9 条。'];
    const validId = this.wholeGame ? /^p[1-9]\d*$/ : /^p[1-9]$/;
    const issues: string[] = [];
    const ids = new Set<string>();
    for (const [index, item] of rows.entries()) {
      const id = item?.id;
      if (typeof id !== 'string' || !validId.test(id) || ids.has(id) || (!this.wholeGame && this.active && !this.versions.has(id))) {
        issues.push('problems[' + index + ']' + (this.wholeGame
          ? ' 须使用不重复的正整数编号，如 p1、p10。' : ' 须沿用不重复的编号 p1 至 p9。'));
        continue;
      }
      ids.add(id);
      const invalid = validateProblem(item, this.research, this.sounds, this.version, this.style, this.wholeGame);
      if (!invalid.length) {
        const ref = this.corrected(item);
        const issue = ref ? '已纠错的物料不可作为证据 ' + ref.entryId : this.research.draftProblem(claim(item, this.wholeGame), this.authorFrames);
        if (issue) invalid.push(issue);
        if (this.skip.includes('fact')) {
          const missing = [...this.research.reviewFrames(item)].filter(frame => !this.authorFrames.has(frame));
          if (missing.length) invalid.push('作者须亲自读取全部引用帧和事件对照帧，缺少 ' + missing.join('、') + '。');
        }
      }
      for (const reason of invalid) issues.push(id + ' ' + reason);
    }
    return issues;
  }

  private remaining(rows: ExperienceProblem[]) {
    const fact = this.skip.includes('fact') ? [] : rows.filter(item => !sameFacts(this.facts.get(item.id), item) || this.corrected(item));
    const grammar = this.skip.includes('grammar') ? [] : rows.filter(item => !isDeepStrictEqual(this.grammarText.get(item.id), wording(item)));
    const next = fact.length || (!rows.length && !this.emptyChecked && !this.skip.includes('fact')) ? factStep : grammar.length ? grammarStep : finish;
    return { fact, grammar, next };
  }

  guard(event: Record<string, unknown>, verifyReads?: () => void): Decision {
    const { call, role } = event;
    if (typeof call !== 'string' || !call || (role !== 'fact' && role !== 'grammar')) return { block: '未知审查请求。' };
    if (this.skip.includes(role)) return { block: '本轮未启用这项审查。' + (this.skip.includes('fact')
      ? this.skip.includes('grammar') ? '直接提交完整 JSON。' : grammarStep : factStep) };
    if (event.kind === 'decision') {
      const round = this.rounds.at(-1);
      if (!round || round.call !== call || round.role !== role || !this.active) return { block: '找不到本轮审查。' };
      const { next, fact, grammar } = this.remaining(this.active.problems);
      const reasons = round.error ?? Object.entries(round.blocked ?? {}).map(([id, reason]) => id + ' ' + reason).join('\n');
      if (this.wholeGame && !reasons && next === (role === 'fact' ? factStep : grammarStep)) {
        return { message: '本批通过，还有 ' + (role === 'fact' ? fact : grammar).length + ' 条待审。继续提交同一份完整草稿，不要删减。' + next };
      }
      return { message: reasons ? reasons + '\n修改或删除有争议的问题。改文字或证据先核实事实，未改动的条目保留原编号。' + next : next };
    }
    const block = (reason: string, duplicate = false) => {
      this.checks.push({ call, kind: duplicate ? 'duplicate' : 'invalid', reason });
      return { block: reason };
    };
    const draft = record(event.draft);
    if (event.kind !== 'preflight' || !draft || Object.keys(draft).length !== 1) return block('task 只能包含 problems。');
    if ((this.pending && this.rounds.at(-1)?.call === this.pending.call) || this.rounds.some(r => r.call === call)) {
      return block('审查已派发，请等待裁决。');
    }
    this.pending = undefined;
    const errors = this.draftErrors(draft);
    try { verifyReads?.(); } catch (e) { errors.push(e instanceof Error ? e.message : '请读完全部物料。'); }
    if (errors.length) return block('本次未派发，请修正或删除问题。\n' + errors.join('\n'));
    const problems = draft.problems as ExperienceProblem[];
    const todo = this.remaining(problems);
    if (todo.next === finish) return block(finish, true);
    if (todo.next !== (role === 'fact' ? factStep : grammarStep)) return block(todo.next, role === 'fact');
    const items = this.wholeGame ? reviewBatch(role, todo[role], this.research) : todo[role];
    const dispatch = { problems: role === 'grammar' ? items.map(wording) : items };
    this.pending = { call, role, draft: { problems }, items, dispatch };
    return { dispatch };
  }

  override event(event: Record<string, unknown>) {
    if (event.kind === 'authorImage') return super.event(event);
    const pending = this.pending;
    if (!pending) return false;
    if (event.kind === 'draft') {
      if (event.call !== pending.call || this.rounds.at(-1)?.call === pending.call) return false;
      if (event.role !== pending.role || !isDeepStrictEqual(event.draft, pending.draft)
        || !isDeepStrictEqual(event.dispatch, pending.dispatch)) {
        this.pending = undefined;
        return false;
      }
    } else if (this.rounds.at(-1)?.call !== pending.call) return false;
    if (!super.event(event)) return false;
    const round = this.rounds.at(-1)!;
    if (event.kind === 'draft') {
      this.active = pending.draft;
      round.versions = {};
      for (const item of pending.draft.problems) {
        const previous = this.versions.get(item.id);
        const version = !previous ? 1 : previous.version + Number(!isDeepStrictEqual(item, previous.item));
        this.versions.set(item.id, { item, version });
        round.versions[item.id] = version;
      }
    }
    if (event.kind === 'verdict' || round.error) {
      this.pending = undefined;
      if (!round.error) this.accept(round, pending.items);
    }
    return true;
  }

  private accept(round: VideoReviewRound, items: ExperienceProblem[]) {
    const rows = round.role === 'fact' ? round.findings : round.grammarFindings;
    if (!rows || rows.length !== items.length || !items.every(item => rows.some(row => row.id === item.id))) {
      round.error = '审查结果与本轮实际派发的编号不符。';
      return;
    }
    if (!items.length) {
      if (!round.frames.length) round.error = '空稿也须独立回看录像。';
      else this.emptyChecked = true;
      return;
    }
    const blocked: Record<string, string> = {};
    for (const item of items) {
      const id = item.id;
      if (round.role === 'grammar') {
        const row = round.grammarFindings!.find(f => f.id === id)!;
        const errors = row.issues.filter(issue => issue.severity !== 'minor');
        if (errors.length) blocked[id] = errors.map(issue => issue.reason).join('、');
        else this.grammarText.set(id, wording(item));
      } else {
        const row = round.findings!.find(f => f.id === id)!;
        const problem = this.research.reviewProblem(claim(item, this.wholeGame), row, this.draftFrames);
        if (this.corrected(item)) blocked[id] = '物料已被纠错，请更换依据。';
        else if (row.verdict !== 'supported' || row.issues?.length || problem) {
          blocked[id] = [problem, ...(row.issues ?? []).map(issue => issue.reason), row.reason].filter(Boolean).join(' ');
        } else this.facts.set(id, item);
        if (blocked[id] && this.facts.get(id)?.description === item.description) this.facts.delete(id);
      }
    }
    if (Object.keys(blocked).length) round.blocked = blocked;
  }

  private validate(reply: string) {
    let output;
    try { output = record(parseAnswer(reply)); } catch { return { error: '回复无法解析为 JSON。' }; }
    if (!output || Object.keys(output).some(key => !['overview', 'problems'].includes(key))) return { error: '只提交 overview 和 problems。' };
    const overview = output.overview;
    const errors = this.draftErrors(output);
    if (typeof overview !== 'string' || !overview.trim() || [...overview].length > 260 || internalText(overview, this.wholeGame)) {
      errors.push('overview 须为 1 至 260 字，不得出现内部诊断或证据编号。');
    } else if (this.style === commentaryStyle) {
      const parsed = readMarkdown(overview);
      const issue = bulletIssue(overview, parsed, this.wholeGame);
      if (issue) errors.push('overview ' + issue);
      else if (parsed.paragraphs.length > 6) errors.push('overview 最多 6 项。请精简概述，不得合并为长句。');
    } else if (this.style === 'ste-zh') {
      const issue = proseIssue([overview]);
      if (issue) errors.push('overview ' + issue);
    }
    if (errors.length) return { error: errors.join('\n') };
    if (this.skip.includes('fact')) {
      try { this.verifyReads?.(); } catch (error) {
        return { error: error instanceof Error ? error.message : '请读完全部物料。' };
      }
      if (!this.authorFrames.size) return { error: '本轮须由作者亲自读取原片帧。' };
    }
    if (this.pending || (!this.active && !this.skip.includes('fact'))) {
      return { error: '尚未完成独立审查。' + (this.skip.includes('fact') ? grammarStep : factStep) };
    }
    const problems = output.problems as ExperienceProblem[];
    const todo = this.remaining(problems);
    if (todo.next !== finish) {
      const ids = [...new Set([...todo.fact, ...todo.grammar].map(item => item.id))];
      const prefix = this.skip.length ? '未完成本轮审查的问题 ' : '未经双审的问题 ';
      return { error: prefix + ids.join('、') + '。可恢复通过的原文、删除或补审。' + todo.next };
    }
    return { overview: overview as string, problems };
  }

  repair(reply: string) {
    const { error } = this.validate(reply);
    if (error && this.skip.length === 2) return { error, message: '请在原会话修正一次。' + error + '核对原片后直接提交完整 JSON。' };
    if (error) return { error, message: '请在原会话修正一次。' + error +
      '仅改概述或格式无需复核。保留已核实条目的原文与编号，按需重新用 task 审查后提交完整 JSON。' };
  }

  publish(reply: string | undefined, modelId: string): ProblemSummary {
    const result = reply !== undefined ? this.validate(reply) : { error: '评论会话未能交稿。' };
    if (result.error !== undefined) {
      this.outcome = result.error;
      return this.published = { version: this.version, status: 'failed' };
    }
    const omitted = [...this.versions.keys()].filter(id => !result.problems.some(item => item.id === id))
      .map(id => ({ id, reason: this.rounds.findLast(round => round.blocked?.[id])?.blocked?.[id] ?? '作者已删除。' }));
    const step = this.skip.length === 2 ? '格式与取证校验' : this.skip.includes('fact') ? '文法审查' : this.skip.includes('grammar') ? '事实审查' : '独立审查';
    this.outcome = step + '完成，收录 ' + result.problems.length + ' 条体验问题。';
    return this.published = { version: this.version, status: 'complete', modelId, overview: result.overview, problems: result.problems,
      ...(omitted.length ? { omitted } : {}) };
  }
}
