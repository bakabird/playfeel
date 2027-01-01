import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, rename, rm, stat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { isLongRecording, LIBRARY_VIDEO_ENCODING, MAX_LONG_UPLOAD_BYTES, MAX_UPLOAD_BYTES } from '../contracts.js';
import type { LibraryPage, LibraryVideo, TestbenchVideo, VideoUploadMode } from '../contracts.js';
import { VideoArchive } from './archive.js';
import { MAX_LONG_LIBRARY_BYTES, prepareVideo } from './media.js';
import { InputError } from './process.js';

const columns = 'id, file_name AS fileName, alias, byte_size AS size, duration_ms AS durationMs, mime, encoding';
const pageSize = 25;

function archiveKey({ id, encoding }: LibraryVideo) {
  return encoding ? id + '-' + encoding : id;
}

async function fileIdentity(path: string) {
  const file = await stat(path, { bigint: true }).catch(() => undefined);
  if (file?.isFile() && file.size > 0n) return file.dev + ':' + file.ino;
}

export class VideoLibrary {
  private readonly archive: VideoArchive;
  private readonly legacy: VideoArchive;
  private readonly operations = new Map<string, Promise<void>>();

  constructor(private readonly db: DatabaseSync, directory: string) {
    this.archive = new VideoArchive(directory, '.mp4');
    this.legacy = new VideoArchive(directory);
    db.exec(`CREATE TABLE IF NOT EXISTS library_videos (
      id TEXT PRIMARY KEY,
      file_name TEXT NOT NULL,
      alias TEXT NOT NULL DEFAULT '',
      byte_size INTEGER NOT NULL,
      duration_ms INTEGER NOT NULL,
      mime TEXT NOT NULL,
      encoding TEXT
    )`);
    if (!db.prepare("SELECT 1 FROM pragma_table_info('library_videos') WHERE name = 'encoding'").get()) {
      db.exec('ALTER TABLE library_videos ADD COLUMN encoding TEXT');
    }
  }

  async normalize(signal: AbortSignal) {
    const videos = this.db.prepare(`SELECT ${columns} FROM library_videos`).all() as unknown as LibraryVideo[];
    for (const video of videos) {
      signal.throwIfAborted();
      const key = archiveKey(video);
      if (!await this.legacy.has(key)) continue;
      const dir = await mkdtemp(join(tmpdir(), 'totolook-library-'));
      try {
        const existing = await this.archive.has(key);
        const source = existing ? this.archive.path(key) : this.legacy.path(key);
        const media = await prepareVideo(source, dir, signal);
        const size = (await stat(media.path)).size;
        if (!existing) await this.archive.save(key, media.path);
        this.insert({ ...video, size, durationMs: media.durationMs, mime: 'video/mp4' });
        await this.legacy.remove(key);
      } finally {
        await rm(dir, { force: true, recursive: true });
      }
    }
  }

  list(page: number, query: string): LibraryPage {
    const rows = this.db.prepare(`SELECT ${columns} FROM library_videos
      WHERE instr(lower(alias), lower(?)) > 0 OR instr(lower(file_name), lower(?)) > 0
      ORDER BY rowid DESC LIMIT ? OFFSET ?`)
      .all(query, query, pageSize + 1, (page - 1) * pageSize) as unknown as LibraryVideo[];
    return { items: rows.slice(0, pageSize), hasNext: rows.length > pageSize };
  }

  videoResources(ids?: ReadonlySet<string>): TestbenchVideo[] {
    const rows = this.db.prepare(
      'SELECT id, file_name AS fileName, alias, byte_size AS size, duration_ms AS durationMs FROM library_videos ORDER BY rowid DESC',
    ).all() as unknown as TestbenchVideo[];
    return ids ? rows.filter(row => ids.has(row.id)) : rows;
  }

  private get(id: string) {
    return this.db.prepare(`SELECT ${columns} FROM library_videos WHERE id = ?`).get(id) as unknown as LibraryVideo | undefined;
  }

  private insert(video: LibraryVideo) {
    this.db.prepare(`INSERT INTO library_videos
      (id, file_name, alias, byte_size, duration_ms, mime, encoding) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET byte_size = excluded.byte_size, duration_ms = excluded.duration_ms,
      mime = excluded.mime, encoding = excluded.encoding`)
      .run(video.id, video.fileName, video.alias, video.size, video.durationMs, video.mime, video.encoding ?? null);
  }

  private async serialize<T>(id: string, action: () => T | Promise<T>) {
    const work = (this.operations.get(id) ?? Promise.resolve()).then(action);
    const settled = work.then(() => {}, () => {});
    this.operations.set(id, settled);
    try {
      return await work;
    } finally {
      if (this.operations.get(id) === settled) this.operations.delete(id);
    }
  }

