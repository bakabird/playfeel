import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { VIDEO_READING_TEST } from '../contracts.js';

const scripts = resolve(import.meta.dirname, '../../evals/promptfoo');

export function promptfooWorkbenchPath(historyPath: string, testId = VIDEO_READING_TEST) {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(testId)) throw new Error('测试项编号无效。');
  const directory = join(dirname(resolve(historyPath)), 'promptfoo', 'workbench');
  return join(directory, testId === VIDEO_READING_TEST ? '' : testId, 'promptfooconfig.yaml');
}

export function promptfooProjectEnv(historyPath: string) {
  return { ...process.env, PROMPTFOO_CONFIG_DIR: join(dirname(resolve(historyPath)), 'promptfoo', 'results'),
    PROMPTFOO_DISABLE_TEMPLATING: 'true', PROMPTFOO_DISABLE_SHARING: 'true' };
}

export async function recordPromptfooViewer(historyPath: string, port: number) {
  const directory = promptfooProjectEnv(historyPath).PROMPTFOO_CONFIG_DIR;
  await mkdir(directory, { recursive: true });
  const temporary = join(directory, 'viewer-' + randomUUID() + '.json');
  await writeFile(temporary, JSON.stringify({ pid: process.pid, port }), { mode: 0o600 });
  await rename(temporary, join(directory, 'viewer.json'));
}

export async function promptfooViewerBase(historyPath: string) {
  const file = join(promptfooProjectEnv(historyPath).PROMPTFOO_CONFIG_DIR, 'viewer.json');
  const active = await readFile(file, 'utf8').then(value => JSON.parse(value)).catch(() => undefined);
  if (Number.isInteger(active?.pid) && active.pid > 0 && Number.isInteger(active.port) && active.port > 0 && active.port <= 65535) {
    try {
      process.kill(active.pid, 0);
      return 'http://127.0.0.1:' + active.port;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
  }
  const port = Number(process.env.TOTOLOOK_PROMPTFOO_PORT ?? '15500');
  if (Number.isInteger(port) && port > 0 && port <= 65535) return 'http://127.0.0.1:' + port;
}

export function promptfooRevision(yaml: string) {
  return createHash('sha256').update(yaml).digest('hex');
}

export async function readAppliedPromptfoo(path: string) {
  const yaml = await readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  return yaml === null ? { yaml: '', revision: null } : { yaml, revision: promptfooRevision(yaml) };
}

export function promptfooAssertion<T extends { name: string }>(scorer: T, threshold: number, directory: string) {
  return { type: 'javascript', metric: scorer.name, value: 'file://' + join(scripts, 'grade.mjs'),
    config: { scorer, threshold, directory } };
}

export function promptfooProvider<T>(generator: string, model: T, system: string, directory: string,
  flow?: { testId: string; values: Record<string, string> }) {
  return { id: 'file://' + join(scripts, 'adapter.mjs'), label: generator,
    config: { generator, model, system, directory, ...(flow ? { flow } : {}) } };
}
