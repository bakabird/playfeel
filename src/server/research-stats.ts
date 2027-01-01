import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, type FileHandle } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { ResearchStats } from '../contracts.js';
import { parseRecord, record } from '../tuning/record.js';

type Position = ResearchStats['hotspots'][number];

type Review = { child?: string; call: string };
type Rollup = Review & { usage?: unknown; finishedAt?: number; durationMs?: number };
type StatsOptions = { finishedAt?: number; rounds?: Review[]; reminders?: { message: string }[] };

export interface UsageLog {
  id: string;
  round?: number;
  startedAt?: number;
  finishedAt?: number;
  stats: ResearchStats;
  positions: Position[];
}

function newLog(ino: number, cutoff?: number) {
  return {
    ino, cutoff, size: 0, mtimeMs: 0, tail: '', offset: 0, session: '', entries: new Set<string>(),
    malformed: false, pending: false, startedAt: undefined as number | undefined, finishedAt: undefined as number | undefined,
    tokens: 0, cost: 0, unpriced: 0, missingUsage: 0, compactions: 0, positions: new Map<number, Position>(),
    steering: new Map<string, number>(), reviews: new Map<string, Rollup>(),
  };
}

type Log = ReturnType<typeof newLog>;
const cache = new Map<string, Log>();
const reading = new Map<string, Promise<Log | undefined>>();

