import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { PlanAttempt, PlanStage } from '../analysis-plans.js';
import { GAMEPLAY_TEST, LIBRARY_SHELF, LIBRARY_VIDEO_ID } from '../contracts.js';
import type { ModelOption, TestbenchConfig, TestbenchVideo } from '../contracts.js';
import { recordingDigest, VideoArchive } from './archive.js';
import type { VideoLibrary } from './library.js';
import type { ModelCatalog } from './models.js';
import { OmpError } from './omp.js';
import { pinRecording } from './plan-recording.js';
import { InputError, record } from './process.js';
import { initializeTestbench, interrupted, itemModel, transaction, videoRow } from './testbench-database.js';
import { testbenchFlows } from './testbench-flows.js';
import type { TestbenchFlow } from './testbench-flows.js';
import { gameplayCatalog } from './testbench-gameplay.js';
import { TestbenchGrading, type ScoreTask } from './testbench-grading.js';
import { TestbenchMaterials } from './testbench-materials.js';
import { TestbenchPlans } from './testbench-plans.js';
import { hasFrameEvidence, saveEvidence } from './testbench-recognition.js';
import { TestbenchResults } from './testbench-results.js';
import { TestbenchSettings } from './testbench-settings.js';
import { archiveWorkspace, TestbenchWorkspaces } from './testbench-workspace.js';

const videoId = new RegExp('^' + LIBRARY_VIDEO_ID + '$');
const recordingChanged = '无法确认录像与原运行一致，请恢复原文件或新建运行。';
const isRecognition = (flow: TestbenchFlow) => hasFrameEvidence(flow.outputType);
type StagedVideo = { path: string; video: TestbenchVideo };

export class Testbench {
  readonly plans: TestbenchPlans;
  private queue = Promise.resolve();
  private readonly settings: TestbenchSettings;
  private readonly results: TestbenchResults;
  private readonly grading: TestbenchGrading;
  private readonly materials: TestbenchMaterials;
  private readonly workspaces: TestbenchWorkspaces;
  private readonly directory: string;
  private readonly sessions: string;

  constructor(private readonly db: DatabaseSync, private readonly library: VideoLibrary,
    models: ModelCatalog, dataDirectory: string) {
    this.directory = join(dataDirectory, 'testbench-workspaces');
    this.sessions = join(dataDirectory, 'testbench-sessions');
    const defaultShelves = initializeTestbench(db);
    this.settings = new TestbenchSettings(db, library, models, defaultShelves);
    this.materials = transaction(this.db, () => new TestbenchMaterials(db));
    this.workspaces = new TestbenchWorkspaces(db);
    this.results = new TestbenchResults(db, library, this.sessions, this.materials, this.workspaces);
    this.grading = new TestbenchGrading(db, this.sessions, this.settings, this.results);
    this.plans = new TestbenchPlans(db, {
      defaultShelves,
      materials: this.materials,
      recording: (video, signal) => pinRecording(join(this.directory, 'plan-' + randomUUID()), async directory => {
        const staged = await this.library.stage(video.id, directory);
        if (!staged || staged.video.durationMs !== video.durationMs) throw new InputError('原录像已变更，请新建运行。');
        return staged.path;
      }, signal),
      video: id => this.library.videoResources(new Set([id]))[0],
      configure: (flow, item) => this.settings.configureStage(flow, item),
      execute: (...args) => this.executePlanStage(...args),
    });
  }

  async recover() {
    this.db.prepare("UPDATE testbench_run_items SET status = 'failed', error = ? WHERE status IN ('waiting', 'running')")
      .run(interrupted);
    this.grading.recover();
    this.plans.recover();
    await rm(this.directory, { force: true, recursive: true });
  }

  state() { return this.settings.state(); }
  shelves() { return this.settings.shelves(); }
  createShelf(value: unknown) { return this.settings.createShelf(value); }
  videos(id: string) { return this.settings.videos(id); }
  changeVideo(shelfId: string, id: string, add: boolean) { return this.settings.changeVideo(shelfId, id, add); }
  saveConfig(id: string, value: unknown) { return this.settings.saveConfig(id, value); }
  experiment(value: unknown, promptfoo = false) { return this.settings.experiment(value, promptfoo); }

  runs() { return this.results.runs(); }
  run(id: string) { return this.results.run(id); }
  sessionFile(runId: string, sessionId: string) { return this.results.sessionFile(runId, sessionId); }
  description(id: string) { return this.results.description(id); }
  image(id: string, videoId: string, frame: number) { return this.results.image(id, videoId, frame); }
  revise(id: string, requestId: string, value: unknown) { return this.results.revise(id, requestId, value); }

