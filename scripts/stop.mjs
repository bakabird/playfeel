import { execFile } from 'node:child_process';
import { readlink, realpath } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const run = promisify(execFile);
const root = await realpath(resolve(import.meta.dirname, '..'));
const uid = process.getuid?.();
const commandName = process.platform === 'darwin' ? 'ucomm' : 'comm';
const listing = ['-axww', '-o', `pid=,uid=,lstart=,${commandName}=,args=`];
const nodeArgv = /^\s*(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\d+\s+\d\d:\d\d:\d\d\s+\d{4})\s+(\S+)\s+(.+)$/;
const entryPoint = /^(?:node|\/.*?\/node)\s+(.+)$/;
const devScript = 'scripts/dev.mjs';
const pubScript = 'dist/server/index.js';

async function processList() {
  const { stdout } = await run('ps', listing, { env: { ...process.env, LC_ALL: 'C' }, maxBuffer: 8 * 1024 * 1024 });
  return stdout.split('\n').flatMap(line => {
    const info = line.match(nodeArgv);
    if (!info || Number(info[2]) !== uid || basename(info[4]) !== 'node') return [];
    const argv = info[5].trim().match(entryPoint);
    if (!argv) return [];
    const path = argv[1].replace(/(?: --tailnet| --port \d+)+$/, '');
    const entry = resolve(root, path);
    if (entry.endsWith('/' + devScript) && path === argv[1]) {
      return [{ pid: Number(info[1]), started: info[3], mode: 'dev', entry, script: devScript }];
    }
    if (entry.endsWith('/' + pubScript)) {
      return [{ pid: Number(info[1]), started: info[3], mode: 'pub', entry, script: pubScript }];
    }
    return [];
  });
}

async function workingDirectories(pids) {
  if (process.platform === 'linux') {
    return new Map(await Promise.all(pids.map(async pid =>
      [pid, await readlink(`/proc/${pid}/cwd`).catch(() => undefined)])));
  }
  const { stdout } = await run('lsof', ['-a', '-p', pids.join(','), '-d', 'cwd', '-Fn']).catch(error => {
    if (error.code === 1 && !error.stderr) return { stdout: error.stdout ?? '' };
    throw error;
  });
  const paths = new Map();
  let pid;
  for (const field of stdout.split('\n')) {
    if (field.startsWith('p')) pid = Number(field.slice(1));
    if (field.startsWith('n') && pid) paths.set(pid, field.slice(1));
  }
  return paths;
}

async function ownedProcesses() {
  const processes = await processList();
  if (!processes.length) return [];
  const paths = await workingDirectories(processes.map(process => process.pid));
  const owned = await Promise.all(processes.map(async process => {
    const directory = paths.get(process.pid);
    if (!directory || await realpath(directory).catch(() => undefined) !== root) return;
    const expected = join(root, process.script);
    if (process.entry === expected) return process;
    const entry = await realpath(process.entry).catch(() => undefined);
    if (entry && entry === await realpath(expected).catch(() => undefined)) return process;
  }));
  return owned.filter(Boolean);
}

function identity({ pid, started, entry }) {
  return `${pid}:${started}:${entry}`;
}

async function stop() {
  if (process.platform === 'win32') {
    const { stopInstances } = await import('../dist/server/windows-runtime.js');
    const count = await stopInstances(root);
    return console.log(count ? `已停止 ${count} 个 Playfeel 实例。` : '当前项目没有运行中的 dev 或 pub。');
  }
  const targets = new Set((await ownedProcesses()).map(identity));
  const stopping = new Set();
  for (const instance of await processList()) {
    const key = identity(instance);
    if (!targets.has(key)) continue;
    try {
      process.kill(instance.pid, 'SIGTERM');
      stopping.add(key);
    } catch (error) {
      if (error.code !== 'ESRCH') throw error;
    }
  }
  if (!stopping.size) return console.log('当前项目没有运行中的 dev 或 pub。');
  const deadline = performance.now() + 25_000;
  do {
    const remaining = (await processList()).filter(instance => stopping.has(identity(instance)));
    if (!remaining.length) return console.log(`已停止 ${stopping.size} 个 Playfeel 实例。`);
    if (performance.now() >= deadline) throw new Error('仍在停止：' + remaining.map(({ mode, pid }) => `${mode} (${pid})`).join('、'));
    await delay(200);
  } while (true);
}

try {
  await stop();
} catch (error) {
  console.error('停止 Playfeel 失败。' + error.message);
  process.exitCode = 1;
}
