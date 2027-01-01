import type { IncomingMessage } from 'node:http';
import { isLongRecording, LIBRARY_VIDEO_ENCODING, LIBRARY_VIDEO_HEADER, LIBRARY_VIDEO_ID, MAX_VIDEO_ALIAS_LENGTH,
  VIDEO_LIBRARY_PATH, VIDEO_TRANSFER_DIGEST_HEADER } from '../contracts.js';
import type { VideoUploadMode } from '../contracts.js';
import { HttpError, isJson, jsonBody, notFound, pageNumber, reject, send } from './http.js';
import type { WebRequest } from './http.js';
import type { VideoLibrary } from './library.js';
import { InputError } from './process.js';
import { checkUploadSize, VideoUploads } from './uploads.js';

const libraryId = new RegExp('^' + LIBRARY_VIDEO_ID + '$');
const libraryItemPath = new RegExp('^' + VIDEO_LIBRARY_PATH + '/(' + LIBRARY_VIDEO_ID + ')(?:/(video|upload))?$');

function uploadName(req: IncomingMessage) {
  const header = req.headers['x-totolook-filename'];
  if (typeof header === 'string') {
    try {
      const name = decodeURIComponent(header).split(/[\\/]/).at(-1)?.replace(/[\u0000-\u001f\u007f]/g, '').trim();
      if (name) return [...name].slice(0, 180).join('');
    } catch {
    }
  }
  return '未命名视频';
}

function requireVideoUpload(req: IncomingMessage, id: string, mode: VideoUploadMode, size: number) {
  if (req.headers['content-type'] !== 'application/octet-stream') {
    reject(415, '请从游感页面上传视频。');
  }
  checkUploadSize(Number(req.headers['content-length']), mode);
  checkUploadSize(size, mode);
  const digest = req.headers[VIDEO_TRANSFER_DIGEST_HEADER];
  if (typeof digest !== 'string' || !libraryId.test(digest) || (mode !== 'short' && digest !== id)) reject(400, '视频校验值无效。');
  return digest;
}

export function libraryReference({ req, sameOrigin }: WebRequest) {
  if (!sameOrigin) reject(403, '请从游感页面选用资料库视频。');
  const id = req.headers[LIBRARY_VIDEO_HEADER];
  if (typeof id !== 'string' || !libraryId.test(id)
    || Number(req.headers['content-length'] ?? 0) !== 0 || req.headers['transfer-encoding']) {
    reject(400, '请选择资料库中的视频。');
  }
  return id;
}

export function libraryRoutes(library: VideoLibrary, signal: AbortSignal) {
  const stagedVideos = new VideoUploads();
  signal.addEventListener('abort', () => { void stagedVideos.close(); }, { once: true });

  async function upload({ req, res, url, sameOrigin }: WebRequest, id: string) {
    if (!sameOrigin) reject(403, '请从游感页面上传视频。');
    if (req.method !== 'GET' && req.method !== 'PUT') reject(405, '上传操作不受支持。');
    const requestedEncoding = url.searchParams.get('encoding');
    if (url.searchParams.getAll('encoding').length > 1 || (requestedEncoding !== null && requestedEncoding !== LIBRARY_VIDEO_ENCODING)) {
      reject(400, '视频编码参数无效。');
    }
    const encoding = requestedEncoding ?? undefined;
    const requestedMode = url.searchParams.get('mode');
    if (url.searchParams.getAll('mode').length > 1
      || (requestedMode !== null && (!encoding || (requestedMode !== 'long' && requestedMode !== 'short-source')))) {
      reject(400, '录像上传模式无效。');
    }
    const mode = requestedMode ?? 'short';
    const long = mode === 'long';
    const size = Number(url.searchParams.get('size'));
    const digest = req.method === 'PUT' ? requireVideoUpload(req, id, mode, size) : undefined;
    const existing = await library.available(id);
    if (existing && isLongRecording(existing.durationMs) !== long) reject(400, '录像时长与上传模式不符。');
    if (existing && (!encoding || existing.encoding === encoding)) {
      if (req.method === 'PUT' && !req.complete) {
        req.resume();
        res.setHeader('Connection', 'close');
      }
      return send(res, 200, { offset: existing.size, size: existing.size, video: existing });
    }
    const uploadId = mode !== 'short' ? id + '-' + mode : encoding ? id + '-' + encoding : id;
    if (!digest) return send(res, 200, stagedVideos.status(uploadId));
    const offset = Number(url.searchParams.get('offset'));
    const timeout = long ? 2 * 60 * 60_000 : mode === 'short-source' ? 30 * 60_000 : 120_000;
    const uploaded = await stagedVideos.receive(req, res, uploadId, size, offset, {
      digest, mode,
      finalize: (path, dir) => library.save(id, digest, path, dir, uploadName(req),
        AbortSignal.any([signal, AbortSignal.timeout(timeout)]), encoding, mode),
    });
    const video = await library.available(id, encoding);
    if (!video || isLongRecording(video.durationMs) !== long) throw new HttpError(500, '无法保存视频到资料库，请重试。');
    send(res, 200, { ...uploaded, video });
  }

  return async function libraryRequest(request: WebRequest) {
    const { req, res, url, sameOrigin } = request;
    if (req.method === 'GET' && url.pathname === VIDEO_LIBRARY_PATH) {
      const query = (url.searchParams.get('q') ?? '').trim().normalize('NFC').slice(0, 180);
      return send(res, 200, library.list(pageNumber(url), query));
    }
    const match = url.pathname.match(libraryItemPath);
    if (!match) return notFound(res);
    const [, id, resource] = match;
    if (resource === 'upload') return upload(request, id);
    const missing = { error: '找不到资料库中的视频。' };
    if (resource === 'video') {
      const digest = url.searchParams.get('sha256') ?? undefined;
      if (digest !== undefined && !/^[a-f0-9]{64}$/.test(digest)) return send(res, 404, missing);
      if ((req.method === 'GET' || req.method === 'HEAD') && await library.stream(req, res, id, digest)) return;
      return send(res, 404, missing);
    }
    if (req.method === 'GET') {
      const video = await library.available(id);
      return send(res, video ? 200 : 404, video ?? missing);
    }
    if (req.method === 'DELETE') {
      if (!sameOrigin) reject(403, '请从游感页面删除视频。');
      const deleted = await library.remove(id).catch(() => { throw new HttpError(500, '无法删除视频，请重试。'); });
      return send(res, deleted ? 200 : 404, deleted ? { deleted } : missing);
    }
    if (req.method !== 'PUT') reject(405, '资料库操作不受支持。');
    if (!sameOrigin) reject(403, '请从游感页面修改视频别名。');
    if (!isJson(req)) reject(415, '视频别名请求必须使用 JSON。');
    const invalid = '视频别名无效，请输入不超过 100 个字符的别名。';
    const input = await jsonBody(req, 2048, invalid, invalid);
    const alias = typeof input?.alias === 'string' ? input.alias.trim().normalize('NFC') : undefined;
    if (alias === undefined || [...alias].length > MAX_VIDEO_ALIAS_LENGTH || /[\u0000-\u001f\u007f]/.test(alias)) {
      throw new InputError(invalid);
    }
    const updated = await library.rename(id, alias);
    send(res, updated ? 200 : 404, updated ?? missing);
  };
}
