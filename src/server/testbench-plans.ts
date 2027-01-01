import type { DatabaseSync } from 'node:sqlite';
import type { PlanAttempt, PlanRun, PlanRunDetail, PlanRunSummary, PlanSnapshot, PlanStage, PlanUpdate, PlanVersionInfo } from '../analysis-plans.js';
import type { ModelOption, TestbenchMaterialSummary, TestbenchVideo } from '../contracts.js';
import { ANALYSIS_JOB_ID, analysisTier, HOME_ANALYSIS_TIERS, legacyHomeAnalysisTier, TESTBENCH_MATERIALS, tierSources } from '../contracts.js';
import { dependencies, downstream, initialStages, schedule, validateGraph } from './plan-scheduler.js';
import { InputError, record } from './process.js';
import { testbenchFlows } from './testbench-flows.js';
import type { PlanRecording } from './plan-recording.js';
import type { TestbenchFlow } from './testbench-flows.js';
import type { TestbenchMaterials } from './testbench-materials.js';

interface Resources {
  defaultShelves?: ReadonlyMap<string, string>;
  video(id: string): TestbenchVideo | undefined;
  materials: TestbenchMaterials;
  configure(flow: TestbenchFlow, value: Record<string, unknown>): Promise<{
    model: ModelOption; values: Record<string, string>; outputShelf: string;
  }>;
  recording(video: TestbenchVideo, signal: AbortSignal): Promise<PlanRecording>;
  execute(planRunId: string, stage: PlanStage, attempt: PlanAttempt, video: TestbenchVideo, source: string, signal: AbortSignal): Promise<TestbenchMaterialSummary>;
}

const uuid = new RegExp('^' + ANALYSIS_JOB_ID + '$');
const interrupted = '服务重启前未完成，可单独重跑。';

function requiredId(value: unknown) {
  if (typeof value !== 'string' || !uuid.test(value)) throw new InputError('方案或运行编号无效。');
  return value;
}

function versionNumber(value: unknown) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw new InputError('方案版本号无效。');
  return value;
}

function stageId(value: unknown) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(value) || Object.hasOwn(Object.prototype, value)) {
    throw new InputError('阶段编号无效。');
  }
  return value;
}

function fixedVideo(stages: PlanStage[]) {
  const ids = new Set(stages.flatMap(stage => Object.values(stage.sources).flatMap(source =>
    'material' in source ? [source.material.video.id] : [])));
  if (ids.size > 1) throw new InputError('固定物料必须来自同一录像。');
  return ids.values().next().value;
}

function validateTier({ planId, name, stages, version }: PlanSnapshot, shelves?: ReadonlyMap<string, string>) {
  const tier = analysisTier(planId);
  if (!tier) return;
  const valid = version > 1 && name === tier.name && stages.length === tier.types.length && tier.types.every((type, index) => {
    const stage = stages[index];
    const { test, shelf } = TESTBENCH_MATERIALS[type];
    if (stage.id !== type || stage.testId !== test || stage.outputType !== type || stage.outputShelf !== (shelves?.get(test) ?? shelf)) return false;
    const sources = tierSources(tier, stage.inputs);
    return Object.keys(sources).length === Object.keys(stage.sources).length
      && Object.entries(sources).every(([key, source]) => {
        const bound = stage.sources[key];
        return bound && 'stageId' in bound && bound.stageId === source.stageId;
      });
  });
  if (!valid) throw new InputError('内置档位的名称、阶段、依赖和输出货架不可更改。');
}

function fixedMaterials(snapshot: PlanSnapshot) {
  return snapshot.stages.flatMap(stage => Object.values(stage.sources)
    .flatMap(source => 'material' in source ? [source.material.id] : []));
}

