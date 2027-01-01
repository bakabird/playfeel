import type { AnalysisModel, LibraryVideo, ModelOption, ModelSettings, TestbenchMaterialType } from './contracts.js';
import type { ExperimentRatings } from './experiment-ratings.js';

export const EXPERIMENTS_PATH = '/api/experiments';
export type ExperimentKind = 'model' | 'mask' | 'flow';
export type ExperimentRoute = 'linked' | 'independent' | 'local' | 'overall';
export interface ExperimentArm {
  omitted: TestbenchMaterialType[];
  borrowed: TestbenchMaterialType[];
  route: ExperimentRoute;
  skip: string[];
}
export interface ExperimentVariant extends ExperimentArm {
  baselineId?: string;
  resumeId?: string;
  kind: ExperimentKind;
  target: string;
  models: Partial<Record<string, AnalysisModel>>;
}
export interface ExperimentConfig {
  setId: string;
  mode: 'quick' | 'deep';
  kind: ExperimentKind;
  target: string;
  models: ModelOption[];
  arms: ExperimentArm[];
  repeats: number;
  pairing: 'baseline' | 'all';
}
export interface ExperimentSet {
  id: string;
  name: string;
  videos: LibraryVideo[];
  createdAt: number;
}
export interface ExperimentRun {
  id: string;
  resumeOf?: string;
  reused?: number;
  config: ExperimentConfig;
  set: ExperimentSet;
  createdAt: number;
  status: 'queued' | 'running' | 'ready' | 'sealed' | 'failed' | 'cancelled';
  total: number;
  completed: number;
  failed: number;
  pairs: number;
  voted: number;
  error?: string;
  current?: { videoId: string; group: number; repeat: number; phase: string; progress: number };
}
export interface ExperimentState {
  videos: LibraryVideo[];
  sets: ExperimentSet[];
  models: ModelSettings;
  runs: ExperimentRun[];
}
export type ExperimentChoice = 'left' | 'tie' | 'right' | 'unable';
export interface IssueMatch {
  left: number;
  right: number;
}
export interface IssueAlignment {
  matches: IssueMatch[];
  different: IssueMatch[];
}
export interface MatchSuggestion {
  status: 'pending' | 'complete' | 'failed';
  matches: IssueMatch[];
}
export interface ExperimentDraft {
  ratings: ExperimentRatings;
  choice?: ExperimentChoice;
  whole?: ExperimentChoice;
  tags: string[];
  note: string;
  alignment: IssueAlignment;
}
export interface ExperimentVote {
  pairId: string;
  choice: ExperimentChoice;
  dimensions: Record<string, ExperimentChoice>;
  ratings?: ExperimentRatings;
  alignment?: IssueAlignment;
  tags: string[];
  note: string;
}
export interface ExperimentPair {
  id: string;
  videoId: string;
  vote?: ExperimentVote;
  hasDraft?: boolean;
  leftId?: string;
  rightId?: string;
}
export interface ExperimentTrial {
  id: string;
  resumeId?: string;
  reused?: boolean;
  videoId: string;
  group: number;
  repeat: number;
  status: 'waiting' | 'running' | 'complete' | 'failed' | 'cancelled';
  elapsedMs?: number;
  cost?: number;
  tokens?: number;
  partial?: boolean;
  error?: string;
}
export interface ExperimentResumeOptions {
  videos: { videoId: string; failed: number; completed: number; stages: string[] }[];
}
export interface ExperimentDetail extends ExperimentRun {
  tickets: ExperimentPair[];
  trials: ExperimentTrial[];
}
export interface ExperimentReport {
  overview: string;
  problems: { title: string; type: string; description: string; timesMs: number[] }[];
}
export interface ExperimentPairDetail extends ExperimentPair {
  revision: number;
  draft?: ExperimentDraft;
  suggestion?: MatchSuggestion;
  left: ExperimentReport;
  right: ExperimentReport;
  videoUrl: string;
}
export interface ExperimentTrace {
  steps: { label: string; content: string; reused?: boolean }[];
}

const dependencies: Partial<Record<TestbenchMaterialType, TestbenchMaterialType[]>> = {
  events: ['segments', 'elements'],
  gameplay: ['segments', 'elements', 'interface', 'events'],
  feedback: ['segments', 'elements', 'events'],
  behavior: ['segments', 'elements', 'events'],
};

export function missingDependencies(arm: ExperimentArm) {
  const stages = Object.keys(dependencies) as TestbenchMaterialType[];
  return stages.flatMap(stage => {
    if (arm.omitted.includes(stage)) return [];
    const required = [...dependencies[stage]!];
    if (arm.borrowed.includes('events') && (stage === 'feedback' || stage === 'behavior')) required.push('interface');
    const missing = required.filter(type => arm.omitted.includes(type) && !arm.borrowed.includes(type));
    return missing.length ? [{ stage, missing }] : [];
  });
}
