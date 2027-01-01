import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { videoFrameTimes } from '../../scripts/experiment-video-frames.mjs';
import type { PlanMaterial, PublishedPlan } from '../analysis-plans.js';
import { ANALYSIS_JOB_ID, TESTBENCH_MATERIALS } from '../contracts.js';
import type { AnalysisPlanProgress, TestbenchMaterialSummary, TestbenchVideo } from '../contracts.js';
import { CommentaryMaterials } from './commentary-materials.js';
import type { History } from './history.js';
import { downstream, initialStages, validateGraph } from './plan-scheduler.js';
import { InputError } from './process.js';
import { videoSegments } from './testbench-flows.js';
import { evidenceImage } from './testbench-recognition.js';

type MaterialArchive = Pick<History, 'resumeMaterials' | 'ompWorkspace'>;

const uuid = new RegExp('^' + ANALYSIS_JOB_ID + '$');

export async function preflightResume(history: History, parentId: string, previous: AnalysisPlanProgress, next: AnalysisPlanProgress,
  snapshot: PublishedPlan, video: TestbenchVideo, path: string, signal: AbortSignal) {
  if (previous.planId !== next.planId || previous.version !== next.version || previous.sourceSha256 !== next.sourceSha256
    || previous.stages.length !== next.stages.length) throw new InputError('原任务进度与提交快照不一致，无法恢复。');
  validateGraph(snapshot.stages, true);
  const originals = new Map(previous.stages.map(stage => [stage.id, stage]));
  for (const stage of next.stages) {
    const original = originals.get(stage.id);
    if (!original || !isDeepStrictEqual(original.model, stage.model)) throw new InputError('原任务的阶段或模型与提交快照不一致。');
  }
  const { problems } = await inspectCompleted(history, parentId, previous, snapshot, video, path, signal);
  const rerun = [];
  for (const stage of next.stages) {
    const original = originals.get(stage.id)!;
    if (original.status !== 'complete') continue;
    const reason = problems.get(stage.id);
    if (reason) rerun.push({ id: stage.id, label: stage.label, reason });
    else Object.assign(stage, original, { reusedFrom: original.reusedFrom ?? parentId, sessionId: original.materialId });
  }
  const confirmation = createHash('sha256').update(JSON.stringify([parentId, next.sourceSha256, rerun])).digest('hex');
  return { progress: next, rerun, confirmation };
}

function outputOf({ id, runId, video, version, type, testId, shelfId, model, effectiveThinkingLevel, createdAt, legacy }: PlanMaterial): TestbenchMaterialSummary {
  return { id, runId, video, version, type, testId, shelfId, model, effectiveThinkingLevel, createdAt, legacy };
}

export async function inspectCompleted(history: MaterialArchive, id: string, progress: AnalysisPlanProgress, snapshot: PublishedPlan,
  video: TestbenchVideo, path: string, signal: AbortSignal) {
  const completed = progress.stages.filter(item => item.status === 'complete');
  const stages = initialStages(snapshot);
  const problems = new Map<string, string>();
  const materials: Record<string, PlanMaterial> = Object.create(null);
  if (!completed.length) return { stages, materials, problems, timeline: [] };
  const rows = history.resumeMaterials(id);
  const sourceSha256 = video.sourceSha256!;
  const timeline = await videoFrameTimes(path, signal).catch(() => {
    signal.throwIfAborted();
    throw new InputError('无法读取原片时间轴。');
  });
  for (const item of completed) {
    const row = rows.get(item.id);
    const material = row?.material;
    if (!material || row.materialId !== material.id || row.source !== (item.reusedFrom ?? id)
      || item.materialId !== material.id || !uuid.test(material.id) || !uuid.test(row.source)
      || item.sessionId && item.sessionId !== material.id || material.workspace?.sessionId !== material.id) {
      problems.set(item.id, '物料记录缺失或与原任务不一致。');
    } else materials[item.id] = material;
  }
  for (const [index, stage] of snapshot.stages.entries()) {
    signal.throwIfAborted();
    const item = completed.find(entry => entry.id === stage.id);
    const material = materials[stage.id];
    if (!item || !material) continue;
    const directory = join(history.ompWorkspace(item.reusedFrom ?? id), 'research', material.id);
    const name = stage.outputType + TESTBENCH_MATERIALS[stage.outputType].extension;
    const text = await readFile(join(directory, 'workspace', 'results', name), 'utf8').catch(() => undefined);
    if (!text || text !== material.text) {
      problems.set(stage.id, '归档物料缺失或已改变。');
      continue;
    }
    const state = stages[index];
    const startedAt = item.startedAt ?? material.createdAt;
    const finishedAt = item.finishedAt ?? material.createdAt;
    state.status = 'complete';
    state.attempts.push({
      id: material.id, runId: material.runId, sourceSha256, inputs: material.dependencies, output: outputOf(material), startedAt, finishedAt,
    });
    try {
      if (stage.outputType === 'segments') videoSegments(text, video.durationMs);
      new CommentaryMaterials({
        id, snapshot: { ...snapshot, stages: [stage] }, video, stages, materials, sourceSha256, startedAt, finishedAt,
      }, timeline);
    } catch (error) {
      if (!(error instanceof InputError || error instanceof SyntaxError || error instanceof TypeError)) throw error;
      problems.set(stage.id, error instanceof InputError ? error.message : '物料格式无效。');
      continue;
    }
    for (const { frame, sha256 } of material.evidence) {
      signal.throwIfAborted();
      if (!await evidenceImage(directory, frame, sha256)) {
        problems.set(stage.id, '证据截图缺失或已改变。');
        break;
      }
    }
  }
  for (const item of completed) {
    if (!problems.has(item.id)) continue;
    for (const child of downstream(snapshot.stages, item.id)) {
      if (!problems.has(child)) problems.set(child, '上游阶段「' + item.label + '」需要重新运行。');
    }
  }
  return { stages, materials, problems, timeline };
}

export async function reusedStages(history: History, id: string, progress: AnalysisPlanProgress, snapshot: PublishedPlan,
  video: TestbenchVideo, path: string, signal: AbortSignal) {
  if (!progress.stages.some(item => item.reusedFrom)) return;
  const { stages, materials } = await validatedStages(history, id, progress, snapshot, video, path, signal);
  return { stages, materials };
}

export async function validatedStages(history: MaterialArchive, id: string, progress: AnalysisPlanProgress, snapshot: PublishedPlan,
  video: TestbenchVideo, path: string, signal: AbortSignal) {
  const { stages, materials, problems, timeline } = await inspectCompleted(history, id, progress, snapshot, video, path, signal);
  for (const stage of progress.stages) {
    const problem = problems.get(stage.id);
    if (problem) throw new InputError('「' + stage.label + '」的' + problem);
  }
  return { stages, materials, timeline };
}