  available(id: string, encoding?: NonNullable<LibraryVideo['encoding']>) {
    return this.serialize(id, async () => {
      const video = this.get(id);
      if (video && (!encoding || video.encoding === encoding) && await this.archive.has(archiveKey(video))) return video;
    });
  }

  async matchRecording(paths: string[]) {
    const identities = new Set((await Promise.all(paths.map(fileIdentity))).filter(id => id !== undefined));
    if (!identities.size) return;
    const videos = this.db.prepare(`SELECT ${columns} FROM library_videos`).all() as unknown as LibraryVideo[];
    let match: LibraryVideo | undefined;
    for (const video of videos) {
      const found = await fileIdentity(this.archive.path(archiveKey(video)));
      if (found === undefined || !identities.has(found)) continue;
      if (match) return;
      match = video;
    }
    if (!match) return;
    const current = await this.available(match.id, match.encoding ?? undefined);
    if (current?.encoding === match.encoding) return current;
  }

  stage(id: string, dir: string) {
    return this.serialize(id, async () => {
      const video = this.get(id);
      if (!video) return;
      const staged = new VideoArchive(dir, '.mp4');
      try {
        await staged.save('upload', this.archive.path(archiveKey(video)));
        return { video, path: staged.path('upload') };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    });
  }

  rename(id: string, alias: string) {
    return this.serialize(id, () => this.db.prepare(`UPDATE library_videos SET alias = ? WHERE id = ? RETURNING ${columns}`)
      .get(alias, id) as unknown as LibraryVideo | undefined);
  }

  remove(id: string) {
    return this.serialize(id, async () => {
      const video = this.get(id);
      if (!video) return false;
      const path = this.archive.path(archiveKey(video));
      const removed = path + '.removed-' + randomUUID();
      const moved = await rename(path, removed).then(() => true, (error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
        return false;
      });
      try {
        this.db.prepare('DELETE FROM library_videos WHERE id = ?').run(id);
      } catch (error) {
        if (moved) await rename(removed, path);
        throw error;
      }
      if (moved) await rm(removed, { force: true }).catch(async error => {
        await rename(removed, path);
        this.insert(video);
        throw error;
      });
      return true;
    });
  }

  async save(id: string, digest: string, path: string, dir: string, fileName: string, signal: AbortSignal,
    encoding?: NonNullable<LibraryVideo['encoding']>, mode: VideoUploadMode = 'short') {
    const long = mode === 'long';
    if (mode !== 'short') {
      if (id !== digest || encoding !== LIBRARY_VIDEO_ENCODING) throw new InputError('录像上传模式无效。');
      if ((await stat(path)).size > MAX_LONG_UPLOAD_BYTES) {
        throw new InputError(long ? '长录像原文件超过 8 GiB。' : '短录像原文件超过 8 GiB。');
      }
    }
    const hash = createHash('sha256');
    for await (const bytes of createReadStream(path, { signal })) hash.update(bytes);
    if (hash.digest('hex') !== digest) throw new InputError('视频内容与文件校验值不符，请重新选择视频。');
    const media = await prepareVideo(path, dir, signal, mode);
    const size = (await stat(media.path)).size;
    if (long ? size > MAX_LONG_LIBRARY_BYTES : size > MAX_UPLOAD_BYTES) {
      throw new InputError(long ? '转码后的长录像超过 4 GiB。' : '压缩后的视频超过 250 MiB。');
    }
    await this.serialize(id, async () => {
      const previous = this.get(id);
      if (previous && isLongRecording(previous.durationMs) !== long) throw new InputError('录像时长与上传模式不符。');
      const previousKey = previous && archiveKey(previous);
      if (previousKey && (!encoding || encoding === previous?.encoding) && await this.archive.has(previousKey)) return;
      const video: LibraryVideo = { id, fileName, alias: '', size, durationMs: media.durationMs, mime: 'video/mp4', encoding };
      const key = archiveKey(video);
      await this.archive.remove(key);
      await this.archive.save(key, media.path);
      try {
        this.insert(video);
      } catch (error) {
        await this.archive.remove(key);
        throw error;
      }
      if (previousKey && previousKey !== key) await this.archive.remove(previousKey).catch(() => {});
    });
  }

  inspectRecording<T>(id: string, inspect: (path: string, video: LibraryVideo) => Promise<T>) {
    return this.serialize(id, async () => {
      const video = this.get(id);
      if (video && await this.archive.has(archiveKey(video))) return inspect(this.archive.path(archiveKey(video)), video);
    });
  }

  async stream(req: IncomingMessage, res: ServerResponse, id: string, expectedDigest?: string) {
    const video = this.get(id);
    if (!video || await this.archive.stream(req, res, archiveKey(video), video.mime, expectedDigest)) return Boolean(video);
    const updated = this.get(id);
    return updated && updated.encoding !== video.encoding
      && this.archive.stream(req, res, archiveKey(updated), updated.mime, expectedDigest);
  }
}
