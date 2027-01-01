import { randomUUID } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { FULL_ANALYSIS_TIER, QUICK_ANALYSIS_TIER } from '../contracts.js';
import type { ExperimentConfig, ExperimentSet, ExperimentTrial } from '../experiments.js';
import { commentarySnapshot } from './analysis.js';
import { openAnalysisQueue } from './analysis-queue.js';
import type { AnalysisScheduler } from './analysis-queue.js';
import { recordingDigest, VideoArchive } from './archive.js';
import { experimentDefaults, parseExperiment, variant } from './experiment-config.js';
import { matchModel, suggestIssueMatches } from './experiment-matcher.js';
import { SuggestionQueue } from './experiment-suggestions.js';
import { checkUnclaimed, resumeRun } from './experiment-resume.js';
import { ExperimentStore, newRun, pairTrials } from './experiment-store.js';
import type { FrozenInputs, Run } from './experiment-store.js';
import { History } from './history.js';
import { defaultTierPlan, planChoice } from './home-plan.js';
import { HttpError } from './http.js';
import { applyRecordingGuidance } from './job-routes.js';
import { requireModelInput } from './model-selection.js';
import { InputError } from './process.js';
import { stageLimits } from './research-runtime.js';

function sourceDir(root: string, runId: string, videoId: string) {
  return join(root, 'inputs', runId, videoId);
}

async function freeze(history: History, root: string, id: string, config: ExperimentConfig, set: ExperimentSet, signal: AbortSignal) {
  const tier = config.mode === 'quick' ? QUICK_ANALYSIS_TIER : FULL_ANALYSIS_TIER;
  const models = experimentDefaults(history.models.read(), tier.planId);
  const prompts = history.prompts.read();
  const replaced = config.mode === 'quick' && config.kind === 'model' ? config.target : '';
  const vision = new Set<string>();
  const text = new Set<string>();
  if (replaced !== 'description') vision.add(models.observationModel.modelId);
  if (replaced !== 'local.author') vision.add(models.commentaryModel.modelId);
  if (replaced !== 'local.fact') vision.add(models.factModel.modelId);
  if (replaced !== 'local.grammar') text.add(models.grammarModel.modelId);
  for (const option of config.models) (config.target.endsWith('.grammar') ? text : vision).add(option.modelId);
  for (const model of vision) await requireModelInput(model, 'image', '实验模型需要支持图像输入。');
  for (const model of text) await requireModelInput(model, 'text', '文法审查模型需要支持文本输入。');
  const inputs: FrozenInputs = {};
  const { targetMinutes } = tier;
  const template = await commentarySnapshot(prompts, targetMinutes);
  const plan = defaultTierPlan(tier, models.observationModel);
  for (const video of set.videos) {
    signal.throwIfAborted();
    const upload = await history.library.stage(video.id, sourceDir(root, id, video.id));
    if (!upload || video.size !== upload.video.size || video.durationMs !== upload.video.durationMs || video.encoding !== upload.video.encoding) {
      throw new HttpError(409, '测试集中的录像已删除或发生变化。请更新测试集。');
    }
    const sourceSha256 = await recordingDigest(upload.path, signal);
    const snapshot = structuredClone(plan);
    const commentary = structuredClone(template);
    applyRecordingGuidance(video.durationMs, commentary, snapshot, true);
    const limits = stageLimits(snapshot, undefined, targetMinutes);
    inputs[video.id] = { ...models, prompts, reviewVersion: 3,
      research: { snapshot, limits, targetMinutes, video: { ...video, sourceSha256 }, commentary, sourceSha256 } };
  }
  return inputs;
}

function prepareTrial(run: Run, trial: ExperimentTrial, inputs: FrozenInputs) {
  const { config, trials } = run;
  const settings = structuredClone(inputs[trial.videoId]);
  const research = settings.research!;
  const baseline = trial.group === 0 ? undefined : trials.find(t => t.group === 0 && t.videoId === trial.videoId && t.repeat === trial.repeat);
  if (trial.group !== 0 && baseline?.status !== 'complete') throw new InputError('同轮基准未成功，缺少可复用的上游材料。');
  research.experiment = variant(config, trial.group, baseline?.id);
  if (trial.resumeId) research.experiment.resumeId = trial.resumeId;
  if (config.kind === 'model') {
    const stage = research.snapshot.stages.find(item => item.id === config.target);
    if (stage) stage.model = config.models[trial.group];
  }
  return settings;
}

