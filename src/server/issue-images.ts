import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { MaterialCitation } from '../contracts.js';
import { recordingDigest, type VideoArchive } from './archive.js';
import { config } from './config.js';
import type { History } from './history.js';
import type { StoredPage } from './issue-pages.js';

const run = promisify(execFile);
export const microseconds = (ms: number) => Math.round(ms * 1000);

async function screenshot(path: string, timeUs: number, signal: AbortSignal) {
  const { stdout } = await run(config.ffmpeg, [
    '-nostdin', '-v', 'error', '-protocol_whitelist', 'file,pipe', '-format_whitelist', 'mov,matroska,webm',
    '-ss', Math.max(0, timeUs - 1) + 'us', '-i', path, '-map', '0:V:0', '-filter_threads', '1',
    '-vf', "scale=w='min(iw,1280)':h='min(ih,1280)':force_original_aspect_ratio=decrease",
    '-frames:v', '1', '-fps_mode', 'passthrough', '-an', '-sn', '-dn', '-c:v', 'mjpeg',
    '-q:v', '5', '-threads:v', '1', '-f', 'image2pipe', 'pipe:1',
  ], { signal, timeout: 20_000, maxBuffer: 2 * 1024 * 1024, encoding: 'buffer' });
  if (stdout.length) return stdout;
}

function archivedSources(history: History, id: string) {
  const report = history.savedReport(id);
  const refs = new Map<number, MaterialCitation[]>();
  if (report?.kind !== 'commentary' || report.commentary.status !== 'complete' || !('problems' in report.commentary)) return refs;
  for (const item of report.commentary.problems) {
    for (const ref of item.citations) {
      const timeUs = report.reviewFrameTimesUs?.[ref.frame];
      if (timeUs !== undefined) refs.set(timeUs, [...refs.get(timeUs) ?? [], ref]);
    }
  }
  return refs;
}

export function issueImages(history: History, videos: VideoArchive, signal: AbortSignal) {
  const pages = history.issuePages;
  const pending = new Map<string, { page: StoredPage; task: Promise<void> }>();

  async function capture({ jobId, token, items }: StoredPage) {
    const available = pages.positions(token);
    const needed = new Set(items.flatMap(item => item.times.map(microseconds))
      .filter(time => Number.isSafeInteger(time) && time >= 0 && !available.has(time)));
    if (!needed.size) return;
    const path = videos.path(jobId);
    const expected = history.sourceDigest(jobId);
    const matches = async () => !expected || await recordingDigest(path, signal).catch(() => undefined) === expected;
    const canRead = await videos.has(jobId) && await matches();
    let refs: ReturnType<typeof archivedSources> | undefined;
    for (const time of needed) {
      signal.throwIfAborted();
      let image = canRead ? await screenshot(path, time, signal).catch(() => undefined) : undefined;
      if (image && !await matches()) return;
      if (!image) {
        refs ??= archivedSources(history, jobId);
        for (const ref of refs.get(time) ?? []) {
          image = await history.materialImage(jobId, ref.materialId, ref.frame);
          if (image) break;
        }
      }
      if (image && !pages.storeImage(token, time, image)) return;
    }
  }

  return async function prepare(page: StoredPage): Promise<void> {
    const work = pending.get(page.token);
    if (work) {
      await work.task;
      if (work.page.revision === page.revision && work.page.items.length >= page.items.length) return;
      return prepare(page);
    }
    const task = capture(page).finally(() => pending.delete(page.token));
    pending.set(page.token, { page, task });
    return task;
  };
}
