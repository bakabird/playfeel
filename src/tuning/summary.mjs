import { createReadStream } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline';
import { frameTargets, hasBatchSelectors, videoReadPath } from './frame-selectors.mjs';

function milliseconds(selector) {
  const clock = /^(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/.exec(selector);
  if (clock) return Math.round(((+clock[1] || 0) * 3600 + +clock[2] * 60 + +clock[3]) * 1000);
  const units = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?$/.exec(selector);
  if (selector && units) return Math.round(((+units[1] || 0) * 3600 + (+units[2] || 0) * 60 + (+units[3] || 0)) * 1000);
}

function matchingFrames(targets, result) {
  const frames = result.details?.version === 1 && result.details.frames;
  if (!Array.isArray(frames) || frames.length !== targets.length) return;
  const matches = frames.every((item, index) => {
    const target = targets[index];
    if (!item?.target || item.target.frame !== target.frame || item.target.timeUs !== target.timeUs) return false;
    return item.status === 'failed' || (item.status === 'complete' && Number.isSafeInteger(item.frame)
      && item.frame >= 0 && Number.isSafeInteger(item.timeUs));
  });
  if (matches && frames.filter(item => item.status === 'complete').length === result.images) return frames;
}

function frameStatistics(requests, results, incomplete) {
  let requested = 0;
  let succeeded = 0;
  let failed = 0;
  let withoutPosition = 0;
  let invalidCalls = 0;
  const requestedTargets = new Map();
  const positions = new Map();
  for (const { id, targets } of requests) {
    if (!targets) {
      invalidCalls++;
      continue;
    }
    requested += targets.length;
    for (const target of targets) {
      const key = 'frame' in target ? 'frame:' + target.frame : 'time:' + target.timeUs;
      const existing = requestedTargets.get(key);
      if (existing) existing.requests++;
      else requestedTargets.set(key, { ...('frame' in target ? target : { ms: target.timeUs / 1000 }), requests: 1 });
    }
    const result = results.get(id);
    if (!result) continue;
    const frames = matchingFrames(targets, result);
    if (frames) {
      for (const item of frames) {
        if (item.status === 'failed') {
          failed++;
          continue;
        }
        succeeded++;
        const existing = positions.get(item.frame);
        if (existing) existing.reads++;
        else positions.set(item.frame, { frame: item.frame, ms: item.timeUs / 1000, reads: 1 });
      }
    } else if (result.isError) failed += targets.length;
    else {
      const count = Math.min(targets.length, result.images);
      succeeded += count;
      withoutPosition += count;
    }
  }
  const unknown = requested - succeeded - failed;
  const knownPositions = !withoutPosition && !unknown && !incomplete;
  const timepoints = [...positions.values()].sort((a, b) => a.ms - b.ms || a.frame - b.frame);
  return { calls: requests.length, requested, succeeded, failed, unknown, invalidCalls, withoutPosition,
    distinctTimepoints: knownPositions ? timepoints.length : null,
    repeatReads: knownPositions ? succeeded - timepoints.length : null, requestedTargets: [...requestedTargets.values()], timepoints };
}

export async function generationTrace(directory) {
  let files;
  try {
    files = (await readdir(directory)).filter(name => name.endsWith('.jsonl'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
  if (files.length !== 1) return null;
  const counts = new Map();
  const requests = [];
  const results = new Map();
  let readCalls = 0;
  let overviewReads = 0;
  let last = null;
  let first = null;
  let incomplete = false;
  const lines = createInterface({ input: createReadStream(join(directory, files[0])), crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      incomplete = true;
      continue;
    }
    const time = Date.parse(entry.timestamp);
    if (Number.isFinite(time)) {
      first ??= time;
      last = time;
    }
    const message = entry.message;
    if (message?.role === 'toolResult' && typeof message.toolCallId === 'string'
      && (message.toolName === undefined || message.toolName === 'read')) {
      const images = Array.isArray(message.content) ? message.content.filter(item => item?.type === 'image').length : 0;
      results.set(message.toolCallId, { images, isError: message.isError === true, details: message.details?.totolookFrames });
      continue;
    }
    if (message?.role !== 'assistant' || !Array.isArray(message.content)) continue;
    for (const call of message.content) {
      if (call?.type !== 'toolCall' || call.name !== 'read') continue;
      readCalls++;
      const input = call.arguments;
      const path = videoReadPath(input?.path);
      if (!path || basename(path.file) !== 'upload.mp4') continue;
      if (!path.selector && !hasBatchSelectors(input)) overviewReads++;
      const ms = milliseconds(path.selector ?? '');
      if (ms !== undefined) counts.set(ms, (counts.get(ms) ?? 0) + 1);
      try {
        const targets = frameTargets(path.selector, input);
        if (targets) requests.push({ id: call.id, targets });
      } catch {
        requests.push({ id: call.id, targets: undefined });
      }
    }
  }
  const timepoints = [...counts].sort(([a], [b]) => a - b).map(([ms, requests]) => ({ ms, requests }));
  return { readCalls, overviewReads, timepoints, repeatFrameReads: timepoints.reduce((n, p) => n + p.requests - 1, 0),
    loggedDurationMs: first === null ? null : last - first, incomplete,
    frames: frameStatistics(requests, results, incomplete) };
}

export async function summary(rows, directory, baseline, evaluationFields) {
  const groups = new Map();
  for (const row of rows.sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
    if (!groups.has(row.prompt)) groups.set(row.prompt, { prompt: row.prompt, baseline: row.prompt === baseline, generations: [], rescores: [] });
    const group = groups.get(row.prompt);
    const trace = row.generationSession ? await generationTrace(join(directory, row.id, row.generationSession)) : null;
    group.generations.push({ roundId: row.id, createdAt: row.createdAt, notes: row.notes, status: row.status, ...evaluationFields(row), score: row.rating?.score ?? null, passed: row.rating?.passed ?? null,
      error: row.error ?? row.rating?.error ?? null, generationMs: row.generationMs ?? trace?.loggedDurationMs ?? null,
      timingSource: row.generationMs !== undefined ? 'measured' : trace?.loggedDurationMs != null ? 'session-log' : null, trace });
    for (const rating of row.rescores) group.rescores.push({ roundId: row.id, sessionId: rating.sessionId, ...evaluationFields(rating), score: rating.score ?? null,
      passed: rating.passed ?? null, error: rating.error ?? null });
  }
  return { roundCount: rows.length, promptGroups: [...groups.values()] };
}
