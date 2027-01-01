import type { BehaviorMaterial, FeedbackMaterial } from './research.js';

export const MAX_UPLOAD_BYTES = 250 * 1024 * 1024;
export const MAX_VIDEO_SECONDS = 600;
export const MIN_LONG_VIDEO_SECONDS = MAX_VIDEO_SECONDS;
export const MAX_LONG_VIDEO_SECONDS = 7200;
export const MAX_LONG_UPLOAD_BYTES = 8 * 1024 ** 3;
export type VideoUploadMode = 'short' | 'short-source' | 'long';

export function isLongRecording(durationMs: number): boolean {
  return durationMs > MIN_LONG_VIDEO_SECONDS * 1000 && durationMs <= MAX_LONG_VIDEO_SECONDS * 1000;
}

export const PERSONA_SELECTION_HEADER = 'x-totolook-personas';
export const PERSONA_MODELS_HEADER = 'x-totolook-persona-models';
export const OBSERVATION_MODEL_HEADER = 'x-totolook-observation-model';
export const COMMENTARY_MODEL_HEADER = 'x-totolook-commentary-model';
export const FACT_MODEL_HEADER = 'x-totolook-fact-model';
export const GRAMMAR_MODEL_HEADER = 'x-totolook-grammar-model';
export const MODEL_SETTINGS_PATH = '/api/model-settings';
export const SETUP_CHECK_PATH = '/api/setup-check';
export const SETUP_MODELS_PATH = '/api/setup-models';
export interface MediaCheck {
  platform: 'darwin' | 'win32' | 'linux' | 'other';
  media: 'ok' | 'ffmpeg' | 'ffprobe' | 'encoders';
}
export interface ModelDiscovery {
  status: 'ok' | 'missing' | 'unavailable';
  models: string[];
}
export const PROMPT_TEMPLATES_PATH = '/api/prompt-templates';
export const PROMPT_TEMPLATE_KEYS = ['observation', 'commentary'] as const;
export const PROMPT_REQUEST_VARIABLES = {
  observation: {
    videoFile: 'OMP 中的录像文件名',
    durationSeconds: '录像时长（秒，保留三位小数）',
    angleLabels: '十个参考角度的名称',
  },
  commentary: {
    durationMs: '录像时长（毫秒）',
    angles: '十个参考角度及关注点',
    observation: '研究物料阅读指令',
    evidence: '声音线索',
  },
} as const;
export type PromptTemplates = Record<typeof PROMPT_TEMPLATE_KEYS[number], string>;
export interface PromptTemplateSettings {
  revision: number;
  defaults: Readonly<PromptTemplates>;
  templates: PromptTemplates;
  defaultRequests: Readonly<PromptTemplates>;
  requests: PromptTemplates;
}

export const MODEL_THINKING_LEVELS_PATH = '/api/model-thinking-levels';
export const ONE_SHOT_EXPERIMENT_HEADER = 'x-totolook-one-shot-experiment';
export const PLAN_HEADER = 'x-totolook-plan';
export const PUBLISHED_PLANS_PATH = '/api/published-plans';
export const JOB_ID_HEADER = 'x-totolook-job-id';
export const ANALYSIS_JOB_ID = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}';
export const ANALYSIS_PREFILL_QUERY = 'from-request';
export const VIDEO_LIBRARY_PATH = '/api/library';
export const LIBRARY_VIDEO_HEADER = 'x-totolook-library-video';
export const VIDEO_TRANSFER_DIGEST_HEADER = 'x-totolook-transfer-sha256';
export const LIBRARY_VIDEO_ENCODING = 'x264-720p-2500k';
export const VIDEO_SOFTWARE_TRANSCODER = '/vendor/ffmpeg-0.12.15-core-0.12.10';
export const VIDEO_THREADED_TRANSCODER = '/vendor/ffmpeg-core-mt-0.12.10';
export const VIDEO_HASHER = '/vendor/noble-hashes-2.4.0';
export const LIBRARY_VIDEO_ID = '[a-f0-9]{64}';
export const MAX_VIDEO_ALIAS_LENGTH = 100;
export const RECOMMENDATION_EXPERIMENT = 'review-recommendations-v1';
export const ANGLE_WORKFLOW_EXPERIMENT = 'review-angle-workflow-v1';
export const RECOMMENDATION_TIERS = ['strong', 'explore', 'low'] as const;

export type PreferredVariant = 'A' | 'B';
export type RecommendationTier = typeof RECOMMENDATION_TIERS[number];
export const RECOMMENDATION_EVIDENCE_KINDS = ['visual', 'sequence', 'timing', 'mechanic', 'pattern', 'audio'] as const;
export type RecommendationEvidenceKind = typeof RECOMMENDATION_EVIDENCE_KINDS[number];

export interface MaterialCitation {
  materialId: string;
  version: number;
  entryId: string;
  frame: number;
  quote: string;
}

export interface Recommendation {
  tier: RecommendationTier;
  title: string;
  current: string;
  target: string;
  solution: string;
  tradeoff: string;
  citations?: MaterialCitation[];
  evidenceKind?: RecommendationEvidenceKind;
  videoFrames?: number[];
  evidenceIds: string[];
}

