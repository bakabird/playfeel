import type { IncomingMessage, ServerResponse } from 'node:http';
import { VIDEO_SOFTWARE_TRANSCODER, VIDEO_THREADED_TRANSCODER } from '../contracts.js';
import { OmpError } from './omp.js';
import { InputError, record } from './process.js';
import { respond } from './responses.js';
import { limitedBody, UploadError } from './uploads.js';

export type WebRequest = { req: IncomingMessage; res: ServerResponse; url: URL; sameOrigin: boolean };

export function send(res: ServerResponse, status: number, data: unknown) {
  respond(res, 'application/json; charset=utf-8', JSON.stringify(data), status);
}

function secure(res: ServerResponse, allowWasm = false) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
  res.setHeader('Content-Security-Policy', [
    "default-src 'self'", allowWasm ? "script-src 'self' 'wasm-unsafe-eval'" : "script-src 'self'", "style-src 'self'",
    "img-src 'self' data:", "media-src 'self' blob:", "object-src 'none'", "base-uri 'none'", "frame-ancestors 'none'",
  ].join('; '));
}

export class HttpError extends Error {
  constructor(readonly status: number, message: string, readonly close = false) {
    super(message);
  }
}

export function reject(status: number, message: string): never {
  throw new HttpError(status, message, true);
}

export function isJson(req: IncomingMessage) {
  return req.headers['content-type']?.split(';')[0]?.trim().toLowerCase() === 'application/json';
}

export async function jsonBody(req: IncomingMessage, limit: number, tooLarge: string, invalid: string) {
  const chunks: Buffer[] = [];
  for await (const chunk of limitedBody(req, limit, () => {
    req.resume();
    throw new InputError(tooLarge);
  })) chunks.push(chunk);
  try {
    return record(JSON.parse(Buffer.concat(chunks).toString('utf8')));
  } catch {
    throw new InputError(invalid);
  }
}

export function pageNumber(url: URL) {
  const page = Number(url.searchParams.get('page') ?? 1);
  if (!Number.isSafeInteger(page) || page < 1 || page > 1_000_000) throw new InputError('页码无效。');
  return page;
}

export function notFound(res: ServerResponse) {
  send(res, 404, { error: '找不到该页面。' });
}

function requestOrigin(req: IncomingMessage, host: string, tailnet?: URL) {
  const requestHost = req.headers.host;
  if (req.headers['tailscale-funnel-request'] !== undefined) return;
  if (tailnet && requestHost === tailnet.host && req.headers['x-forwarded-host'] === requestHost
    && req.headers['x-forwarded-proto'] === 'https') {
    return tailnet.origin;
  }
  const localPort = req.socket.localPort;
  if (requestHost === host + ':' + localPort || requestHost === 'localhost:' + localPort) {
    return 'http://' + requestHost;
  }
}

export function webRequest(req: IncomingMessage, res: ServerResponse, host: string, tailnet?: URL): WebRequest {
  secure(res);
  const origin = requestOrigin(req, host, tailnet);
  if (!origin) reject(403, tailnet ? '请通过本机地址或 Tailscale Serve 地址打开游感。' : '请通过本机地址打开游感。');
  const url = new URL(req.url ?? '/', 'http://localhost');
  if (url.pathname === VIDEO_SOFTWARE_TRANSCODER + '/worker.js'
    || url.pathname === VIDEO_THREADED_TRANSCODER + '/ffmpeg-core.worker.js') secure(res, true);
  return { req, res, url, sameOrigin: !req.headers.origin || req.headers.origin === origin };
}

export function sendError(req: IncomingMessage, res: ServerResponse, error: unknown) {
  if (res.destroyed) return;
  if (res.headersSent) {
    if (!res.writableEnded) res.end();
    return;
  }
  if ((error instanceof HttpError && error.close)
    || (error instanceof UploadError && req.method === 'PUT' && !req.complete)) {
    req.resume();
    res.setHeader('Connection', 'close');
  }
  const status = error instanceof HttpError || error instanceof UploadError ? error.status
    : error instanceof InputError ? 400 : error instanceof OmpError ? 502 : 500;
  const message = error instanceof HttpError || error instanceof UploadError || error instanceof InputError || error instanceof OmpError
    ? error.message : '本地服务处理失败。';
  send(res, status, { error: message });
}