function invalidate(run: PlanRun, id: string) {
  const affected = downstream(run.snapshot.stages, id);
  const parent = run.snapshot.stages.find(stage => stage.id === id)!;
  for (const state of run.stages) {
    if (affected.has(state.stageId) && (state.status === 'complete' || state.status === 'stale')) {
      state.status = 'stale';
      state.reason = '上游「' + parent.label + '」已更新，仍保留旧版产出，需重新生成。';
    }
  }
}

function resolvedInputs(run: PlanRun, stage: PlanStage) {
  const inputs: PlanAttempt['inputs'] = {};
  for (const [key, source] of Object.entries(stage.sources)) {
    if ('material' in source) inputs[key] = source.material;
    else {
      const parent = run.stages.find(item => item.stageId === source.stageId);
      const material = parent?.attempts.at(-1)?.output;
      if (parent?.status !== 'complete' || !material) return;
      inputs[key] = material;
    }
  }
  return inputs;
}

function matches(inputs: PlanAttempt['inputs'], ids: Record<string, unknown> | undefined) {
  return !!ids && Object.keys(ids).length === Object.keys(inputs).length
    && Object.entries(inputs).every(([key, item]) => ids[key] === item.id);
}

function inputIds(inputs: PlanAttempt['inputs']) {
  return Object.fromEntries(Object.entries(inputs).map(([key, item]) => [key, item.id]));
}

function markProduced(run: PlanRun, id: string) {
  const stage = run.snapshot.stages.find(stage => stage.id === id)!;
  const state = run.stages.find(state => state.stageId === id)!;
  const inputs = resolvedInputs(run, stage);
  if (!inputs || !matches(inputs, inputIds(state.attempts.at(-1)!.inputs))) {
    state.status = 'stale';
    state.reason = '本次重跑沿用原输入，上游已更新。';
  }
  invalidate(run, id);
}

