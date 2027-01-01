import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

process.chdir(join(import.meta.dirname, '..'));
assert.ok(!existsSync('node_modules') && !existsSync('dist'), 'Run in a fresh checkout without dependencies or generated files.');
const dir = await mkdtemp(join(tmpdir(), 'playfeel first start-'));
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(TOTOLOOK|PLAYFEEL|OMP)_/i.test(key)));
const windows = process.platform === 'win32';
const app = spawn(windows ? 'cmd.exe' : 'npm', windows ? ['/d', '/c', 'npm start'] : ['start'], {
  detached: !windows, stdio: ['ignore', 'pipe', 'inherit'],
  env: {
    ...env, TOTOLOOK_PORT: '0', LOCALAPPDATA: dir, TOTOLOOK_HISTORY_PATH: join(dir, 'history.sqlite'),
    TOTOLOOK_OMP: join(dir, 'missing-omp'), TOTOLOOK_FFMPEG: join(dir, 'missing-ffmpeg'),
    TOTOLOOK_FFPROBE: join(dir, 'missing-ffprobe'),
  },
});
const closed = once(app, 'close');
const lines = createInterface({ input: app.stdout });
const timeout = setTimeout(() => lines.close(), 240_000);
try {
  let url;
  for await (const line of lines) {
    console.log(line);
    url = line.match(/Playfeel 游感\s+(http:\/\/127\.0\.0\.1:\d+)/)?.[1];
    if (url) break;
  }
  assert.ok(url, 'npm start did not open the local service.');
  assert.ok(!existsSync('node_modules/promptfoo'), 'The basic installation should exclude Promptfoo.');
  const signal = AbortSignal.timeout(10_000);
  const page = await fetch(url, { signal });
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /id="show-example"/);
  assert.match(html, /id="example-title"/);
  assert.match(html, /id="show-setup"/);
  const check = await fetch(url + '/api/setup-check', { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal });
  assert.equal(check.status, 200);
  assert.deepEqual(await check.json(), { platform: process.platform, media: 'ffmpeg' });
  const models = await fetch(url + '/api/setup-models', { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal });
  assert.deepEqual(await models.json(), { status: 'missing', models: [] });
  const script = html.match(/<script src="(\/app\.js[^"]*)"/)?.[1];
  assert.ok(script);
  assert.equal((await fetch(url + script, { signal })).status, 200);
} finally {
  clearTimeout(timeout);
  if (app.pid && app.exitCode === null && app.signalCode === null) {
    if (windows) spawnSync('taskkill.exe', ['/PID', String(app.pid), '/T', '/F']);
    else process.kill(-app.pid, 'SIGTERM');
  }
  await closed;
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
}