export type ProblemScope = 'local' | 'overall';

interface ProblemEvidence {
  scope?: ProblemScope;
  id: string;
  description: string;
  evidenceKind: RecommendationEvidenceKind;
  videoFrames: number[];
  citations: MaterialCitation[];
  evidenceIds: string[];
}

export type ExperienceProblem = ProblemEvidence & (
  | { importance: 'major' | 'minor' }
  | { title: string; type: string }
);

export function timeLabel(ms: number, showFraction = false) {
  const whole = Math.floor(ms / 1000);
  const minutes = String(Math.floor(whole / 60)).padStart(2, '0');
  const seconds = String(whole % 60).padStart(2, '0');
  return minutes + ':' + seconds + (showFraction && ms % 1000 ? '.' + Math.floor(ms % 1000 / 100) : '');
}

export function problemScopeLabel(scope?: ProblemScope) {
  if (scope === 'local') return '局部体验';
  if (scope === 'overall') return '整体体验';
}

export function problemTimeline(items: readonly ExperienceProblem[], frameTimes: Record<number, number> = {},
  sounds?: ReadonlyMap<string, Evidence>) {
  const timeline = items.map(item => {
    const frames = [...item.videoFrames, ...item.citations.map(ref => ref.frame)];
    const points = frames.map(frame => frameTimes[frame]).filter(us => Number.isSafeInteger(us) && us >= 0).map(us => us / 1000);
    for (const id of item.evidenceIds) {
      const sound = sounds?.get(id);
      if (sound) points.push(sound.startMs);
    }
    return { item, times: [...new Set(points)].sort((a, b) => a - b) };
  });
  timeline.sort((a, b) => (a.times[0] ?? Infinity) - (b.times[0] ?? Infinity));
  const groupOf = (item: ExperienceProblem) => 'importance' in item ? item.importance
    : item.scope === 'local' || item.scope === 'overall' ? item.scope : undefined;
  return (['local', 'overall', undefined, 'major', 'minor'] as const).map(key => ({
    scope: key === 'local' || key === 'overall' ? key : undefined,
    importance: key === 'major' || key === 'minor' ? key : undefined,
    rows: timeline.filter(({ item }) => groupOf(item) === key),
  })).filter(group => group.rows.length);
}

export const ISSUE_NOTE_LIMIT = 2000;

export interface SharedIssueItem {
  scope?: ProblemScope;
  id: string;
  title: string;
  type: string;
  description: string;
  images: string[];
  missingImages: number;
  note: string;
}

export interface SharedIssuePage {
  title: string;
  updatedAt: number;
  items: SharedIssueItem[];
}

export interface IssueEditorItem extends SharedIssueItem {
  selected: boolean;
}

export interface IssueEditorData {
  revision: number;
  title: string;
  items: IssueEditorItem[];
  url: string;
}

export type ProblemVersion = 2 | 3;

export function isProblemVersion(version: unknown): version is ProblemVersion {
  return version === 2 || version === 3;
}

export type ProblemSummary =
  | { version: ProblemVersion; status: 'complete'; modelId: string; overview: string; problems: ExperienceProblem[]; omitted?: OmittedRecommendation[] }
  | { version: ProblemVersion; status: 'failed' };

export type OmittedRecommendation = { id: string; reason: string };
export type ReviewCheck = { call: string; kind: 'invalid' | 'duplicate'; reason: string };

export type RecommendationSummary =
  | { status: 'complete'; modelId: string; overview: string; recommendations: Recommendation[]; omitted?: OmittedRecommendation[] }
  | { status: 'failed' };

export interface VideoUploadStatus {
  offset: number;
  size: number;
  digest?: string;
}

export interface LibraryVideo {
  id: string;
  fileName: string;
  alias: string;
  size: number;
  durationMs: number;
  mime: VideoMime;
  encoding?: typeof LIBRARY_VIDEO_ENCODING | null;
}

export interface LibraryPage {
  items: LibraryVideo[];
  hasNext: boolean;
}

export interface LibraryUploadStatus extends VideoUploadStatus {
  video?: LibraryVideo;
}

export interface ModelChoice {
  id: string;
  modelId: string;
  thinkingLevel?: ThinkingLevel;
}

export const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'auto'] as const;
export type ThinkingLevel = typeof THINKING_LEVELS[number];
export const DEFAULT_THINKING_LEVEL: ThinkingLevel = 'low';

export function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return typeof value === 'string' && THINKING_LEVELS.some(level => level === value);
}

export interface AnalysisModel {
  modelId: string;
  thinkingLevel: ThinkingLevel;
}

export interface RecordedModel {
  id?: string;
  modelId: string;
  thinkingLevel?: ThinkingLevel;
}

export interface AnalysisPlanChoice {
  stageModels?: AnalysisModel[];
  planId: string;
  version: number;
  name: string;
}

export interface ResearchRepair {
  reason: string;
  startedAt: number;
}

export interface ResearchLimits {
  softMs: number | null;
  hardMs: number | null;
  idleMs: number;
}

export interface AnalysisUsageUnit {
  sessionId: string;
  role: 'research' | 'author' | 'review' | 'observation';
  reviewRole?: 'fact' | 'grammar';
  label: string;
  round?: number;
  durationMs?: number;
  stats: ResearchStats;
}

