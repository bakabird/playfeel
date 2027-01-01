import { execFile, fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { bootstrap } from './bootstrap.mjs';
import { prepareMedia } from './prepare-media.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const data = resolve(process.env.TOTOLOOK_HISTORY_PATH || join(root, '.cache', 'history.sqlite'));
const marker = join(dirname(data), '.playfeel-launcher.json');
const launch = process.platform === 'win32' ? '.\\run.cmd' : './run';

function openPage(url) {
  const [command, ...args] = process.platform === 'darwin' ? ['open', url]
    : process.platform === 'win32' ? ['rundll32.exe', 'url.dll,FileProtocolHandler', url] : ['xdg-open', url];
  execFile(command, args, { windowsHide: true, timeout: 15_000 }, error => {
    if (error) console.error('请在浏览器打开 ' + url);
  });
}

async function existing() {
  try {
    const { port, id } = JSON.parse(readFileSync(marker, 'utf8'));
    if (!Number.isInteger(port) || port < 1 || port > 65535 || typeof id !== 'string') return;
    const url = 'http://127.0.0.1:' + port;
    const response = await fetch(url + '/api/launcher', { method: 'HEAD', redirect: 'error', signal: AbortSignal.timeout(1200) });
    if (response.ok && response.headers.get('X-Playfeel-Instance') === id) return url;
  } catch {}
}

async function start() {
  const { values } = parseArgs({ options: {
    help: { type: 'boolean', short: 'h' }, desktop: { type: 'boolean' },
    'no-open': { type: 'boolean' }, port: { type: 'string' },
  } });
  if (values.help) {
    console.log(launch + '  启动本机服务并打开浏览器\n  --no-open  只在终端显示地址\n  --port 0   自动选择空闲端口，也可指定 1 到 65535');
    return;
  }
  const port = values.port ?? process.env.TOTOLOOK_PORT;
  if (port !== undefined && (!/^\d+$/.test(port) || Number(port) > 65535)) throw new Error('端口须为 0 到 65535 的整数。');
  const desktop = values.desktop;
  const open = !values['no-open'] && process.env.PLAYFEEL_NO_OPEN !== '1'
    && (process.platform !== 'linux' || process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
  if (desktop) {
    const url = await existing();
    if (url) {
      console.log('游感正在运行  ' + url);
      if (open) openPage(url);
      return;
    }
  }

  bootstrap(desktop ? 'desktop' : 'run');
  if (desktop && await prepareMedia() !== 'ok') {
    console.warn('视频工具暂不可用，仍可查看示例。重新打开启动器可重试，也可指定 TOTOLOOK_FFMPEG 和 TOTOLOOK_FFPROBE。');
  }
  const first = desktop && !existsSync(data);
  const id = randomUUID();
  const child = fork(join(root, 'dist/server/index.js'), port === undefined ? [] : ['--port', port], {
    cwd: root, stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
    env: { ...process.env, PLAYFEEL_INSTANCE: id, PLAYFEEL_AUTO_PORT: desktop && port === undefined ? '1' : '0' },
  });
  function removeMarker() {
    try {
      if (JSON.parse(readFileSync(marker, 'utf8')).id === id) unlinkSync(marker);
    } catch {}
  }
  function stop() {
    removeMarker();
    if (child.connected) child.disconnect();
  }
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  process.on('SIGHUP', stop);
  child.once('message', msg => {
    if (!child.connected || msg?.service !== 'totolook' || !Number.isInteger(msg.port) || msg.port < 1 || msg.port > 65535) return;
    try {
      const temporary = marker + '.' + id;
      writeFileSync(temporary, JSON.stringify({ id, port: msg.port }), { flag: 'wx', mode: 0o600 });
      renameSync(temporary, marker);
    } catch {
      console.warn('无法记录启动地址。再次使用时请打开上方地址。');
    }
    if (open) openPage('http://127.0.0.1:' + msg.port + (first ? '/?setup=1' : '/'));
  });
  child.once('error', error => {
    console.error('无法启动本机服务。' + error.message);
    process.exitCode = 1;
  });
  child.once('close', (code, signal) => {
    removeMarker();
    process.exitCode ??= code ?? (signal === 'SIGINT' ? 0 : 1);
  });
}

try {
  await start();
} catch (error) {
  console.error('游感启动失败。' + error.message);
  process.exitCode = 1;
}
