import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readdir, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ANALYSIS_JOB_ID } from '../contracts.js';
import type { AnalysisHistoryDetail, AnalysisQueue, JobView, VideoMime } from '../contracts.js';
import { analyze, manualStop } from './analysis.js';
import { VideoArchive } from './archive.js';
import type { History, QueuedAnalysisSettings } from './history.js';
import { initialPlan, interruptPlan } from './home-plan.js';
import { OmpError } from './omp.js';
import { InputError } from './process.js';

const validId = new RegExp('^' + ANALYSIS_JOB_ID + '$');

export function savedJobView(item: AnalysisHistoryDetail, report?: JobView['report']): JobView {
  const { id, warnings, durationMs } = item;
  const phase = item.status === 'running' ? 'interrupted' : item.status;
  const progress = phase === 'complete' ? 100 : item.hasResult ? 90 : 0;
  return { id, phase, progress, warnings, durationMs, report, plan: item.planProgress,
    error: item.error ?? (phase === 'interrupted' ? '这次分析已中断。' : undefined) };
}

export async function openAnalysisQueue(history: History, directory: string, shutdown: AbortSignal) {
  const jobs = new Map<string, JobView>();
  const jobUpdates = new EventEmitter().setMaxListeners(0);
  const queueDirectory = join(directory, 'analysis-queue');
  let activeAnalysis: { job: JobView; fileName: string; stop: AbortController } | undefined;
  let saveRetry: NodeJS.Timeout | undefined;
  let queueRetry: NodeJS.Timeout | undefined;
  let lastAdmission = Promise.resolve();
  let attachingVideo = false;
  const videos = new VideoArchive(join(directory, 'analysis-videos'));

  history.recoverAnalyses();
  scheduleSaveRetry();
  await mkdir(queueDirectory, { recursive: true, mode: 0o700 });
  const queuedIds = new Set(history.queuedJobs().map(({ id }) => id));
  for (const entry of await readdir(queueDirectory, { withFileTypes: true })) {
    if (entry.isDirectory() && validId.test(entry.name) && !queuedIds.has(entry.name) && !history.isRejected(entry.name)) {
      if (history.getJob(entry.name)?.status === 'interrupted' && !await interruptedRecording(entry.name).has('upload')) {
        const workspace = history.ompWorkspace(entry.name);
        await mkdir(dirname(workspace), { recursive: true, mode: 0o700 });
        await rename(join(queueDirectory, entry.name), workspace);
        continue;
      }
      await rm(join(queueDirectory, entry.name), { recursive: true, force: true });
    }
  }

  shutdown.addEventListener('abort', () => {
    clearTimeout(queueRetry);
    clearTimeout(saveRetry);
    for (const id of history.pending.ids()) {
      if (!history.pending.retry(id)) console.error(history.pending.warning(id), id);
    }
  }, { once: true });

  function interruptedRecording(id: string) {
    return new VideoArchive(history.ompWorkspace(id), '.mp4');
  }

  function admit<T>(prepare: (stagingRoot: string) => Promise<T>) {
    const ready = lastAdmission.then(async () => {
      const result = await prepare(queueDirectory);
      startNextAnalysis();
      return result;
    });
    lastAdmission = ready.then(() => {}, () => {});
    return ready;
  }

  async function withAttachment(work: () => Promise<void>) {
    if (attachingVideo || activeAnalysis) return false;
    attachingVideo = true;
    try {
      await work();
      return true;
    } finally {
      attachingVideo = false;
      startNextAnalysis();
    }
  }

  function stop(id: string) {
    if (activeAnalysis?.job.id !== id) return false;
    activeAnalysis.stop.abort(manualStop);
    return true;
  }

  function subscribe(id: string, listener: () => void) {
    jobUpdates.on(id, listener);
    return () => jobUpdates.off(id, listener);
  }

  function scheduleSaveRetry(delay = 3000) {
    if (saveRetry || shutdown.aborted || !history.pending.ids().length) return;
    saveRetry = setTimeout(() => {
      saveRetry = undefined;
      for (const id of history.pending.ids()) {
        if (history.pending.retry(id)) jobUpdates.emit(id);
      }
      scheduleSaveRetry(Math.min(30_000, delay * 2));
    }, delay);
    saveRetry.unref();
  }

  function analysisQueue(): AnalysisQueue {
    const active = activeAnalysis;
    const saving = history.pending.ids().map(id => ({ id, fileName: history.getJob(id)!.fileName }));
    return {
      ...(saving.length ? { saving } : {}),
      active: active ? { id: active.job.id, fileName: active.fileName, phase: active.job.phase, progress: active.job.progress,
        plan: active.job.plan, reviewScope: active.job.reviewScope, stopping: active.stop.signal.aborted || undefined } : null,
      waiting: history.queuedJobs().map((item, index) => ({ ...item, position: index + 1 })),
    };
  }

  function startNextAnalysis() {
    if (activeAnalysis || attachingVideo || queueRetry || shutdown.aborted) return;
    let entry;
    try {
      entry = history.takeJob(id => jobUpdates.emit(id));
    } catch (error) {
      console.error('无法读取下一项分析任务：', error);
      queueRetry = setTimeout(() => {
        queueRetry = undefined;
        startNextAnalysis();
      }, 3000);
      queueRetry.unref();
      return;
    }
    if (!entry) return;
    const job: JobView = { id: entry.id, phase: 'video', progress: 5, warnings: [] };
    if (entry.settings.research) job.plan = entry.plan ?? initialPlan(entry.settings.research);
    jobs.set(job.id, job);
    const stop = new AbortController();
    activeAnalysis = { job, fileName: entry.fileName, stop };
    jobUpdates.emit(job.id);
    void runAnalysis(job, entry.settings, stop.signal);
  }

  async function runAnalysis(job: JobView, settings: QueuedAnalysisSettings, stop: AbortSignal) {
    const startedAt = Date.now();
    const signal = AbortSignal.any([stop, shutdown]);
    const staging = join(queueDirectory, job.id);
    const workspace = history.ompWorkspace(job.id);
    let temporaryDir: string | undefined;
    let videoMime: VideoMime | undefined;
    let report: JobView['report'];
    let failure: string | undefined;
    async function archiveRecording(path: string) {
      try {
        await videos.save(job.id, path);
        videoMime = 'video/mp4';
      } catch {
        job.warnings.push('录像未能存档，重新打开结果时可以补选原视频。');
      }
    }
    try {
      await mkdir(dirname(workspace), { recursive: true, mode: 0o700 });
      await rename(staging, workspace);
      temporaryDir = await mkdtemp(join(tmpdir(), 'totolook-'));
      signal.throwIfAborted();
      const result = await analyze(join(workspace, 'upload.mp4'), temporaryDir, job, signal, history, settings, () => { jobUpdates.emit(job.id); }, startedAt);
      report = result.report;
      if (report.commentary.status === 'failed' && report.comparison?.commentary.status !== 'complete') {
        failure = settings.research ? '评论未能生成。可在请求记录中查看研究物料和错误详情。'
          : '评论未能生成。可在请求记录中查看画面观察和错误详情。';
      }
      await archiveRecording(result.media.path);
    } catch (error) {
      failure = error instanceof InputError || error instanceof OmpError ? error.message
        : (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT' ? '找不到排队任务的录像。'
        : '分析未完成，请检查本地依赖或换一个视频重试。';
    } finally {
      for (const path of [temporaryDir, staging]) {
        if (path) await rm(path, { recursive: true, force: true }).catch(() => {
          job.warnings.push('临时媒体清理失败，请检查系统临时目录。');
        });
      }
      const interrupted = stop.aborted || shutdown.aborted && (settings.reviewVersion !== undefined || failure !== undefined || report === undefined ||
        (report.kind === 'commentary' && report.comparison?.commentary.status === 'failed'));
      if (job.plan && (failure || interrupted)) {
        interruptPlan(job.plan, interrupted ? '这次分析已中断。' : failure);
        if (!report && job.durationMs) {
          report = { kind: 'commentary', evidence: [], commentary: { status: 'failed' } };
          await archiveRecording(join(workspace, 'upload.mp4'));
        }
      }
      delete job.reviewScope;
      const finished: JobView = {
        ...job, phase: interrupted ? 'interrupted' : failure ? 'failed' : 'complete',
        progress: failure || interrupted ? job.progress : 100, report,
        error: stop.aborted ? '已手动停止分析。' : interrupted ? '这次分析已中断。' : failure,
      };
      const saved = history.pending.save(finished, videoMime);
      activeAnalysis = undefined;
      if (saved) {
        Object.assign(job, saved);
        while (jobs.size > 8) jobs.delete(jobs.keys().next().value!);
        const expiry = setTimeout(() => jobs.delete(job.id), 60 * 60_000);
        expiry.unref();
      } else {
        jobs.delete(job.id);
        scheduleSaveRetry();
      }
      jobUpdates.emit(job.id);
      startNextAnalysis();
    }
  }

  return {
    videos, interruptedRecording, withAttachment, admit, start: startNextAnalysis, stop, subscribe,
    list: analysisQueue, live: (id: string) => jobs.get(id),
  };
}

export type AnalysisScheduler = Awaited<ReturnType<typeof openAnalysisQueue>>;