  addGameplayCase(id: string, caseId: string, value: unknown) {
    return this.results.addGameplayCase(id, caseId, value, model => this.settings.configuredModel(model));
  }

  descriptions(shelfId: string, page: number, videoId: string | null = null, type: string | null = null, snapshot?: number) {
    if (this.settings.shelfExists(shelfId)) return this.materials.list(shelfId, page, videoId, type, snapshot);
  }

  materialVideos(shelfId: string) {
    if (this.settings.shelfExists(shelfId)) return this.materials.videos(shelfId);
  }

  rescoreOptions(id: string) { return this.grading.rescoreOptions(id); }

  rescore(id: string, batchId: string, value: unknown, signal: AbortSignal) {
    return this.grading.rescore(id, batchId, value, signal, this.enqueue);
  }

  private readonly enqueue = (id: string, run: () => Promise<void>, fail: () => void) => {
    this.queue = this.queue.then(run).catch(fail).catch(error => {
      console.error('测试台无法保存失败状态。', id, error);
    });
  };

  retry(runId: string, itemId: string, retryId: string, signal: AbortSignal) {
    const row = this.db.prepare(`SELECT i.status, i.video, ${itemModel}, r.test_id AS testId, r.config
      FROM testbench_run_items i JOIN testbench_runs r ON r.id = i.run_id WHERE i.run_id = ? AND i.id = ?`)
      .get(runId, itemId) as { status: string; video: string; model: string; testId: string; config: string } | undefined;
    if (!row) return;
    if (this.db.prepare('SELECT 1 FROM analysis_plan_items WHERE run_id = ?').get(runId)) {
      throw new InputError('请在分析方案里重跑该阶段。');
    }
    const existing = this.db.prepare('SELECT item_id AS itemId FROM testbench_run_retries WHERE id = ?').get(retryId);
    if (existing) {
      if (existing.itemId !== itemId) throw new InputError('重跑编号已用于其他测试项。');
      return { id: retryId };
    }
    if (row.status !== 'failed') throw new InputError('只有失败的测试结果可以重跑。');
    if (this.db.prepare(`SELECT id FROM testbench_run_items WHERE id = ? UNION ALL SELECT id FROM testbench_scores WHERE id = ?
      UNION ALL SELECT id FROM testbench_prompt_scores WHERE id = ?`).get(retryId, retryId, retryId)) {
      throw new InputError('重跑编号已用于其他测试项。');
    }
    const flow = testbenchFlows.get(row.testId);
    if (!flow) throw new InputError('找不到该测试项。');
    const video = videoRow(row.video);
    const model = JSON.parse(row.model) as ModelOption;
    const config = JSON.parse(row.config) as TestbenchConfig;
    signal.throwIfAborted();
    transaction(this.db, () => {
      this.db.prepare('INSERT INTO testbench_run_retries (id, item_id) VALUES (?, ?)').run(retryId, itemId);
      this.db.prepare("UPDATE testbench_run_items SET status = 'waiting', error = NULL WHERE id = ?").run(itemId);
    });
    const staged = this.stageItems([{ id: retryId, video }], signal);
    this.enqueue(retryId, async () => {
      const stagedByItem = await staged;
      await this.execute(runId, { id: itemId, video, model }, stagedByItem.get(retryId), flow, config, signal, retryId);
    }, () => {
      this.db.prepare("UPDATE testbench_run_items SET status = 'failed', error = ? WHERE id = ? AND status IN ('waiting', 'running')")
        .run('本地服务未能完成测试。', itemId);
    });
    return { id: retryId };
  }

