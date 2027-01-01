import type { ExperimentVariant } from '../experiments.js';
import { isDeepStrictEqual } from 'node:util';
import { isModelId, isProblemVersion, isThinkingLevel, PROMPT_TEMPLATE_KEYS, TESTBENCH_MATERIALS } from '../contracts.js';
import { validTiming } from './report-timing.js';
import { AnalysisUsageStore } from './analysis-usage.js';
import { PendingResults } from './pending-results.js';
import { parseRecord, record } from './process.js';
import { randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { CommentarySnapshot } from './analysis.js';
import type { CampaignSource } from '../campaign.js';
import type { PlanMaterial, PublishedPlan } from '../analysis-plans.js';
import type { AnalysisPlanChoice, AnalysisPlanProgress, AnalysisTarget, ResearchDraft, ResearchLimits, TestbenchVideo, TestbenchWorkspace } from '../contracts.js';
import { evidenceImage } from './testbench-recognition.js';
import { matchesRecording } from './plan-evidence.js';
import { commentaryDeadlineError } from './omp.js';
import { initialPlan, interruptPlan } from './home-plan.js';
import { ANGLE_WORKFLOW_EXPERIMENT, RECOMMENDATION_EXPERIMENT } from '../contracts.js';
import type {
  AnalysisHistoryDetail, AnalysisHistoryItem, AnalysisHistoryPage, AnalysisModel, AnalysisParameterSnapshot, FrameToolCall, HistoryStatus, InspectedFrame,
  JobView, ObserverToolCall, OmpSessionDetail, OmpSessionItem, OmpTurnDetail, OmpTurnItem,
  PreferredVariant, ProblemVersion, PromptTemplateSettings, Report, ThinkingLevel, VideoMime,
} from '../contracts.js';
import { PersonaTemplates } from './templates.js';
import { IssuePages } from './issue-pages.js';
import { ModelCatalog } from './models.js';
import { legacyRequestTemplates, PromptTemplateStore } from './prompt-templates.js';
import { VideoLibrary } from './library.js';
import { listPublishedPlans, readPublishedPlan } from './published-plans.js';
import { Testbench } from './testbench.js';

type SessionContext = Pick<OmpSessionItem, 'stage' | 'label' | 'model' | 'variant'> & { attempt?: number; thinkingLevel: ThinkingLevel; authorVideo?: boolean };
type PayloadRow = { message: string; reply?: string; error?: string };
export type QueuedAnalysisSettings = { defaultModel: AnalysisModel; observationModel: AnalysisModel; commentaryModel?: AnalysisModel;
  factModel?: AnalysisModel; grammarModel?: AnalysisModel;
  prompts: PromptTemplateSettings;
  commentaryAB?: boolean; reviewVersion?: 1 | ProblemVersion; research?: { snapshot: PublishedPlan; video: TestbenchVideo; sourceSha256: string;
    experiment?: ExperimentVariant; targetMinutes?: AnalysisTarget; limits?: Record<string, ResearchLimits>; commentary: CommentarySnapshot } };
type QueuedAnalysis = { plan?: AnalysisPlanProgress; id: string; fileName: string; settings: QueuedAnalysisSettings };

const pageSize = 25;
const belongsToJob = '(job_id = ? OR material_id IN (SELECT material_id FROM analysis_reused_materials WHERE job_id = ?))';

export function readResumeMaterials(db: DatabaseSync, id: string) {
  const rows = db.prepare('SELECT job_id, stage_id, material_id, data FROM analysis_materials WHERE ' + belongsToJob).all(id, id);
  return new Map(rows.map(row => [String(row.stage_id), {
    source: String(row.job_id), materialId: String(row.material_id), material: parseRecord(row.data) as PlanMaterial | undefined,
  }]));
}

export function completedProblemReport(db: DatabaseSync, id: string) {
  return db.prepare(`SELECT json_extract(report, '$.evidence') AS evidence, json_extract(report, '$.commentary.modelId') AS model,
    json_extract(report, '$.commentary.version') AS version
    FROM analysis_results WHERE job_id = ? AND json_valid(report) AND json_extract(report, '$.kind') = 'commentary'
    AND json_extract(report, '$.commentary.version') IN (2, 3) AND json_extract(report, '$.commentary.status') = 'complete'
    AND json_type(report, '$.commentary.problems') = 'array' AND json_extract(report, '$.comparison') IS NULL`).get(id);
}

const planField = "CASE WHEN json_valid(j.parameters) THEN json_extract(j.parameters, '$.plan') END AS planJson";
const jobFields = planField + ', j.id, j.file_name AS fileName, j.status, j.started_at AS startedAt,' +
  ' j.finished_at AS finishedAt, j.duration_ms AS durationMs,' +
  ' r.job_id AS recommendationJob, r.preferred_variant AS preferredVariant,' +
  ' a.job_id AS angleJob, a.preferred_variant AS anglePreference,' +
  ' o.job_id AS oneShotJob, o.preferred_variant AS oneShotPreference,' +
  " CASE WHEN json_valid(j.parameters) THEN json_extract(j.parameters, '$.commentaryAB') END AS commentaryAB," +
  ' (SELECT count(*) FROM omp_sessions WHERE job_id = j.id) AS sessionCount,' +
  ' EXISTS (SELECT 1 FROM analysis_results WHERE job_id = j.id) AS hasResult';
const jobsFrom = ' FROM analysis_history j LEFT JOIN recommendation_choices r ON r.job_id = j.id' +
  ' LEFT JOIN angle_workflow_choices a ON a.job_id = j.id' +
  ' LEFT JOIN one_shot_choices o ON o.job_id = j.id';
type JobRow = { planJson: string | null } & Omit<AnalysisHistoryItem, 'hasResult' | 'commentaryAB'> & { hasResult: number; commentaryAB: number | null;
  recommendationJob: string | null; angleJob: string | null; oneShotJob: string | null };
type SessionRow = Omit<OmpSessionItem, 'readVideo'> & { readVideo: number | null };
const sessionFields = 'id, stage, label, attempt, model, started_at AS startedAt,' +
  ' sent_at AS sentAt, finished_at AS finishedAt, status, batch_count AS batchCount,' +
  ' CASE WHEN batch_count IS NULL THEN image_count ELSE (SELECT COALESCE(SUM(t.image_count), 0)' +
  ' FROM omp_session_turns t WHERE t.session_id = omp_sessions.id AND t.sent_at IS NOT NULL) END AS imageCount,' +
  ' thinking_level AS thinkingLevel, effective_thinking_level AS effectiveThinkingLevel, variant, parent_session_id AS parentSessionId,' +
  ' read_video AS readVideo';
const turnFields = 'id, batch, attempt, status, started_at AS startedAt, sent_at AS sentAt,' +
  ' finished_at AS finishedAt, image_count AS imageCount';

function readPayload({ message, reply, error }: PayloadRow) {
  return { message, reply: reply ?? undefined, error: error ?? undefined };
}

export function queuedSettings(raw: string) {
  const settings = parseRecord(raw) as (QueuedAnalysisSettings & { requestTemplates?: true }) | undefined;
  if (!settings || !record(settings.prompts)) return;
  const { defaultModel, observationModel, commentaryModel = defaultModel } = settings;
  const models = [defaultModel, observationModel, commentaryModel];
  if (settings.factModel !== undefined) models.push(settings.factModel);
  if (settings.grammarModel !== undefined) models.push(settings.grammarModel);
  if (!models.every(model =>
    typeof model?.modelId === 'string' && isModelId(model.modelId) && isThinkingLevel(model.thinkingLevel))) return;
  if (!settings.requestTemplates) settings.prompts.requests = legacyRequestTemplates(settings.prompts.requests);
  if (!PROMPT_TEMPLATE_KEYS.every(key => typeof settings.prompts.templates?.[key] === 'string'
    && typeof settings.prompts.requests?.[key] === 'string')) return;
  const research = settings.research;
  if (isProblemVersion(settings.reviewVersion) && (!settings.factModel || !settings.grammarModel || !research?.commentary?.grammarDefinition
    || !research.commentary.definition || !research.commentary.authorVideo || research.commentary.evidenceVersion !== 2
    || research.commentary.hardMs !== null)) return;
  if (research !== undefined && (!research?.video || !research.commentary || !Array.isArray(research.snapshot?.stages)
    || !research.snapshot.stages.length || research.snapshot.stages.some(stage => !stage?.id || !stage.model))) return;
  if (research?.commentary.wholeGame !== undefined && (research.commentary.wholeGame !== true || settings.reviewVersion !== 3
    || (research.targetMinutes !== 30 && research.targetMinutes !== 60))) return;
  const local = research?.commentary.local;
  if (local !== undefined && (!research?.commentary.wholeGame || research.targetMinutes !== 60 || !local
    || ![local.author, local.definition, local.grammarDefinition].every(value => typeof value === 'string' && value.trim()))) return;
  if (research && !validTiming(research)) return;
  return settings;
}

export function readProgress(data: unknown) {
  const plan = parseRecord(data) as AnalysisPlanProgress | undefined;
  if (Array.isArray(plan?.stages) && plan.stages.length && plan.stages.every(stage => stage?.id && stage.model)) return plan;
}

function matchesProgress(settings: QueuedAnalysisSettings, plan: AnalysisPlanProgress | undefined, reused: Set<string>) {
  const research = settings.research;
  if (!research) return !plan && !reused.size;
  const { snapshot, sourceSha256 } = research;
  if (!plan || plan.planId !== snapshot.planId || plan.version !== snapshot.version || plan.sourceSha256 !== sourceSha256
    || plan.stages.length !== snapshot.stages.length) return false;
  return plan.stages.every((stage, index) => {
    const target = snapshot.stages[index];
    if (stage.id !== target.id || !isDeepStrictEqual(stage.model, target.model)) return false;
    if (stage.status === 'waiting') return !stage.reusedFrom && !stage.materialId;
    return stage.status === 'complete' && stage.reusedFrom && stage.materialId && reused.delete(stage.materialId);
  }) && !reused.size;
}

export class History {
  readonly databasePath: string;
  readonly usage: AnalysisUsageStore;
  readonly pending: PendingResults;
  private readonly db: DatabaseSync;
  private readonly sessionRoot: string;
  readonly templates: PersonaTemplates;
  readonly models: ModelCatalog;
  readonly issuePages: IssuePages;
  readonly prompts: PromptTemplateStore;
  readonly library: VideoLibrary;
  readonly testbench?: Testbench;
  private activeJobId?: string;

  constructor(path: string, dev = false) {
    this.databasePath = resolve(path);
    this.pending = new PendingResults(join(dirname(resolve(path)), 'analysis-pending'),
      ({ job, videoMime, finishedAt }) => this.finishJob(job, videoMime, finishedAt));
    this.sessionRoot = join(dirname(resolve(path)), 'omp-sessions');
    mkdirSync(dirname(path), { mode: 0o700, recursive: true });
    closeSync(openSync(path, 'a', 0o600));
    this.db = new DatabaseSync(path);
    if (this.db.prepare("SELECT 1 FROM pragma_table_info('omp_sessions') WHERE name = 'images'").get()
      || this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name IN ('analysis_experiments', 'analysis_experiment_choices', 'frame_sampling_settings')").get()) {
      this.db.close();
      throw new Error('请先运行 npm run migrate:history 完成历史归档。');
    }
    this.db.exec(
      'PRAGMA busy_timeout = 5000;' +
      'CREATE TABLE IF NOT EXISTS analysis_history (' +
      ' id TEXT PRIMARY KEY, file_name TEXT NOT NULL, status TEXT NOT NULL,' +
      ' started_at INTEGER NOT NULL, finished_at INTEGER, duration_ms INTEGER,' +
      ' warnings TEXT NOT NULL DEFAULT \'[]\', error TEXT' +
      ');' +
      'CREATE TABLE IF NOT EXISTS analysis_queue (' +
      ' sequence INTEGER PRIMARY KEY, job_id TEXT NOT NULL UNIQUE REFERENCES analysis_history(id), settings TEXT NOT NULL' +
      ');' +
      'CREATE TABLE IF NOT EXISTS omp_sessions (' +
      ' id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES analysis_history(id),' +
      ' stage TEXT NOT NULL, label TEXT NOT NULL, attempt INTEGER NOT NULL, model TEXT NOT NULL,' +
      ' started_at INTEGER NOT NULL, sent_at INTEGER, finished_at INTEGER, status TEXT NOT NULL,' +
      ' system_prompt TEXT NOT NULL, message TEXT NOT NULL, image_count INTEGER NOT NULL,' +
      ' reply TEXT, error TEXT, thinking_level TEXT, effective_thinking_level TEXT, batch_count INTEGER' +
      ');' +
      'CREATE INDEX IF NOT EXISTS omp_sessions_job_idx ON omp_sessions(job_id);' +
      'CREATE TABLE IF NOT EXISTS omp_session_turns (' +
      ' id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES omp_sessions(id),' +
      ' batch INTEGER NOT NULL, attempt INTEGER NOT NULL, status TEXT NOT NULL,' +
      ' started_at INTEGER NOT NULL, sent_at INTEGER, finished_at INTEGER,' +
      ' message TEXT NOT NULL, image_count INTEGER NOT NULL, reply TEXT, error TEXT,' +
      ' UNIQUE(session_id, batch, attempt)' +
      ');' +
      'CREATE TABLE IF NOT EXISTS analysis_results (' +
      ' job_id TEXT PRIMARY KEY REFERENCES analysis_history(id), report TEXT NOT NULL, video_mime TEXT' +
      ');' +
      'CREATE TABLE IF NOT EXISTS recommendation_choices (' +
      ' job_id TEXT PRIMARY KEY REFERENCES analysis_history(id),' +
      " preferred_variant TEXT CHECK (preferred_variant IN ('A', 'B')), preferred_at INTEGER" +
      ');' +
      'CREATE TABLE IF NOT EXISTS angle_workflow_choices (' +
      ' job_id TEXT PRIMARY KEY REFERENCES analysis_history(id),' +
      " preferred_variant TEXT CHECK (preferred_variant IN ('A', 'B')), preferred_at INTEGER" +
      ');' +
      'CREATE TABLE IF NOT EXISTS one_shot_choices (' +
      ' job_id TEXT PRIMARY KEY REFERENCES analysis_history(id),' +
      " preferred_variant TEXT CHECK (preferred_variant IN ('A', 'B'))" +
      ');' +
      'CREATE TABLE IF NOT EXISTS omp_attachments (' +
      ' request_id TEXT NOT NULL, ordinal INTEGER NOT NULL, image BLOB NOT NULL, PRIMARY KEY (request_id, ordinal)' +
      ');' +
      'CREATE TABLE IF NOT EXISTS omp_frame_tool_calls (' +
      ' id TEXT PRIMARY KEY, turn_id TEXT NOT NULL REFERENCES omp_session_turns(id), request TEXT NOT NULL,' +
      ' frames TEXT, image BLOB, error TEXT' +
      ');' +
      'CREATE INDEX IF NOT EXISTS omp_frame_tool_turn_idx ON omp_frame_tool_calls(turn_id);' +
      'CREATE TABLE IF NOT EXISTS omp_observer_tool_calls (' +
      ' id TEXT PRIMARY KEY, turn_id TEXT NOT NULL REFERENCES omp_session_turns(id), request TEXT NOT NULL,' +
      ' observer_session_id TEXT REFERENCES omp_sessions(id), answer TEXT, evidence TEXT, error TEXT' +
      ');' +
      'CREATE INDEX IF NOT EXISTS omp_observer_tool_turn_idx ON omp_observer_tool_calls(turn_id);',
    );
    if (!this.db.prepare("SELECT 1 FROM pragma_table_info('analysis_history') WHERE name = 'parameters'").get()) {
      this.db.exec('ALTER TABLE analysis_history ADD COLUMN parameters TEXT');
    }
    const sessionColumns = new Set(this.db.prepare("SELECT name FROM pragma_table_info('omp_sessions')").all().map(row => row.name));
    if (!sessionColumns.has('variant')) this.db.exec('ALTER TABLE omp_sessions ADD COLUMN variant TEXT');
    if (!sessionColumns.has('parent_session_id')) this.db.exec('ALTER TABLE omp_sessions ADD COLUMN parent_session_id TEXT REFERENCES omp_sessions(id)');
    if (!sessionColumns.has('native_file')) this.db.exec('ALTER TABLE omp_sessions ADD COLUMN native_file TEXT');
    if (!sessionColumns.has('native_video')) this.db.exec('ALTER TABLE omp_sessions ADD COLUMN native_video INTEGER');
    if (!sessionColumns.has('video_review')) this.db.exec('ALTER TABLE omp_sessions ADD COLUMN video_review TEXT');
    if (!sessionColumns.has('read_video')) this.db.exec('ALTER TABLE omp_sessions ADD COLUMN read_video INTEGER');
    if (!sessionColumns.has('workspace')) this.db.exec('ALTER TABLE omp_sessions ADD COLUMN workspace TEXT');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS analysis_queue_rejections (
        job_id TEXT PRIMARY KEY REFERENCES analysis_history(id) ON DELETE CASCADE, settings TEXT NOT NULL, progress TEXT
      );
      CREATE TABLE IF NOT EXISTS analysis_inputs (
        job_id TEXT PRIMARY KEY REFERENCES analysis_history(id) ON DELETE CASCADE, settings TEXT NOT NULL, progress TEXT
      );
      CREATE TABLE IF NOT EXISTS analysis_stage_drafts (
        job_id TEXT NOT NULL REFERENCES analysis_history(id) ON DELETE CASCADE, session_id TEXT NOT NULL,
        version INTEGER NOT NULL, saved_at INTEGER NOT NULL, content TEXT NOT NULL, observations TEXT,
        PRIMARY KEY(job_id, session_id, version)
      );
      CREATE TABLE IF NOT EXISTS analysis_materials (
        job_id TEXT NOT NULL REFERENCES analysis_history(id) ON DELETE CASCADE, stage_id TEXT NOT NULL, material_id TEXT NOT NULL UNIQUE,
        data TEXT NOT NULL, PRIMARY KEY(job_id, stage_id)
      );
      CREATE TABLE IF NOT EXISTS analysis_resumptions (
        job_id TEXT PRIMARY KEY REFERENCES analysis_history(id) ON DELETE CASCADE,
        parent_id TEXT NOT NULL UNIQUE REFERENCES analysis_history(id)
      );
      CREATE TABLE IF NOT EXISTS analysis_reused_materials (
        job_id TEXT NOT NULL REFERENCES analysis_resumptions(job_id) ON DELETE CASCADE,
        material_id TEXT NOT NULL REFERENCES analysis_materials(material_id), PRIMARY KEY(job_id, material_id)
      );
    `);
    this.usage = new AnalysisUsageStore(this.db, this.sessionRoot);
    this.templates = new PersonaTemplates(this.db);
    this.models = new ModelCatalog(this.db);
    this.issuePages = new IssuePages(this.db);
    this.prompts = new PromptTemplateStore(this.db);
    this.library = new VideoLibrary(this.db, join(dirname(path), 'video-library'));
    if (dev) this.testbench = new Testbench(this.db, this.library, this.models, dirname(resolve(path)));
  }

  analysisSnapshot(id: string): QueuedAnalysisSettings | undefined {
    const row = this.db.prepare('SELECT settings FROM analysis_inputs WHERE job_id = ?').get(id);
    if (row) return parseRecord(row.settings) as QueuedAnalysisSettings | undefined;
  }

  sourceDigest(id: string) {
    const row = this.db.prepare("SELECT CASE WHEN json_valid(settings) THEN json_extract(settings, '$.research.sourceSha256') END AS digest FROM analysis_inputs WHERE job_id = ?")
      .get(id);
    return typeof row?.digest === 'string' ? row.digest : undefined;
  }

  saveProgress(id: string, plan: AnalysisPlanProgress) {
    this.db.prepare('UPDATE analysis_inputs SET progress = ? WHERE job_id = ?').run(JSON.stringify(plan), id);
  }

  planProgress(id: string): AnalysisPlanProgress | undefined {
    const data = this.db.prepare('SELECT progress FROM analysis_inputs WHERE job_id = ?').get(id)?.progress;
    return readProgress(data);
  }

  saveDraft(id: string, session: string, content: string, observations?: string) {
    const row = this.db.prepare(`INSERT INTO analysis_stage_drafts (job_id, session_id, version, saved_at, content, observations)
      SELECT ?, ?, COALESCE(MAX(version), 0) + 1, ?, ?, ? FROM analysis_stage_drafts
      WHERE job_id = ? AND session_id = ? RETURNING version`).get(id, session, Date.now(), content, observations ?? null, id, session);
    return Number(row!.version);
  }

  stageDraft(id: string, session: string, version: number): ResearchDraft | undefined {
    const row = this.db.prepare(`SELECT version, saved_at AS savedAt, content, observations FROM analysis_stage_drafts
      WHERE job_id = ? AND session_id = ? AND version = ?`).get(id, session, version);
    if (row) return { version, savedAt: Number(row.savedAt), content: String(row.content),
      observations: typeof row.observations === 'string' ? row.observations : undefined };
  }

  saveMaterial(id: string, stageId: string, material: PlanMaterial) {
    this.db.prepare('INSERT INTO analysis_materials (job_id, stage_id, material_id, data) VALUES (?, ?, ?, ?)')
      .run(id, stageId, material.id, JSON.stringify(material));
  }

  stageFinal(id: string, session: string, stage: AnalysisPlanProgress['stages'][number]) {
    if (stage.status !== 'complete' || stage.materialId !== session || typeof stage.id !== 'string') return;
    const row = this.db.prepare(`SELECT job_id, data FROM analysis_materials
      WHERE ${belongsToJob} AND stage_id = ? AND material_id = ?`).get(id, id, stage.id, session);
    if (!row || row.job_id !== (stage.reusedFrom ?? id)) return;
    const material = parseRecord(row.data) as PlanMaterial | undefined;
    if (!material || material.id !== session || material.workspace && material.workspace.sessionId !== session) return;
    const { type, version, createdAt, text } = material;
    if (typeof type !== 'string' || !Object.hasOwn(TESTBENCH_MATERIALS, type) || !Number.isSafeInteger(version) || version < 1
      || !Number.isSafeInteger(createdAt) || createdAt < 0 || typeof text !== 'string' || !text.trim()) return;
    if (type !== 'description') {
      const content = parseRecord(text);
      if (type === 'segments') {
        if (!Array.isArray(content?.segments) || !content.segments.length) return;
      } else if (content?.type !== type || !Array.isArray(content.entries)) return;
    }
    return { id: material.id, type, version, createdAt, text };
  }

  researchSession(id: string, stageId: string, sessionId: string) {
    return this.db.prepare(`SELECT job_id AS source,
      CASE WHEN json_valid(data) THEN json_extract(data, '$.nativeFile') END AS fileName,
      CASE WHEN json_valid(data) THEN json_extract(data, '$.effectiveThinkingLevel') END AS level
      FROM analysis_materials WHERE ${belongsToJob} AND stage_id = ? AND material_id = ?`).get(id, id, stageId, sessionId);
  }

  resumeMaterials(id: string) {
    return readResumeMaterials(this.db, id);
  }

  materials(id: string): Record<string, PlanMaterial> {
    const result: Record<string, PlanMaterial> = Object.create(null);
    for (const [stage, { material, materialId }] of this.resumeMaterials(id)) {
      if (material?.id === materialId) result[stage] = material;
    }
    return result;
  }

  async materialImage(id: string, materialId: string, frame: number) {
    const row = this.db.prepare('SELECT job_id, data FROM analysis_materials WHERE ' + belongsToJob + ' AND material_id = ?').get(id, id, materialId);
    if (!row) return;
    const material = parseRecord(row.data) as PlanMaterial | undefined;
    if (!material) return;
    const hash = material.hashes?.[frame];
    if (hash && material.id === materialId && material.video.id === this.parameterSnapshot(id)?.videoId
      && matchesRecording(material, this.sourceDigest(id))) {
      return evidenceImage(join(this.ompWorkspace(row.job_id as string), 'research', materialId), frame, hash);
    }
  }

  enqueueJob(id: string, fileName: string, parameters: AnalysisParameterSnapshot, settings: QueuedAnalysisSettings,
    resume?: { parentId: string; progress: AnalysisPlanProgress }) {
    this.db.exec('BEGIN');
    try {
      this.db.prepare(
        "INSERT INTO analysis_history (id, file_name, status, started_at, parameters) VALUES (?, ?, 'queued', ?, ?)",
      ).run(id, fileName, Date.now(), JSON.stringify(parameters));
      const encoded = JSON.stringify({ ...settings, requestTemplates: true });
      this.db.prepare('INSERT INTO analysis_queue (job_id, settings) VALUES (?, ?)').run(id, encoded);
      const progress = settings.research ? JSON.stringify(resume?.progress ?? initialPlan(settings.research)) : null;
      this.db.prepare('INSERT INTO analysis_inputs (job_id, settings, progress) VALUES (?, ?, ?)').run(id, encoded, progress);
      if (resume) {
        this.db.prepare('INSERT INTO analysis_resumptions (job_id, parent_id) VALUES (?, ?)').run(id, resume.parentId);
        const reference = this.db.prepare('INSERT INTO analysis_reused_materials (job_id, material_id) ' +
          'SELECT ?, material_id FROM analysis_materials WHERE ' + belongsToJob + ' AND job_id = ? AND stage_id = ? AND material_id = ?');
        for (const stage of resume.progress.stages) {
          if (stage.reusedFrom && !reference.run(id, resume.parentId, resume.parentId, stage.reusedFrom, stage.id, stage.materialId!).changes) {
            throw new Error('无法引用原任务的物料。');
          }
        }
      }
      this.db.exec('COMMIT');
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
  }

  queuedJobs() {
    const rows = this.db.prepare('SELECT j.id, j.file_name AS fileName, ' + planField + ' FROM analysis_queue q' +
      ' JOIN analysis_history j ON j.id = q.job_id ORDER BY q.sequence').all() as { id: string; fileName: string; planJson?: string }[];
    return rows.map(({ planJson, ...job }) => planJson ? { ...job, plan: JSON.parse(planJson) as AnalysisPlanChoice } : job);
  }

  takeJob(rejected?: (id: string) => void): QueuedAnalysis | undefined {
    for (;;) {
      const item = this.db.prepare(`SELECT j.id, j.file_name AS fileName, q.settings, i.progress FROM analysis_queue q
        JOIN analysis_history j ON j.id = q.job_id LEFT JOIN analysis_inputs i ON i.job_id = q.job_id
        ORDER BY q.sequence LIMIT 1`).get() as
        { id: string; fileName: string; settings: string; progress: string | null } | undefined;
      if (!item) return;
      const settings = queuedSettings(item.settings);
      const plan = readProgress(item.progress);
      const reused = this.db.prepare('SELECT material_id FROM analysis_reused_materials WHERE job_id = ?').all(item.id);
      const valid = settings && (item.progress === null || plan)
        && matchesProgress(settings, plan, new Set(reused.map(row => String(row.material_id))));
      this.db.exec('BEGIN');
      try {
        if (valid) {
          this.db.prepare('INSERT OR IGNORE INTO analysis_inputs (job_id, settings) VALUES (?, ?)').run(item.id, JSON.stringify(settings));
          this.db.prepare("UPDATE analysis_history SET status = 'running' WHERE id = ?").run(item.id);
          this.usage.start(item.id);
        } else {
          this.db.prepare('INSERT INTO analysis_queue_rejections (job_id, settings, progress) VALUES (?, ?, ?)')
            .run(item.id, item.settings, item.progress);
          this.db.prepare('UPDATE analysis_inputs SET progress = NULL WHERE job_id = ?').run(item.id);
          this.db.prepare("UPDATE analysis_history SET status = 'failed', finished_at = ?, error = ? WHERE id = ?")
            .run(Date.now(), '排队配置损坏，已隔离该任务。请重新提交分析。', item.id);
        }
        this.db.prepare('DELETE FROM analysis_queue WHERE job_id = ?').run(item.id);
        this.db.exec('COMMIT');
      } catch (error) {
        if (this.db.isTransaction) this.db.exec('ROLLBACK');
        throw error;
      }
      if (valid) {
        this.activeJobId = item.id;
        return { id: item.id, fileName: item.fileName, settings, plan };
      }
      rejected?.(item.id);
    }
  }

  isRejected(id: string) {
    return Boolean(this.db.prepare('SELECT 1 FROM analysis_queue_rejections WHERE job_id = ?').get(id));
  }

  recoverAnalyses() {
    const running = this.db.prepare("SELECT id FROM analysis_history WHERE status = 'running'").all();
    this.pending.restore(new Set(running.map(row => String(row.id))));
    for (const id of this.pending.ids()) this.pending.retry(id);
    for (const row of this.db.prepare(`SELECT i.job_id, i.progress FROM analysis_inputs i JOIN analysis_history j ON j.id = i.job_id
      WHERE j.status = 'running' AND i.progress IS NOT NULL`).all()) {
      if (this.pending.warning(String(row.job_id))) continue;
      const plan = readProgress(row.progress);
      if (!plan) continue;
      for (const stage of plan.stages) {
        if (stage.status !== 'running' || !stage.sessionId) continue;
        const saved = this.db.prepare(`SELECT MAX(version) AS version FROM analysis_stage_drafts
          WHERE job_id = ? AND session_id = ?`).get(row.job_id, stage.sessionId);
        if (saved?.version) stage.draftCount = Number(saved.version);
        const material = this.db.prepare(`SELECT CASE WHEN json_valid(data) THEN json_extract(data, '$.createdAt') END AS created FROM analysis_materials
          WHERE job_id = ? AND stage_id = ? AND material_id = ?`).get(row.job_id, stage.id, stage.sessionId);
        if (material && typeof material.created === 'number') {
          stage.status = 'complete';
          stage.materialId = stage.sessionId;
          stage.finishedAt = Number(material.created);
        }
      }
      interruptPlan(plan);
      this.saveProgress(row.job_id as string, plan);
    }
    const interrupted = this.db.prepare(`UPDATE analysis_history SET status = 'interrupted', finished_at = ?, error = ?
      WHERE status = 'running' AND id NOT IN (SELECT value FROM json_each(?)) RETURNING id`)
      .all(Date.now(), '这次分析已中断。', JSON.stringify(this.pending.ids()));
    for (const { id } of interrupted) this.usage.markInterrupted(String(id));
  }

  publishedPlans() {
    return listPublishedPlans(this.db);
  }

  publishedPlan(planId: string) {
    return readPublishedPlan(this.db, planId);
  }

  parameterSnapshot(id: string): AnalysisParameterSnapshot | null | undefined {
    const row = this.db.prepare('SELECT parameters FROM analysis_history WHERE id = ?').get(id);
    if (row) return typeof row.parameters === 'string' ? JSON.parse(row.parameters) : null;
  }

  observationInputs(id: string) {
    return this.db.prepare(
      "SELECT message FROM omp_sessions WHERE job_id = ? AND stage = 'observing' AND parent_session_id IS NULL",
    ).all(id) as { message: string }[];
  }

  private finishJob(job: JobView, videoMime: VideoMime | undefined, finishedAt: number) {
    try {
      this.db.exec('BEGIN');
      this.db.prepare(
        'UPDATE analysis_history SET status = ?, finished_at = ?, duration_ms = ?, warnings = ?, error = ? WHERE id = ?',
      ).run(job.phase, finishedAt, job.durationMs ?? null, JSON.stringify(job.warnings), job.error ?? null, job.id);
      if (job.plan) this.saveProgress(job.id, job.plan);
      if (job.report) this.storeResult(job.id, job.report, videoMime);
      if (job.report?.kind === 'angle' && job.report.oneShotRecommendation) {
        this.db.prepare('INSERT OR IGNORE INTO one_shot_choices (job_id) VALUES (?)').run(job.id);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    } finally {
      if (this.activeJobId === job.id) this.activeJobId = undefined;
    }
    void this.usage.capture(job.id).catch(() => console.error('无法汇总本次用量。', job.id));
  }

  storeResult(id: string, report: Report, videoMime?: VideoMime) {
    this.db.prepare(
      'INSERT INTO analysis_results (job_id, report, video_mime) VALUES (?, ?, ?)' +
      ' ON CONFLICT (job_id) DO UPDATE SET report = excluded.report, video_mime = excluded.video_mime',
    ).run(id, JSON.stringify(report), videoMime ?? null);
  }

  savedReport(id: string): Report | undefined {
    const row = this.db.prepare('SELECT report FROM analysis_results WHERE job_id = ?').get(id);
    return row ? JSON.parse(row.report as string) : undefined;
  }

  campaignSources(id?: string) {
    return this.db.prepare(`SELECT j.id, j.file_name AS fileName, j.started_at AS startedAt, j.duration_ms AS durationMs
      FROM analysis_history j JOIN analysis_results r ON r.job_id = j.id
      WHERE ${id ? 'j.id = ? AND' : ''} j.status = 'complete' AND j.duration_ms > 0 AND r.video_mime IN ('video/mp4', 'video/webm')
        AND json_valid(report) AND json_extract(report, '$.kind') = 'commentary'
        AND json_extract(report, '$.commentary.version') IN (2, 3) AND json_extract(report, '$.commentary.status') = 'complete'
        AND length(trim(json_extract(report, '$.commentary.overview'))) > 0 AND json_array_length(report, '$.commentary.problems') > 0
        AND (json_type(report, '$.reviewFrameTimesUs') = 'object' OR json_array_length(report, '$.evidence') > 0)
      ORDER BY j.started_at DESC, j.rowid DESC`).all(...(id ? [id] : [])) as unknown as CampaignSource[];
  }

  saveOneShotPreference(id: string, preference: PreferredVariant) {
    const report = this.savedReport(id);
    if (report?.kind !== 'angle' || report.recommendationSummary?.status !== 'complete' || report.oneShotRecommendation?.status !== 'complete') return false;
    return this.db.prepare('UPDATE one_shot_choices SET preferred_variant = ? WHERE job_id = ?')
      .run(preference, id).changes > 0;
  }

  videoMime(id: string): VideoMime | undefined {
    const row = this.db.prepare('SELECT video_mime FROM analysis_results WHERE job_id = ?').get(id);
    if (row?.video_mime === 'video/mp4' || row?.video_mime === 'video/webm') return row.video_mime;
  }

  startSession(jobId: string, context: SessionContext, systemPrompt: string, message: string) {
    const id = randomUUID();
    this.db.prepare(
      'INSERT INTO omp_sessions' +
      ' (id, job_id, stage, label, attempt, model, thinking_level, started_at, status, system_prompt, message, image_count, variant, read_video)' +
      " VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, 0, ?, ?)",
    ).run(id, jobId, context.stage, context.label, context.attempt ?? 1, context.model, context.thinkingLevel, Date.now(),
      systemPrompt, message, context.variant ?? null, context.authorVideo ? 0 : null);
    return id;
  }

  ompWorkspace(jobId: string) {
    return join(this.sessionRoot, jobId);
  }

  markSent(id: string, level: ThinkingLevel | undefined, fileName: string | undefined, video: boolean) {
    this.db.prepare('UPDATE omp_sessions SET sent_at = ?, effective_thinking_level = ?, native_file = ?, native_video = ? WHERE id = ?')
      .run(Date.now(), level ?? null, fileName ?? null, Number(video), id);
  }

  saveWorkspace(id: string, workspace: TestbenchWorkspace) {
    this.db.prepare('UPDATE omp_sessions SET workspace = ? WHERE id = ?').run(JSON.stringify(workspace), id);
  }

  saveVideoReview(id: string, review: NonNullable<OmpSessionDetail['videoReview']>) {
    this.db.prepare('UPDATE omp_sessions SET video_review = ? WHERE id = ?').run(JSON.stringify(review), id);
  }

  markVideoRead(id: string) {
    this.db.prepare('UPDATE omp_sessions SET read_video = 1 WHERE id = ?').run(id);
  }

  nativeSession(jobId: string, sessionId: string) {
    const row = this.db.prepare(
      'SELECT native_file AS fileName, native_video AS video, model, status,' +
      ' COALESCE(effective_thinking_level, thinking_level) AS thinkingLevel' +
      ' FROM omp_sessions WHERE job_id = ? AND id = ? AND native_file IS NOT NULL',
    ).get(jobId, sessionId) as { fileName: string; video: number; model: string; status: HistoryStatus; thinkingLevel: ThinkingLevel } | undefined;
    if (row) return this.view(row, jobId);
  }

  frameToolImage(jobId: string, sessionId: string, turnId: string, id: string) {
    const row = this.db.prepare(
      'SELECT c.image FROM omp_frame_tool_calls c JOIN omp_session_turns t ON t.id = c.turn_id' +
      ' JOIN omp_sessions s ON s.id = t.session_id' +
      ' WHERE c.id = ? AND t.id = ? AND s.id = ? AND s.job_id = ?',
    ).get(id, turnId, sessionId, jobId);
    if (row?.image instanceof Uint8Array) return Buffer.from(row.image);
  }

  attachment(jobId: string, sessionId: string, turnId: string | undefined, ordinal: number) {
    const row = turnId ? this.db.prepare(
      'SELECT a.image FROM omp_attachments a JOIN omp_session_turns t ON t.id = a.request_id' +
      ' JOIN omp_sessions s ON s.id = t.session_id WHERE s.job_id = ? AND s.id = ? AND t.id = ? AND ordinal = ?',
    ).get(jobId, sessionId, turnId, ordinal) : this.db.prepare(
      'SELECT a.image FROM omp_attachments a JOIN omp_sessions s ON s.id = a.request_id' +
      ' WHERE s.job_id = ? AND s.id = ? AND ordinal = ?',
    ).get(jobId, sessionId, ordinal);
    if (row?.image instanceof Uint8Array) return Buffer.from(row.image);
  }

  startCommentaryRepair(sessionId: string, reply: string, error: string, message: string) {
    const id = randomUUID();
    const now = Date.now();
    this.db.exec('BEGIN');
    try {
      this.db.prepare(
        'INSERT INTO omp_session_turns (id, session_id, batch, attempt, status, started_at, sent_at, finished_at, message, image_count, reply, error)' +
        " SELECT ?, id, 1, 1, 'failed', started_at, sent_at, ?, message, image_count, ?, ? FROM omp_sessions WHERE id = ?",
      ).run(randomUUID(), now, reply, error, sessionId);
      this.db.prepare(
        'INSERT INTO omp_session_turns (id, session_id, batch, attempt, status, started_at, sent_at, message, image_count)' +
        " VALUES (?, ?, 1, 2, 'running', ?, ?, ?, 0)",
      ).run(id, sessionId, now, now, message);
      this.db.exec('COMMIT');
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
    return id;
  }

  finishSession(id: string, reply?: string, error?: string, repairId?: string, interrupted = false) {
    const result = [interrupted ? 'interrupted' : error ? 'failed' : 'complete', Date.now(), reply ?? null, error ?? null] as const;
    const session = this.db.prepare(
      'UPDATE omp_sessions SET status = ?, finished_at = ?, reply = ?, error = ? WHERE id = ?',
    );
    if (!repairId) {
      session.run(...result, id);
      return;
    }
    this.db.exec('BEGIN');
    try {
      this.db.prepare(
        'UPDATE omp_session_turns SET status = ?, finished_at = ?, reply = ?, error = ? WHERE id = ? AND session_id = ?',
      ).run(...result, repairId, id);
      session.run(...result, id);
      this.db.exec('COMMIT');
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
  }

  list(page: number): AnalysisHistoryPage {
    const rows = this.db.prepare(
      'SELECT ' + jobFields + jobsFrom + ' ORDER BY j.rowid DESC LIMIT ? OFFSET ?',
    ).all(pageSize + 1, (page - 1) * pageSize) as unknown as JobRow[];
    return {
      items: rows.slice(0, pageSize).map(row => this.jobView(row)),
      hasNext: rows.length > pageSize,
    };
  }

  commentaryRetryLimit(id: string) {
    const timedOutParent = this.db.prepare(
      "SELECT r.parent_id FROM analysis_resumptions r JOIN omp_sessions s ON s.job_id = r.parent_id " +
      "WHERE r.job_id = ? AND s.stage = 'synthesizing' AND s.status = 'failed' AND s.error = ? LIMIT 1",
    );
    const parent = timedOutParent.get(id, commentaryDeadlineError);
    if (!parent) return;
    return timedOutParent.get(parent.parent_id, commentaryDeadlineError) ? 1 : 3;
  }

  getJob(id: string): AnalysisHistoryDetail | undefined {
    const row = this.db.prepare(
      'SELECT ' + jobFields + ', j.error, j.warnings' + jobsFrom + ' WHERE j.id = ?',
    ).get(id) as (JobRow & { error?: string; warnings: string }) | undefined;
    if (!row) return;
    const { warnings, error, ...job } = row;
    const progress = job.planJson && this.planProgress(id);
    const resumedFrom = this.db.prepare('SELECT parent_id FROM analysis_resumptions WHERE job_id = ?').get(id)?.parent_id;
    const resumedBy = this.db.prepare('SELECT job_id FROM analysis_resumptions WHERE parent_id = ?').get(id)?.job_id;
    const rows = this.db.prepare(
      'SELECT ' + sessionFields + ' FROM omp_sessions WHERE job_id = ? ORDER BY rowid',
    ).all(id) as unknown as SessionRow[];
    const notices: string[] = JSON.parse(warnings);
    const warning = this.pending.warning(id);
    if (warning) notices.push(warning);
    return {
      ...this.jobView(job),
      ...(job.status === 'complete' && job.hasResult && completedProblemReport(this.db, id) ? { canRewind: true } : {}),
      ...(progress ? { planProgress: progress } : {}),
      ...(progress && !resumedBy && (job.status === 'failed' || job.status === 'interrupted') && this.sourceDigest(id) ? { canResume: true } : {}),
      ...(typeof resumedFrom === 'string' ? { resumedFrom } : {}),
      ...(typeof resumedBy === 'string' ? { resumedBy } : {}),
      error: error ?? undefined,
      warnings: notices,
      sessions: rows.map(session => this.sessionView(session, id)),
    };
  }

  getSession(jobId: string, sessionId: string): OmpSessionDetail | undefined {
    const row = this.db.prepare(
      'SELECT ' + sessionFields + ' , system_prompt AS systemPrompt, message, reply, error, video_review AS reviewJson, workspace' +
      ' FROM omp_sessions WHERE job_id = ? AND id = ?',
    ).get(jobId, sessionId) as (SessionRow & PayloadRow & { systemPrompt: string; reviewJson?: string; workspace?: string }) | undefined;
    if (!row) return;
    const { systemPrompt, message, reply, error, reviewJson, workspace, ...session } = row;
    const turns = (this.db.prepare(
      'SELECT ' + turnFields + ' FROM omp_session_turns WHERE session_id = ? ORDER BY batch, attempt',
    ).all(sessionId) as unknown as OmpTurnItem[]).map(turn => this.view(turn, jobId));
    return { ...this.sessionView(session, jobId), systemPrompt, workspace: workspace ? JSON.parse(workspace) : undefined,
      videoReview: reviewJson ? JSON.parse(reviewJson) : undefined, ...readPayload({ message, reply, error }),
      turns: session.batchCount != null || turns.length ? turns : undefined };
  }

  getTurn(jobId: string, sessionId: string, turnId: string): OmpTurnDetail | undefined {
    const row = this.db.prepare(
      'SELECT ' + turnFields + ', message, reply, error FROM omp_session_turns' +
      ' WHERE session_id = (SELECT id FROM omp_sessions WHERE id = ? AND job_id = ?) AND id = ?',
    ).get(sessionId, jobId, turnId) as (OmpTurnItem & PayloadRow) | undefined;
    if (!row) return;
    const { message, reply, error, ...turn } = row;
    const calls = this.db.prepare('SELECT id, request, frames, error FROM omp_frame_tool_calls WHERE turn_id = ? ORDER BY rowid')
      .all(turnId) as { id: string; request: string; frames: string | null; error: string | null }[];
    const toolCalls: FrameToolCall[] = calls.map(call => ({
      id: call.id, request: JSON.parse(call.request),
      frames: call.frames ? JSON.parse(call.frames) as InspectedFrame[] : undefined,
      error: call.error ?? (!call.frames && (this.activeJobId !== jobId || turn.status !== 'running') ? '补查已中断。' : undefined),
    }));
    const observerRows = this.db.prepare(
      'SELECT id, request, observer_session_id AS observerSessionId, answer, evidence, error FROM omp_observer_tool_calls WHERE turn_id = ? ORDER BY rowid',
    ).all(turnId) as { id: string; request: string; observerSessionId: string | null; answer: string | null; evidence: string | null; error: string | null }[];
    const observerCalls: ObserverToolCall[] = observerRows.map(call => ({
      id: call.id, request: JSON.parse(call.request), observerSessionId: call.observerSessionId ?? undefined,
      answer: call.answer ?? undefined, evidence: call.evidence ? JSON.parse(call.evidence) : undefined,
      error: call.error ?? (!call.answer && (this.activeJobId !== jobId || turn.status !== 'running') ? '画面观察已中断。' : undefined),
    }));
    return { ...this.view(turn, jobId), ...readPayload({ message, reply, error }),
      toolCalls: toolCalls.length ? toolCalls : undefined, observerCalls: observerCalls.length ? observerCalls : undefined };
  }

  private jobView({ recommendationJob, angleJob, oneShotJob, hasResult, commentaryAB, planJson, ...row }: JobRow): AnalysisHistoryItem {
    const view: AnalysisHistoryItem = { ...this.view(row, row.id), hasResult: Boolean(hasResult) };
    if (this.pending.warning(row.id)) view.status = 'saving';
    if (planJson) view.plan = JSON.parse(planJson);
    if (recommendationJob) view.experiment = RECOMMENDATION_EXPERIMENT;
    if (angleJob) view.angleExperiment = ANGLE_WORKFLOW_EXPERIMENT;
    if (oneShotJob) view.oneShotExperiment = true;
    if (commentaryAB) view.commentaryAB = true;
    return view;
  }

  private sessionView({ readVideo, ...row }: SessionRow, jobId: string): OmpSessionItem {
    return { ...this.view(row, jobId), ...(readVideo == null ? {} : { readVideo: Boolean(readVideo) }) };
  }

  private view<T extends { status: HistoryStatus | 'queued' | 'unsent' | 'saving' }>(row: T, jobId: string) {
    const view = Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null)) as T;
    if (view.status === 'running' && jobId !== this.activeJobId) view.status = 'interrupted';
    return view;
  }
}
