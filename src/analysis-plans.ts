import type { ModelOption, TestbenchInput, TestbenchMaterialSummary, TestbenchMaterialType, TestbenchPrompts,
  TestbenchVideo, TestbenchWorkspace } from './contracts.js';

export type PlanSource = { stageId: string } | { material: TestbenchMaterialSummary };

export interface PlanStage {
  id: string;
  testId: string;
  label: string;
  inputs: TestbenchInput[];
  sources: Record<string, PlanSource>;
  outputType: TestbenchMaterialType;
  outputShelf: string;
  model: ModelOption;
  values: Record<string, string>;
}

export interface PlanVersion {
  planId: string;
  version: number;
  name: string;
  createdAt: number;
}

export interface PlanSnapshot extends PlanVersion {
  schemaVersion: 1;
  stages: PlanStage[];
}

export type PublishedPlan = PlanSnapshot & { publishedAt: number };

export interface PlanVersionInfo extends PlanVersion {
  verified: boolean;
  published: boolean;
  videoId?: string;
}

export type PlanStageStatus = 'waiting' | 'running' | 'complete' | 'failed' | 'blocked' | 'stale';

export interface PlanAttempt {
  sourceSha256: string;
  recoveredAt?: number;
  id: string;
  runId: string;
  startedAt: number;
  finishedAt?: number;
  inputs: Record<string, TestbenchMaterialSummary>;
  output?: TestbenchMaterialSummary;
  error?: string;
}

export interface PlanStageRun {
  stageId: string;
  status: PlanStageStatus;
  reason?: string;
  attempts: PlanAttempt[];
}

export interface PlanRunSummary {
  sourceSha256?: string;
  id: string;
  planId: string;
  version: number;
  video: TestbenchVideo;
  startedAt: number;
  finishedAt?: number;
  status: 'running' | 'complete' | 'failed' | 'stale';
}

export interface PlanRun extends PlanRunSummary {
  snapshot: PlanSnapshot;
  stages: PlanStageRun[];
}

export interface PlanMaterial extends TestbenchMaterialSummary {
  sourceSha256: string;
  origin: 'model';
  independentlyVerified: false;
  evidence: { frame: number; timeUs: number; sha256: string }[];
  text: string;
  prompts: TestbenchPrompts;
  dependencies: Record<string, TestbenchMaterialSummary>;
  workspace: TestbenchWorkspace;
  hashes?: Record<number, string>;
  nativeFile?: string;
}

export interface PlanResult {
  sourceSha256: string;
  id: string;
  snapshot: PublishedPlan;
  video: TestbenchVideo;
  startedAt: number;
  finishedAt: number;
  stages: PlanStageRun[];
  materials: Record<string, PlanMaterial>;
}

export interface PlanLineage {
  material: TestbenchMaterialSummary;
  inputs: Record<string, string> | null;
  sourceSha256?: string;
  plan?: Pick<PlanVersion, 'planId' | 'name' | 'version'> & { runId: string };
}

export interface PlanUpdate {
  through: string[];
  input: TestbenchMaterialSummary;
  latest: TestbenchMaterialSummary;
  affected: string[];
}

export interface PlanRunDetail extends PlanRun {
  nextInputs: Record<string, PlanAttempt['inputs']>;
  updates: PlanUpdate[];
  lineage: PlanLineage[];
}
