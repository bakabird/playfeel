import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { ANALYSIS_JOB_ID } from '../contracts.js';
import type { Evidence } from '../contracts.js';
import type { History, QueuedAnalysisSettings } from './history.js';
import { InputError } from './process.js';

type Research = NonNullable<QueuedAnalysisSettings['research']>;
const jobId = new RegExp('^' + ANALYSIS_JOB_ID + '$');

function frozen(research: Research, settings?: QueuedAnalysisSettings) {
  return JSON.parse(JSON.stringify({ ...settings, requestTemplates: true,
    research: { ...research, experiment: { ...research.experiment, resumeId: undefined } } }));
}

export function resumeSources(history: History, research: Research, settings?: QueuedAnalysisSettings) {
  const sources = new Set<string>();
  let id = research.experiment?.resumeId;
  if (!id) return sources;
  const expected = frozen(research, settings);
  while (id) {
    const saved = history.analysisSnapshot(id);
    if (!jobId.test(id) || sources.has(id) || !saved?.research?.experiment ||
      !isDeepStrictEqual(expected, frozen(saved.research, settings && saved))) {
      throw new InputError('续跑来源与原实验的配置或录像版本不一致。');
    }
    sources.add(id);
    id = saved.research.experiment.resumeId;
  }
  return sources;
}

function audioPath(history: History, id: string) {
  return join(history.ompWorkspace(id), 'experiment-audio.json');
}

export async function saveExperimentAudio(history: History, id: string, sourceSha256: string, evidence: Evidence[]) {
  await writeFile(audioPath(history, id), JSON.stringify({ id, sourceSha256, evidence }), { mode: 0o600, flag: 'wx' });
}

export async function resumeAudio(history: History, sources: Set<string>, research: Research): Promise<Evidence[] | undefined> {
  for (const id of sources) {
    const saved = await readFile(audioPath(history, id), 'utf8').then(text => JSON.parse(text)).catch(() => undefined);
    if (saved?.id === id && saved.sourceSha256 === research.sourceSha256 && Array.isArray(saved.evidence) &&
      saved.evidence.every((cue: Evidence, index: number) => cue?.id === 'A' + (index + 1)
        && ['sound', 'music', 'dialogue'].includes(cue.kind) && typeof cue.observation === 'string'
        && Number.isFinite(cue.startMs) && cue.startMs >= 0 && cue.startMs <= cue.endMs
        && Number.isFinite(cue.endMs) && cue.endMs <= research.video.durationMs)) return saved.evidence;
  }
}
