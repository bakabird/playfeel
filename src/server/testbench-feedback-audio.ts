import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { EventEntry } from '../contracts.js';
import type { FeedbackEntry, ResearchAudio } from '../research.js';
import { pcmSamples, peakEnergy } from './audio-kernel.js';
import { analyzeAudio } from './audio.js';
import { extractAudio, probe } from './media.js';

const sampleRate = 16_000;
const windowUs = 20_000;
const windowSamples = sampleRate * windowUs / 1_000_000;

function silent(pcm: Buffer) {
  const zeros = Buffer.alloc(64 * 1024);
  for (let offset = 0; offset < pcm.length; offset += zeros.length) {
    const block = pcm.subarray(offset, offset + zeros.length);
    if (!block.equals(zeros.subarray(0, block.length))) return false;
  }
  return true;
}

function loudest(pcm: Buffer, event: EventEntry) {
  const first = Math.ceil(Math.max(event.clip.startUs, event.timeUs - 250_000) * sampleRate / 1_000_000);
  const last = Math.min(pcm.length / 2, Math.floor(Math.min(event.clip.endUs, event.timeUs + 250_000) * sampleRate / 1_000_000));
  if (last - first < windowSamples) return;
  const peak = peakEnergy(pcm.subarray(first * 2, last * 2), windowSamples);
  if (!peak) return;
  const startUs = Math.round((first + peak.sample) * 1_000_000 / sampleRate);
  const rmsDbfs = Math.round(100 * Math.log10(peak.energy / windowSamples / 32768 ** 2)) / 10;
  return { startUs, endUs: startUs + windowUs, rmsDbfs, startOffsetUs: startUs - event.timeUs };
}

export function alignAudio(audio: ResearchAudio, event: EventEntry, pcm?: Buffer): FeedbackEntry['audio'] {
  const cues = audio.evidence.flatMap(({ id, startMs, endMs }) =>
    startMs * 1000 < event.clip.endUs && endMs * 1000 > event.clip.startUs
      ? [{ id, startOffsetUs: startMs * 1000 - event.timeUs, endOffsetUs: endMs * 1000 - event.timeUs }] : []);
  const peak = pcm && loudest(pcm, event);
  return { cues, ...(peak ? { loudest: peak } : {}) };
}

export async function feedbackAudio(path: string, workspace: string, durationMs: number, signal: AbortSignal) {
  const skipped = (status: 'missing' | 'silent' | 'unavailable', warning: string): ResearchAudio =>
    ({ status, transcription: 'skipped', classification: 'skipped', warnings: [warning], evidence: [] });
  let dir: string | undefined;
  try {
    signal.throwIfAborted();
    if (!(await probe(path, signal)).hasAudio) {
      return { audio: skipped('missing', '录像未包含音轨，无法核对声音反馈。') };
    }
    dir = await mkdtemp(join(workspace, 'audio-'));
    const wave = await extractAudio(path, dir, signal);
    const pcm = pcmSamples(await readFile(wave, { signal }));
    if (!pcm.length) return { audio: skipped('unavailable', '音轨没有可读取的样本。') };
    if (silent(pcm)) return { audio: skipped('silent', '提取的单声道音轨为静音，无法核对声音反馈。') };
    const result = await analyzeAudio(wave, dir, durationMs, signal);
    return { audio: { status: 'analyzed' as const, ...result }, pcm };
  } catch {
    signal.throwIfAborted();
    return { audio: skipped('unavailable', '音轨读取或分析失败，声音反馈待核对。') };
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true });
  }
}
