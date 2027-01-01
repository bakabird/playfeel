import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, statSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as wait } from 'node:timers/promises';

process.chdir(join(import.meta.dirname, '..'));
const dir = await mkdtemp(join(tmpdir(), 'playfeel launcher-'));
const data = join(dir, 'history.sqlite');
const windows = process.platform === 'win32';
const desktop = windows ? 'Playfeel.cmd' : process.platform === 'darwin' ? 'Playfeel.command' : 'Playfeel.sh';
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(TOTOLOOK|PLAYFEEL|OMP)_/i.test(key))),
  TOTOLOOK_OMP: join(process.cwd(), 'test', 'fixtures', 'omp.mjs'), TOTOLOOK_MODEL: 'mock/initial',
  LOCALAPPDATA: dir, TOTOLOOK_HISTORY_PATH: data, PLAYFEEL_NO_OPEN: '1', DISPLAY: '', WAYLAND_DISPLAY: '',
};

function command(name, args) {
  if (!windows) return ['./' + name, args];
  return ['cmd.exe', ['/d', '/c', name === desktop ? name : name + '.cmd', ...args]];
}

function invoke(name, args, input = '') {
  const result = spawnSync(...command(name, args), { env, input, encoding: 'utf8', timeout: 60_000 });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return result.stdout;
}

async function verifyRun() {
  const app = spawn(...command('run', ['--port', '0', '--no-open']), {
    env, detached: !windows, stdio: ['ignore', 'pipe', 'inherit'],
  });
  const closed = once(app, 'close');
  const lines = createInterface({ input: app.stdout });
  const timeout = setTimeout(() => lines.close(), 30_000);
  try {
    let url;
    for await (const line of lines) {
      console.log(line);
      url = line.match(/Playfeel 游感\s+(http:\/\/127\.0\.0\.1:\d+)/)?.[1];
      if (url) break;
    }
    assert.ok(url, 'The run command did not start the service.');
    const response = await fetch(url + '/api/model-settings', { signal: AbortSignal.timeout(5000) });
    assert.equal(response.status, 200);
    const settings = await response.json();
    assert.equal(settings.defaultModelId, 'mock/default');
    assert.equal(settings.defaultThinkingLevel, 'medium');
    const marker = join(dir, '.playfeel-launcher.json');
    for (let i = 0; i < 50 && !existsSync(marker); i++) await wait(50);
    assert.ok(existsSync(marker));
    const again = invoke(desktop, []);
    assert.ok(again.includes('游感正在运行  ' + url), again);
  } finally {
    clearTimeout(timeout);
    if (app.pid && app.exitCode === null && app.signalCode === null) {
      if (windows) spawnSync('taskkill.exe', ['/PID', String(app.pid), '/T', '/F']);
      else process.kill(-app.pid, 'SIGTERM');
    }
    await closed;
  }
}

try {
  invoke('setup', ['--yes']);
  const modified = statSync('dist/.playfeel-build').mtimeMs;
  assert.equal(existsSync(data), false);
  invoke('setup', [], '1\n1\n4\n3\n');
  assert.equal(existsSync(data), false);
  invoke('setup', [], '1\n1\n4\n1\n');
  assert.ok(existsSync(data));
  await verifyRun();
  assert.equal(statSync('dist/.playfeel-build').mtimeMs, modified);
  console.log('Wizard, settings, service, desktop reuse and build cache passed on ' + process.platform);
} finally {
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
}
