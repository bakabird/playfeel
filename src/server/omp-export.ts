import { createReadStream } from 'node:fs';
import { lstat, mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, extname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import type { OmpSessionDetail, VideoReviewRound } from '../contracts.js';
import { ompCommand } from '../tuning/omp-command.js';
import { config } from './config.js';
import type { History } from './history.js';
import { ompPromptFile, reviewConfigFile, ompResumeCommand, ompSessionDirectory, OmpError } from './omp.js';
import { run } from './process.js';
import { encoding } from './responses.js';

async function hasFile(path: string) {
  const info = await lstat(path).catch(() => undefined);
  return Boolean(info?.isFile() && info.size);
}

export async function nativeOmpSessionFile(directory: string, fileName: string) {
  if (basename(fileName) !== fileName || extname(fileName) !== '.jsonl') return;
  const file = join(directory, fileName);
  if (await hasFile(file)) return file;
}

async function sessionDirectory(history: History, jobId: string, ...parts: string[]) {
  let directory = history.ompWorkspace(jobId);
  if (!(await lstat(directory).catch(() => undefined))?.isDirectory()) return;
  for (const part of parts) {
    if (!part || part === '.' || part === '..' || basename(part) !== part) return;
    directory = join(directory, part);
    if (!(await lstat(directory).catch(() => undefined))?.isDirectory()) return;
  }
  return directory;
}

export async function nativeResearchFile(history: History, jobId: string, session: string, recorded?: string) {
  const directory = await sessionDirectory(history, jobId, 'research', session);
  if (!directory) return;
  if (recorded) return nativeOmpSessionFile(directory, recorded);
  const matches = (await readdir(directory, { withFileTypes: true }).catch(() => []))
    .filter(item => item.isFile() && (item.name === session + '.jsonl' || item.name.endsWith('_' + session + '.jsonl')));
  if (matches.length === 1) return nativeOmpSessionFile(directory, matches[0].name);
}

export async function nativeReviewFiles(history: History, jobId: string, author: string, rounds: VideoReviewRound[]) {
  const name = history.nativeSession(jobId, author)?.fileName;
  if (!name || extname(name) !== '.jsonl' || basename(name) !== name) return [];
  const directory = await sessionDirectory(history, jobId, 'sessions', author, basename(name, '.jsonl'));
  if (!directory) return [];
  const unique = new Set<string>();
  const repeated = new Set<string>();
  for (const { child } of rounds) {
    if (!child) continue;
    if (unique.has(child)) repeated.add(child);
    unique.add(child);
  }
  return Promise.all(rounds.map(({ child }) => child && !repeated.has(child)
    ? nativeOmpSessionFile(directory, child + '.jsonl') : undefined));
}

export async function nativeOmpSession(history: History, jobId: string, sessionId: string, detail?: OmpSessionDetail) {
  const entry = history.nativeSession(jobId, sessionId);
  if (!entry) return;
  const workspace = await realpath(history.ompWorkspace(jobId)).catch(() => undefined);
  if (!workspace) return;
  const directory = ompSessionDirectory(workspace, sessionId);
  const file = await nativeOmpSessionFile(directory, entry.fileName);
  if (!file) return;
  if (!detail || entry.status === 'running') return { file };

  const audit = detail.workspace;
  const paths = audit && ['INDEX.md', ...audit.files.map(file => file.path)];
  const cwd = audit ? join(directory, 'workspace') : workspace;
  const recording = join(workspace, 'upload.mp4');
  const video = entry.video ? recording : undefined;
  const reviewId = await hasFile(join(directory, reviewConfigFile)) ? sessionId : undefined;
  const problems = Boolean(reviewId) && await hasFile(join(cwd, '.omp', 'agents', 'totolook-grammar-review.md'));
  const canResume = await hasFile(join(directory, ompPromptFile)) && (!(video || reviewId) || await hasFile(recording));
  const commentary = canResume && problems ? history.analysisSnapshot(jobId)?.research?.commentary : undefined;
  const wholeGame = commentary?.wholeGame === true && detail.systemPrompt !== commentary.local?.author;
  const resumeCommand = canResume
    ? ompResumeCommand(file, cwd, { modelId: entry.model, thinkingLevel: entry.thinkingLevel }, video, reviewId, paths, recording, problems, wholeGame)
    : undefined;
  return { file, resumeCommand };
}

const exportPolicy = [
  'sandbox allow-scripts',
  "default-src 'none'",
  "script-src 'unsafe-inline' blob: https://stencil.so/assets/omp/ https://build.stencil.so/web/omp/",
  "style-src 'unsafe-inline'",
  'img-src data: blob:',
  'font-src data:',
  "connect-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

export async function serveOmpExport(res: ServerResponse, file: string, signal: AbortSignal) {
  const directory = await mkdtemp(join(tmpdir(), 'totolook-export-'));
  const output = join(directory, 'session.html');
  const disconnected = new AbortController();
  const abort = () => disconnected.abort();
  const requestSignal = AbortSignal.any([signal, disconnected.signal]);
  res.once('close', abort);
  try {
    const [executable, ...entry] = ompCommand(config.omp);
    await run(executable, [...entry, '--export', file, output], requestSignal, 60_000);
    if (res.destroyed) return;
    const info = await lstat(output);
    if (!info.isFile() || !info.size) throw new Error('Missing OMP export.');
    res.setHeader('Content-Security-Policy', exportPolicy);
    const compressed = info.size >= 1024 && encoding(res, ['gzip']) === 'gzip';
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8', 'Vary': 'Accept-Encoding',
      ...(compressed ? { 'Content-Encoding': 'gzip' } : { 'Content-Length': info.size }),
    });
    const stream = createReadStream(output);
    if (compressed) await pipeline(stream, createGzip({ level: 3 }), res, { signal: requestSignal });
    else await pipeline(stream, res, { signal: requestSignal });
  } catch {
    if (!res.destroyed) throw new OmpError('OMP 未能导出会话记录，请稍后重试。');
  } finally {
    res.off('close', abort);
    await rm(directory, { force: true, recursive: true }).catch(() => {});
  }
}