  async start(id: string, value: unknown, signal: AbortSignal) {
    const exists = this.db.prepare('SELECT 1 FROM testbench_runs WHERE id = ?');
    if (exists.get(id)) return this.run(id);
    const input = record(value);
    const flow = typeof input?.testId === 'string' ? testbenchFlows.get(input.testId) : undefined;
    if (!flow) throw new InputError('找不到该测试项。');
    const config = await this.settings.validateConfig(flow, input?.config);
    if (exists.get(id)) return this.run(id);
    const videos = this.videos(config.inputShelf) ?? [];
    const ids = input?.videoIds;
    if (!Array.isArray(ids) || !ids.length || !ids.every(item => typeof item === 'string' && videoId.test(item))) {
      throw new InputError('请选择要运行的视频。');
    }
    const selected = new Set(ids);
    const chosen = videos.filter(video => selected.has(video.id));
    if (chosen.length !== selected.size) throw new InputError('有视频已移出当前货架，请重新选择。');
    signal.throwIfAborted();
    const models = config.models ?? [config.model];
    const resolved = this.materials.resolve(flow, config, chosen, input?.materialIds);
    for (const { video, bindings } of resolved) {
      const framed = bindings.filter(binding => hasFrameEvidence(binding.type));
      if (!framed.length && !isRecognition(flow)) continue;
      const checked = await this.library.inspectRecording(video.id, async path => {
        if (isRecognition(flow)) video.sourceSha256 = await recordingDigest(path, signal);
        for (const binding of framed) await this.materials.verifyRecording(path, video.id, binding.materialId, signal);
        return true;
      });
      if (!checked) throw new InputError('未能读取资料库中的视频。');
    }
    if (exists.get(id)) return this.run(id);
    signal.throwIfAborted();
    const items = resolved.flatMap(({ video, bindings }) => models.map(model => ({ id: randomUUID(), video, bindings, model })));
    const promptScores = transaction(this.db, () => {
      this.db.prepare('INSERT INTO testbench_runs VALUES (?, ?, ?, ?, ?)')
        .run(id, flow.id, config.outputShelf, JSON.stringify(config), Date.now());
      const insert = this.db.prepare("INSERT INTO testbench_run_items (id, run_id, video, model, status) VALUES (?, ?, ?, ?, 'waiting')");
      for (const item of items) insert.run(item.id, id, JSON.stringify(item.video), JSON.stringify(item.model));
      this.materials.pin(id, flow, config, items);
      if (flow.id === GAMEPLAY_TEST) {
        for (const { video, id: itemId } of items) gameplayCatalog(video, this.materials.pinned(id, itemId, video.id, flow), undefined, video.sourceSha256);
      }
      return this.grading.preparePrompts(id, config, config.values[flow.promptField]);
    });
    const staged = this.stageItems(items, signal);
    this.enqueue(id, async () => {
      await this.grading.run(promptScores, signal);
      const stagedByItem = await staged;
      for (const item of items) await this.execute(id, item, stagedByItem.get(item.id), flow, config, signal);
    }, () => {
      this.db.prepare("UPDATE testbench_run_items SET status = 'failed', error = ? WHERE run_id = ? AND status IN ('waiting', 'running')")
        .run('本地服务未能完成测试。', id);
      this.grading.failRun(id);
    });
    return this.run(id);
  }

  private async executePlanStage(planRunId: string, stage: PlanStage, attempt: PlanAttempt, video: TestbenchVideo, source: string, signal: AbortSignal) {
    const flow = testbenchFlows.get(stage.testId)!;
    const { id, runId, inputs } = attempt;
    const model = stage.model;
    const config: TestbenchConfig = {
      inputShelf: LIBRARY_SHELF, outputShelf: stage.outputShelf, model, values: stage.values,
      inputShelves: Object.fromEntries(Object.entries(inputs).map(([key, input]) => [key, input.shelfId])),
    };
    const selected = Object.fromEntries(Object.entries(inputs).map(([key, input]) => [key, input.id]));
    const [{ bindings }] = this.materials.resolve(flow, config, [video], { [video.id]: selected });
    transaction(this.db, () => {
      this.db.prepare('INSERT INTO testbench_runs VALUES (?, ?, ?, ?, ?)')
        .run(runId, flow.id, config.outputShelf, JSON.stringify(config), attempt.startedAt);
      this.db.prepare('INSERT INTO analysis_plan_items (run_id, plan_run_id) VALUES (?, ?)').run(runId, planRunId);
      this.db.prepare("INSERT INTO testbench_run_items (id, run_id, video, model, status) VALUES (?, ?, ?, ?, 'waiting')")
        .run(id, runId, JSON.stringify(video), JSON.stringify(model));
      this.materials.pin(runId, flow, config, [{ id, bindings }]);
    });
    const archive = new VideoArchive(join(this.directory, id), '.mp4');
    const staged = await archive.save('upload', source).then(() => ({ video, path: archive.path('upload') }), () => undefined);
    await this.execute(runId, { id, video, model }, staged, flow, config, signal);
    const output = this.materials.find(id);
    if (output) return output;
    const error = this.db.prepare('SELECT error FROM testbench_run_items WHERE id = ?').get(id)?.error;
    throw new InputError(typeof error === 'string' ? error : '阶段没有生成物料。');
  }

