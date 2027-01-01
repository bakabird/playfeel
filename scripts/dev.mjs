import { fork, spawn } from 'node:child_process';
import { once } from 'node:events';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promptfooProjectEnv, promptfooViewerBase, recordPromptfooViewer } from '../dist/tuning/promptfoo.js';
import { createPromptfooWeb } from './promptfoo-web.mjs';

const root = resolve(import.meta.dirname, '..');
const host = '127.0.0.1';
const historyPath = process.env.TOTOLOOK_HISTORY_PATH || join(root, '.cache', 'history.sqlite');
const requestedPort = process.env.TOTOLOOK_PROMPTFOO_PORT ?? '15500';
if (!/^\d+$/.test(requestedPort) || Number(requestedPort) > 65_535) {
  throw new Error('TOTOLOOK_PROMPTFOO_PORT 必须是 0 到 65535 之间的端口。');
}

function setupUrl(port) {
  return `http://${host}:${port}/setup`;
}

async function openSetup() {
  const origin = await promptfooViewerBase(historyPath);
  const url = origin ? origin + '/setup' : setupUrl(Number(requestedPort));
  try {
    const response = await fetch(new URL('/__totolook/revision', url), { signal: AbortSignal.timeout(3000) });
    if (!response.ok || !Object.hasOwn(await response.json(), 'revision')) throw new Error();
  } catch {
    throw new Error('请先运行 npm run dev，再打开项目的 Promptfoo 设置页。');
  }
  if (process.platform !== 'darwin') return console.log(url);
  const browser = spawn('open', [url], { stdio: 'inherit' });
  const [code] = await once(browser, 'exit');
  if (code !== 0) console.log(url);
}

async function start() {
  const web = await createPromptfooWeb(historyPath);
  const children = new Set();
  const shutdown = new AbortController();

  function stop(code, reason) {
    if (shutdown.signal.aborted) return;
    shutdown.abort();
    if (reason) console.error(reason);
    process.exitCode = code;
    web.close();
    for (const child of children) {
      if (process.platform === 'win32' && child.connected) child.disconnect();
      else child.kill('SIGTERM');
    }
    if (children.size) setTimeout(() => {
      for (const child of children) child.kill('SIGKILL');
    }, 5000).unref();
  }

  function launch(name, module, args, options = {}) {
    const child = fork(join(root, module), args, { cwd: root, stdio: ['ignore', 'inherit', 'inherit', 'ipc'], ...options });
    children.add(child);
    child.once('error', error => { children.delete(child); stop(1, `${name} 启动失败：${error.message}`); });
    child.once('exit', (code, signal) => { children.delete(child); stop(1, `${name} 已退出（${code ?? signal}）。`); });
    return child;
  }

  async function ready(child, service) {
    const signal = AbortSignal.any([shutdown.signal, AbortSignal.timeout(90_000)]);
    const [{ service: name, port }] = await once(child, 'message', { signal }).catch(error => {
      if (error.name === 'AbortError' && !shutdown.signal.aborted) throw new Error(`${service} 启动超时。`);
      throw error;
    });
    if (name !== service || !Number.isInteger(port) || port < 1) throw new Error(`${service} 未报告有效的监听地址。`);
    return port;
  }

  process.once('SIGINT', () => stop(0));
  process.once('SIGTERM', () => stop(0));

  try {
    if (process.platform === 'win32') {
      const { listenForStop } = await import('../dist/server/windows-runtime.js');
      listenForStop(root, () => stop(0));
    }
    web.server.listen(Number(requestedPort), host);
    await once(web.server, 'listening', { signal: shutdown.signal });
    web.server.on('error', error => stop(1, `Promptfoo 入口失败：${error.message}`));
    const port = web.server.address().port;
    const playfeel = launch('Playfeel', 'dist/server/index.js', ['--dev'], {
      env: { ...process.env, TOTOLOOK_HISTORY_PATH: historyPath, TOTOLOOK_PROMPTFOO_PORT: String(port) },
    });
    await ready(playfeel, 'totolook');
    const promptfoo = launch('Promptfoo', 'node_modules/promptfoo/dist/src/entrypoint.js', ['view', '--no', '--port', '0'], {
      execArgv: ['--import', pathToFileURL(join(root, 'scripts', 'promptfoo-loopback.mjs')).href],
      env: { ...promptfooProjectEnv(historyPath), API_PORT: String(port), PROMPTFOO_DISABLE_UPDATE: 'true', LOG_LEVEL: 'warn' },
    });
    web.connect(await ready(promptfoo, 'promptfoo'));
    await recordPromptfooViewer(historyPath, port);
    console.log('Promptfoo 调优  ' + setupUrl(port));
  } catch (error) {
    if (error.code === 'EADDRINUSE') {
      stop(1, `Promptfoo 端口 ${requestedPort} 已被占用。请设置 TOTOLOOK_PROMPTFOO_PORT 使用其他端口。`);
    } else if (!shutdown.signal.aborted) stop(1, error.message);
  }
}

if (process.argv[2] === '--open') await openSetup();
else if (process.argv.length === 2) await start();
else throw new Error('调优模式仅支持本机访问。请运行 npm run dev。');
