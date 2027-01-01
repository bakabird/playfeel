import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { PlanMaterial, PlanResult, PlanStageRun, PublishedPlan } from '../analysis-plans.js';
import type { AnalysisModel, ResearchRepair, TestbenchMaterialSummary, TestbenchVideo, TestbenchWorkspace, ThinkingLevel } from '../contracts.js';
import { analysisTier, legacyHomeAnalysisTier } from '../contracts.js';
import { VideoArchive } from './archive.js';
import { pinRecording } from './plan-recording.js';
import { initialStages, schedule, validateGraph } from './plan-scheduler.js';
import { InputError } from './process.js';
import type { OmpStage } from './omp.js';
import { eventTextForRead } from './testbench-events.js';
import { testbenchFlows } from './testbench-flows.js';
import { saveEvidence } from './testbench-recognition.js';
import { archiveWorkspace, prepareWorkspace } from './testbench-workspace.js';

export type { PlanMaterial, PlanResult, PublishedPlan } from '../analysis-plans.js';
export type PublishedPlanSummary = Pick<PublishedPlan, 'planId' | 'version' | 'name' | 'publishedAt'> & { stageModels: AnalysisModel[] };

function hasPublications(db: DatabaseSync) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'analysis_plan_publications'").get();
}

export function listPublishedPlans(db: DatabaseSync): PublishedPlanSummary[] {
  if (!hasPublications(db)) return [];
  const rows = db.prepare(`SELECT plan_id AS planId, version, name, published_at AS publishedAt,
    (SELECT json_group_array(DISTINCT json_object('modelId', value ->> '$.model.modelId', 'thinkingLevel', value ->> '$.model.thinkingLevel'))
      FROM json_each(CASE WHEN json_valid(snapshot) THEN snapshot END, '$.stages')) AS stageModels
    FROM analysis_plan_publications ORDER BY published_at DESC, rowid DESC`).all() as unknown as (Omit<PublishedPlanSummary, 'stageModels'> & { stageModels: string })[];
  return rows.filter(row => !legacyHomeAnalysisTier(row.planId)).map(row => ({ ...row, stageModels: JSON.parse(row.stageModels) }));
}

export function readPublishedPlan(db: DatabaseSync, planId: string): PublishedPlan | undefined {
  if (legacyHomeAnalysisTier(planId) || !hasPublications(db)) return;
  const row = db.prepare('SELECT snapshot, published_at FROM analysis_plan_publications WHERE plan_id = ?').get(planId);
  if (row) return { ...JSON.parse(row.snapshot as string), publishedAt: row.published_at };
}

export interface PublishedPlanInput {
  snapshot: PublishedPlan;
  reuse?: Pick<PlanResult, 'stages' | 'materials'>;
  video: TestbenchVideo;
  path: string;
  directory: string;
  signal: AbortSignal;
  onMaterial?(stageId: string, material: PlanMaterial): void;
  onRepair?(stageId: string, repair: ResearchRepair): void;
  onSession?(stageId: string, fileName: string, level?: ThinkingLevel): void;
  stageRuntime?(stageId: string, sessionId: string, startedAt: number): OmpStage;
  onProgress?(stage: PlanStageRun): void;
}

export class PlanExecutionError extends Error {
  constructor(readonly result: PlanResult) {
    super(result.stages.find(stage => stage.status === 'failed')?.reason ?? '分析方案未完成。');
  }
}

