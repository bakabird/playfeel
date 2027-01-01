import { randomUUID } from 'node:crypto';
import { LIBRARY_VIDEO_ID } from '../contracts.js';
import type { ExperimentResumeOptions, ExperimentTrial } from '../experiments.js';
import type { ExperimentStore, FrozenInputs, Run } from './experiment-store.js';
import type { History } from './history.js';
import { HttpError } from './http.js';

const badInputs = '原实验的输入快照无效，无法续跑。';
const invalidSelection = '选中的录像没有失败项或已有续跑批次，请刷新后重试。';
const videoIdPattern = new RegExp('^' + LIBRARY_VIDEO_ID + '$');

function attempts(parent: Run) {
  if (!['ready', 'failed', 'sealed'].includes(parent.status)) throw new HttpError(409, '只能续跑已结束实验中的失败项。');
  const failed = new Set(parent.trials.filter(t => t.status === 'failed').map(t => t.videoId + ':' + t.repeat));
  return Map.groupBy(parent.trials.filter(t => failed.has(t.videoId + ':' + t.repeat)), t => t.videoId);
}

function claimed(store: ExperimentStore, id: string) {
  return new Set(store.list().filter(run => run.resumeOf === id && run.status !== 'cancelled')
    .flatMap(run => run.set.videos.map(video => video.id)));
}

export function resumeOptions(parent: Run, store: ExperimentStore, history: History): ExperimentResumeOptions {
  const taken = claimed(store, parent.id);
  const videos: ExperimentResumeOptions['videos'] = [];
  for (const [videoId, trials] of attempts(parent)) {
    if (taken.has(videoId)) continue;
    const stages = new Set<string>();
    for (const trial of trials) {
      const progress = history.planProgress(trial.id) ?? (trial.resumeId && history.planProgress(trial.resumeId));
      if (!progress) continue;
      for (const step of progress.stages) {
        if (step.status === 'complete' && step.materialId) stages.add(step.label);
      }
    }
    const completed = trials.filter(t => t.status === 'complete').length;
    videos.push({ videoId, failed: trials.length - completed, completed, stages: [...stages] });
  }
  return { videos };
}

export function checkUnclaimed(store: ExperimentStore, id: string, videoIds: string[]) {
  const taken = claimed(store, id);
  if (videoIds.some(videoId => taken.has(videoId))) throw new HttpError(409, invalidSelection);
}

function resumeTrial(history: History, original: ExperimentTrial, digest: string): ExperimentTrial {
  const { id, videoId, group, repeat } = original;
  if (original.status === 'complete') {
    const report = history.savedReport(id);
    if (history.sourceDigest(id) !== digest || report?.kind !== 'commentary' || report.commentary.status !== 'complete'
      || !('problems' in report.commentary)) {
      throw new HttpError(409, '原实验的成功终稿缺失或与录像不符，无法续跑。');
    }
    return { id, videoId, group, repeat, status: 'complete', reused: true };
  }
  if (original.status !== 'failed') throw new HttpError(409, badInputs);
  const job = history.getJob(id);
  if (job && (!['failed', 'interrupted'].includes(job.status) || history.sourceDigest(id) !== digest)) {
    throw new HttpError(409, badInputs);
  }
  const resumeId = job ? id : original.resumeId;
  return { id: randomUUID(), videoId, group, repeat, status: 'waiting', ...(resumeId && { resumeId }) };
}

export function resumeRun(parent: Run, videoIds: string[], store: ExperimentStore, history: History) {
  const affected = attempts(parent);
  const videos = parent.set.videos.filter(video => videoIds.includes(video.id));
  if (!videoIds.length || videos.length !== videoIds.length ||
    videos.some(video => !videoIdPattern.test(video.id) || !affected.has(video.id))) {
    throw new HttpError(409, invalidSelection);
  }
  checkUnclaimed(store, parent.id, videoIds);
  let frozen: FrozenInputs;
  try {
    frozen = store.inputs(parent.id);
  } catch (error) {
    if (error instanceof SyntaxError) throw new HttpError(409, badInputs);
    throw error;
  }
  const inputs: FrozenInputs = {};
  const trials: ExperimentTrial[] = [];
  for (const video of videos) {
    const input = frozen?.[video.id];
    const research = input?.research;
    if (research?.video?.id !== video.id || !research.sourceSha256 || research.video.sourceSha256 !== research.sourceSha256
      || !Array.isArray(research.snapshot?.stages)) throw new HttpError(409, badInputs);
    inputs[video.id] = input;
    for (const original of affected.get(video.id)!) {
      trials.push(resumeTrial(history, original, research.sourceSha256));
    }
  }
  const reused = trials.filter(trial => trial.reused).length;
  const run: Run = { id: randomUUID(), resumeOf: parent.id, config: parent.config, set: { ...parent.set, videos },
    createdAt: Date.now(), status: 'queued', total: trials.length, completed: reused, reused, failed: 0, pairs: 0,
    voted: 0, tickets: [], trials };
  return { inputs, run };
}