export class TestbenchPlans {
  constructor(private readonly db: DatabaseSync, private readonly resources: Resources) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS analysis_plan_versions (
        plan_id TEXT NOT NULL, version INTEGER NOT NULL, name TEXT NOT NULL, created_at INTEGER NOT NULL,
        video_id TEXT, snapshot TEXT NOT NULL, verified INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(plan_id, version)
      );
      CREATE TABLE IF NOT EXISTS analysis_plan_publications (
        plan_id TEXT PRIMARY KEY, version INTEGER NOT NULL, name TEXT NOT NULL, published_at INTEGER NOT NULL,
        snapshot TEXT NOT NULL, FOREIGN KEY(plan_id, version) REFERENCES analysis_plan_versions(plan_id, version)
      );
      CREATE TABLE IF NOT EXISTS analysis_plan_runs (
        id TEXT PRIMARY KEY, plan_id TEXT NOT NULL, version INTEGER NOT NULL, video TEXT NOT NULL,
        started_at INTEGER NOT NULL, finished_at INTEGER, status TEXT NOT NULL, stages TEXT NOT NULL, source_sha256 TEXT,
        FOREIGN KEY(plan_id, version) REFERENCES analysis_plan_versions(plan_id, version)
      );
      CREATE INDEX IF NOT EXISTS plan_runs_version ON analysis_plan_runs(plan_id, version);
      CREATE TABLE IF NOT EXISTS analysis_plan_items (
        run_id TEXT PRIMARY KEY REFERENCES testbench_runs(id), plan_run_id TEXT NOT NULL REFERENCES analysis_plan_runs(id)
      );
    `);
    if (!db.prepare("SELECT 1 FROM pragma_table_info('analysis_plan_runs') WHERE name = 'source_sha256'").get()) {
      db.exec('ALTER TABLE analysis_plan_runs ADD COLUMN source_sha256 TEXT');
    }
  }

  versions(): PlanVersionInfo[] {
    const rows = this.db.prepare(`SELECT v.plan_id AS planId, v.version, v.name, v.created_at AS createdAt,
      v.video_id AS videoId, v.verified, p.version = v.version AS published
      FROM analysis_plan_versions v LEFT JOIN analysis_plan_publications p ON p.plan_id = v.plan_id
      ORDER BY v.rowid DESC`).all();
    return rows.map(row => ({ ...row, videoId: row.videoId ?? undefined,
      verified: !!row.verified, published: !!row.published })) as unknown as PlanVersionInfo[];
  }

  snapshot(planId: string, version: number): PlanSnapshot {
    const row = this.db.prepare('SELECT snapshot FROM analysis_plan_versions WHERE plan_id = ? AND version = ?')
      .get(requiredId(planId), versionNumber(version));
    if (!row) throw new InputError('找不到该方案版本。');
    return JSON.parse(row.snapshot as string);
  }

  async save(value: unknown): Promise<PlanSnapshot> {
    const body = record(value);
    const planId = requiredId(body?.planId);
    const home = HOME_ANALYSIS_TIERS.find(tier => tier.planId === planId) ?? legacyHomeAnalysisTier(planId);
    if (home) throw new InputError(home.name + '是首页内置方案，请另建方案。');
    const name = typeof body?.name === 'string' ? body.name.trim() : '';
    if (!name || [...name].length > 60 || /[\p{Cc}]/u.test(name)) throw new InputError('请输入 1 至 60 个字符的方案名。');
    if (!Array.isArray(body?.stages) || !body.stages.length || body.stages.length > 32) {
      throw new InputError('请设置 1 至 32 个阶段。');
    }
    const stages: PlanStage[] = [];
    for (const value of body.stages) {
      const item = record(value);
      const flow = typeof item?.testId === 'string' ? testbenchFlows.get(item.testId) : undefined;
      if (!item || !flow) throw new InputError('找不到该阶段的测试项。');
      const supplied = item.sources === undefined ? {} : record(item.sources);
      if (!supplied) throw new InputError('阶段输入无效。');
      const sources: PlanStage['sources'] = Object.create(null);
      for (const [key, input] of Object.entries(supplied)) {
        const source = record(input);
        if (typeof source?.stageId === 'string' && Object.keys(source).length === 1) {
          sources[key] = { stageId: stageId(source.stageId) };
        } else if (typeof source?.materialId === 'string' && typeof source.shelfId === 'string' && Object.keys(source).length === 2) {
          const material = this.resources.materials.find(source.materialId);
          if (!material || material.shelfId !== source.shelfId) throw new InputError('找不到指定货架的物料版本。');
          sources[key] = { material };
        } else throw new InputError('每个输入只能选择一个阶段或固定物料。');
      }
      const config = await this.resources.configure(flow, item);
      stages.push({ id: stageId(item.id), testId: flow.id, label: flow.label, inputs: flow.inputs, sources,
        outputType: flow.outputType, ...config });
    }
    validateGraph(stages, false, material => {
      const dependencies = this.resources.materials.dependencies(material.runId, material.id).get(material.id) ?? [];
      return Object.fromEntries(dependencies.map(item => [item.key, { material: item.material }]));
    });
    const videoId = fixedVideo(stages);
    if (videoId && (body.videoId !== videoId || !this.resources.video(videoId))) {
      throw new InputError('固定物料必须与所选录像一致。');
    }
    const latest = this.db.prepare('SELECT max(version) AS version FROM analysis_plan_versions WHERE plan_id = ?')
      .get(planId)!.version ?? 0;
    if (body.baseVersion !== latest) throw new InputError('方案已有新版本，请刷新后再保存。');
    const version = Math.max(Number(latest), analysisTier(planId) ? 1 : 0) + 1;
    const snapshot: PlanSnapshot = { schemaVersion: 1, planId, version, name, stages, createdAt: Date.now() };
    validateTier(snapshot, this.resources.defaultShelves);
    this.db.prepare(`INSERT INTO analysis_plan_versions (plan_id, version, name, created_at, video_id, snapshot)
      VALUES (?, ?, ?, ?, ?, ?)`).run(planId, snapshot.version, name, snapshot.createdAt, videoId ?? null, JSON.stringify(snapshot));
    return structuredClone(snapshot);
  }

  publish(value: unknown) {
    const body = record(value);
    const planId = requiredId(body?.planId);
    const version = versionNumber(body?.version);
    const snapshot = this.snapshot(planId, version);
    validateTier(snapshot, this.resources.defaultShelves);
    validateGraph(snapshot.stages, true);
    const result = this.db.prepare(`INSERT INTO analysis_plan_publications (plan_id, version, name, published_at, snapshot)
      SELECT plan_id, version, name, ?, snapshot FROM analysis_plan_versions WHERE plan_id = ? AND version = ? AND verified = 1
      ON CONFLICT(plan_id) DO UPDATE SET version = excluded.version, name = excluded.name,
        published_at = excluded.published_at, snapshot = excluded.snapshot`).run(Date.now(), planId, version);
    if (!result.changes) throw new InputError('请先完整运行并验证该版本。');
    return { planId, version };
  }

  runs(planId: string, version: number): PlanRunSummary[] {
    const rows = this.db.prepare(`SELECT id, plan_id AS planId, version, video, source_sha256 AS sourceSha256, started_at AS startedAt,
      finished_at AS finishedAt, status FROM analysis_plan_runs WHERE plan_id = ? AND version = ? ORDER BY rowid DESC`)
      .all(requiredId(planId), versionNumber(version));
    return rows.map(row => ({ ...row, video: JSON.parse(row.video as string), sourceSha256: row.sourceSha256 as string ?? undefined, finishedAt: row.finishedAt ?? undefined })) as PlanRunSummary[];
  }

  private load(id: string): PlanRun | undefined {
    const row = this.db.prepare(`SELECT plan_id AS planId, version, video, source_sha256 AS sourceSha256, started_at AS startedAt, finished_at AS finishedAt,
      status, stages FROM analysis_plan_runs WHERE id = ?`).get(requiredId(id));
    if (!row) return;
    return { ...row, id, video: JSON.parse(row.video as string), sourceSha256: row.sourceSha256 as string ?? undefined, finishedAt: row.finishedAt ?? undefined,
      stages: JSON.parse(row.stages as string), snapshot: this.snapshot(row.planId as string, row.version as number) } as PlanRun;
  }

  run(id: string): PlanRunDetail | undefined {
    const run = this.load(id);
    if (!run) return;
    const roots = new Map<string, Set<string>>();
    const allInputs = new Set(fixedMaterials(run.snapshot));
    for (const state of run.stages) {
      for (const attempt of state.attempts) {
        for (const input of Object.values(attempt.inputs)) allInputs.add(input.id);
      }
      const latest = state.attempts.at(-1);
      const previous = state.attempts.findLast(item => item.output);
      for (const attempt of new Set([latest, previous])) {
        for (const material of Object.values(attempt?.inputs ?? {})) {
          const owners = roots.get(material.id) ?? new Set<string>();
          owners.add(state.stageId);
          roots.set(material.id, owners);
        }
      }
    }
    const lineage = this.resources.materials.lineage([...allInputs]);
    const sources = new Map(lineage.map(item => [item.material.id, item]));
    const consumers = new Map<string, Set<string>>();
    const active = new Set(roots.keys());
    for (const child of active) {
      for (const id of Object.values(sources.get(child)?.inputs ?? {})) {
        active.add(id);
        const children = consumers.get(id) ?? new Set<string>();
        children.add(child);
        consumers.set(id, children);
      }
    }
    const updates: PlanUpdate[] = [];
    for (const { material: input } of lineage) {
      if (!active.has(input.id)) continue;
      const latest = this.resources.materials.newer(input.id);
      if (!latest) continue;
      const through = new Set([input.id]);
      const affected = new Set<string>();
      for (const id of through) {
        for (const next of consumers.get(id) ?? []) through.add(next);
        for (const owner of roots.get(id) ?? []) {
          affected.add(owner);
          for (const child of downstream(run.snapshot.stages, owner)) affected.add(child);
        }
      }
      through.delete(input.id);
      const external = [...through].filter(id => sources.get(id)?.plan?.runId !== run.id);
      updates.push({ input, latest, through: external, affected: run.stages
        .filter(item => affected.has(item.stageId) && item.attempts.length).map(item => item.stageId) });
    }
    const nextInputs = Object.fromEntries(run.snapshot.stages.flatMap(stage => {
      const inputs = resolvedInputs(run, stage);
      return inputs ? [[stage.id, inputs]] : [];
    }));
    return { ...run, updates, lineage, nextInputs };
  }

  start(id: string, value: unknown, signal: AbortSignal) {
    const body = record(value);
    const planId = requiredId(body?.planId);
    const version = versionNumber(body?.version);
    const existing = this.load(id);
    if (existing) {
      if (existing.planId !== planId || existing.version !== version || existing.video.id !== body?.videoId) {
        throw new InputError('运行编号已使用。');
      }
      return existing;
    }
    const snapshot = this.snapshot(planId, version);
    const video = typeof body?.videoId === 'string' && this.resources.video(body.videoId);
    if (!video || (fixedVideo(snapshot.stages) ?? video.id) !== video.id) throw new InputError('请选择与物料一致的资料库录像。');
    validateGraph(snapshot.stages);
    signal.throwIfAborted();
    const stages = initialStages(snapshot);
    const run: PlanRun = { id, planId, version, snapshot, video, startedAt: Date.now(), status: 'running', stages };
    this.db.prepare(`INSERT INTO analysis_plan_runs (id, plan_id, version, video, started_at, status, stages)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(id, planId, version, JSON.stringify(video), run.startedAt, run.status, JSON.stringify(stages));
    this.dispatch(run, signal);
    return structuredClone(run);
  }

  retry(id: string, value: unknown, signal: AbortSignal) {
    const run = this.load(id);
    if (!run || run.status === 'running') throw new InputError('请等待本轮运行结束。');
    const body = record(value);
    const target = run.stages.find(state => state.stageId === body?.stageId);
    if (!target || body?.attempt !== target.attempts.length) throw new InputError('阶段状态已更改，请刷新。');
    const { stages } = run.snapshot;
    validateGraph(stages);
    if (!run.sourceSha256) throw new InputError('此轮没有可核验的录像摘要，请新建运行。');
    if (!this.resources.video(run.video.id)) throw new InputError('原录像已移出资料库。');
    const stage = stages.find(item => item.id === target.stageId)!;
    const current = resolvedInputs(run, stage);
    if (!current) throw new InputError('请先完成上游阶段。');
    const previous = target.attempts.at(-1);
    const original = previous?.error ? previous.inputs : undefined;
    const mode = body.mode ?? 'current';
    if (mode !== 'current' && (mode !== 'original' || target.status !== 'failed' || !original)) {
      throw new InputError('请选择有效的阶段重跑方式。');
    }
    const inputs = mode === 'original' ? original! : current;
    const expected = body.inputIds === undefined ? {} : record(body.inputIds);
    if (!matches(inputs, expected)) throw new InputError('上游输入已更改，请刷新并确认物料版本。');
    signal.throwIfAborted();
    const children = downstream(stages, stage.id);
    for (const state of run.stages) {
      if (state === target || (children.has(state.stageId) && state.status === 'blocked')) {
        state.status = 'waiting';
        delete state.reason;
      }
    }
    run.status = 'running';
    delete run.finishedAt;
    this.persist(run);
    this.dispatch(run, signal, { stageId: stage.id, inputs });
    return structuredClone(run);
  }

  private persist(run: PlanRun) {
    this.db.prepare('UPDATE analysis_plan_runs SET status = ?, finished_at = ?, stages = ?, source_sha256 = ?, video = ? WHERE id = ?')
      .run(run.status, run.finishedAt ?? null, JSON.stringify(run.stages), run.sourceSha256 ?? null, JSON.stringify(run.video), run.id);
  }

  private finish(run: PlanRun) {
    for (const state of run.stages) {
      if (state.status !== 'running' && state.status !== 'waiting') continue;
      const attempt = state.status === 'running' && state.attempts.at(-1);
      if (attempt) {
        attempt.recoveredAt = Date.now();
        attempt.finishedAt = attempt.startedAt;
        const output = this.resources.materials.find(attempt.id);
        if (output) {
          attempt.output = output;
          state.status = 'complete';
          markProduced(run, state.stageId);
          continue;
        }
        attempt.error = interrupted;
      }
      state.status = 'failed';
      state.reason = interrupted;
    }
    for (const state of run.stages) {
      if (state.status !== 'failed' || state.reason !== interrupted || state.attempts.length) continue;
      const stage = run.snapshot.stages.find(stage => stage.id === state.stageId)!;
      if (dependencies(stage).some(parent => run.stages.find(item => item.stageId === parent)?.status !== 'complete')) {
        state.status = 'blocked';
        state.reason = '服务已重启，等待上游阶段重新完成。';
      }
    }
    run.finishedAt = Date.now();
    run.status = run.stages.some(state => state.status === 'failed' || state.status === 'blocked')
      ? 'failed' : run.stages.some(state => state.status === 'stale') ? 'stale' : 'complete';
    this.persist(run);
    if (run.status === 'complete' && run.sourceSha256 && run.stages.every(state =>
      state.attempts.at(-1)?.output && state.attempts.every(attempt => attempt.sourceSha256 === run.sourceSha256))) {
      this.db.prepare('UPDATE analysis_plan_versions SET verified = 1 WHERE plan_id = ? AND version = ?')
        .run(run.planId, run.version);
    }
  }

  recover() {
    for (const row of this.db.prepare("SELECT id FROM analysis_plan_runs WHERE status = 'running'").all()) {
      this.finish(this.load(row.id as string)!);
    }
  }

  private dispatch(run: PlanRun, signal: AbortSignal, retry?: { stageId: string; inputs: PlanAttempt['inputs'] }) {
    const work = async () => {
      const recording = await this.resources.recording(run.video, signal);
      try {
        const { sourceSha256 } = recording;
        if (run.sourceSha256 && run.sourceSha256 !== sourceSha256) {
          throw new InputError('录像内容已变更，不能继续本轮。请恢复原片或新建运行。');
        }
        run.sourceSha256 = sourceSha256;
        run.video = { ...run.video, sourceSha256 };
        this.persist(run);
        const lineage = this.resources.materials.lineage(fixedMaterials(run.snapshot));
        if (lineage.some(item => item.sourceSha256 && item.sourceSha256 !== sourceSha256)) {
          throw new InputError('固定物料或其上游与本次录像内容不匹配，请重新选择版本。');
        }
        await schedule({
          snapshot: run.snapshot, states: run.stages, signal, sourceSha256, retry,
          execute: (stage, attempt) => this.resources.execute(run.id, stage, attempt, run.video, recording.path, signal),
          changed: state => {
            if (state.status === 'complete') markProduced(run, state.stageId);
            this.persist(run);
          },
        });
      } finally {
        await recording.remove().catch(() => {});
      }
    };
    void work().catch(error => {
      for (const state of run.stages) {
        if (state.status !== 'waiting') continue;
        state.status = retry && state.stageId !== retry.stageId ? 'blocked' : 'failed';
        state.reason = signal.aborted ? '运行已中断，可单独重跑。'
          : error instanceof InputError ? error.message : '未能准备本轮录像，请新建运行。';
      }
    }).then(() => this.finish(run));
  }
}