export interface AnalysisUsageAttempt {
  id: string;
  status: AnalysisHistoryItem['status'];
  submittedAt: number;
  elapsedMs?: number;
  queueMs?: number;
  runMs?: number;
  stats: ResearchStats;
  units: AnalysisUsageUnit[];
}

export interface AnalysisUsage {
  attempts: AnalysisUsageAttempt[];
  cumulative: ResearchStats;
  totalRunMs?: number;
  totalElapsedMs?: number;
}

export interface ResearchStats {
  availability: 'complete' | 'partial' | 'missing';
  tokens: number;
  costUSD: number | null;
  unpriced: number;
  missingUsage: number;
  reminderLog?: (number | null)[];
  frames: number;
  distinctFrames: number;
  repeats: number;
  hotspots: { frame: number; timeMs: number; count: number }[];
  compactions: number;
}

export interface ResearchDraft {
  version: number;
  savedAt: number;
  content: string;
  observations?: string;
}

export interface AnalysisPlanProgress extends AnalysisPlanChoice {
  sourceSha256?: string;
  revision: number;
  stages: {
    id: string;
    label: string;
    status: import('./analysis-plans.js').PlanStageStatus | 'interrupted';
    reason?: string;
    repair?: ResearchRepair;
    reusedFrom?: string;
    sessionId?: string;
    nativeFile?: string;
    effectiveThinkingLevel?: ThinkingLevel;
    draftCount?: number;
    reminders?: { at: number; message: string }[];
    model: AnalysisModel;
    startedAt?: number;
    finishedAt?: number;
    materialId?: string;
  }[];
}

export interface AnalysisParameters {
  plan?: AnalysisPlanChoice;
  angles: { id: string; model?: RecordedModel }[];
  observationModel?: RecordedModel;
  commentaryModel?: RecordedModel;
  factModel?: RecordedModel;
  grammarModel?: RecordedModel;
  factFollow?: boolean;
  grammarFollow?: boolean;
  oneShot: boolean;
  commentaryAB?: boolean;
}

export type AnalysisParameterSnapshot = AnalysisParameters & { videoId: string };
export type AnalysisParameterPrefill = AnalysisParameters & { inferred: boolean; video?: LibraryVideo };

export interface ModelCapabilities {
  thinkingLevels: ThinkingLevel[];
  input: string[];
}

export interface ModelOption extends AnalysisModel {
  id: string;
  alias: string;
}

export interface ModelAlias extends ModelOption {
  allowedThinkingLevels: ThinkingLevel[];
}

export function availableThinkingLevels(model: ModelOption | ModelAlias): readonly ThinkingLevel[] {
  return 'allowedThinkingLevels' in model ? model.allowedThinkingLevels : [model.thinkingLevel];
}

export const TIER_MODEL_ROLES = ['observation', 'commentary', 'fact', 'grammar'] as const;
export type TierModelRole = typeof TIER_MODEL_ROLES[number];
export type TierModelDefault = { id: string; thinkingLevel?: ThinkingLevel };
export type TierModelDefaults = Record<string, Partial<Record<TierModelRole, TierModelDefault>>>;

export interface ModelSettings {
  defaultModelId: string;
  defaultThinkingLevel: ThinkingLevel;
  revision: number;
  models: ModelAlias[];
  tierDefaults?: TierModelDefaults;
}

export function tierModelChoice(settings: ModelSettings, planId: string, role: TierModelRole): ModelChoice | undefined {
  const choice = settings.tierDefaults?.[planId]?.[role];
  if (!choice) return;
  if (!choice.id) return { id: '', modelId: settings.defaultModelId, thinkingLevel: settings.defaultThinkingLevel };
  const model = settings.models.find(item => item.id === choice.id);
  if (!model) return;
  return { id: model.id, modelId: model.modelId, thinkingLevel: choice.thinkingLevel ?? model.thinkingLevel };
}

export const MAX_MODEL_OPTIONS = 30;
export const MAX_MODEL_ALIAS_LENGTH = 48;
export const MAX_MODEL_ID_LENGTH = 200;

export function isModelId(value: string): boolean {
  return value.length <= MAX_MODEL_ID_LENGTH && /^[a-z\d][a-z\d_-]*\/[a-z\d][a-z\d_./:@+-]*$/i.test(value);
}

export type EvidenceKind = 'frame' | 'dialogue' | 'music' | 'sound';
export type Phase = 'saving' | 'research' | 'queued' | 'video' | 'audio' | 'observing' | 'reacting' | 'auditing' | 'reauditing' | 'fact-review' | 'grammar-review' | 'synthesizing' | 'one-shot' | 'complete' | 'failed' | 'interrupted';

export function isAnalysisFinished(phase: Phase) {
  return phase === 'complete' || phase === 'failed' || phase === 'interrupted';
}

export interface ReviewAngle {
  id: string;
  name: string;
  label: string;
  color: string;
}

export interface Evidence {
  id: string;
  kind: EvidenceKind;
  startMs: number;
  endMs: number;
  observation: string;
}

