import { randomUUID } from 'node:crypto';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { lstat, readFile, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { CampaignDraft, CampaignExport, CampaignSource } from '../campaign.js';
import { ANALYSIS_JOB_ID } from '../contracts.js';
import { recordingDigest, VideoArchive } from './archive.js';
import { campaignDraft, campaignProblemLimit, validateCampaignDraft } from './campaign-draft.js';
import type { renderCampaign } from './campaign-render.js';
import type { History } from './history.js';
import { isJson, jsonBody, notFound, reject, send } from './http.js';
import type { WebRequest } from './http.js';
import { InputError } from './process.js';
import { respond } from './responses.js';

const idPattern = new RegExp('^' + ANALYSIS_JOB_ID + '$');
const sourcePath = new RegExp('^/api/campaign/(' + ANALYSIS_JOB_ID + ')$');
const exportPath = new RegExp('^/api/campaign/exports/(' + ANALYSIS_JOB_ID + ')(?:/(video|subtitles))?$');
const interrupted = '服务停止，视频导出中断。请重新导出。';
const missing = '成片或字幕文件缺失。请重新导出。';
type ExportRecord = { job: CampaignExport; draft: CampaignDraft };

function save(directory: string, record: ExportRecord) {
  const path = join(directory, 'manifest.json');
  const temp = path + '.' + randomUUID();
  writeFileSync(temp, JSON.stringify(record), { mode: 0o600, flag: 'wx', flush: true });
  renameSync(temp, path);
}

async function fileExists(path: string) {
  const stat = await lstat(path).catch(() => undefined);
  return stat?.isFile() && stat.size > 0;
}

async function hasOutput(directory: string) {
  return await fileExists(join(directory, 'video.mp4')) && await fileExists(join(directory, 'subtitles.srt'));
}

async function restore(root: string) {
  const records = new Map<string, ExportRecord>();
  const entries = await readdir(root, { withFileTypes: true }).catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  });
  for (const entry of entries) {
    if (!entry.isDirectory() || !idPattern.test(entry.name)) continue;
    const directory = join(root, entry.name);
    const path = join(directory, 'manifest.json');
    try {
      if (!await fileExists(path)) continue;
      const { job, draft }: ExportRecord = JSON.parse(await readFile(path, 'utf8'));
      if (job.id !== entry.name || !idPattern.test(job.analysisId) || !Number.isSafeInteger(job.createdAt)
        || !['queued', 'rendering', 'complete', 'failed'].includes(job.status) || job.game !== draft.game) continue;
      const durationMs = Math.max(...draft.problems.map(problem => problem.endMs));
      const checked = validateCampaignDraft(draft, { id: job.analysisId, fileName: '', startedAt: job.createdAt, durationMs });
      const record = { job, draft: checked };
      records.set(job.id, record);
      if (job.status === 'queued' || job.status === 'rendering' || job.status === 'complete' && !await hasOutput(directory)) {
        job.error = job.status === 'complete' ? missing : interrupted;
        job.status = 'failed';
        job.progress = 0;
        save(directory, record);
      }
    } catch {
      console.error('无法恢复活动视频记录。', entry.name);
    }
  }
  return records;
}

