import { createHash, randomUUID } from 'node:crypto';
import { constants, copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ompPath, terminalCommand } from '../tuning/omp-command.js';
import { ANALYSIS_JOB_ID, isThinkingLevel } from '../contracts.js';
import type { AnalysisReplay, RewindInfo } from '../contracts.js';
import { analysisPrefill } from './analysis-parameters.js';
import { savedJobView } from './analysis-queue.js';
import type { AnalysisScheduler } from './analysis-queue.js';
import { recordingDigest } from './archive.js';
import { recheckedReport, recheckSource } from './commentary-recheck.js';
import type { History } from './history.js';
import { initialPlan } from './home-plan.js';
import { preflightResume } from './home-resume.js';
import { HttpError, isJson, jsonBody, notFound, pageNumber, reject, send } from './http.js';
import type { WebRequest } from './http.js';
import { libraryReference } from './library-routes.js';
import { prepareVideo } from './media.js';
import { nativeOmpSession, nativeResearchFile, nativeReviewFiles, serveOmpExport } from './omp-export.js';
import { InputError } from './process.js';
import { researchStats } from './research-stats.js';
import { respond } from './responses.js';
import { inspectRewind, RewindError } from './rewind.js';

const idPattern = ANALYSIS_JOB_ID;
const historyJobPath = new RegExp('^/api/history/(' + idPattern + ')(?:/sessions/(' + idPattern + ')(?:/turns/(' + idPattern + '))?)?$');
const historyExportPath = new RegExp('^/api/history/(' + idPattern + ')/sessions/(' + idPattern + ')(?:/reviews/([1-9][0-9]*))?/export$');
const historyToolImagePath = new RegExp('^/api/history/(' + idPattern + ')/sessions/(' + idPattern
  + ')/turns/(' + idPattern + ')/tools/(' + idPattern + ')/image$');
const historyAttachmentPath = new RegExp('^/api/history/(' + idPattern + ')/sessions/(' + idPattern
  + ')(?:/turns/(' + idPattern + '))?/attachments/([0-9]+)$');
const researchImagePath = new RegExp('^/api/history/(' + idPattern + ')/materials/(' + idPattern + ')/(0|[1-9][0-9]*)\\.jpg$');
const historyResultPath = new RegExp('^/api/history/(' + idPattern + ')/(result|video|one-shot-preference|parameters|snapshot|resume|usage|rewind)$');
const stageHistoryPath = new RegExp('^/api/history/(' + idPattern + ')/research/(' + idPattern + ')/(stats|export|final|drafts/([1-9][0-9]*))$');

function historyImage(req: IncomingMessage, res: ServerResponse, image: Buffer) {
  const tag = '"' + createHash('sha256').update(image).digest('hex') + '"';
  res.setHeader('Cache-Control', 'private, max-age=86400');
  res.setHeader('ETag', tag);
  if (req.headers['if-none-match']?.split(/\s*,\s*/).some(value => value === tag || value === '*')) {
    return res.writeHead(304).end();
  }
  respond(res, 'image/jpeg', image);
}

async function rewindInfo(database: string, id: string, signal: AbortSignal): Promise<RewindInfo> {
  try {
    const summary = await inspectRewind(database, id, signal);
    const omp = process.env.TOTOLOOK_OMP;
    const env: Record<string, string> = omp ? { TOTOLOOK_OMP: ompPath(omp) } : {};
    const args = [process.execPath, join(import.meta.dirname, 'rewind-cli.js'), '--history', database, '--job', id, '--mode'];
    return { available: true, ...summary, commands: { ask: terminalCommand(args, env, 'ask'), original: terminalCommand(args, env, 'original') } };
  } catch (error) {
    return { available: false, reason: error instanceof RewindError ? error.message : '无法读取回溯环境。' };
  }
}