export async function runPublishedPlan(input: PublishedPlanInput): Promise<PlanResult> {
  const { signal, path, directory, onProgress } = input;
  signal.throwIfAborted();
  const { snapshot, video } = structuredClone({ snapshot: input.snapshot, video: input.video });
  if (snapshot.schemaVersion !== 1 || !snapshot.publishedAt) throw new InputError('请提供已发布的分析方案快照。');
  validateGraph(snapshot.stages, true);
  const id = randomUUID();
  const startedAt = Date.now();
  const stages = input.reuse?.stages ?? initialStages(snapshot);
  const materials: Record<string, PlanMaterial> = input.reuse?.materials ?? Object.create(null);
  const series = new Map<string, number>();
  const versionKey = (stage: PublishedPlan['stages'][number]) =>
    JSON.stringify([stage.outputShelf, stage.testId, stage.model.modelId, stage.model.thinkingLevel]);
  for (const stage of snapshot.stages) {
    const previous = materials[stage.id];
    if (previous) series.set(versionKey(stage), Math.max(series.get(versionKey(stage)) ?? 0, previous.version));
  }
  const recording = await pinRecording(join(directory, id + '.tmp'), async () => path, signal);
  const { sourceSha256 } = recording;
  if (video.sourceSha256 && video.sourceSha256 !== sourceSha256) {
    await recording.remove();
    throw new InputError('暂存录像与入队时的内容不符。');
  }
  video.sourceSha256 = sourceSha256;
  await schedule({
    snapshot, states: stages, signal, sourceSha256,
    changed: stage => onProgress?.(structuredClone(stage)),
    async execute(stage, attempt) {
      const sessionId = attempt.id;
      const workspace = join(directory, sessionId + '.tmp');
      const sessionDirectory = join(directory, sessionId);
      const archive = new VideoArchive(workspace, '.mp4');
      const sources = Object.fromEntries(Object.entries(stage.sources).map(([key, source]) => {
        if (!('stageId' in source)) throw new InputError('首页运行不能引用测试台录像。');
        const purpose = stage.inputs.find(port => port.key === key)!.purpose;
        const upstream = materials[source.stageId];
        const text = upstream.type === 'events' ? eventTextForRead(upstream.text) : upstream.text;
        return [key, { ...attempt.inputs[key], purpose, text }];
      }));
      try {
        await archive.save('upload', recording.path);
        const staged = archive.path('upload');
        const { files, index, paths } = await prepareWorkspace(workspace, video, sources);
        const audit: TestbenchWorkspace = { sessionId, files, index, reads: [] };
        let nativeFile: string | undefined;
        const flow = testbenchFlows.get(stage.testId)!;
        flow.validateMaterials?.(video, sources);
        const result = await flow.run({
          video, materials: sources, path: staged, workspace, sessionId, sessionDirectory, signal, requireConfiguredLevel: true,
          builtInLite: snapshot.version === 1 && analysisTier(snapshot.planId)?.name === 'Lite',
          allowPartialGameplay: true,
          stage: input.stageRuntime?.(stage.id, sessionId, attempt.startedAt),
          model: stage.model, values: stage.values,
          recordSession(name, level) {
            nativeFile = name;
            input.onSession?.(stage.id, name, level);
          },
          onRepair(repair) {
            audit.repair = repair;
            input.onRepair?.(stage.id, repair);
          },
          materialAccess: { paths, onRead: event => { audit.reads.push({ ...event, at: Date.now() }); } },
        });
        if (result.recognition && result.recognition.sourceSha256 !== sourceSha256) {
          throw new InputError('阶段证据与暂存录像不匹配。');
        }
        if (stage.model.thinkingLevel !== 'auto' && result.effectiveThinkingLevel !== stage.model.thinkingLevel) {
          throw new InputError('研究模型未使用发布方案指定的档位。');
        }
        const hashes = result.recognition ? await saveEvidence(staged, workspace, result.recognition, signal) : undefined;
        signal.throwIfAborted();
        await archiveWorkspace(workspace, sessionDirectory, stage.outputType, result.text);
        signal.throwIfAborted();
        const key = versionKey(stage);
        const version = (series.get(key) ?? 0) + 1;
        series.set(key, version);
        const output: TestbenchMaterialSummary = {
          id: sessionId, runId: attempt.runId, video, version, type: stage.outputType, testId: stage.testId, shelfId: stage.outputShelf,
          model: stage.model, effectiveThinkingLevel: result.effectiveThinkingLevel ?? null, createdAt: Date.now(), legacy: false,
        };
        const frames = new Map<number, number>();
        for (const entry of result.recognition?.entries ?? []) {
          for (const { frame, timeUs } of entry.observations) frames.set(frame, timeUs);
        }
        const evidence = hashes ? Array.from(frames, ([frame, timeUs]) => ({ frame, timeUs, sha256: hashes[frame] })) : [];
        materials[stage.id] = { ...output, origin: 'model', independentlyVerified: false, evidence,
          sourceSha256, text: result.text, prompts: result.prompts, dependencies: attempt.inputs, workspace: audit, hashes, nativeFile };
        input.onMaterial?.(stage.id, materials[stage.id]);
        return output;
      } finally {
        await rm(workspace, { recursive: true, force: true }).catch(() => {});
      }
    },
  }).finally(recording.remove);
  signal.throwIfAborted();
  const result = { id, snapshot, video, sourceSha256, startedAt, finishedAt: Date.now(), stages, materials };
  if (stages.some(stage => stage.status !== 'complete')) throw new PlanExecutionError(result);
  return result;
}