async function download({ req, res, url }: WebRequest, directory: string, asset: string, job: CampaignExport) {
  if (job.status !== 'complete') reject(409, '视频尚未导出。');
  const video = asset === 'video';
  const file = video ? 'video.mp4' : 'subtitles.srt';
  if (!await fileExists(join(directory, file))) reject(404, missing);
  const extension = video ? '.mp4' : '.srt';
  const title = encodeURIComponent('游感-' + job.game.replace(/[\\/:"*?<>|]/g, '-') + extension)
    .replace(/['()]/g, char => '%' + char.charCodeAt(0).toString(16));
  const disposition = video && url.searchParams.get('download') !== '1' ? 'inline' : 'attachment';
  res.setHeader('Content-Disposition', `${disposition}; filename="Playfeel${extension}"; filename*=UTF-8''${title}`);
  if (!video) return respond(res, 'application/x-subrip; charset=utf-8', await readFile(join(directory, file)));
  if (!await new VideoArchive(directory, '.mp4').stream(req, res, 'video', 'video/mp4')) reject(404, missing);
}

export function campaignRoutes(history: History, videos: VideoArchive, signal: AbortSignal, render: typeof renderCampaign) {
  const root = join(dirname(history.databasePath), 'campaign');
  let restored: Promise<Map<string, ExportRecord>> | undefined;
  let busy = false;

  async function sources() {
    const items = history.campaignSources();
    const available: CampaignSource[] = [];
    for (let i = 0; i < items.length; i += 16) {
      const batch = items.slice(i, i + 16);
      const exists = await Promise.all(batch.map(item => idPattern.test(item.id) && videos.has(item.id)));
      available.push(...batch.filter((_, index) => exists[index]));
    }
    return available;
  }

  async function run(record: ExportRecord, directory: string) {
    const { job, draft } = record;
    const video = videos.path(job.analysisId);
    try {
      job.status = 'rendering';
      signal.throwIfAborted();
      const digest = history.sourceDigest(job.analysisId);
      if (digest && await recordingDigest(video, signal) !== digest) throw new InputError('原录像与分析记录不符，无法导出。');
      await render({ draft, directory, video, signal, onProgress(progress) {
        if (job.status === 'rendering' && Number.isFinite(progress)) {
          job.progress = Math.max(job.progress, Math.min(99, Math.round(progress)));
        }
      } });
      if (!await hasOutput(directory)) throw new InputError(missing);
      signal.throwIfAborted();
      job.status = 'complete';
      job.progress = 100;
      save(directory, record);
    } catch (error) {
      if (!signal.aborted && !(error instanceof InputError)) console.error('活动视频导出失败。', job.id, error);
      job.status = 'failed';
      job.error = signal.aborted ? interrupted : error instanceof InputError ? error.message : '视频导出失败，请检查运行环境和磁盘空间。';
      try { save(directory, record); } catch { console.error('无法保存活动视频记录。', job.id); }
    } finally {
      busy = false;
    }
  }

  return async function campaignRequest(request: WebRequest) {
    const { req, res, url, sameOrigin } = request;
    if (req.method === 'POST') {
      if (!sameOrigin) reject(403, '请从游感页面导出视频。');
      if (!isJson(req)) reject(415, '导出请求必须使用 JSON。');
    }
    const records = await (restored ??= restore(root));
    const recent = () => [...records.values()].map(record => record.job).sort((a, b) => b.createdAt - a.createdAt);
    if (req.method === 'GET' && url.pathname === '/api/campaign') {
      return send(res, 200, { sources: await sources(), exports: recent(), problemLimit: campaignProblemLimit });
    }
    const output = url.pathname.match(exportPath);
    if (output && (req.method === 'GET' || req.method === 'HEAD')) {
      const [, id, asset] = output;
      const record = records.get(id);
      if (!record) reject(404, '找不到活动视频。');
      if (asset) return download(request, join(root, id), asset, record.job);
      return send(res, 200, record);
    }
    const input = url.pathname.match(sourcePath);
    if (!input || (req.method !== 'GET' && req.method !== 'POST')) return notFound(res);
    const analysisId = input[1];
    const [source] = history.campaignSources(analysisId);
    if (!source || !await videos.has(analysisId)) reject(404, '找不到可用的体验报告或原录像。');
    const report = history.savedReport(analysisId);
    const original = report && campaignDraft(report, source);
    if (!original) reject(409, '报告缺少可定位的体验问题，请选择其他报告。');
    if (req.method === 'GET') {
      const latest = url.searchParams.get('original') !== '1' && recent().find(job => job.analysisId === analysisId);
      const draft = latest ? records.get(latest.id)!.draft : original;
      return send(res, 200, { draft });
    }
    const value = await jsonBody(req, 64 * 1024, '视频文稿过长。', '视频文稿格式无效。');
    const draft = validateCampaignDraft(value, source);
    if (signal.aborted) reject(503, '服务正在停止，请重试。');
    if (busy) reject(409, '已有视频正在导出，请在完成后重试。');
    const job: CampaignExport = { id: randomUUID(), analysisId, game: draft.game, createdAt: Date.now(), status: 'queued', progress: 0 };
    const directory = join(root, job.id);
    mkdirSync(root, { mode: 0o700, recursive: true });
    mkdirSync(directory, { mode: 0o700 });
    const record = { job, draft };
    save(directory, record);
    records.set(job.id, record);
    busy = true;
    void run(record, directory);
    send(res, 202, { job });
  };
}
