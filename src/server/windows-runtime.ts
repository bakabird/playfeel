import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { readdir, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export function windowsRuntime() {
  return join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'Playfeel');
}

function instances(project: string) {
  const key = createHash('sha256').update(realpathSync(project)).digest('hex');
  return join(windowsRuntime(), 'instances', key);
}

export function listenForStop(project: string, close: () => void) {
  const cwd = process.cwd();
  const launchedHere = [join(cwd, 'dist/server/index.js'), join(cwd, 'scripts/dev.mjs')].includes(process.argv[1]);
  const directory = instances(launchedHere ? cwd : project);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const marker = join(directory, process.pid + '-' + randomUUID());
  writeFileSync(marker, '', { flag: 'wx', mode: 0o600 });
  const requested = marker + '.stop';
  process.once('exit', () => {
    rmSync(marker, { force: true });
    rmSync(requested, { force: true });
  });
  const timer = setInterval(() => {
    if (!existsSync(requested)) return;
    clearInterval(timer);
    close();
  }, 250).unref();
}

export async function stopInstances(project: string) {
  const directory = instances(project);
  if (!existsSync(directory)) return 0;
  const pending: string[] = [];
  for (const file of await readdir(directory, { withFileTypes: true })) {
    const match = /^([1-9]\d{0,9})-[\da-f-]{36}(\.stop)?$/.exec(file.name);
    if (!match || !file.isFile()) continue;
    const marker = join(directory, file.name);
    try {
      process.kill(Number(match[1]), 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') await rm(marker, { force: true });
      continue;
    }
    if (match[2]) pending.push(marker);
    else {
      try {
        await rename(marker, marker + '.stop');
        pending.push(marker + '.stop');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
  }
  const deadline = performance.now() + 25_000;
  while (pending.some(path => existsSync(path))) {
    if (performance.now() >= deadline) throw new Error('仍有游感实例正在停止。');
    await delay(200);
  }
  return pending.length;
}
