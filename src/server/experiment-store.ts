import { randomInt, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { ExperimentConfig, ExperimentDetail, ExperimentDraft, ExperimentPair, ExperimentRun, ExperimentSet, ExperimentTrial,
  ExperimentVote, IssueMatch, MatchSuggestion } from '../experiments.js';
import type { QueuedAnalysisSettings } from './history.js';
import { HttpError } from './http.js';
import { transaction } from './testbench-database.js';

export type FrozenInputs = Record<string, QueuedAnalysisSettings>;
type Ticket = ExperimentPair & { leftId: string; rightId: string };
export type Run = Omit<ExperimentDetail, 'tickets'> & { tickets: Ticket[] };

function shuffle<T>(items: T[]) {
  for (let i = items.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [items[i], items[j]] = [items[j], items[i]];
  }
  return items;
}

export function newRun(id: string, config: ExperimentConfig, set: ExperimentSet): Run {
  const trials: ExperimentTrial[] = [];
  const count = config.kind === 'model' ? config.models.length : config.arms.length;
  for (let repeat = 1; repeat <= config.repeats; repeat++) {
    for (const video of set.videos) {
      const others = shuffle(Array.from({ length: count - 1 }, (_, i) => i + 1));
      for (const group of [0, ...others]) {
        trials.push({ id: randomUUID(), videoId: video.id, group, repeat, status: 'waiting' });
      }
    }
  }
  return { id, config, set, createdAt: Date.now(), total: trials.length, status: 'queued', completed: 0,
    failed: 0, pairs: 0, voted: 0, tickets: [], trials };
}

export function pairTrials(run: Run) {
  const tickets: Ticket[] = [];
  const batches = Map.groupBy(run.trials.filter(t => t.status === 'complete'), t => t.videoId + ':' + t.repeat);
  for (const trials of batches.values()) {
    trials.sort((a, b) => a.group - b.group);
    for (const [index, a] of trials.entries()) {
      if (run.config.pairing === 'baseline' && a.group !== 0) continue;
      for (const b of trials.slice(index + 1)) {
        if (a.reused && b.reused) continue;
        const [leftId, rightId] = shuffle([a.id, b.id]);
        tickets.push({ id: randomUUID(), videoId: a.videoId, leftId, rightId });
      }
    }
  }
  run.tickets = shuffle(tickets);
  run.pairs = tickets.length;
  run.status = tickets.length ? 'ready' : 'failed';
  if (!tickets.length) run.error = '没有同一录像、同一轮次的两份成功报告。请检查失败记录。';
}

export function publicVote(vote?: ExperimentVote) {
  if (!vote) return;
  const result = structuredClone(vote);
  delete result.dimensions.action;
  if (result.ratings) {
    for (const side of [result.ratings.left, result.ratings.right]) {
      for (const issue of side.problems) {
        if ('action' in issue) delete issue.action;
      }
    }
  }
  return result;
}

export function publicDetail(run: Run, drafts?: ReadonlySet<string>): ExperimentDetail {
  const reveal = run.status === 'sealed' || run.status === 'failed' || run.status === 'cancelled';
  const tickets = run.tickets.map(ticket => ({
    ...(reveal ? ticket : { id: ticket.id, videoId: ticket.videoId }), vote: publicVote(ticket.vote),
    ...(drafts?.has(ticket.id) ? { hasDraft: true } : {}),
  }));
  return { ...run, tickets, trials: reveal ? run.trials : [] };
}

export function summary({ trials, tickets, ...rest }: Run): ExperimentRun {
  return rest;
}

function editable(run: Run, pairId: string) {
  if (run.status !== 'ready') throw new HttpError(409, '当前实验不可修改盲评。');
  const ticket = run.tickets.find(item => item.id === pairId);
  if (!ticket) throw new HttpError(404, '找不到这对报告。');
  return ticket;
}

function validateItems(ticket: Ticket, value: ExperimentDraft | ExperimentVote, problemCount?: (trialId: string) => number) {
  if (!value.ratings && !value.alignment) return;
  if (!problemCount) throw new HttpError(400, '无法核对终稿中的评分项。');
  const left = problemCount(ticket.leftId);
  const right = problemCount(ticket.rightId);
  if (value.ratings && (value.ratings.left.problems.length !== left || value.ratings.right.problems.length !== right)) {
    throw new HttpError(400, '评分项数量与终稿不符，请刷新后重试。');
  }
  const alignment = value.alignment;
  if (alignment && [...alignment.matches, ...alignment.different].some(m => m.left >= left || m.right >= right)) {
    throw new HttpError(400, '配对序号超出终稿的点评范围。');
  }
}

export class ExperimentStore {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`CREATE TABLE IF NOT EXISTS datasets(id TEXT PRIMARY KEY, name TEXT UNIQUE NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS experiments(id TEXT PRIMARY KEY, status TEXT NOT NULL, summary TEXT NOT NULL,
        trials TEXT NOT NULL, tickets TEXT NOT NULL, inputs TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS experiment_reviews(
        run_id TEXT NOT NULL REFERENCES experiments(id), pair_id TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0,
        draft TEXT, status TEXT, suggestion TEXT, PRIMARY KEY(run_id, pair_id));
      CREATE INDEX IF NOT EXISTS experiment_suggestions ON experiment_reviews(status) WHERE status='pending'`);
  }

  sets(): ExperimentSet[] {
    return this.db.prepare('SELECT data FROM datasets ORDER BY rowid DESC').all().map(row => JSON.parse(String(row.data)));
  }

  addSet(set: ExperimentSet) {
    const result = this.db.prepare('INSERT OR IGNORE INTO datasets VALUES (?,?,?)').run(set.id, set.name, JSON.stringify(set));
    if (!result.changes) throw new HttpError(409, '测试集重名，请修改名称。');
  }

  create(run: Run, inputs: FrozenInputs) {
    this.db.prepare('INSERT INTO experiments VALUES (?,?,?,?,?,?)').run(run.id, run.status, JSON.stringify(summary(run)),
      JSON.stringify(run.trials), '[]', JSON.stringify(inputs));
  }

  save(run: Run) {
    this.db.prepare('UPDATE experiments SET status=?, summary=?, trials=?, tickets=? WHERE id=?')
      .run(run.status, JSON.stringify(summary(run)), JSON.stringify(run.trials), JSON.stringify(run.tickets), run.id);
  }

  pending() {
    return this.db.prepare("SELECT id FROM experiments WHERE status IN ('queued','running') ORDER BY rowid LIMIT 1").get()?.id as string | undefined;
  }

  inputs(id: string): FrozenInputs {
    return JSON.parse(String(this.db.prepare('SELECT inputs FROM experiments WHERE id=?').get(id)?.inputs));
  }

  list(): ExperimentRun[] {
    return this.db.prepare("SELECT summary FROM experiments WHERE status <> 'damaged' AND json_valid(summary) ORDER BY rowid DESC")
      .all().map(row => JSON.parse(String(row.summary))).filter(run => run?.id && run.config && Array.isArray(run.set?.videos));
  }

  read(id: string): Run {
    const row = this.db.prepare('SELECT summary, trials, tickets FROM experiments WHERE id=?').get(id);
    if (!row) throw new HttpError(404, '找不到实验。');
    try {
      const data = JSON.parse(String(row.summary));
      const trials = JSON.parse(String(row.trials));
      const tickets = JSON.parse(String(row.tickets));
      if (data?.id !== id || !data.config || !Array.isArray(data.set?.videos)
        || !Array.isArray(trials) || !Array.isArray(tickets)) throw new SyntaxError();
      return { ...data, trials, tickets };
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      this.db.prepare("UPDATE experiments SET status='damaged' WHERE id=?").run(id);
      console.error('实验记录损坏，保留原记录并跳过。', id);
      throw new HttpError(409, '实验记录损坏，其他实验可继续运行。');
    }
  }

  complete(run: Run) {
    transaction(this.db, () => {
      this.save(run);
      const insert = this.db.prepare("INSERT INTO experiment_reviews(run_id, pair_id, status) VALUES (?, ?, 'pending')");
      for (const ticket of run.tickets) insert.run(run.id, ticket.id);
    });
  }

  requestSuggestion(id: string, pairId: string): MatchSuggestion {
    editable(this.read(id), pairId);
    this.db.prepare(`INSERT INTO experiment_reviews(run_id, pair_id, status) VALUES (?, ?, 'pending')
      ON CONFLICT(run_id, pair_id) DO UPDATE SET status='pending' WHERE status IS NULL OR status='failed'`).run(id, pairId);
    return this.reviewState(id, pairId).suggestion!;
  }

  nextSuggestion() {
    const row = this.db.prepare(`SELECT run_id, pair_id FROM experiment_reviews WHERE status='pending' ORDER BY rowid LIMIT 1`).get();
    if (row) return { id: String(row.run_id), pairId: String(row.pair_id) };
  }

  finishSuggestion(id: string, pairId: string, matches?: IssueMatch[]) {
    this.db.prepare("UPDATE experiment_reviews SET status=?, suggestion=? WHERE run_id=? AND pair_id=? AND status='pending'")
      .run(matches ? 'complete' : 'failed', matches ? JSON.stringify(matches) : null, id, pairId);
  }

  drafts(id: string) {
    return new Set(this.db.prepare('SELECT pair_id FROM experiment_reviews WHERE run_id=? AND draft IS NOT NULL')
      .all(id).map(row => String(row.pair_id)));
  }

  reviewState(id: string, pairId: string) {
    const row = this.db.prepare('SELECT revision, draft, status, suggestion FROM experiment_reviews WHERE run_id=? AND pair_id=?').get(id, pairId);
    const draft: ExperimentDraft | undefined = row?.draft ? JSON.parse(String(row.draft)) : undefined;
    const suggestion: MatchSuggestion | undefined = row?.status ? {
      status: row.status as MatchSuggestion['status'], matches: row.suggestion ? JSON.parse(String(row.suggestion)) : [],
    } : undefined;
    return { revision: Number(row?.revision ?? 0), draft, suggestion };
  }

  private writeDraft(id: string, pairId: string, revision: number, draft: ExperimentDraft | null) {
    this.db.prepare('INSERT OR IGNORE INTO experiment_reviews(run_id, pair_id) VALUES (?, ?)').run(id, pairId);
    const result = this.db.prepare('UPDATE experiment_reviews SET revision=revision+1, draft=? WHERE run_id=? AND pair_id=? AND revision=?')
      .run(draft ? JSON.stringify(draft) : null, id, pairId, revision);
    if (!result.changes) throw new HttpError(409, '盲评进度已在其他页面更新。请刷新后重试。');
    return { revision: revision + 1 };
  }

  draft(id: string, pairId: string, revision: number, draft: ExperimentDraft | null, problemCount: (trialId: string) => number) {
    return transaction(this.db, () => {
      const ticket = editable(this.read(id), pairId);
      if (draft) validateItems(ticket, draft, problemCount);
      return this.writeDraft(id, pairId, revision, draft);
    });
  }

  review(id: string, vote?: ExperimentVote, problemCount?: (trialId: string) => number, revision?: number) {
    transaction(this.db, () => {
      const run = this.read(id);
      if (run.status !== 'ready') throw new HttpError(409, '当前实验不可投票或定稿。');
      if (vote) {
        const ticket = editable(run, vote.pairId);
        const current = this.reviewState(id, ticket.id);
        if (revision === undefined && (vote.alignment || ticket.vote?.alignment || current.draft)
          || revision !== undefined && !vote.alignment) throw new HttpError(409, '请刷新后确认配对并提交。');
        if (!vote.ratings && ticket.vote?.ratings) throw new HttpError(409, '这张票已有逐项评分，请刷新后再修改。');
        validateItems(ticket, vote, problemCount);
        this.writeDraft(id, ticket.id, revision ?? current.revision, null);
        ticket.vote = vote;
        run.voted = run.tickets.filter(item => item.vote).length;
      } else {
        if (this.drafts(id).size) throw new HttpError(409, '请先提交或放弃未提交的盲评草稿。');
        if (!run.tickets.length || run.tickets.some(item => !item.vote)) throw new HttpError(409, '请先评完所有配对。');
        this.db.prepare("UPDATE experiment_reviews SET status=NULL WHERE run_id=? AND status='pending'").run(id);
        run.status = 'sealed';
      }
      this.save(run);
    });
  }
}
