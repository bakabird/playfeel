import { createWriteStream } from 'node:fs';
import { mkdtemp, rm, stat, truncate } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { MAX_LONG_UPLOAD_BYTES, MAX_UPLOAD_BYTES } from '../contracts.js';
import type { VideoUploadMode, VideoUploadStatus } from '../contracts.js';

const lifetimeMs = 30 * 60_000;
const maxUploads = 6;

export class UploadError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

interface Upload extends VideoUploadStatus {
  dir?: string;
  busy: boolean;
  touched: number;
}

export async function* limitedBody(req: IncomingMessage, limit: number, onOverflow: () => never) {
  let bytes = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > limit) onOverflow();
    yield chunk as Buffer;
  }
}

async function receiveBody(req: IncomingMessage, path: string, limit: number,
  onOverflow: () => never) {
  const file = createWriteStream(path, { flags: 'a', mode: 0o600 });
  req.setTimeout(75_000, () => req.destroy());
  try {
    await pipeline(limitedBody(req, limit, onOverflow), file);
    return file.bytesWritten;
  } finally {
    if (!req.socket.destroyed) req.socket.setTimeout(0);
  }
}

const uploadPath = (dir: string) => join(dir, 'upload.video');

export function checkUploadSize(bytes: number, mode: VideoUploadMode) {
  if (mode === 'short' && bytes > MAX_UPLOAD_BYTES) throw new UploadError(413, '文件超过 250 MiB。');
  if (bytes > MAX_LONG_UPLOAD_BYTES) throw new UploadError(413, mode === 'long' ? '长录像原文件超过 8 GiB。' : '短录像原文件超过 8 GiB。');
}

export class VideoUploads {
  private readonly uploads = new Map<string, Upload>();
  private readonly cleanup = setInterval(() => {
    for (const [id, upload] of this.uploads) {
      if (!upload.busy && Date.now() - upload.touched >= lifetimeMs) void this.remove(id, upload);
    }
  }, 60_000).unref();

  private readonly removing = new Set<Promise<void>>();
  private closed = false;

  private remove(id: string, upload: Upload) {
    this.uploads.delete(id);
    const work = upload.dir ? rm(upload.dir, { recursive: true, force: true }).catch(() => {}) : Promise.resolve();
    this.removing.add(work);
    void work.then(() => this.removing.delete(work));
    return work;
  }

  private get(id: string) {
    const upload = this.uploads.get(id);
    if (!upload) throw new UploadError(410, '上传已过期，请重新传送录像。');
    if (upload.busy) throw new UploadError(409, '服务器正在保存上传进度，请稍后重试。');
    return upload;
  }

  status(id: string): VideoUploadStatus {
    const { offset, size, digest } = this.get(id);
    return { offset, size, digest };
  }

  async receive(req: IncomingMessage, res: ServerResponse, id: string, size: number, offset: number,
    options: { digest: string; mode: VideoUploadMode; finalize: (path: string, dir: string) => Promise<void> }): Promise<VideoUploadStatus> {
    if (this.closed) throw new UploadError(503, '本机服务正在关闭。');
    if (!Number.isSafeInteger(size) || size <= 0) throw new UploadError(400, '上传大小无效。');
    checkUploadSize(size, options.mode);
    const remaining = size - offset;
    if (!Number.isSafeInteger(offset) || offset < 0 || remaining <= 0
      || (req.headers['content-length'] !== undefined && Number(req.headers['content-length']) !== remaining)) {
      throw new UploadError(400, '上传位置或长度无效。');
    }

    let upload = this.uploads.get(id);
    let eviction: Promise<void> | undefined;
    const digest = options.digest;
    if (upload && !upload.busy && offset === 0 && upload.digest !== digest) {
      eviction = this.remove(id, upload);
      upload = undefined;
    }
    if (!upload) {
      if (offset) throw new UploadError(410, '上传已过期，请重新传送录像。');
      if (this.uploads.size >= maxUploads) {
        const oldest = [...this.uploads].filter(([, item]) => !item.busy).sort(([, a], [, b]) => a.touched - b.touched)[0];
        if (!oldest) throw new UploadError(503, '本机正在接收其他录像，请稍后重试。');
        eviction = this.remove(...oldest);
      }
      upload = { offset: 0, size, digest, busy: false, touched: Date.now() };
      this.uploads.set(id, upload);
    }
    if (upload.busy || upload.size !== size || upload.offset !== offset || upload.digest !== digest) {
      throw new UploadError(409, '上传进度已改变，正在恢复传输。');
    }

    upload.busy = true;
    try {
      res.writeProcessing();
      await eviction;
      upload.dir ??= await mkdtemp(join(tmpdir(), 'totolook-staged-'));
      const path = uploadPath(upload.dir);
      let interruption: unknown;
      try {
        await receiveBody(req, path, remaining, () => {
          throw new UploadError(413, '上传数据超过声明的大小。');
        });
      } catch (error) {
        if (error instanceof UploadError && error.status === 413) {
          await truncate(path, offset);
          throw error;
        }
        interruption = error;
      } finally {
        upload.offset = (await stat(path).catch(() => undefined))?.size ?? 0;
      }
      if (interruption && upload.offset !== size) throw interruption;
      if (upload.offset !== size) throw new UploadError(400, '上传未完成，请重试。');
      try {
        await options.finalize(path, upload.dir);
      } finally {
        await this.remove(id, upload);
      }
      return { offset: upload.offset, size };
    } finally {
      upload.busy = false;
      upload.touched = Date.now();
      if (this.closed && this.uploads.get(id) === upload) await this.remove(id, upload);
    }
  }

  async close() {
    this.closed = true;
    clearInterval(this.cleanup);
    for (const [id, upload] of this.uploads) {
      if (!upload.busy) void this.remove(id, upload);
    }
    await Promise.all(this.removing);
  }
}
