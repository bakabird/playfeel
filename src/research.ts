import type { Evidence, EventEntry, EventMaterial } from './contracts.js';

export const behaviorKinds = {
  attempt: '尝试', dwell: '停留', repeat: '重复操作', retry: '重试', exploration: '探索路径',
};

export const visualChannels = {
  animation: '动画', effect: '特效', camera: '镜头', interface: '界面', state: '状态变化',
};

type Sample = {
  frame: number;
  timeUs: number;
  eventId: string;
  phase: 'before' | 'during' | 'after' | 'supplemental';
};
type Anchor = Pick<EventEntry, 'id' | 'timeUs'> & { frame: number };
type ResearchEntry = {
  id: string;
  observations: Sample[];
  clip: EventEntry['clip'];
  questions: string[];
};

export interface BehaviorEntry extends ResearchEntry {
  kind: keyof typeof behaviorKinds;
  occurrences: {
    event: Anchor;
    frames: number[];
    spanUs: number;
    resetFrame?: number;
  }[];
  observedCount: number;
  hypotheses: string[];
}

export interface FeedbackEntry extends ResearchEntry {
  event: Anchor;
  channels: Record<keyof typeof visualChannels,
    { status: 'reported'; frames: [number, number] } | { status: 'insufficient' | 'unconfirmed' }>;
  audio: {
    cues: { id: string; startOffsetUs: number; endOffsetUs: number }[];
    loudest?: { startUs: number; endUs: number; rmsDbfs: number; startOffsetUs: number };
  };
}

export type ResearchAudio = {
  status: 'missing' | 'silent' | 'unavailable' | 'analyzed';
  transcription: 'skipped' | 'failed' | 'complete';
  classification: 'skipped' | 'failed' | 'complete';
  warnings: string[];
  evidence: Evidence[];
};

interface ResearchBase {
  schemaVersion: 2;
  evidenceScope: 'sampledFrames';
  modelAssessment: 'unverified';
  videoId: string;
  sourceSha256: string;
  durationMs: number;
  sources: EventMaterial['sources'] & { events: { materialId: string; version: number } };
  sampledFrames: number;
  questions: string[];
}

export interface BehaviorMaterial extends ResearchBase {
  type: 'behavior';
  entries: BehaviorEntry[];
}

export interface FeedbackMaterial extends ResearchBase {
  type: 'feedback';
  audio: ResearchAudio;
  entries: FeedbackEntry[];
}

export type ResearchMaterial = BehaviorMaterial | FeedbackMaterial;