export async function openExperiments(history: History, shutdown: AbortSignal) {
  const root = join(dirname(history.databasePath), 'experiments');
  const isolated = new History(join(root, 'history.sqlite'));
  const store = new ExperimentStore(join(root, 'bench.sqlite'));
  const queue = await openAnalysisQueue(isolated, root, shutdown);
  return new ExperimentRunner(root, history, isolated, queue, store, shutdown);
}

export class ExperimentRunner {
  private active?: Run;
  private working = false;
  readonly suggestions: SuggestionQueue;

  constructor(private readonly root: string, readonly history: History, readonly isolated: History, private readonly queue: AnalysisScheduler,
    readonly store: ExperimentStore, private readonly shutdown: AbortSignal) {
    this.suggestions = new SuggestionQueue(store, isolated, shutdown, (left, right, signal) =>
      suggestIssueMatches(left, right, signal, undefined, matchModel(history.models.read())));
  }

  async submit(value: unknown) {
    const config = parseExperiment(value, this.history.models.read());
    const set = this.store.sets().find(item => item.id === config.setId);
    if (!set) throw new HttpError(404, '找不到测试集。');
    const id = randomUUID();
    try {
      const inputs = await freeze(this.history, this.root, id, config, set, this.shutdown);
      this.shutdown.throwIfAborted();
      this.store.create(newRun(id, config, set), inputs);
    } catch (error) {
      await rm(join(this.root, 'inputs', id), { recursive: true, force: true });
      throw error;
    }
    this.start();
  }

  source(run: Run, videoId: string) {
    return new VideoArchive(sourceDir(this.root, run.id, videoId), '.mp4');
  }

  async resume(id: string, videoIds: string[]) {
    const parent = this.read(id);
    const { run, inputs } = resumeRun(parent, videoIds, this.store, this.isolated);
    try {
      for (const videoId of videoIds) {
        this.shutdown.throwIfAborted();
        const copy = this.source(run, videoId);
        const source = this.source(parent, videoId);
        const unavailable = '原实验的录像缺失或已改变，无法续跑。';
        if (!await source.has('upload')) throw new HttpError(409, unavailable);
        await copy.save('upload', source.path('upload'));
        if (await recordingDigest(copy.path('upload'), this.shutdown) !== inputs[videoId].research!.sourceSha256) {
          throw new HttpError(409, unavailable);
        }
      }
      this.shutdown.throwIfAborted();
      checkUnclaimed(this.store, id, videoIds);
      this.store.create(run, inputs);
    } catch (error) {
      await rm(join(this.root, 'inputs', run.id), { recursive: true, force: true });
      throw error;
    }
    this.start();
  }

  read(id: string) {
    return this.active?.id === id ? this.active : this.store.read(id);
  }

  cancel(id: string) {
    const run = this.read(id);
    if (run.status !== 'running' && run.status !== 'queued') throw new HttpError(409, '实验已结束。');
    run.status = 'cancelled';
    delete run.current;
    for (const trial of run.trials) {
      if (trial.status === 'running') this.queue.stop(trial.id);
      if (trial.status === 'waiting' || trial.status === 'running') trial.status = 'cancelled';
    }
    this.store.save(run);
  }

  start() {
    if (this.working || this.shutdown.aborted) return;
    this.working = true;
    void this.drain().catch(error => {
      console.error('测试台运行中断', error);
      if (this.shutdown.aborted) return;
      const retry = setTimeout(() => this.start(), 5000);
      retry.unref();
      this.shutdown.addEventListener('abort', () => clearTimeout(retry), { once: true });
    }).finally(() => {
      this.working = false;
      this.active = undefined;
      this.suggestions.start();
    });
  }

