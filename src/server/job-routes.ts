import { randomUUID } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import { join } from 'node:path';
import { homeAnalysisTier, ANALYSIS_JOB_ID, COMMENTARY_MODEL_HEADER, DEFAULT_ANALYSIS_TIER, FACT_MODEL_HEADER, GRAMMAR_MODEL_HEADER,
  isAnalysisFinished, isLongRecording, JOB_ID_HEADER, OBSERVATION_MODEL_HEADER, PLAN_HEADER, tierModelChoice } from '../contracts.js';
import type { JobView, TierModelRole } from '../contracts.js';
import { commentarySnapshot } from './analysis.js';
import { savedJobView } from './analysis-queue.js';
import type { AnalysisScheduler } from './analysis-queue.js';
import { recordingDigest } from './archive.js';
import type { History } from './history.js';
import { defaultTierPlan, initialPlan, planChoice } from './home-plan.js';
import { HttpError, notFound, reject, send } from './http.js';
import type { WebRequest } from './http.js';
import { libraryReference } from './library-routes.js';
import { modelCatalog, readModelChoice, requireImageInput, requireModel, requireModelInput } from './model-selection.js';
import { reviewAngles } from './personas.js';
import { InputError, parseRecord } from './process.js';
import { stageLimits } from './research-runtime.js';

const validId = new RegExp('^' + ANALYSIS_JOB_ID + '$');

function jobProgress({ id, phase, progress, warnings, durationMs, error, plan, reviewScope }: JobView) {
  return { id, phase, progress, warnings, durationMs, error, plan, reviewScope };
}

export function applyRecordingGuidance(durationMs: number, commentary: Awaited<ReturnType<typeof commentarySnapshot>>,
  snapshot: ReturnType<typeof defaultTierPlan>, builtIn: boolean) {
  if (isLongRecording(durationMs)) {
    const guidance = '\n长录像须对照前、中、后段。按原片帧号引用具体场景。不同关卡或局次分别核对。不能把抽样中的现象说成全程表现。';
    commentary.author += guidance;
    if (commentary.local) commentary.local.author += guidance;
    if (builtIn) {
      for (const stage of snapshot.stages) {
        stage.values.initialPrompt += '\n这是长录像。覆盖前、中、后段，优先对照不同阶段和玩法变化。沿用原片时间和帧号。不要推测取样间隔内的过程。';
      }
    }
  }
}

