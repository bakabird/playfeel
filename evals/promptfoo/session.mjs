import { randomUUID } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export function session(directory, workspace) {
  const id = randomUUID();
  const sessionDirectory = join(directory, id);
  return { id, sessionDirectory, workspace: workspace ?? sessionDirectory };
}

export async function writeJson(path, data) {
  const temporary = path + '.' + randomUUID();
  await writeFile(temporary, JSON.stringify(data, null, 2), { mode: 0o600 });
  await rename(temporary, path);
}

export async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

let cancellation;

export function evaluationSignal(signal, progress) {
  if (!progress) return signal ?? new AbortController().signal;
  if (!cancellation) {
    cancellation = new AbortController();
    process.once('SIGINT', () => cancellation.abort());
    process.once('SIGTERM', () => cancellation.abort());
  }
  return signal ? AbortSignal.any([signal, cancellation.signal]) : cancellation.signal;
}