  private async drain() {
    while (!this.shutdown.aborted) {
      const id = this.store.pending();
      if (!id) return;
      let run: Run;
      try {
        run = this.active = this.store.read(id);
      } catch (error) {
        if (!(error instanceof HttpError) || error.status !== 409) throw error;
        continue;
      }
      let inputs: FrozenInputs;
      try {
        inputs = this.store.inputs(id);
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        run.status = 'failed';
        run.error = '实验输入快照无法读取，请复制配置重新运行。';
        delete run.current;
        this.store.save(run);
        continue;
      }
      run.status = 'running';
      this.store.save(run);
      for (const trial of run.trials) {
        if (this.shutdown.aborted || run.status !== 'running') break;
        if (trial.status !== 'waiting' && trial.status !== 'running') continue;
        trial.status = 'running';
        run.current = { group: trial.group, repeat: trial.repeat, videoId: trial.videoId, phase: 'queued', progress: 0 };
        this.store.save(run);
        try {
          await this.execute(run, trial, inputs);
        } catch (error) {
          if (this.shutdown.aborted) return;
          if (run.status !== 'running') break;
          trial.status = 'failed';
          trial.error = error instanceof Error ? error.message : '运行失败。';
        }
        if (this.shutdown.aborted) return;
        if (run.status !== 'running') break;
        delete run.current;
        run.completed = run.trials.filter(item => item.status === 'complete').length;
        run.failed = run.trials.filter(item => item.status === 'failed').length;
        this.store.save(run);
      }
      if (this.shutdown.aborted) return;
      if (run.status === 'running') pairTrials(run);
      this.store.complete(run);
      this.active = undefined;
      this.suggestions.start();
    }
  }

  private async execute(run: Run, trial: ExperimentTrial, inputs: FrozenInputs) {
    const { id } = trial;
    const settings = prepareTrial(run, trial, inputs);
    const { observationModel, commentaryModel, factModel, grammarModel } = settings;
    const { video, snapshot } = settings.research!;
    if (!this.isolated.getJob(id)) {
      await this.queue.admit(async directory => {
        const dir = join(directory, id);
        await mkdir(dir, { mode: 0o700 });
        let admitted = false;
        try {
          await new VideoArchive(dir, '.mp4').save('upload', this.source(run, video.id).path('upload'));
          if (run.status !== 'running' || this.shutdown.aborted) return;
          this.isolated.enqueueJob(id, video.alias || video.fileName, {
            videoId: video.id, plan: planChoice(snapshot), angles: [], observationModel, commentaryModel, factModel, grammarModel, oneShot: false,
          }, settings);
          admitted = true;
        } finally {
          if (!admitted) await rm(dir, { recursive: true, force: true });
        }
      });
    } else this.queue.start();
    if (run.status !== 'running' || this.shutdown.aborted) return;
    await new Promise<void>(resolve => {
      const finish = () => {
        unsubscribe();
        this.shutdown.removeEventListener('abort', finish);
        resolve();
      };
      const update = () => {
        const job = this.queue.live(id);
        if (run.current && job) Object.assign(run.current, { phase: job.phase, progress: job.progress });
        if (job && !['complete', 'failed', 'interrupted'].includes(job.phase)) return;
        const saved = this.isolated.getJob(id);
        if (!saved || !['running', 'queued', 'saving'].includes(saved.status)) finish();
      };
      const unsubscribe = this.queue.subscribe(id, update);
      this.shutdown.addEventListener('abort', finish, { once: true });
      update();
    });
    if (this.shutdown.aborted || run.status !== 'running') return;
    const result = this.isolated.getJob(id);
    const usage = await this.isolated.usage.summary(id).catch(() => undefined);
    if (this.shutdown.aborted || run.status !== 'running') return;
    trial.elapsedMs = usage?.totalRunMs;
    trial.tokens = usage?.cumulative.tokens;
    trial.cost = usage?.cumulative.costUSD ?? undefined;
    trial.partial = usage?.cumulative.availability !== 'complete' || Boolean(usage?.cumulative.unpriced);
    if (result?.status !== 'complete' || !result.hasResult) {
      const session = result?.sessions.findLast(item => item.status === 'failed');
      const detail = session && this.isolated.getSession(id, session.id);
      const reason = detail?.videoReview?.outcome || detail?.error;
      throw new InputError([result?.error || '报告生成失败。', reason && reason !== result?.error ? reason : ''].join(' ').trim());
    }
    trial.status = 'complete';
  }
}