export function jobRoutes(history: History, queue: AnalysisScheduler, signal: AbortSignal) {
  const acceptingJobs = new Map<string, { uploadId: string; plan: { planId: string; version: number }; ready: Promise<JobView> }>();

  async function createJob(request: WebRequest) {
    const { req, res } = request;
    const uploadId = libraryReference(request);
    const header = req.headers[JOB_ID_HEADER];
    if (header !== undefined && (typeof header !== 'string' || !validId.test(header))) {
      reject(400, '分析任务编号无效。');
    }
    const id = header ?? randomUUID();
    const headerPlan = req.headers[PLAN_HEADER];
    const selected = parseRecord(headerPlan);
    if (headerPlan !== undefined && (!selected || typeof selected.planId !== 'string' || !validId.test(selected.planId)
      || typeof selected.version !== 'number' || !Number.isSafeInteger(selected.version) || selected.version < 1
      || Object.keys(selected).length !== 2)) reject(400, '分析方案选择无效。');
    const planId = selected ? selected.planId as string : DEFAULT_ANALYSIS_TIER.planId;
    const samePlan = (plan?: { planId: string; version: number }) => plan
      ? plan.planId === planId && (!selected || plan.version === selected.version)
      : !selected;
    const pending = acceptingJobs.get(id);
    if (pending) {
      if (pending.uploadId !== uploadId || !samePlan(pending.plan)) reject(409, '分析任务编号已使用。');
      const job = await pending.ready;
      if (!res.destroyed) send(res, 202, jobProgress(queue.live(id) ?? job));
      return;
    }
    const previous = history.getJob(id);
    if (previous) {
      if (history.parameterSnapshot(id)?.videoId !== uploadId || !samePlan(previous.plan)) reject(409, '分析任务编号已使用。');
      return send(res, 202, jobProgress(queue.live(id) ?? savedJobView(previous)));
    }

    const published = history.publishedPlan(planId);
    const tier = homeAnalysisTier(planId);
    if ((!published && !tier) || (selected && selected.version !== (published?.version ?? 1))) {
      reject(409, '方案版本已变更或已取消发布，请重新选择。');
    }
    const settings = history.models.read();
    const catalog = modelCatalog(settings);
    const { modelId: defaultModelId, thinkingLevel: defaultThinkingLevel } = catalog.get('')!;
    const defaultModel = { modelId: defaultModelId, thinkingLevel: defaultThinkingLevel };
    const prompts = history.prompts.read();
    const fallback = { ...defaultModel, id: '' };
    function selectedModel(role: TierModelRole, name: string, label: string, fallbackModel = fallback) {
      const header = req.headers[name];
      if (header === undefined && (published || !settings.tierDefaults?.[planId]?.[role])) return { model: fallbackModel, follow: true };
      const stale = label + '模型已更改或删除，请重新选择。';
      const selected = parseRecord(header);
      const choice = header === undefined ? tierModelChoice(settings, planId, role) : readModelChoice(selected);
      if (!choice && header === undefined) reject(409, stale);
      if (!choice) reject(400, label + '模型选择无效。');
      const model = { id: choice.id, ...requireModel(catalog, choice, stale, true) };
      const follow = selected?.follow === true;
      if (follow && (model.id !== fallbackModel.id || model.modelId !== fallbackModel.modelId
        || model.thinkingLevel !== fallbackModel.thinkingLevel)) reject(409, stale);
      return { model, follow };
    }
    const { model: observationModel } = selectedModel('observation', OBSERVATION_MODEL_HEADER, '画面观察');
    const { model: commentaryModel } = selectedModel('commentary', COMMENTARY_MODEL_HEADER, '评论输出');
    const { model: factModel, follow: factFollow } = selectedModel('fact', FACT_MODEL_HEADER, '事实审查', published ? fallback : observationModel);
    const { model: grammarModel, follow: grammarFollow } = selectedModel('grammar', GRAMMAR_MODEL_HEADER, '文法审查', commentaryModel);
    const snapshot = published ?? defaultTierPlan(tier!, { ...observationModel, alias: catalog.get(observationModel.id)!.alias });
    const plan = planChoice(snapshot);
    const ready = queue.admit(async (queueDirectory): Promise<JobView> => {
      if (signal.aborted) reject(503, '服务正在停止，请重试。');
      if (!published && observationModel.modelId !== commentaryModel.modelId) await requireImageInput(observationModel.modelId, true);
      await requireImageInput(commentaryModel.modelId, true, '评论输出模型须支持图像输入。');
      await requireImageInput(factModel.modelId, true, '事实审查模型须支持图像输入。');
      await requireModelInput(grammarModel.modelId, 'text', '文法审查模型须支持文本输入。', true);
      const dir = join(queueDirectory, id);
      let staged = false;
      try {
        await mkdir(dir, { mode: 0o700 });
        staged = true;
        const upload = await history.library.stage(uploadId, dir);
        if (!upload) reject(404, '找不到资料库中的视频。');
        if (signal.aborted) reject(503, '服务正在停止，请重试。');
        const sourceSha256 = await recordingDigest(upload.path, signal);
        const targetMinutes = published ? undefined : tier?.targetMinutes;
        const commentary = await commentarySnapshot(prompts, targetMinutes);
        applyRecordingGuidance(upload.video.durationMs, commentary, snapshot, !published);
        const limits = stageLimits(snapshot, undefined, targetMinutes);
        const research = { snapshot, limits, targetMinutes, video: { ...upload.video, sourceSha256 }, commentary, sourceSha256 };
        if (signal.aborted) reject(503, '服务正在停止，请重试。');
        if (history.publishedPlan(planId)?.version !== published?.version) {
          reject(409, '方案版本已变更或已取消发布，请重新选择。');
        }
        const models = { observationModel, commentaryModel, factModel, grammarModel };
        history.enqueueJob(id, upload.video.alias || upload.video.fileName, {
          angles: reviewAngles.map(({ id }) => ({ id })), ...models, oneShot: false, videoId: uploadId, plan,
          factFollow, grammarFollow,
        }, { defaultModel, ...models, prompts, reviewVersion: 3, research });
        return { id, phase: 'queued', progress: 0, warnings: [], plan: initialPlan(research) };
      } catch (error) {
        if (staged) await rm(dir, { recursive: true, force: true }).catch(() => {});
        if (error instanceof HttpError || error instanceof InputError) throw error;
        throw new HttpError(500, '无法将分析加入队列，请检查本机磁盘后重试。');
      }
    });
    acceptingJobs.set(id, { uploadId, plan, ready });
    try {
      const queued = await ready;
      if (!res.destroyed) send(res, 202, jobProgress(queue.live(id) ?? queued));
    } finally {
      acceptingJobs.delete(id);
    }
  }

  function jobRequest(res: ServerResponse, jobId: string, url: URL) {
    function snapshot() {
      const live = queue.live(jobId);
      if (live) return live;
      const saved = history.getJob(jobId);
      if (saved) return savedJobView(saved);
    }
    const unchanged = (job: JobView) => !isAnalysisFinished(job.phase)
      && (!job.plan || String(job.plan.revision) === url.searchParams.get('revision'))
      && job.phase === url.searchParams.get('phase') && String(job.progress) === url.searchParams.get('progress');
    const job = snapshot();
    if (!job) return send(res, 404, { error: '找不到该请求记录。' });
    if (!unchanged(job)) return send(res, 200, jobProgress(job));

    function cleanup() {
      clearTimeout(timer);
      unsubscribe();
      res.off('close', cleanup);
    }
    function changed() {
      const latest = snapshot();
      if (!latest || unchanged(latest)) return;
      cleanup();
      send(res, 200, jobProgress(latest));
    }
    const timer = setTimeout(() => {
      cleanup();
      res.writeHead(204).end();
    }, 15_000);
    const unsubscribe = queue.subscribe(jobId, changed);
    res.once('close', cleanup);
  }

  return function jobs(request: WebRequest) {
    const { req, res, url, sameOrigin } = request;
    if (req.method === 'POST' && url.pathname === '/api/jobs') return createJob(request);
    const stopId = url.pathname.match(/^\/api\/jobs\/([a-f0-9-]+)\/stop$/)?.[1];
    if (req.method === 'POST' && stopId) {
      if (!sameOrigin) reject(403, '请从游感页面停止分析。');
      if (!queue.stop(stopId)) return send(res, 409, { error: '该任务当前未在运行。' });
      return send(res, 202, { id: stopId, stopping: true });
    }
    if (req.method === 'GET') {
      if (url.pathname === '/api/jobs/queue') return send(res, 200, queue.list());
      const jobId = url.pathname.match(/^\/api\/jobs\/([a-f0-9-]+)$/)?.[1];
      if (jobId) return jobRequest(res, jobId, url);
    }
    return notFound(res);
  };
}