export interface Review {
  personaId: string;
  modelId: string;
  text: string;
  evidenceIds: string[];
}

export interface AngleReviewResults {
  reviews: Review[];
  evidence: Evidence[];
}

export type AngleWorkflowResult = ({ status: 'complete' } & AngleReviewResults) | { status: 'failed' };

export type AngleWorkflowComparison =
  | { primary: 'A'; other: AngleWorkflowResult }
  | { primary: 'B'; other: { status: 'failed' } };

export interface AngleReport extends AngleReviewResults {
  kind: 'angle';
  angleComparison?: AngleWorkflowComparison;
  recommendationSummary?: RecommendationSummary;
  oneShotRecommendation?: RecommendationSummary;
  comparison?: RecommendationSummary & { experiment: typeof RECOMMENDATION_EXPERIMENT };
}

export interface CommentaryReport {
  reviewFrameTimesUs?: Record<number, number>;
  kind: 'commentary';
  evidence: Evidence[];
  commentary: (RecommendationSummary | ProblemSummary) & { readVideo?: boolean };
  comparison?: { commentary: RecommendationSummary; readVideo: boolean };
}

export type Report = AngleReport | CommentaryReport;

export interface JobView {
  plan?: AnalysisPlanProgress;
  reviewScope?: ProblemScope;
  materials?: Record<string, import('./analysis-plans.js').PlanMaterial>;
  id: string;
  phase: Phase;
  progress: number;
  warnings: string[];
  durationMs?: number;
  report?: Report;
  error?: string;
}

interface AnalysisQueueItem {
  plan?: AnalysisPlanChoice;
  id: string;
  fileName: string;
}

export interface AnalysisQueue {
  saving?: AnalysisQueueItem[];
  active: (AnalysisQueueItem & Pick<JobView, 'phase' | 'progress' | 'reviewScope'> & { stopping?: boolean }) | null;
  waiting: (AnalysisQueueItem & { position: number })[];
}

export type HistoryStatus = 'running' | 'complete' | 'failed' | 'interrupted';

interface HistoryEntry {
  id: string;
  startedAt: number;
  finishedAt?: number;
}

export interface AnalysisHistoryItem extends HistoryEntry {
  plan?: AnalysisPlanChoice;
  fileName: string;
  status: HistoryStatus | 'queued' | 'saving';
  durationMs?: number;
  sessionCount: number;
  hasResult: boolean;
  experiment?: typeof RECOMMENDATION_EXPERIMENT;
  preferredVariant?: PreferredVariant;
  angleExperiment?: typeof ANGLE_WORKFLOW_EXPERIMENT;
  anglePreference?: PreferredVariant;
  oneShotExperiment?: boolean;
  oneShotPreference?: PreferredVariant;
  commentaryAB?: boolean;
}

interface OmpRequestItem extends HistoryEntry {
  attempt: number;
  sentAt?: number;
  imageCount: number;
}

export interface OmpSessionItem extends OmpRequestItem {
  stage: 'observing' | 'reviewing' | 'synthesizing';
  label: string;
  model: string;
  thinkingLevel?: ThinkingLevel;
  effectiveThinkingLevel?: ThinkingLevel;
  batchCount?: number;
  variant?: PreferredVariant;
  parentSessionId?: string;
  readVideo?: boolean;
  status: HistoryStatus;
}

export type RewindInfo =
  | { available: false; reason: string }
  | { available: true; fileName: string; durationMs: number; plan: string; materialCount: number; model: AnalysisModel; commands: { ask: string; original: string } };

export interface AnalysisHistoryDetail extends AnalysisHistoryItem {
  canRewind?: boolean;
  canResume?: boolean;
  canRecheck?: boolean;
  resumedFrom?: string;
  resumedBy?: string;
  planProgress?: AnalysisPlanProgress;
  error?: string;
  warnings: string[];
  sessions: OmpSessionItem[];
}

interface OmpPayload {
  message: string;
  reply?: string;
  error?: string;
}

export interface VideoReviewIssue {
  kind: 'fact' | 'grammar';
  severity: 'major' | 'moderate' | 'minor';
  reason: string;
}

export interface VideoReviewFinding {
  id: string;
  verdict: 'supported' | 'contradicted' | 'insufficient';
  reason: string;
  basis: 'frame' | 'sequence' | 'audio';
  frames: number[];
  evidenceIds: string[];
  issues?: VideoReviewIssue[];
}

export type MaterialCorrection = Omit<MaterialCitation, 'quote'> & { reason: string };

export interface VideoReviewRound {
  role?: 'fact' | 'grammar';
  dispatch?: unknown;
  versions?: Record<string, number>;
  blocked?: Record<string, string>;
  grammarFindings?: { id: string; issues: VideoReviewIssue[] }[];
  call: string;
  exportUrl?: string;
  draft: unknown;
  frames: { frame: number; timeUs: number }[];
  frameCount?: number;
  corrections?: MaterialCorrection[];
  child?: string;
  model?: string;
  level?: string;
  findings?: VideoReviewFinding[];
  error?: string;
}

