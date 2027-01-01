import { isLongRecording } from '../contracts.js';
import { config } from './config.js';
import { run } from './process.js';

const limit = 24;

function validTime(time: number | undefined) {
  return time !== undefined && Number.isSafeInteger(time) && time >= 0;
}

async function changes(path: string, count: number, signal: AbortSignal) {
  try {
    const { stdout } = await run(config.ffmpeg, [
      '-nostdin', '-v', 'error', '-protocol_whitelist', 'file,pipe', '-format_whitelist', 'mov,matroska,webm',
      '-i', path, '-map', '0:V:0', '-an', '-sn', '-dn', '-filter_threads', '1',
      '-vf', 'scale=96:54:flags=fast_bilinear,format=yuv420p,signalstats,metadata=mode=print:key=lavfi.signalstats.YDIF:file=-',
      '-fps_mode', 'passthrough', '-f', 'null', '-',
    ], signal, 20_000);
    const scores = Array.from(stdout.matchAll(/^frame:(\d+)[^\n]*\nlavfi\.signalstats\.YDIF=(\S+)/gm),
      (match, frame) => Number(match[1]) === frame ? Number(match[2]) : NaN);
    if (scores.length === count && scores.every(Number.isFinite)) return scores;
  } catch {
    signal.throwIfAborted();
  }
  return [];
}

function longFrames(timeline: (number | undefined)[], valid: number[], durationMs: number) {
  const groups = Math.max(6, Math.ceil(durationMs / 600_000));
  if (valid.length <= groups * 6) return valid;
  const first = valid[0];
  const last = valid.at(-1)!;
  const start = timeline[first]!;
  const span = (timeline[last]! - start) / groups;
  const selected = new Set<number>();
  let cursor = 0;
  for (let i = 0; i < groups; i++) {
    const center = start + span * (i + 0.5);
    const targets = [i === 0 ? start : center - 0.4 * span, center - 0.2 * span,
      center - 500_000, center + 500_000, center + 0.2 * span, i === groups - 1 ? timeline[last]! : center + 0.4 * span];
    for (const target of targets) {
      if (target === start) {
        selected.add(first);
        continue;
      }
      while (cursor + 1 < valid.length && timeline[valid[cursor + 1]]! <= target) cursor++;
      const before = valid[cursor];
      const after = valid[cursor + 1];
      selected.add(after !== undefined && timeline[after]! - target < target - timeline[before]! ? after : before);
    }
  }
  return [...selected].sort((a, b) => a - b);
}

export async function quickFrames(path: string, timeline: (number | undefined)[], signal: AbortSignal, durationMs = 0): Promise<number[]> {
  signal.throwIfAborted();
  const valid = timeline.flatMap((time, frame) => validTime(time) ? [frame] : []);
  if (valid.length <= limit) return valid;
  if (isLongRecording(durationMs)) return longFrames(timeline, valid, durationMs);
  const scores = await changes(path, timeline.length, signal);
  signal.throwIfAborted();
  const first = valid[0];
  const last = valid.at(-1)!;
  const selected = new Set([first, last]);
  const start = timeline[first]!;
  const duration = timeline[last]! - start;
  const position = (frame: number) => duration > 0 ? (timeline[frame]! - start) / duration : (frame - first) / (last - first);
  const peaks = valid.filter(frame => scores[frame] >= 0.1).sort((a, b) => scores[b] - scores[a]);
  const centers: number[] = [];
  for (const peak of peaks) {
    const center = Math.min(peak, last - 1);
    const window = [center - 1, center, center + 1];
    if (window.some(frame => !validTime(timeline[frame]))) continue;
    if (centers.some(frame => Math.abs(frame - center) < 3 || Math.abs(position(frame) - position(center)) < 0.12)) continue;
    centers.push(center);
    for (const frame of window) selected.add(frame);
    if (centers.length === 4) break;
  }
  const intervals = limit - selected.size + 1;
  for (let i = 1; i < intervals; i++) {
    let distance = Infinity;
    let nearest = first;
    for (const frame of valid) {
      if (selected.has(frame)) continue;
      const delta = Math.abs(position(frame) - i / intervals);
      if (delta < distance) {
        nearest = frame;
        distance = delta;
      }
    }
    selected.add(nearest);
  }
  return [...selected].sort((a, b) => a - b);
}
