import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { ANALYSIS_JOB_ID } from '../contracts.js';
import type { AnalysisPlanProgress, AnalysisUsage, AnalysisUsageAttempt, AnalysisUsageUnit, VideoReviewRound } from '../contracts.js';
import { parseRecord } from '../tuning/record.js';
import { summarizeUsage, usageLogs } from './research-stats.js';
import type { UsageLog } from './research-stats.js';

type Unit = Omit<AnalysisUsageUnit, 'stats'> & { logs: UsageLog[] };
type Attempt = Omit<AnalysisUsageAttempt, 'stats' | 'units'> & { parent?: string; units: Unit[] };
const validId = new RegExp('^' + ANALYSIS_JOB_ID + '$');

function duration(start?: number, end?: number) {
  if (start !== undefined && end !== undefined && start <= end) return end - start;
}

function total(logs: UsageLog[]) {
  const stats = summarizeUsage(logs);
  delete stats.reminderLog;
  return stats;
}

export class AnalysisUsageStore {
  private readonly settling = new Map<string, Promise<Unit[]>>();

  constructor(private readonly db: DatabaseSync, private readonly sessionRoot: string) {
    db.exec(`CREATE TABLE IF NOT EXISTS analysis_usage (
      job_id TEXT PRIMARY KEY REFERENCES analysis_history(id) ON DELETE CASCADE,
      processing_at INTEGER, snapshot TEXT, end_unknown INTEGER NOT NULL DEFAULT 0
    )`);
  }

  markInterrupted(id: string) {
    this.db.prepare(`INSERT INTO analysis_usage(job_id, end_unknown) VALUES (?, 1)
      ON CONFLICT(job_id) DO UPDATE SET end_unknown = 1`).run(id);
  }

  start(id: string) {
    this.db.prepare('INSERT INTO analysis_usage (job_id, processing_at) VALUES (?, ?)').run(id, Date.now());
  }

  private async collect(id: string, finishedAt?: number) {
    const root = join(this.sessionRoot, id);
    const units: Unit[] = [];
    const input = this.db.prepare('SELECT progress FROM analysis_inputs WHERE job_id = ?').get(id);
    const plan = parseRecord(input?.progress) as AnalysisPlanProgress | undefined;
    for (const stage of Array.isArray(plan?.stages) ? plan.stages : []) {
      const sessionId = stage?.sessionId ?? stage?.materialId;
      if (!sessionId || stage.reusedFrom || !validId.test(sessionId)) continue;
      const logs = await usageLogs(join(root, 'research', sessionId), {
        reminders: stage.reminders, finishedAt: stage.finishedAt ?? finishedAt,
      });
      units.push({ sessionId, role: 'research', label: stage.label, logs, durationMs: duration(stage.startedAt, stage.finishedAt) });
    }
    const sessions = this.db.prepare(`SELECT id, stage, label, started_at, finished_at, video_review
      FROM omp_sessions WHERE job_id = ? ORDER BY rowid`).all(id);
    for (const row of sessions) {
      const sessionId = String(row.id);
      if (!validId.test(sessionId)) continue;
      const author = row.stage === 'synthesizing';
      const label = String(row.label);
      const end = typeof row.finished_at === 'number' ? row.finished_at : undefined;
      const rounds = parseRecord(row.video_review)?.rounds;
      const logs = await usageLogs(join(root, 'sessions', sessionId), {
        finishedAt: end ?? finishedAt,
        rounds: author ? Array.isArray(rounds) ? rounds as VideoReviewRound[] : [] : undefined,
      });
      units.push({ sessionId, role: author ? 'author' : 'observation', label, durationMs: duration(Number(row.started_at), end),
        logs: logs.filter(item => !item.round) });
      for (const log of logs) {
        if (log.round) units.push({ sessionId, role: 'review', reviewRole: Array.isArray(rounds) ? rounds[log.round - 1]?.role : undefined, label, round: log.round, logs: [log],
          durationMs: duration(log.startedAt, log.finishedAt) });
      }
    }
    return units;
  }

  private async settled(id: string, finishedAt: number) {
    const pending = this.settling.get(id);
    if (pending) return pending;
    const task = this.collect(id, finishedAt).then(units => {
      try {
        this.db.prepare(`INSERT INTO analysis_usage (job_id, snapshot) VALUES (?, ?)
          ON CONFLICT(job_id) DO UPDATE SET snapshot = excluded.snapshot WHERE snapshot IS NULL`).run(id, JSON.stringify(units));
      } catch {
        console.error('用量统计未能保存，将在下次查询时重试。', id);
      }
      return units;
    }).finally(() => this.settling.delete(id));
    this.settling.set(id, task);
    return task;
  }

  async capture(id: string) {
    await this.attempt(id);
  }

  private async attempt(id: string): Promise<Attempt | undefined> {
    const row = this.db.prepare(`SELECT h.status, h.started_at, h.finished_at, a.processing_at, a.snapshot, a.end_unknown, r.parent_id
      FROM analysis_history h LEFT JOIN analysis_usage a ON a.job_id = h.id
      LEFT JOIN analysis_resumptions r ON r.job_id = h.id WHERE h.id = ?`).get(id);
    if (!row || !validId.test(id)) return;
    const submittedAt = Number(row.started_at);
    const start = typeof row.processing_at === 'number' ? row.processing_at : undefined;
    const finished = typeof row.finished_at === 'number' ? row.finished_at : undefined;
    const units: Unit[] = typeof row.snapshot === 'string' ? JSON.parse(row.snapshot)
      : finished === undefined ? await this.collect(id) : await this.settled(id, finished);
    const end = row.end_unknown ? undefined : finished;
    return {
      id, submittedAt, units, status: row.status as Attempt['status'], parent: row.parent_id as string | undefined,
      elapsedMs: duration(submittedAt, end), queueMs: duration(submittedAt, start), runMs: duration(start, end),
    };
  }

  async stage(id: string, sessionId: string) {
    const row = this.db.prepare('SELECT snapshot FROM analysis_usage WHERE job_id = ?').get(id);
    if (typeof row?.snapshot === 'string') {
      const units: Unit[] = JSON.parse(row.snapshot);
      const entry = units.find(item => item.role === 'research' && item.sessionId === sessionId);
      if (entry) return summarizeUsage(entry.logs);
    }
  }

  async summary(id: string): Promise<AnalysisUsage | undefined> {
    const attempts: AnalysisUsageAttempt[] = [];
    const logs: UsageLog[] = [];
    const visited = new Set<string>();
    let current: string | undefined = id;
    while (current) {
      if (visited.has(current)) throw new Error('恢复记录中存在循环。');
      visited.add(current);
      const entry: Attempt | undefined = await this.attempt(current);
      if (!entry) return;
      const { units, parent, ...info } = entry;
      const batch = units.flatMap(unit => unit.logs);
      logs.push(...batch);
      attempts.unshift({ ...info, stats: total(batch), units: units.map(({ logs, ...unit }) => ({ ...unit, stats: total(logs) })) });
      current = parent;
    }
    const totalRunMs = attempts.every(item => item.runMs !== undefined)
      ? attempts.reduce((sum, item) => sum + item.runMs!, 0) : undefined;
    const totalElapsedMs = attempts.every(item => item.elapsedMs !== undefined)
      ? attempts.reduce((sum, item) => sum + item.elapsedMs!, 0) : undefined;
    return { attempts, cumulative: total(logs), totalRunMs, totalElapsedMs };
  }
}
