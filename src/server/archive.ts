import { createHash } from 'node:crypto';
import type { FileHandle } from 'node:fs/promises';
import { constants } from 'node:fs';
import { copyFile, link, mkdir, mkdtemp, open, rm, stat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { VideoMime } from '../contracts.js';

const knownDigests = new Map<string, string>();

async function fileDigest(file: FileHandle, signal?: AbortSignal) {
  const statKey = async () => {
    const info = await file.stat({ bigint: true });
    return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':');
  };
  const key = await statKey();
  const known = knownDigests.get(key);
  if (known) return known;
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(256 * 1024);
  let offset = 0;
  for (;;) {
    signal?.throwIfAborted();
    const { bytesRead } = await file.read(buffer, 0, buffer.length, offset);
    if (!bytesRead) break;
    hash.update(buffer.subarray(0, bytesRead));
    offset += bytesRead;
  }
  const digest = hash.digest('hex');
  if (key === await statKey()) {
    if (knownDigests.size >= 32) knownDigests.delete(knownDigests.keys().next().value!);
    knownDigests.set(key, digest);
  }
  return digest;
}

export async function recordingDigest(path: string, signal?: AbortSignal) {
  await using file = await open(path, 'r');
  return await fileDigest(file, signal);
}

export class VideoArchive {
  constructor(private readonly directory: string, private readonly extension = '.video') {}

  path(id: string) {
    return join(this.directory, id + this.extension);
  }

  async save(id: string, source: string) {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const target = this.path(id);
    try {
      await link(source, target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
      const dir = await mkdtemp(join(this.directory, '.copy-'));
      const temporary = join(dir, 'video');
      try {
        await copyFile(source, temporary, constants.COPYFILE_EXCL);
        await link(temporary, target);
      } finally {
        await rm(dir, { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  remove(id: string) {
    return rm(this.path(id), { force: true });
  }

  async has(id: string) {
    try {
      const entry = await stat(this.path(id));
      return entry.isFile() && entry.size > 0;
    } catch {
      return false;
    }
  }

  async stream(req: IncomingMessage, res: ServerResponse, id: string, mime: VideoMime, expectedDigest?: string) {
    await using file = await open(this.path(id), 'r').catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    });
    if (!file) return false;
    const { size, ino, mtimeMs } = await file.stat();
    if (size <= 0 || (expectedDigest !== undefined && await fileDigest(file) !== expectedDigest)) return false;
    const tag = `"${ino}-${size}-${mtimeMs}"`;
    res.setHeader('Cache-Control', expectedDigest ? 'no-store' : 'private, max-age=300');
    res.setHeader('ETag', tag);
    if (req.headers['if-none-match']?.split(/\s*,\s*/).some(value => value === '*' || value === tag || value === 'W/' + tag)) {
      res.writeHead(304).end();
      return true;
    }
    const requestedRange = !req.headers['if-range'] || req.headers['if-range'] === tag ? req.headers.range : undefined;
    const range = byteRange(requestedRange, size);
    if (!range) {
      res.setHeader('Cache-Control', 'no-store');
      res.writeHead(416, { 'Content-Range': 'bytes */' + size, 'Accept-Ranges': 'bytes' });
      res.end();
      return true;
    }

    const headers: Record<string, string | number> = {
      'Content-Type': mime,
      'Content-Length': range.end - range.start + 1,
      'Accept-Ranges': 'bytes',
    };
    if (requestedRange) headers['Content-Range'] = 'bytes ' + range.start + '-' + range.end + '/' + size;
    res.writeHead(requestedRange ? 206 : 200, headers);
    if (req.method === 'HEAD') res.end();
    else await pipeline(file.createReadStream(range), res);
    return true;
  }
}

function byteRange(value: string | undefined, size: number) {
  if (!value) return { start: 0, end: size - 1 };
  const match = value.match(/^bytes=(\d*)-(\d*)$/);
  if (!match) return;
  const [, begin, finish] = match;
  const first = begin ? Number(begin) : undefined;
  const last = finish ? Number(finish) : undefined;
  if ((first !== undefined && !Number.isSafeInteger(first)) || (last !== undefined && !Number.isSafeInteger(last))) return;
  if (first === undefined) {
    if (!last) return;
    return { start: Math.max(0, size - last), end: size - 1 };
  }
  const end = Math.min(last ?? size - 1, size - 1);
  if (first >= size || end < first) return;
  return { start: first, end };
}
