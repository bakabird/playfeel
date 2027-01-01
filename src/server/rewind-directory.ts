import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { windowsRuntime } from './windows-runtime.js';

async function privateDirectory(path: string) {
  const info = await lstat(path).catch(() => undefined);
  return info?.isDirectory() && (process.platform === 'win32' || (info.uid === process.getuid?.() && !(info.mode & 0o077)));
}

async function cleanAbandoned(root: string) {
  for (const name of await readdir(root)) {
    const match = /^session-([1-9]\d{0,8})-[a-zA-Z0-9]{6}$/.exec(name);
    if (!match) continue;
    try {
      process.kill(Number(match[1]), 0);
      continue;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') continue;
    }
    const path = join(root, name);
    if (!await privateDirectory(path)) continue;
    const marker = join(path, '.rewind');
    if (!(await lstat(marker).catch(() => undefined))?.isFile()) continue;
    if (await readFile(marker, 'utf8').catch(() => '') === name) await rm(path, { recursive: true, force: true });
  }
}

export async function withRewindDirectory<T>(action: (directory: string) => Promise<T>, parent?: string) {
  const root = process.platform === 'win32'
    ? join(parent ?? windowsRuntime(), 'rewind')
    : join(await realpath(parent ?? tmpdir()), 'totolook-rewind-' + process.getuid!());
  await mkdir(root, { recursive: true, mode: 0o700 });
  if (!await privateDirectory(root)) throw new Error('无法创建私有回溯目录。');
  await cleanAbandoned(root);
  const path = await mkdtemp(join(root, 'session-' + process.pid + '-'));
  try {
    await writeFile(join(path, '.rewind'), basename(path), { flag: 'wx', mode: 0o600 });
    const directory = join(path, 'environment');
    await mkdir(directory, { mode: 0o700 });
    return await action(directory);
  } finally {
    await rm(path, { recursive: true, force: true, maxRetries: 3 });
  }
}
