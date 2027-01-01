import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ANALYSIS_JOB_ID, DEFAULT_ANALYSIS_TIER, isProblemVersion } from '../dist/contracts.js';
import { recordingDigest } from '../dist/server/archive.js';
import { summarizeUsage, usageLogs } from '../dist/server/research-stats.js';

const [file, mode, ...jobs] = process.argv.slice(2);
if (!file || !['mock', 'human'].includes(mode) || !jobs.length || jobs.length % 2) {
  throw new Error('请提供历史库路径、mock 或 human，以及成对的常规任务和方案任务编号。');
}

const db = new DatabaseSync(file, { readOnly: true });
const load = db.prepare(`SELECT h.id, h.status, h.started_at, h.finished_at, h.parameters, i.settings, i.progress, r.report
  FROM analysis_history h JOIN analysis_inputs i ON i.job_id = h.id LEFT JOIN analysis_results r ON r.job_id = h.id
  WHERE h.id = ?`);
const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(t => t.name));
const usage = tables.has('analysis_usage') ? db.prepare('SELECT processing_at, end_unknown, snapshot FROM analysis_usage WHERE job_id = ?') : null;
const resumed = tables.has('analysis_resumptions') ? db.prepare('SELECT parent_id FROM analysis_resumptions WHERE job_id = ?') : null;
const sessions = db.prepare(`SELECT stage, started_at AS startedAt, finished_at AS finishedAt, video_review, workspace
  FROM omp_sessions WHERE job_id = ? ORDER BY rowid`);
const materials = db.prepare('SELECT data FROM analysis_materials WHERE job_id = ? ORDER BY rowid');
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const uuid = new RegExp('^' + ANALYSIS_JOB_ID + '$');

function elapsed(start, end) {
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && end >= start ? end - start : null;
}

function span(entries) {
  if (!entries.length || entries.some(item => elapsed(item.startedAt, item.finishedAt) === null)) return null;
  return Math.max(...entries.map(item => item.finishedAt)) - Math.min(...entries.map(item => item.startedAt));
}

async function measurements(row, stages, calls, published, targetMinutes = null) {
  const record = usage?.get(row.id);
  const end = record?.end_unknown ? null : row.finished_at;
  const queueMs = elapsed(row.started_at, record?.processing_at);
  const runMs = queueMs === null ? null : elapsed(record.processing_at, end);
  const attempts = stages.filter(s => !s.reusedFrom && s.startedAt != null);
  const researchMs = span(attempts);
  const commentaryMs = span(calls.filter(s => s.stage === 'synthesizing'));
  const units = record?.snapshot ? JSON.parse(record.snapshot) : null;
  const logs = [];
  for (const stage of attempts) {
    const sessionId = stage.sessionId ?? stage.materialId;
    if (!uuid.test(sessionId)) continue;
    const archived = units?.find(unit => unit.role === 'research' && unit.sessionId === sessionId);
    logs.push(...(archived?.logs ?? await usageLogs(join(dirname(file), 'omp-sessions', row.id, 'research', sessionId),
      { finishedAt: stage.finishedAt ?? row.finished_at })));
  }
  const stats = summarizeUsage(logs);
  const hasStats = stats.availability !== 'missing';
  const recovered = stages.some(s => s.reusedFrom) || resumed?.get(row.id);
  const measurable = !recovered && runMs !== null && researchMs !== null && commentaryMs !== null && hasStats
    && attempts.length === stages.length && researchMs + commentaryMs <= runMs;
  const within = minutes => row.status !== 'complete' || !published ? false : measurable ? runMs <= minutes * 60_000 : null;
  return {
    submittedToEndMs: elapsed(row.started_at, end), queueMs, runMs, researchMs, commentaryMs,
    targetMinutes, withinTarget: targetMinutes === null ? null : within(targetMinutes), withinTenMinutes: within(10),
    researchUsage: stats.availability, researchFrames: hasStats ? stats.frames : null,
    researchDistinctFrames: hasStats ? stats.distinctFrames : null,
    stageAttempts: attempts.length,
  };
}

async function extract(id) {
  const row = load.get(id);
  if (!row || !row.finished_at || !uuid.test(id)) throw new Error('任务缺少快照或尚未结束。');
  const settings = JSON.parse(row.settings);
  if (settings.commentaryAB) throw new Error('请分别评估作者模式，主对照使用未开启 A/B 的任务。');
  const review = JSON.parse(row.report)?.commentary;
  const field = isProblemVersion(review?.version) ? 'problems' : 'recommendations';
  const items = review?.status === 'complete' ? review[field] : undefined;
  if (review?.status === 'complete' && !Array.isArray(items)) throw new Error('评论正文与版本不符。');
  const stages = JSON.parse(row.progress)?.stages ?? [];
  const calls = sessions.all(id);
  const rounds = calls.flatMap(call => JSON.parse(call.video_review)?.rounds ?? []);
  const outputs = materials.all(id).map(item => JSON.parse(item.data));
  const pages = values => values.flatMap(v => v?.reads ?? []).filter(read => read.success).length;
  const videoId = JSON.parse(row.parameters).videoId;
  const digest = await recordingDigest(join(dirname(file), 'omp-sessions', id, 'upload.mp4'));
  if (settings.research && digest !== settings.research.sourceSha256) throw new Error('分析原片与快照不符。');
  const style = settings.research?.commentary?.style;
  const settingsKey = hash([settings.defaultModel, settings.observationModel, settings.commentaryModel ?? settings.defaultModel,
    settings.factModel ?? settings.observationModel, settings.grammarModel,
    settings.prompts.templates.commentary, settings.prompts.requests.commentary, settings.reviewVersion,
    ...(style === undefined ? [] : [style])]);
  return {
    id, videoId, digest, settingsKey, snapshotSha256: hash(settings), plan: JSON.parse(row.parameters).plan ?? null,
    status: row.status, reportSha256: hash(review ?? null), publishedCount: items?.length ?? null,
    ...await measurements(row, stages, calls, Boolean(items), settings.research?.targetMinutes),
    stageElapsedMs: stages.map(stage => ({ id: stage.id, status: stage.status,
      ms: stage.reusedFrom ? null : elapsed(stage.startedAt, stage.finishedAt) })),
    archivedStagePageReads: pages(outputs.map(item => item.workspace)),
    authorPageReads: pages(calls.map(item => JSON.parse(item.workspace))),
    recordedSessions: calls.length, reviewDrafts: rounds.length, childReviews: rounds.filter(r => r.child).length,
    reviewRoles: rounds.map(round => round.role ?? 'review'), distinctFramesPerReview: rounds.map(round => round.frames.length),
    tokenUsage: null, billedCost: null,
    quality: mode === 'human' && items
      ? { overview: review.overview, facts: [], [field]: items.map((item, index) =>
        ({ index, item, unsupported: null, useful: null, evidence: [] })) } : null,
  };
}

const pairs = [];
try {
  for (let i = 0; i < jobs.length; i += 2) {
    const standard = await extract(jobs[i]);
    const candidate = await extract(jobs[i + 1]);
    if ((standard.plan && standard.plan.planId !== DEFAULT_ANALYSIS_TIER.planId) || !candidate.plan || standard.id === candidate.id
      || standard.digest !== candidate.digest || standard.videoId !== candidate.videoId
      || standard.settingsKey !== candidate.settingsKey) throw new Error('对照组、原片或评论设置不一致。');
    pairs.push({ standard, candidate });
  }
  console.log(JSON.stringify({ mode, pairs }, null, 2));
} finally {
  db.close();
}