export interface OmpSessionDetail extends OmpSessionItem, OmpPayload {
  systemPrompt: string;
  workspace?: TestbenchWorkspace;
  videoReview?: {
    rounds: VideoReviewRound[];
    checks?: ReviewCheck[];
    diagnostics?: { confirmedRules: number; events: number; linkedPairs: number; candidatePairs: number };
    authorReads?: { call: string; frames: { frame: number; timeUs: number }[] }[];
    outcome?: string;
    published?: RecommendationSummary | ProblemSummary;
  };
  nativeSession?: { exportUrl: string; resumeCommand?: string };
  turns?: OmpTurnItem[];
}

export interface OmpTurnItem extends OmpRequestItem {
  batch: number;
  status: HistoryStatus | 'unsent';
}

export interface InspectedFrame {
  id: string;
  requestedMs: number;
  timeMs: number;
}

export interface FrameToolCall {
  id: string;
  request: unknown;
  frames?: InspectedFrame[];
  error?: string;
}

export interface ObserverToolCall {
  id: string;
  request: unknown;
  observerSessionId?: string;
  answer?: string;
  evidence?: Evidence[];
  error?: string;
}

export type OmpTurnDetail = OmpTurnItem & OmpPayload & { toolCalls?: FrameToolCall[]; observerCalls?: ObserverToolCall[] };

export interface AnalysisHistoryPage {
  items: AnalysisHistoryItem[];
  hasNext: boolean;
}

export type VideoMime = 'video/mp4' | 'video/webm';

export interface AnalysisReplay {
  fileName: string;
  job: JobView;
  videoUrl?: string;
  preferredVariant?: PreferredVariant;
  anglePreference?: PreferredVariant;
  oneShotPreference?: PreferredVariant;
}

export interface PersonaTemplateSelection {
  personaIds: string[];
  modelIds?: Record<string, string>;
  modelOptionIds?: Record<string, string>;
  observationModel?: ModelChoice;
}

export interface PersonaTemplate extends PersonaTemplateSelection {
  id: string;
  name: string;
  revision: number;
}

export const TESTBENCH_PATH = '/api/testbench';
export const TESTBENCH_MANUAL_MODEL = 'manual';
export const LIBRARY_SHELF = 'library';
export const DESCRIPTION_SHELF = 'descriptions';
export const SEGMENT_SHELF = 'video-segments';
export const SEGMENT_TEST = 'video-segmentation';
export const VIDEO_READING_TEST = 'video-reading';
export const ELEMENT_TEST = 'game-elements';
export const EVENT_TEST = 'key-events';
export const GAMEPLAY_TEST = 'gameplay-manual';
export const BEHAVIOR_TEST = 'player-behavior';
export const FEEDBACK_TEST = 'audiovisual-feedback';
export const INTERFACE_TEST = 'interface-extraction';

export const TESTBENCH_MATERIALS = {
  description: { name: '画面描述', shelf: DESCRIPTION_SHELF, extension: '.md', test: VIDEO_READING_TEST },
  segments: { name: '视频分段信息', shelf: SEGMENT_SHELF, extension: '.json', test: SEGMENT_TEST },
  elements: { name: '游戏元素图鉴', shelf: 'game-elements', extension: '.json', test: ELEMENT_TEST },
  interface: { name: '界面与教学信息', shelf: 'interface-info', extension: '.json', test: INTERFACE_TEST },
  behavior: { name: '玩家行为记录', shelf: 'player-behavior', extension: '.json', test: BEHAVIOR_TEST },
  feedback: { name: '视听反馈记录', shelf: 'audiovisual-feedback', extension: '.json', test: FEEDBACK_TEST },
  events: { name: '关键事件记录', shelf: 'key-events', extension: '.json', test: EVENT_TEST },
  gameplay: { name: '玩法说明书', shelf: 'gameplay-manual', extension: '.json', test: GAMEPLAY_TEST },
} as const;

export interface TestbenchShelf {
  id: string;
  name: string;
  fixed?: boolean;
}

export type TestbenchMaterialType = keyof typeof TESTBENCH_MATERIALS;

export type TestbenchInput =
  | { key: 'video'; purpose: string; type: 'video'; required: true }
  | { key: string; purpose: string; type: TestbenchMaterialType; required: boolean };

export type ActiveAnalysisTarget = 10 | 60;
export type AnalysisTarget = ActiveAnalysisTarget | 30 | null;

export interface AnalysisTier {
  planId: string;
  name: string;
  types: readonly TestbenchMaterialType[];
  targetMinutes?: AnalysisTarget;
}

type ActiveAnalysisTier = AnalysisTier & { targetMinutes?: ActiveAnalysisTarget };

const coreResearch = ['elements', 'interface', 'events', 'gameplay'] as const;
const standardResearch = [...coreResearch, 'feedback'] as const;
export const DEFAULT_ANALYSIS_TIER: ActiveAnalysisTier = {
  planId: 'af297c30-5b05-40e8-88c1-6ddc3ff424c1', name: '常规', types: ['segments', ...standardResearch],
};
export const ANALYSIS_TIERS: readonly ActiveAnalysisTier[] = [
  { planId: '19a6871b-21cb-4baf-ba29-478b75f31e35', name: 'Lite', types: ['segments', ...coreResearch] },
  DEFAULT_ANALYSIS_TIER,
  { planId: 'b6db97d1-b035-4c55-bcfd-0d8943dbfb23', name: 'Ultra',
    types: ['segments', 'description', ...standardResearch, 'behavior'] },
];