  private async stageItems(items: { id: string; video: TestbenchVideo }[], signal: AbortSignal) {
    const stagedByItem = new Map<string, StagedVideo>();
    const sources = new Map<string, StagedVideo | undefined>();
    for (const { id, video } of items) {
      if (signal.aborted) break;
      const workspace = join(this.directory, id);
      if (!sources.has(video.id)) {
        const staged = await this.library.stage(video.id, workspace).catch(() => undefined);
        sources.set(video.id, staged);
        if (staged) stagedByItem.set(id, staged);
        continue;
      }
      const source = sources.get(video.id);
      if (!source) continue;
      try {
        const staged = new VideoArchive(workspace, '.mp4');
        await staged.save('upload', source.path);
        stagedByItem.set(id, { path: staged.path('upload'), video: source.video });
      } catch {
        continue;
      }
    }
    return stagedByItem;
  }

  private async execute(runId: string, { id, video, model }: { id: string; video: TestbenchVideo; model: ModelOption }, staged: StagedVideo | undefined,
    flow: TestbenchFlow, config: TestbenchConfig, signal: AbortSignal, retryId?: string) {
    const sessionId = retryId ?? id;
    const workspace = join(this.directory, sessionId);
    let scores: ScoreTask[];
    let archived: string | undefined;
    try {
      if (signal.aborted) throw new InputError(interrupted);
      if (!staged) throw new InputError('未能读取资料库中的视频。');
      const { path, video: current } = staged;
      const expectedDigest = video.sourceSha256 ?? (isRecognition(flow) ? video.id : undefined);
      if (expectedDigest !== undefined && (video.durationMs !== current.durationMs || (video.size !== undefined && video.size !== current.size)
        || await recordingDigest(path, signal) !== expectedDigest)) {
        throw new InputError(recordingChanged);
      }
      this.db.prepare("UPDATE testbench_run_items SET status = 'running' WHERE id = ?").run(id);
      const materials = await this.materials.load(runId, id, video.id, flow, path, signal);
      const sourceSha256 = expectedDigest ?? await recordingDigest(path, signal);
      const materialAccess = await this.workspaces.prepare(workspace, sessionId, id, video, materials);
      const sessionDirectory = join(this.sessions, sessionId);
      const result = await flow.run({
        video, materials, materialAccess, path, workspace, sessionId, sessionDirectory, totalTimeout: false,
        model, values: config.values, signal,
        onRepair: repair => this.workspaces.recordRepair(sessionId, repair),
        recordSession: fileName => {
          const table = retryId ? 'testbench_run_retries' : 'testbench_run_items';
          this.db.prepare(`UPDATE ${table} SET native_file = ? WHERE id = ?`).run(fileName, sessionId);
        },
      });
      if (result.recognition && result.recognition.sourceSha256 !== expectedDigest) {
        throw new InputError(recordingChanged);
      }
      const hashes = result.recognition ? await saveEvidence(path, workspace, result.recognition, signal) : undefined;
      signal.throwIfAborted();
      await archiveWorkspace(workspace, sessionDirectory, flow.outputType, result.text);
      archived = join(sessionDirectory, 'workspace');
      signal.throwIfAborted();
      scores = transaction(this.db, () => {
        this.db.prepare('INSERT INTO testbench_descriptions VALUES (?, ?, ?, ?, ?)')
          .run(id, config.outputShelf, Date.now(), result.text, result.effectiveThinkingLevel ?? null);
        if (hashes) this.db.prepare('INSERT INTO testbench_recognitions (item_id, session_id, reply, hashes) VALUES (?, ?, ?, ?)')
          .run(id, sessionId, result.rawReply!, JSON.stringify(hashes));
        this.materials.publish(id, config.outputShelf, video.id, flow.id, flow.outputType, model, result.prompts, sourceSha256);
        this.db.prepare("UPDATE testbench_run_items SET status = 'complete' WHERE id = ?").run(id);
        return this.grading.prepareOutput(id, video.id, config, result.text);
      });
    } catch (error) {
      if (archived) await rm(archived, { force: true, recursive: true }).catch(() => {});
      const message = signal.aborted ? interrupted : error instanceof OmpError || error instanceof InputError
        ? error.message : '本地服务未能完成测试。';
      this.db.prepare("UPDATE testbench_run_items SET status = 'failed', error = ? WHERE id = ?").run(message, id);
      return;
    } finally {
      await rm(workspace, { force: true, recursive: true }).catch(() => {});
    }
    await this.grading.run(scores, signal);
  }
}