export function historyRoutes(history: History, queue: AnalysisScheduler, signal: AbortSignal) {
  const { videos, interruptedRecording } = queue;

  async function resumeAnalysis({ req, res, sameOrigin }: WebRequest, parentId: string) {
    if (!sameOrigin) reject(403, '请从游感页面恢复分析。');
    const ready = queue.admit(async queueDirectory => {
      const parent = history.getJob(parentId);
      if (!parent) reject(404, '找不到该请求记录。');
      if (parent.resumedBy) return parent.resumedBy;
      if (!parent.canResume || !parent.planProgress) reject(409, '只能恢复已失败或中断的多阶段分析。');
      const settings = history.analysisSnapshot(parentId);
      const parameters = history.parameterSnapshot(parentId);
      const research = settings?.research;
      if (!research || !settings?.reviewVersion || !parameters || parameters.videoId !== research.video.id
        || research.video.sourceSha256 !== research.sourceSha256) reject(409, '原任务缺少完整的分析快照，无法恢复。');
      const original = interruptedRecording(parentId);
      const source = await videos.has(parentId) ? videos.path(parentId) : original.path('upload');
      const id = randomUUID();
      const dir = join(queueDirectory, id);
      const path = join(dir, 'upload.mp4');
      await mkdir(dir, { mode: 0o700 });
      try {
        await copyFile(source, path, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL);
        if (await recordingDigest(path, signal) !== research.sourceSha256) reject(409, '原任务的录像已改变，无法恢复。');
        const { progress, rerun, confirmation } = await preflightResume(history, parentId, parent.planProgress, initialPlan(research),
          research.snapshot, { ...research.video, durationMs: parent.durationMs ?? research.video.durationMs }, path, signal);
        if (signal.aborted) reject(503, '服务正在停止，请重试。');
        if (rerun.length && req.headers['x-totolook-confirm-rerun'] !== confirmation) {
          await rm(dir, { recursive: true, force: true });
          return { error: '部分已完成的阶段无法复用，重新运行会产生额外模型调用。', rerun, confirmation };
        }
        history.enqueueJob(id, parent.fileName, parameters, settings, { parentId, progress });
        return id;
      } catch (error) {
        await rm(dir, { recursive: true, force: true }).catch(() => {});
        if (signal.aborted) reject(503, '服务正在停止，请重试。');
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') reject(409, '原任务的录像缺失，无法恢复。');
        throw error;
      }
    });
    const id = await ready;
    if (typeof id !== 'string') return send(res, 409, id);
    if (!res.destroyed) send(res, 202, { id });
  }

  async function replay(id: string, recheck = false): Promise<AnalysisReplay | undefined> {
    const item = history.getJob(id);
    if (!item) return;
    const live = queue.live(id);
    const report = !live && item.hasResult ? history.savedReport(id) : undefined;
    let job = live ?? savedJobView(item, report);
    if (recheck) {
      const verified = await recheckedReport(history, item, videos.path(id), signal).catch(() => undefined);
      if (!verified) reject(409, '原稿、审查记录或录像证据未通过重新校验。原请求记录保持不变。');
      job = { ...job, report: verified, progress: 100, phase: 'complete', error: undefined,
        warnings: [...job.warnings, '已按当前规则重新校验原稿，未调用模型，原请求记录保持不变。'] };
    }
    if (!live && item.status === 'complete' && !report) {
      job.phase = 'failed';
      job.progress = 0;
      job.error = '这条记录没有可查看的分析结果。';
    }
    const archived = history.videoMime(id) && await videos.has(id);
    const recoverable = !archived && item.plan && item.status === 'interrupted' && await interruptedRecording(id).has('upload');
    const videoUrl = archived || recoverable ? '/api/history/' + id + '/video' : undefined;
    return { fileName: item.fileName, job: job.plan ? { ...job, materials: history.materials(id) } : job, videoUrl, preferredVariant: item.preferredVariant,
      anglePreference: item.anglePreference, oneShotPreference: item.oneShotPreference };
  }

  async function saveOneShotPreference({ req, res, sameOrigin }: WebRequest, id: string) {
    if (!sameOrigin) reject(403, '请从游感页面提交偏好。');
    if (!isJson(req)) reject(415, '偏好请求必须使用 JSON。');
    const input = await jsonBody(req, 1024, '偏好请求数据过长。', '偏好请求格式无效。');
    const preference = input?.preference;
    if (preference !== 'A' && preference !== 'B') throw new InputError('请选择 A 或 B。');
    if (!history.getJob(id)) reject(404, '找不到该请求记录。');
    if (!history.saveOneShotPreference(id, preference)) reject(409, '两版建议都生成后才能选择偏好。');
    send(res, 200, { preference });
  }

  async function attachVideo(request: WebRequest, id: string) {
    const { res } = request;
    const source = libraryReference(request);
    const attached = await queue.withAttachment(async () => {
      let dir: string | undefined;
      try {
        const item = history.getJob(id);
        const report = item?.hasResult ? history.savedReport(id) : undefined;
        if (!item || !report) reject(404, '这条记录没有可关联的分析结果。');
        if (await videos.has(id)) reject(409, '这条记录已经关联了录像。');
        dir = await mkdtemp(join(tmpdir(), 'totolook-'));
        const upload = await history.library.stage(source, dir);
        if (!upload) throw new HttpError(404, '找不到资料库中的视频。');
        const media = await prepareVideo(upload.path, dir, signal);
        if (item.plan && history.sourceDigest(id) !== await recordingDigest(media.path, signal)) {
          reject(409, '录像不匹配，请选择本次分析的原视频。');
        }
        if (item.durationMs !== undefined && Math.abs(item.durationMs - media.durationMs) > 250) {
          throw new InputError('录像时长与分析记录不一致，请选择原视频。');
        }
        await videos.save(id, media.path);
        try {
          history.storeResult(id, report, `video/${media.format}`);
        } catch (error) {
          await videos.remove(id).catch(() => {});
          throw error;
        }
        send(res, 200, { videoUrl: '/api/history/' + id + '/video' });
      } catch (error) {
        if (error instanceof HttpError || error instanceof InputError) throw error;
        throw new HttpError(500, '无法保存录像，请重试。');
      } finally {
        if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
      }
    });
    if (!attached) reject(409, '已有视频正在分析，请在完成后重试。');
  }

  async function resultRequest(request: WebRequest, id: string, resource: string) {
    const { req, res, url } = request;
    if (resource === 'resume' && req.method === 'POST') return await resumeAnalysis(request, id);
    if (resource === 'one-shot-preference' && req.method === 'PUT') return await saveOneShotPreference(request, id);
    if (resource === 'rewind' && req.method === 'GET') {
      if (!history.getJob(id)) return send(res, 404, { error: '找不到该请求记录。' });
      const controller = new AbortController();
      res.once('close', () => controller.abort());
      const info = await rewindInfo(history.databasePath, id, AbortSignal.any([signal, controller.signal]));
      if (!res.destroyed) send(res, 200, info);
      return;
    }
    if (resource === 'usage' && req.method === 'GET') {
      const data = await history.usage.summary(id);
      return send(res, data ? 200 : 404, data ?? { error: '找不到该请求记录。' });
    }
    if (resource === 'snapshot' && req.method === 'GET') {
      const data = history.analysisSnapshot(id);
      return send(res, data ? 200 : 404, data ?? { error: '此记录未保存完整快照。' });
    }
    if (resource === 'parameters' && req.method === 'GET') {
      const parameters = await analysisPrefill(history, id, videos.path(id));
      return send(res, parameters ? 200 : 404, parameters ?? { error: '找不到该请求记录。' });
    }
    if (resource === 'result' && req.method === 'GET') {
      const data = await replay(id, url.searchParams.get('recheck') === '1');
      return send(res, data ? 200 : 404, data ?? { error: '找不到该请求记录。' });
    }
    if (resource === 'video') {
      if (req.method === 'PUT') return await attachVideo(request, id);
      if (req.method === 'GET' || req.method === 'HEAD') {
        const mime = history.videoMime(id);
        const digest = history.sourceDigest(id);
        if (mime && await videos.stream(req, res, id, mime, digest)) return;
        const item = history.getJob(id);
        if (item?.plan && item.status === 'interrupted' && await interruptedRecording(id).stream(req, res, 'upload', 'video/mp4', digest)) return;
        return send(res, 404, { error: '找不到这次分析的录像。' });
      }
    }
    return notFound(res);
  }

  return async function historyRequest(request: WebRequest) {
    const { req, res, url } = request;
    const match = url.pathname.match(historyResultPath);
    if (match) return resultRequest(request, match[1], match[2]);
    if (req.method !== 'GET') return notFound(res);
    const research = url.pathname.match(researchImagePath);
    if (research) {
      const frame = Number(research[3]);
      const image = Number.isSafeInteger(frame) && await history.materialImage(research[1], research[2], frame);
      if (!image) return send(res, 404, { error: '找不到本次录像的证据截图。' });
      return respond(res, 'image/jpeg', image);
    }
    if (url.pathname === '/api/history') return send(res, 200, history.list(pageNumber(url)));
    const stagePath = url.pathname.match(stageHistoryPath);
    if (stagePath) {
      const [, id, session, kind, version] = stagePath;
      const stage = history.planProgress(id)?.stages.find(item => (item.sessionId ?? item.materialId) === session);
      if (kind === 'final') {
        const output = stage && history.stageFinal(id, session, stage);
        return output ? send(res, 200, output) : send(res, 404, { error: '找不到该阶段的最终交稿。' });
      }
      const archive = stage?.materialId ? history.researchSession(id, stage.id, session) : undefined;
      if (!stage || stage.reusedFrom && archive?.source !== stage.reusedFrom) return send(res, 404, { error: '找不到该研究阶段。' });
      const source = stage.reusedFrom ?? id;
      if (kind === 'stats' || kind === 'export') {
        const name = stage.nativeFile ?? archive?.fileName;
        const file = await nativeResearchFile(history, source, session, typeof name === 'string' ? name : undefined);
        if (kind === 'export') {
          if (!file) return send(res, 404, { error: '找不到 OMP 原生会话记录。' });
          return serveOmpExport(res, file, signal);
        }
        const frozen = await history.usage.stage(source, session);
        const stats = frozen ?? await researchStats(join(history.ompWorkspace(source), 'research', session), stage.reminders, stage.finishedAt);
        const level = stage.effectiveThinkingLevel ?? archive?.level;
        return send(res, 200, { ...stats, effectiveThinkingLevel: isThinkingLevel(level) ? level : undefined,
          exportUrl: file ? '/api/history/' + id + '/research/' + session + '/export' : undefined });
      }
      const draft = Number.isSafeInteger(Number(version)) && history.stageDraft(source, session, Number(version));
      return draft ? send(res, 200, draft) : send(res, 404, { error: '找不到该阶段草稿。' });
    }
    const imagePath = url.pathname.match(historyToolImagePath);
    if (imagePath) {
      const image = history.frameToolImage(imagePath[1], imagePath[2], imagePath[3], imagePath[4]);
      if (!image) return send(res, 404, { error: '找不到补查截图。' });
      return historyImage(req, res, image);
    }
    const attachment = url.pathname.match(historyAttachmentPath);
    if (attachment) {
      const ordinal = Number(attachment[4]);
      const bytes = Number.isSafeInteger(ordinal) ? history.attachment(attachment[1], attachment[2], attachment[3], ordinal) : undefined;
      if (!bytes) return send(res, 404, { error: '找不到图片附件。' });
      return historyImage(req, res, bytes);
    }
    const exportPath = url.pathname.match(historyExportPath);
    if (exportPath) {
      const [, job, session, round] = exportPath;
      const file = round
        ? (await nativeReviewFiles(history, job, session, history.getSession(job, session)?.videoReview?.rounds ?? []))[Number(round) - 1]
        : (await nativeOmpSession(history, job, session))?.file;
      if (!file) return send(res, 404, { error: '找不到 OMP 原生会话记录。' });
      return serveOmpExport(res, file, signal);
    }
    const historyPath = url.pathname.match(historyJobPath);
    if (historyPath) {
      const [, job, session, turn] = historyPath;
      if (session && !turn) {
        const result = history.getSession(job, session);
        if (!result) return send(res, 404, { error: '找不到该请求记录。' });
        const native = await nativeOmpSession(history, job, session, result);
        if (native) result.nativeSession = { exportUrl: url.pathname + '/export', resumeCommand: native.resumeCommand };
        if (result.videoReview) {
          const rounds = result.videoReview.rounds;
          const files = await nativeReviewFiles(history, job, session, rounds);
          rounds.forEach((round, index) => {
            round.exportUrl = files[index] ? url.pathname + '/reviews/' + (index + 1) + '/export' : undefined;
          });
        }
        return send(res, 200, result);
      }
      const result = turn ? history.getTurn(job, session, turn) : history.getJob(job);
      if (result && 'sessions' in result && recheckSource(history, result)) result.canRecheck = true;
      return send(res, result ? 200 : 404, result ?? { error: '找不到该请求记录。' });
    }
    return notFound(res);
  };
}