export function analysisTier(planId: string) {
  return ANALYSIS_TIERS.find(tier => tier.planId === planId);
}

export const QUICK_ANALYSIS_TIER: ActiveAnalysisTier = {
  planId: '25c4f947-bc9e-4418-aa57-d74abf0f1535', name: '速评', types: ['description'], targetMinutes: 10,
};
const sceneResearch = ['segments', 'description', 'elements', 'interface'] as const;
const fullResearch = [...sceneResearch, 'events', 'gameplay', 'feedback', 'behavior'] as const;
export const FULL_ANALYSIS_TIER: ActiveAnalysisTier = {
  planId: '370fa4fa-9989-42a6-976e-0a92824c5cef', name: '深评', targetMinutes: 60, types: fullResearch,
};
export const HOME_ANALYSIS_TIERS: readonly ActiveAnalysisTier[] = [
  QUICK_ANALYSIS_TIER,
  FULL_ANALYSIS_TIER,
];

export function homeAnalysisTier(planId: string) {
  return HOME_ANALYSIS_TIERS.find(tier => tier.planId === planId) ?? analysisTier(planId);
}

const LEGACY_HOME_ANALYSIS_TIERS: readonly AnalysisTier[] = [
  { planId: 'fa859239-c529-41af-94dd-fe453fd40d52', name: '深评', targetMinutes: 30, types: sceneResearch },
  { planId: '5aec00e1-d5b0-4d3f-ac24-a07788e602f3', name: '全量', targetMinutes: null, types: fullResearch },
  { planId: 'f9f7e8fc-69d8-4b2a-824a-eacf8e13136a', name: '60 分钟', targetMinutes: 60,
    types: [...sceneResearch, 'events', 'gameplay', 'feedback'] },
];

export function legacyHomeAnalysisTier(planId: string) {
  return LEGACY_HOME_ANALYSIS_TIERS.find(tier => tier.planId === planId);
}

export function tierSources(tier: AnalysisTier, inputs: TestbenchInput[]): Record<string, { stageId: string }> {
  return Object.fromEntries(inputs.flatMap(input => input.type !== 'video' && tier.types.includes(input.type)
    ? [[input.key, { stageId: input.type }]] : []));
}

export interface TestbenchDefinition {
  id: string;
  label: string;
  inputType: 'video';
  inputs: TestbenchInput[];
  outputType: TestbenchMaterialType;
  promptField: string;
  fields: { key: string; kind: 'model' | 'text'; label: string; optional?: boolean; defaultValue?: string }[];
}

export function tierStages(tier: AnalysisTier, model: ModelOption, definition: (testId: string) => TestbenchDefinition,
  shelves?: TestbenchShelf[]) {
  return tier.types.map(outputType => {
    const { test: testId, shelf, name } = TESTBENCH_MATERIALS[outputType];
    const outputShelf = shelves?.find(item => item.name === name)?.id ?? shelf;
    const { inputs, label, fields } = definition(testId);
    const values = Object.fromEntries(fields.filter(field => field.kind === 'text').map(field => [field.key, field.defaultValue ?? '']));
    return { id: outputType, testId, label, inputs, sources: tierSources(tier, inputs), outputType, outputShelf, model, values };
  });
}

export interface TestbenchConfig {
  inputShelf: string;
  inputShelves?: Record<string, string>;
  outputShelf: string;
  model: ModelOption;
  models?: ModelOption[];
  values: Record<string, string>;
  scorers?: TestbenchScorer[];
  scoringSystemPrompt?: string;
  promptScorers?: TestbenchPromptScorer[];
  promptScoringSystemPrompt?: string;
}

export interface PromptfooPrompt {
  label: string;
  raw: string;
  enabled: boolean;
}

export interface PromptfooSelection {
  prompts: PromptfooPrompt[];
  generators: ModelChoice[];
  videoIds: string[];
  scorers: string[];
  promptScorers: string[];
  promptCase: boolean;
  threshold: number;
  description: string;
}

export interface PromptfooWorkbench {
  yaml: string;
  revision: string | null;
  path: string;
  selection?: PromptfooSelection;
}

export interface TestbenchQuestion {
  scope?: 'any' | 'resource';
  objectId: string;
  objectName: string;
  required: string[];
  optional: string[];
}

export function matchingQuestions(questions: TestbenchQuestion[], resourceId: string) {
  return questions.filter(question => question.scope === 'any' || question.objectId === resourceId);
}

export interface TestbenchScorer {
  name: string;
  enabled: boolean;
  model: ModelOption;
  questions: TestbenchQuestion[];
}

export interface TestbenchPromptQuestion {
  required: string[];
  optional: string[];
}

interface TestbenchPromptScorerBase {
  name: string;
  enabled: boolean;
}

export type TestbenchPromptScorer =
  | (TestbenchPromptScorerBase & {
      kind: 'model';
      model: ModelOption;
      questions: TestbenchPromptQuestion[];
    })
  | (TestbenchPromptScorerBase & {
      kind: 'length';
      minLength: number;
      maxLength: number;
    })
  | (TestbenchPromptScorerBase & {
      kind: 'readability';
    });