function integer(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function addUsage(log: Log, raw: unknown) {
  const usage = record(raw);
  const tokens = integer(usage?.totalTokens) ? usage.totalTokens : 0;
  if (!tokens) log.missingUsage++;
  log.tokens += tokens;
  const cost = record(usage?.cost)?.total;
  if (typeof cost === 'number' && Number.isFinite(cost) && cost > 0) log.cost += cost;
  else if (tokens) log.unpriced++;
}

function include(log: Log, entry: Record<string, unknown>) {
  const timestamp = typeof entry.timestamp === 'string' ? Date.parse(entry.timestamp) : NaN;
  const at = Number.isFinite(timestamp) ? timestamp : undefined;
  if (log.cutoff !== undefined && at !== undefined && at > log.cutoff) return;
  if (!entry.type) log.malformed = true;
  if (entry.type === 'session' && typeof entry.id === 'string') log.session = entry.id;
  if (typeof entry.id === 'string') {
    if (log.entries.has(entry.id)) return;
    log.entries.add(entry.id);
  }
  if (entry.type === 'compaction') log.compactions++;
  const message = entry.type === 'message' ? record(entry.message) : undefined;
  log.startedAt ??= at;
  if (at !== undefined && (message || entry.type === 'model_usage')) log.finishedAt = at;
  if (message?.role === 'user' && message.steering === true && Array.isArray(message.content) && at !== undefined) {
    for (const part of message.content) {
      if (part?.type === 'text' && typeof part.text === 'string' && part.text.length <= 512) {
        log.steering.set(part.text, at);
      }
    }
  }
  if (entry.type === 'model_usage' || message?.role === 'assistant') {
    addUsage(log, entry.type === 'model_usage' ? entry.usage : message?.usage);
  }
  if (!message || message.role !== 'toolResult') return;
  const details = record(message.details);
  if (message.toolName === 'task' && Array.isArray(details?.results)) {
    for (const result of details.results) {
      if (typeof result?.id !== 'string') continue;
      const call = typeof message.toolCallId === 'string' ? message.toolCallId : '';
      log.reviews.set(result.id, { call, child: result.id, usage: result.usage, finishedAt: at,
        durationMs: integer(result.durationMs) ? result.durationMs : undefined });
    }
  }
  if (message.toolName !== 'read' || message.isError || !details?.totolookFrames) return;
  const batch = record(details.totolookFrames);
  if (batch?.version !== 1 || !Array.isArray(batch.frames) || !Array.isArray(message.content)) {
    log.malformed = true;
    return;
  }
  const frames = batch.frames.filter(item => item?.status === 'complete');
  if (frames.length !== message.content.filter(item => item?.type === 'image').length) {
    log.malformed = true;
    return;
  }
  for (const { frame, timeUs } of frames) {
    if (!integer(frame) || !integer(timeUs)) {
      log.malformed = true;
      continue;
    }
    const previous = log.positions.get(frame);
    if (previous) previous.count++;
    else log.positions.set(frame, { frame, timeMs: timeUs / 1000, count: 1 });
  }
}

async function tailHash(handle: FileHandle, end: number) {
  const length = Math.min(end, 256);
  const { buffer, bytesRead } = await handle.read(Buffer.alloc(length), 0, length, end - length);
  return createHash('sha256').update(buffer.subarray(0, bytesRead)).digest('hex');
}

async function readLog(path: string, cutoff?: number) {
  const info = await lstat(path);
  if (!info.isFile()) throw new Error('会话日志不是普通文件。');
  const { ino, size, mtimeMs } = info;
  const cached = cache.get(path);
  const prior = cached?.cutoff === cutoff ? cached : undefined;
  if (prior?.ino === ino && prior.size === size && prior.mtimeMs === mtimeMs) return prior;
  let log = newLog(ino, cutoff);
  const parts: Buffer[] = [];
  if (size) {
    await using handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const opened = await handle.stat();
    if (!opened.isFile() || opened.ino !== ino || opened.dev !== info.dev) throw new Error('会话日志在读取前发生变化。');
    if (prior?.ino === ino && prior.size < size && prior.tail === await tailHash(handle, prior.size)) log = prior;
    log.pending = false;
    log.tail = await tailHash(handle, size);
    const stream = handle.createReadStream({ start: log.offset, end: size - 1, autoClose: false });
    for await (const chunk of stream) {
      let start = 0;
      for (let end = chunk.indexOf(10); end !== -1; end = chunk.indexOf(10, start)) {
        parts.push(chunk.subarray(start, end));
        const line = Buffer.concat(parts);
        parts.length = 0;
        const text = line.toString();
        const entry = parseRecord(text);
        if (entry) include(log, entry);
        else if (text.trim()) log.malformed = true;
        log.offset += line.length + 1;
        start = end + 1;
      }
      if (start < chunk.length) parts.push(chunk.subarray(start));
    }
    const last = parts.length && parseRecord(Buffer.concat(parts).toString());
    if (last) {
      include(log, last);
      log.offset = size;
    } else if (parts.length) log.pending = true;
  }
  log.size = size;
  log.mtimeMs = mtimeMs;
  cache.delete(path);
  cache.set(path, log);
  if (cache.size > 64) cache.delete(cache.keys().next().value!);
  return log;
}

function load(path: string, cutoff?: number) {
  const key = path + ':' + cutoff;
  const current = reading.get(key);
  if (current) return current;
  const pending = readLog(path, cutoff).catch(() => {
    cache.delete(path);
    return undefined;
  }).finally(() => reading.delete(key));
  reading.set(key, pending);
  return pending;
}

function emptyStats(): ResearchStats {
  return {
    availability: 'missing', tokens: 0, costUSD: null, unpriced: 0, missingUsage: 0,
    frames: 0, distinctFrames: 0, repeats: 0, hotspots: [], compactions: 0,
  };
}

function frameSummary(stats: ResearchStats, positions: Position[]) {
  stats.frames = positions.reduce((total, item) => total + item.count, 0);
  stats.distinctFrames = positions.length;
  stats.repeats = stats.frames - positions.length;
  stats.hotspots = positions.filter(item => item.count > 1)
    .sort((a, b) => b.count - a.count || a.frame - b.frame).slice(0, 5);
}

function snapshot(key: string, log?: Log, reminders?: StatsOptions['reminders']): UsageLog {
  const id = log?.session || 'unknown-' + createHash('sha256').update(key).digest('hex');
  const stats = emptyStats();
  if (reminders) stats.reminderLog = reminders.map(notice => log?.steering.get(notice.message) ?? null);
  if (!log) return { id, stats, positions: [] };
  const positions = Array.from(log.positions.values(), item => ({ ...item }));
  stats.tokens = log.tokens;
  stats.costUSD = log.cost || null;
  stats.unpriced = log.unpriced;
  stats.missingUsage = log.missingUsage;
  stats.compactions = log.compactions;
  if (log.tokens || log.cost || log.compactions || positions.length) {
    const incomplete = !log.session || !log.tokens || log.malformed || log.pending || log.missingUsage || log.unpriced;
    stats.availability = incomplete ? 'partial' : 'complete';
  }
  frameSummary(stats, positions);
  return { id, stats, positions, startedAt: log.startedAt, finishedAt: log.finishedAt };
}

function distinctSessions(logs: UsageLog[]) {
  const distinct = new Map<string, UsageLog>();
  for (const log of logs) {
    const prior = distinct.get(log.id);
    if (!prior || log.stats.tokens > prior.stats.tokens ||
      log.stats.tokens === prior.stats.tokens && log.stats.frames > prior.stats.frames) distinct.set(log.id, log);
  }
  return [...distinct.values()];
}

export function summarizeUsage(logs: UsageLog[]): ResearchStats {
  const stats = emptyStats();
  const sessions = distinctSessions(logs);
  if (sessions.some(log => log.stats.availability !== 'missing')) {
    stats.availability = sessions.every(log => log.stats.availability === 'complete') ? 'complete' : 'partial';
  }
  const positions = new Map<number, Position>();
  for (const { stats: current, positions: values } of sessions) {
    stats.tokens += current.tokens;
    if (current.costUSD !== null) stats.costUSD = (stats.costUSD ?? 0) + current.costUSD;
    stats.unpriced += current.unpriced;
    stats.missingUsage += current.missingUsage;
    stats.compactions += current.compactions;
    if (current.reminderLog) {
      stats.reminderLog ??= [];
      for (const [i, at] of current.reminderLog.entries()) stats.reminderLog[i] ??= at;
    }
    for (const item of values) {
      const existing = positions.get(item.frame);
      if (existing) existing.count += item.count;
      else positions.set(item.frame, { ...item });
    }
  }
  frameSummary(stats, [...positions.values()]);
  return stats;
}

async function filesAt(directory: string) {
  if (!(await lstat(directory).catch(() => undefined))?.isDirectory()) return [];
  return readdir(directory, { withFileTypes: true }).catch(() => []);
}

function childUsage(key: string, child: Log | undefined, parent?: Rollup): UsageLog {
  let row = snapshot(key, child);
  if (row.stats.availability === 'missing' && parent?.usage) {
    const fallback = newLog(0);
    fallback.session = row.id;
    fallback.malformed = true;
    addUsage(fallback, parent.usage);
    row = snapshot(key, fallback);
  }
  if (parent?.finishedAt !== undefined && parent.durationMs !== undefined) {
    row.startedAt = parent.finishedAt - parent.durationMs;
    row.finishedAt = parent.finishedAt;
  }
  return row;
}

export async function usageLogs(directory: string, options: StatsOptions = {}): Promise<UsageLog[]> {
  const { finishedAt, rounds, reminders } = options;
  const files = await filesAt(directory);
  const authors: UsageLog[] = [];
  const parents = new Map<string, Rollup>();
  const children = new Map<string, Log | undefined>();
  const folders = new Set<string>();
  for (const file of files) {
    if (!file.isFile() || !file.name.endsWith('.jsonl')) continue;
    const path = join(directory, file.name);
    const log = await load(path, finishedAt);
    authors.push(snapshot(path, log, reminders));
    if (!rounds) continue;
    folders.add(basename(file.name, '.jsonl'));
    if (log) for (const [name, report] of log.reviews) parents.set(name, report);
  }
  if (!authors.length) authors.push(snapshot(directory, undefined, reminders));
  if (!rounds) return distinctSessions(authors);
  for (const folder of files) {
    if (!folder.isDirectory() || !folders.has(folder.name) && !folder.name.endsWith('_' + basename(directory))) continue;
    const path = join(directory, folder.name);
    for (const file of await filesAt(path)) {
      if (!file.isFile() || !file.name.endsWith('.jsonl')) continue;
      const key = basename(file.name, '.jsonl');
      children.set(key, await load(join(path, file.name), finishedAt));
    }
  }
  const names = new Set([...parents.keys(), ...children.keys()]);
  const ordered = rounds.map(round => round.child ?? [...parents].find(([, parent]) => parent.call === round.call)?.[0]);
  for (const name of ordered) if (name) names.delete(name);
  const remaining = [...names].sort((a, b) => (children.get(a)?.startedAt ?? Infinity) - (children.get(b)?.startedAt ?? Infinity));
  for (const [i, name] of ordered.entries()) if (!name) ordered[i] = remaining.shift();
  const reviews = [...ordered, ...remaining].map((name, i) => {
    const row = childUsage(join(directory, 'review-' + i), name ? children.get(name) : undefined, name ? parents.get(name) : undefined);
    return { ...row, round: i + 1 };
  });
  return distinctSessions([...authors, ...reviews]);
}

export async function researchStats(directory: string, reminders?: StatsOptions['reminders'], finishedAt?: number) {
  return summarizeUsage(await usageLogs(directory, { reminders, finishedAt }));
}
