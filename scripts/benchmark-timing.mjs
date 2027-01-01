import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { homeAnalysisTier, legacyHomeAnalysisTier } from '../dist/contracts.js';

const defaultDatabase = '.cache/ludens-trial/quick/history.sqlite';

function parseJson(value) {
  if (typeof value !== 'string') return;
  try {
    return JSON.parse(value);
  } catch {
    return;
  }
}

export function targetMinutes(settings) {
  const research = settings?.research;
  if (!research) return;
  if (research.targetMinutes === null || research.targetMinutes === 10 || research.targetMinutes === 30 || research.targetMinutes === 60) {
    return research.targetMinutes;
  }
  const planId = research.snapshot?.planId;
  if (typeof planId !== 'string') return;
  return (homeAnalysisTier(planId) ?? legacyHomeAnalysisTier(planId))?.targetMinutes;
}

function countLines(value) {
  if (typeof value !== 'string') return 0;
  return value.split(/\r?\n/).filter(line => line.trim()).length;
}

export function reportSignals(report) {
  const commentary = report?.commentary;
  if (!commentary || typeof commentary !== 'object') return {};
  const problems = Array.isArray(commentary.problems) ? commentary.problems : [];
  return {
    overviewItems: countLines(commentary.overview),
    problemCount: problems.length,
    problemEvidenceFrames: problems.reduce((sum, problem) => sum + (Array.isArray(problem?.videoFrames) ? problem.videoFrames.length : 0), 0),
    omittedCount: Array.isArray(commentary.omitted) ? commentary.omitted.length : 0,
    readVideo: commentary.readVideo === true,
  };
}

function roleDuration(units, role) {
  return units.filter(unit => unit?.role === role && Number.isFinite(unit.durationMs))
    .reduce((sum, unit) => sum + unit.durationMs, 0);
}

export function benchmarkRow(row) {
  const settings = parseJson(row.settings) ?? {};
  const report = parseJson(row.report);
  const snapshot = parseJson(row.snapshot);
  const processingAt = Number.isFinite(row.processing_at) ? row.processing_at : row.started_at;
  const runMs = Number.isFinite(row.finished_at) && Number.isFinite(processingAt) && row.finished_at >= processingAt
    ? row.finished_at - processingAt : undefined;
  const target = targetMinutes(settings);
  const targetMs = target == null ? undefined : target * 60_000;
  const units = Array.isArray(snapshot) ? snapshot : [];
  return {
    id: String(row.id),
    fileName: String(row.file_name),
    status: String(row.status),
    startedAt: Number(row.started_at),
    finishedAt: Number.isFinite(row.finished_at) ? Number(row.finished_at) : undefined,
    targetMinutes: target,
    runMs,
    utilization: targetMs !== undefined && runMs !== undefined ? runMs / targetMs : undefined,
    researchMs: roleDuration(units, 'research'),
    authorMs: roleDuration(units, 'author'),
    reviewMs: roleDuration(units, 'review'),
    sessionCount: units.length,
    signals: reportSignals(report),
  };
}

export function readBenchmarkRows(db, { limit = 20 } = {}) {
  const safeLimit = Number.isSafeInteger(limit) && limit > 0 ? limit : 20;
  return db.prepare(`SELECT h.id, h.file_name, h.status, h.started_at, h.finished_at,
      a.processing_at, i.settings, r.report, a.snapshot
    FROM analysis_history h
    LEFT JOIN analysis_usage a ON a.job_id = h.id
    LEFT JOIN analysis_inputs i ON i.job_id = h.id
    LEFT JOIN analysis_results r ON r.job_id = h.id
    WHERE h.finished_at IS NOT NULL
    ORDER BY h.started_at DESC
    LIMIT ?`).all(safeLimit).map(benchmarkRow);
}

function labelTarget(minutes) {
  if (minutes === null) return 'Max';
  if (minutes === undefined) return '?';
  return minutes + 'm';
}

export function formatDuration(ms) {
  if (!Number.isFinite(ms)) return '?';
  const seconds = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(seconds / 60);
  return minutes + ':' + String(seconds % 60).padStart(2, '0');
}

export function summarizeRows(rows) {
  const groups = new Map();
  for (const row of rows) {
    const key = row.targetMinutes === undefined ? '?' : String(row.targetMinutes);
    const group = groups.get(key) ?? { targetMinutes: row.targetMinutes, count: 0, complete: 0, runMs: [], utilization: [], problemCount: 0, readVideo: 0 };
    group.count++;
    if (row.status === 'complete') group.complete++;
    if (row.runMs !== undefined) group.runMs.push(row.runMs);
    if (row.utilization !== undefined) group.utilization.push(row.utilization);
    if (row.signals.problemCount !== undefined) group.problemCount += row.signals.problemCount;
    if (row.signals.readVideo) group.readVideo++;
    groups.set(key, group);
  }
  return [...groups.values()].map(group => ({
    targetMinutes: group.targetMinutes,
    count: group.count,
    complete: group.complete,
    averageRunMs: group.runMs.length ? group.runMs.reduce((sum, value) => sum + value, 0) / group.runMs.length : undefined,
    averageUtilization: group.utilization.length ? group.utilization.reduce((sum, value) => sum + value, 0) / group.utilization.length : undefined,
    averageProblems: group.count ? group.problemCount / group.count : 0,
    readVideoRate: group.count ? group.readVideo / group.count : 0,
  }));
}

function table(rows) {
  const lines = ['target  status     run       budget    use     researchΣ authorΣ  reviewΣ problems  video  file'];
  for (const row of rows) {
    const target = labelTarget(row.targetMinutes).padEnd(6);
    const status = row.status.padEnd(10);
    const run = formatDuration(row.runMs).padStart(7);
    const budget = row.targetMinutes == null ? '  —' : formatDuration(row.targetMinutes * 60_000).padStart(7);
    const use = row.utilization === undefined ? '   —' : (Math.round(row.utilization * 100) + '%').padStart(5);
    const file = row.fileName.length > 28 ? row.fileName.slice(0, 25) + '...' : row.fileName;
    lines.push([target, status, run, budget, use, formatDuration(row.researchMs).padStart(8), formatDuration(row.authorMs).padStart(8), formatDuration(row.reviewMs).padStart(7), String(row.signals.problemCount ?? 0).padStart(8), row.signals.readVideo ? 'yes' : 'no ', file].join('  '));
  }
  lines.push('研究、作者和审查时长是会话累计值，并行会话可能重叠。');
  return lines.join('\n');
}

function usage() {
  return '用法：node scripts/benchmark-timing.mjs [数据库路径] [--limit 数量] [--json]';
}

export function run(argv = process.argv.slice(2), open = path => new DatabaseSync(path, { readOnly: true })) {
  let database = defaultDatabase;
  let limit = 20;
  let json = false;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--json') json = true;
    else if (arg === '--limit') limit = Number(argv[++index]);
    else if (arg === '--help' || arg === '-h') return usage();
    else if (!arg.startsWith('-')) database = arg;
    else throw new Error('未知参数：' + arg);
  }
  const db = open(database);
  try {
    const rows = readBenchmarkRows(db, { limit });
    return json ? JSON.stringify({ rows, summary: summarizeRows(rows) }, null, 2) : table(rows);
  } finally {
    db.close();
  }
}

if (process.argv[1] && pathToFileURL(fileURLToPath(import.meta.url)).href === pathToFileURL(process.argv[1]).href) {
  try {
    process.stdout.write(run() + '\n');
  } catch (error) {
    process.stderr.write((error instanceof Error ? error.message : String(error)) + '\n');
    process.exitCode = 1;
  }
}
