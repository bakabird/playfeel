import { isDeepStrictEqual } from 'node:util';
import type { PublishedPlan } from '../analysis-plans.js';
import type { AnalysisPlanProgress, TestbenchVideo } from '../contracts.js';
import type { ExperimentVariant } from '../experiments.js';
import type { History, QueuedAnalysisSettings } from './history.js';
import { resumeSources } from './experiment-sources.js';
import { inspectCompleted } from './home-resume.js';
import { dependencies, downstream, initialStages, validateGraph } from './plan-scheduler.js';
import { InputError } from './process.js';

type Research = NonNullable<QueuedAnalysisSettings['research']>;

export function experimentStages(original: PublishedPlan, variant: ExperimentVariant) {
  validateGraph(original.stages, true);
  const omitted = new Set<string>(variant.kind === 'flow' ? variant.omitted : []);
  const borrowed = new Set<string>(variant.borrowed);
  const pinned = new Set(borrowed);
  const rerun = new Set<string>();
  const byId = new Map(original.stages.map(stage => [stage.id, stage]));
  if ([...omitted].some(id => !byId.has(id)) || [...borrowed].some(id => !omitted.has(id))) {
    throw new InputError('只能借用本组跳过的研究步骤。');
  }
  for (const id of pinned) {
    for (const parent of dependencies(byId.get(id)!)) pinned.add(parent);
  }
  const stages = original.stages.filter(stage => !omitted.has(stage.id) || pinned.has(stage.id)).map(stage => {
    if (pinned.has(stage.id)) return stage;
    const sources = { ...stage.sources };
    for (const port of stage.inputs) {
      const source = sources[port.key];
      if (!source || !('stageId' in source) || !omitted.has(source.stageId)) continue;
      const linked = port.type === 'interface' && borrowed.has('events') && stage.sources.events;
      if (port.required || linked) {
        if (!borrowed.has(source.stageId)) throw new InputError('「' + stage.label + '」缺少「' + port.purpose + '」，请恢复或借用该材料。');
      } else {
        delete sources[port.key];
      }
      rerun.add(stage.id);
    }
    return { ...stage, sources };
  });
  if (stages.length) validateGraph(stages, true);
  if (variant.kind === 'model' && byId.has(variant.target)) rerun.add(variant.target);
  for (const id of [...rerun]) {
    for (const child of downstream(stages, id)) rerun.add(child);
  }
  const fixed = new Set(stages.map(stage => stage.id).filter(id => !rerun.has(id)));
  return { snapshot: { ...original, stages }, fixed };
}

type Stage = AnalysisPlanProgress['stages'][number];

function matchingProgress(history: History, id: string, research: Research) {
  const progress = history.planProgress(id);
  if (progress?.sourceSha256 !== research.sourceSha256 || progress.planId !== research.snapshot.planId ||
    progress.version !== research.snapshot.version || progress.stages.length !== research.snapshot.stages.length ||
    !research.snapshot.stages.every((stage, index) => progress.stages[index]?.id === stage.id
      && isDeepStrictEqual(progress.stages[index].model, stage.model))) {
    throw new InputError('实验研究进度与原配置或录像版本不一致。');
  }
  return progress;
}

export async function experimentResearch(history: History, research: Research, variant: ExperimentVariant,
  progress: AnalysisPlanProgress, video: TestbenchVideo, path: string, signal: AbortSignal) {
  const { baselineId, resumeId } = variant;
  const { snapshot, fixed } = experimentStages(research.snapshot, variant);
  const selected = new Map<string, Stage>();
  const materials = new Map<string, ReturnType<History['resumeMaterials']>>();
  const rows: ReturnType<History['resumeMaterials']> = new Map();
  function collect(id: string, source: Research, baseline: boolean) {
    const original = matchingProgress(history, id, source);
    const allowed = resumeSources(history, source);
    allowed.add(id);
    for (const stage of original.stages) {
      if (stage.status !== 'complete' || fixed.has(stage.id) !== baseline) continue;
      if (!snapshot.stages.some(item => item.id === stage.id)) continue;
      const owner = stage.reusedFrom ?? id;
      if (!allowed.has(owner)) throw new InputError('研究步骤的复用来源不属于本次实验。');
      if (!materials.has(owner)) materials.set(owner, history.resumeMaterials(owner));
      const row = materials.get(owner)!.get(stage.id);
      if (row) rows.set(stage.id, row);
      selected.set(stage.id, { ...stage, reusedFrom: owner });
    }
  }
  if (baselineId) {
    const previous = history.analysisSnapshot(baselineId)?.research;
    if (!previous?.experiment || previous.experiment.baselineId || previous.experiment.kind !== variant.kind
      || previous.experiment.target !== variant.target || previous.sourceSha256 !== research.sourceSha256
      || previous.video.id !== video.id || previous.snapshot.planId !== snapshot.planId || previous.snapshot.version !== snapshot.version) {
      throw new InputError('基准组与本组的实验配置或录像版本不一致。');
    }
    const shared = snapshot.stages.filter(stage => fixed.has(stage.id));
    if (!isDeepStrictEqual(previous.snapshot.stages.filter(stage => fixed.has(stage.id)), shared)) {
      throw new InputError('基准组的固定研究材料配置不一致。');
    }
    collect(baselineId, previous, true);
    if (selected.size !== fixed.size) throw new InputError('基准组的固定研究材料不完整。');
  } else {
    if (variant.omitted.length || variant.borrowed.length) throw new InputError('消融实验缺少基准组。');
    fixed.clear();
  }
  if (resumeId) collect(resumeId, research, false);
  for (const stage of progress.stages) {
    if (snapshot.stages.some(item => item.id === stage.id)) continue;
    stage.status = 'stale';
    stage.reason = '本组跳过此研究步骤。';
  }
  if (!selected.size) return { snapshot };
  const archive = { resumeMaterials: () => rows, ompWorkspace: (id: string) => history.ompWorkspace(id) };
  const verified = await inspectCompleted(archive, baselineId ?? resumeId!, { ...progress, stages: [...selected.values()] },
    snapshot, video, path, signal);
  const stages = initialStages(snapshot);
  for (const [index, state] of verified.stages.entries()) {
    const stage = selected.get(state.stageId);
    if (!stage) continue;
    const problem = verified.problems.get(stage.id);
    if (problem) {
      if (fixed.has(stage.id)) throw new InputError('「' + stage.label + '」的' + problem);
      delete verified.materials[stage.id];
      continue;
    }
    stages[index] = state;
    const target = progress.stages.find(item => item.id === stage.id)!;
    Object.assign(target, stage, { sessionId: stage.materialId });
    if (variant.kind === 'flow' && variant.omitted.some(type => type === stage.id)) {
      target.reason = '借用基准组的固定材料，仅供研究步骤使用。';
    }
  }
  return { snapshot, reuse: { stages, materials: verified.materials } };
}