export const TESTBENCH_BUILTIN_PROMPT_SCORERS = [
  { kind: 'length', name: '提示词字数', enabled: false, minLength: 0, maxLength: 20_000 },
  { kind: 'readability', name: '提示词可读性', enabled: false },
] as const satisfies readonly TestbenchPromptScorer[];

export interface TestbenchScoreSummary {
  id: string;
  name: string;
  status: 'waiting' | 'running' | 'complete' | 'failed';
  score?: number;
  error?: string;
  sessionExportUrl?: string;
  batchId?: string;
  batchCreatedAt?: number;
}

export interface TestbenchRescoreOption {
  id: string;
  name: string;
  modelId: string;
  source: 'saved' | 'original' | 'case';
  questionCount: number;
}

export interface TestbenchScoreResult {
  score: number;
  reason: string;
  questions: {
    id: string;
    criteria: { id: string; standard: string; required: boolean; met: boolean; reason: string }[];
  }[];
}

export interface TestbenchPromptMetric {
  label: string;
  value: string;
  threshold?: string;
}

export interface TestbenchPromptFinding {
  severity: 'critical' | 'warning' | 'info';
  message: string;
  line?: number;
  excerpt?: string;
  penalty?: number;
}

export interface TestbenchPromptScoreResult {
  score: number;
  reason: string;
  questions?: TestbenchScoreResult['questions'];
  metrics?: TestbenchPromptMetric[];
  findings?: TestbenchPromptFinding[];
}

export interface TestbenchScore extends TestbenchScoreSummary {
  modelId: string;
  source?: TestbenchRescoreOption['source'];
  caseId?: string;
  result?: TestbenchScoreResult;
}

export interface TestbenchPromptScoreSummary {
  id: string;
  name: string;
  kind: TestbenchPromptScorer['kind'] | 'structure' | 'duplication';
  status: 'waiting' | 'running' | 'complete' | 'failed';
  score?: number;
  error?: string;
  sessionExportUrl?: string;
}

export interface TestbenchPromptScore extends TestbenchPromptScoreSummary {
  modelId?: string;
  result?: TestbenchPromptScoreResult;
}

export interface TestbenchState {
  shelves: TestbenchShelf[];
  tests: (TestbenchDefinition & { config: TestbenchConfig })[];
  scoringSystemPrompt: string;
  promptScoringSystemPrompt: string;
  scoringObjects: TestbenchVideo[];
}

export type TestbenchVideo = Pick<LibraryVideo, 'id' | 'fileName' | 'alias' | 'durationMs'> & { size?: number; sourceSha256?: string };

export interface TestbenchRunSummary {
  parentId?: string | null;
  id: string;
  testId: string;
  outputShelf: string;
  createdAt: number;
  total: number;
  videoCount: number;
  modelCount: number;
  pending: number;
  complete: number;
  failed: number;
}

export interface TestbenchRunIO {
  inputs: (TestbenchInput & { shelfId?: string })[];
  outputType: TestbenchMaterialType;
}

export interface TestbenchWorkspace {
  sessionId: string;
  repair?: ResearchRepair;
  index: string;
  files: { path: string; key: string; materialId: string; version: number; purpose: string }[];
  reads: { path: string; success: boolean; callId: string; at: number; page?: number; pages?: number }[];
}

export interface TestbenchRun extends TestbenchRunSummary {
  io: TestbenchRunIO | null;
  config: TestbenchConfig;
  promptScores: TestbenchPromptScoreSummary[];
  items: {
    id: string;
    video: TestbenchVideo;
    model: ModelOption;
    dependencies: TestbenchDependency[] | null;
    workspaces: TestbenchWorkspace[];
    status: 'waiting' | 'running' | 'complete' | 'failed';
    error?: string;
    sessionExportUrl?: string;
    previousSessionExportUrls?: string[];
    scores: TestbenchScoreSummary[];
  }[];
}

export interface VideoSegment {
  startMs: number;
  endMs: number;
  title: string;
  summary: string;
}

export interface RecognitionObservation {
  frame: number;
  timeUs: number;
  scene: string;
  position: string;
  state: string;
  text?: string | null;
  teaching?: string;
}

export interface RecognitionEntry {
  id: string;
  name: string;
  appearance: string;
  role: '未知' | { frame: number; quote: string; sourceEntryId?: string };
  representativeFrame: number;
  observations: RecognitionObservation[];
}

export interface RecognitionMaterial {
  schemaVersion: 1;
  type: 'elements' | 'interface';
  videoId: string;
  sourceSha256?: string;
  durationMs: number;
  entries: RecognitionEntry[];
  adjustments?: { droppedEntries: number; droppedObservations: number; unknownRoles: number; unknownTeachings: number };
}

export interface EventObservation {
  phase: 'before' | 'during' | 'after';
  frame: number;
  timeUs: number;
  state: string;
  stateStatus: 'unverified_model_text';
}

export interface EventEntry {
  id: string;
  evidenceMode?: 'sampled' | 'continuous';
  title: string;
  titleStatus: 'unverified_model_text';
  verification: {
    frameTimes: 'checked';
    referenceIds: 'checked';
    input: 'unknown';
    causality: 'unknown';
    outcome: 'unknown';
  };
  timeUs: number;
  elements: { id: string; name: string }[];
  interface: { id: string; name: string }[];
  segments: { index: number; title: string }[];
  observations: EventObservation[];
  hypotheses: string[];
  questions: string[];
  clip: { startUs: number; endUs: number };
}

type EventSource = { materialId: string; version: number };

export interface EventMaterial {
  schemaVersion: 1;
  type: 'events';
  videoId: string;
  sourceSha256: string;
  durationMs: number;
  sources: { segments: EventSource; elements: EventSource; interface?: EventSource };
  entries: EventEntry[];
}

export const GAMEPLAY_CATEGORIES = { controls: '控制方式', interactions: '交互规则', goals: '关卡目标', loop: '核心循环' } as const;
export const GAMEPLAY_STATUSES = { confirmed: '已确认', hypothesis: '推测', unknown: '未知', refuted: '已否定' } as const;
export const GAMEPLAY_BASES = { text: '界面原文', pattern: '可见规律', inference: '推论' } as const;
export const GAMEPLAY_KINDS = { support: '支持', counter: '反例', context: '背景' } as const;

export interface GameplayFrame {
  frame: number;
  timeUs: number;
  events: { id: string; name: string; titleStatus: EventEntry['titleStatus'] }[];
  elements: { id: string; name: string }[];
  interface: { id: string; name: string; text?: string | null }[];
}

export interface GameplayEvidence extends GameplayFrame {
  kind: keyof typeof GAMEPLAY_KINDS;
  stateOrigin?: 'model' | 'human';
  state: string;
  segment: { index: number; title: string };
}

export interface GameplayRevision {
  parentId: string;
  rootId: string;
  ruleId: string;
  author: string;
  note: string;
  createdAt: number;
}

export interface GameplayRule {
  origin?: { kind: 'model'; independentlyVerified: false } | ({ kind: 'human' } & GameplayRevision);
  evidenceCheck?: 'same-frame-quotes' | 'separate-events' | 'references' | 'none';
  id: string;
  category: keyof typeof GAMEPLAY_CATEGORIES;
  status: keyof typeof GAMEPLAY_STATUSES;
  basis: keyof typeof GAMEPLAY_BASES;
  scope: string;
  claim: string;
  reason: string;
  check: string;
  observations: GameplayEvidence[];
}

export interface GameplayMaterial {
  schemaVersion: 1;
  type: 'gameplay';
  videoId: string;
  sourceSha256?: string;
  durationMs: number;
  sources: { segments: EventSource; elements: EventSource; interface: EventSource; events: EventSource; description?: EventSource };
  entries: GameplayRule[];
  adjustments?: { droppedRules: number; unknownRules: number; droppedReferences: number };
  revision?: GameplayRevision;
}

export interface GameplayReview {
  frames: (GameplayFrame & { imageId: string })[];
  previous?: GameplayRule;
  successorId?: string;
  cases: { id: string; sourceSha256: string; materialId: string; ruleId: string; scorer: TestbenchScorer }[];
}

export type EvidenceMaterial = RecognitionMaterial | EventMaterial | GameplayMaterial | BehaviorMaterial | FeedbackMaterial;

export interface TestbenchMaterialSummary {
  parentId?: string;
  testId: string;
  id: string;
  runId: string;
  shelfId: string;
  type: TestbenchMaterialType | 'unknown';
  version: number;
  legacy: boolean;
  video: TestbenchVideo;
  model: ModelOption;
  effectiveThinkingLevel: ThinkingLevel | null;
  createdAt: number;
}

export interface TestbenchMaterialPage {
  items: TestbenchMaterialSummary[];
  hasNext: boolean;
  snapshot: number;
}

export interface TestbenchDependency {
  key: string;
  purpose: string;
  material: TestbenchMaterialSummary;
}

export interface TestbenchPrompts {
  systemPrompt: string;
  initialPrompt: string;
}

export interface TestbenchMaterial extends TestbenchMaterialSummary {
  videoAvailable: boolean;
  segments?: VideoSegment[];
  recognition?: RecognitionMaterial;
  sourceMismatch?: boolean;
  playbackSha256?: string;
  unsupportedQuotes?: boolean;
  events?: EventMaterial;
  gameplay?: GameplayMaterial;
  review?: GameplayReview;
  eventDescriptions?: { materialId: string; version: number; entries: Pick<EventEntry, 'id' | 'observations'>[] };
  behavior?: BehaviorMaterial;
  feedback?: FeedbackMaterial;
  rawReply?: string;
  text: string;
  config: TestbenchConfig;
  prompts: TestbenchPrompts | null;
  dependencies: TestbenchDependency[] | null;
  workspaces: TestbenchWorkspace[];
  versions: TestbenchMaterialSummary[];
  sessionExportUrl?: string;
  promptScores: TestbenchPromptScore[];
  scores: TestbenchScore[];
}

export type TestbenchDescriptionSummary = TestbenchMaterialSummary;
export type TestbenchDescription = TestbenchMaterial;
