import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { english } from '../dist/client/en.js';

const run = promisify(execFile);
const scoringScripts = ['/experiments-scoring.js', '/experiment-ratings.js', '/experiments-player.js',
  '/experiments-draft.js', '/experiments-alignment.js', '/experiments-comparison.js'];
const benchScripts = (await readdir(new URL('../src/client/', import.meta.url)))
  .filter(name => /^testbench(?:-[\w-]+)?\.ts$/.test(name))
  .map(name => '/' + name.replace(/\.ts$/, '.js'));

async function sandbox(t) {
  const dir = await mkdtemp(join(tmpdir(), 'totolook-launch-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function launch(t, dir, args, env = {}, cwd) {
  const child = spawn(process.execPath, args, { cwd, env: { ...process.env, TOTOLOOK_PORT: '0', TOTOLOOK_PROMPTFOO_PORT: '0',
    TOTOLOOK_HISTORY_PATH: join(dir, 'history.sqlite'), PROMPTFOO_DISABLE_TELEMETRY: 'true', ...env },
    stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const exit = once(child, 'close');
  async function stop(signal = 'SIGTERM') {
    if (child.exitCode === null && child.signalCode === null) child.kill(signal);
    return exit;
  }
  t.after(() => stop());
  async function address(label) {
    for (let attempt = 0; attempt < 450; attempt++) {
      const match = stdout.match(new RegExp(label + '\\s+(http://127\\.0\\.0\\.1:\\d+)'));
      if (match) return match[1];
      if (child.exitCode !== null || child.signalCode !== null) break;
      await delay(200);
    }
    assert.fail(stdout + stderr);
  }
  return { exit, stop, address, stderr: () => stderr };
}

test('a busy port explains how to start on an available port without changing the environment', async t => {
  const dir = await sandbox(t);
  const occupied = createServer();
  t.after(() => occupied.close());
  occupied.listen(0, '127.0.0.1');
  await once(occupied, 'listening');
  const env = { TOTOLOOK_PORT: String(occupied.address().port) };
  const attempt = launch(t, dir, ['dist/server/index.js'], env);
  assert.equal((await attempt.exit)[0], 1);
  assert.match(attempt.stderr(), /npm start -- --port 0/);
  const app = launch(t, dir, ['dist/server/index.js', '--port', '0'], env);
  const url = await app.address('Playfeel 游感');
  assert.notEqual(new URL(url).port, env.TOTOLOOK_PORT);
  assert.equal((await fetch(url)).status, 200);
});

test('publish mode serves everyday pages and excludes the entire test bench and its assets', async t => {
  const dir = await sandbox(t);
  const pub = launch(t, dir, ['dist/server/index.js']);
  const base = await pub.address('Playfeel 游感');
  for (const path of ['/', '/library', '/history', '/campaign', '/issues', '/settings', '/debug']) {
    const response = await fetch(base + path);
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.doesNotMatch(html, /href="\/testbench"/);
    assert.match(html, /href="\/campaign"/);
    if (path === '/issues') {
      const script = html.match(/<script src="(\/issues\.js\?v=[a-f0-9]+)"/)[1];
      assert.equal((await fetch(base + script)).status, 200);
      for (const [, copy] of html.matchAll(/data-i18n>([^<]+)<\//g)) assert.ok(english[copy.trim()], copy);
    }
    if (path === '/campaign') {
      assert.match(html, /href="\/campaign" aria-current="page"/);
      const script = html.match(/<script src="(\/campaign\.js\?v=[a-f0-9]+)"/)[1];
      assert.equal((await fetch(base + script)).status, 200);
      for (const [, copy] of html.matchAll(/data-i18n>([^<]+)<\//g)) assert.ok(english[copy.trim()], copy);
    }
    assert.match(html, /aria-label="游感首页"/);
    assert.match(html, /class="brand-wordmark" data-i18n>游感<\/span>/);
    assert.match(html, /class="brand-mark" src="\/brand\/mark\.svg\?v=/);
    const title = html.match(/<title data-i18n>([^<]+)<\/title>/)[1];
    assert.match(english[title], /^Playfeel · /);
    if (path === '/') {
      assert.equal(title, '游感 · AI 游戏体验评测工具');
      assert.match(html, /href="\/" aria-current="page"/);
      assert.match(html, /游感，AI 懂「好玩」吗？/);
      assert.equal(english['游感，AI 懂「好玩」吗？'], 'Playfeel. Can AI Understand Fun?');
      for (const [, copy] of html.matchAll(/data-i18n>([^<]+)<\//g)) {
        if (/\p{Script=Han}/u.test(copy)) assert.ok(english[copy.trim()], copy);
      }
      for (const name of ['mark', 'peek']) {
        const url = html.match(new RegExp('src="(/brand/' + name + '[.]svg[?]v=[a-f0-9]+)"'))[1];
        const asset = await fetch(base + url);
        assert.equal(asset.status, 200);
        assert.match(asset.headers.get('content-type'), /^image\/svg\+xml/);
      }
      assert.match(html, /id="campaign-link"/);
    }
  }
  assert.equal(english['游感'], 'Playfeel');
  assert.equal(english['游感首页'], 'Playfeel home');
  for (const path of ['/testbench', '/testbench/advanced', '/experiments-app.js', '/experiments.css', '/experiments-player.css', '/experiments.js', '/api/experiments', ...scoringScripts, ...benchScripts, '/research.js', '/api/testbench', '/api/testbench/promptfoo']) {
    assert.equal((await fetch(base + path)).status, 404, path);
  }
  assert.equal((await fetch(base + '/api/testbench/promptfoo', { method: 'PUT' })).status, 404);
  await assert.rejects(readFile(join(dir, 'promptfoo', 'results', 'promptfoo.db')), { code: 'ENOENT' });
});

async function fakeTailnet(dir) {
  const tailnet = join(dir, 'tailscale');
  const log = join(dir, 'serve.log');
  const pid = join(dir, 'serve.pid');
  await writeFile(tailnet, `#!/bin/sh
case "$1:$2" in
  status:--json) printf '%s\\n' '{"Self":{"DNSName":"totolook.example.ts.net."},"BackendState":"Running"}';;
  serve:status) printf '%s\\n' '{}';;
  serve:--https=443) printf '%s\\n' "$$" > "$TOTOLOOK_TEST_TAILNET_PID"; printf '%s\\n' "$3" > "$TOTOLOOK_TEST_TAILNET_LOG"; exec sleep 60;;
  *) exit 1;;
esac
`, { mode: 0o700 });
  return { env: { TOTOLOOK_TAILSCALE: tailnet, TOTOLOOK_TEST_TAILNET_LOG: log, TOTOLOOK_TEST_TAILNET_PID: pid }, log, pid };
}

test('tailnet serves the publish mode using the same local address', async t => {
  const dir = await sandbox(t);
  const { env, log } = await fakeTailnet(dir);
  const app = launch(t, dir, ['dist/server/index.js', '--tailnet'], env);
  const base = await app.address('Playfeel 游感');
  let served;
  for (let attempt = 0; attempt < 30 && !served; attempt++) {
    served = await readFile(log, 'utf8').catch(() => undefined);
    if (!served) await delay(50);
  }
  assert.equal(served?.trim(), base);
  const host = 'totolook.example.ts.net';
  const headers = { host, 'x-forwarded-host': host, 'x-forwarded-proto': 'https' };
  assert.equal((await fetch(base + '/', { headers })).status, 200);
  assert.equal((await fetch(base + '/testbench', { headers })).status, 404);
  assert.equal((await app.stop('SIGINT'))[0], 0);
});

test('the issue listener serves selected screenshots and offline HTML without exposing the recording or editor', async t => {
  const dir = await sandbox(t);
  const origin = 'https://feedback.example.org';
  const app = launch(t, dir, ['dist/server/index.js'], { TOTOLOOK_SHARE_ORIGIN: origin, TOTOLOOK_SHARE_PORT: '0' });
  const base = await app.address('Playfeel 游感');
  const share = await app.address('Playfeel 问题页');
  assert.notEqual(base, share);
  const db = new DatabaseSync(join(dir, 'history.sqlite'));
  const id = 'c3d9b294-f92a-4791-9712-9fa190530a73';
  const item = { id: 'p1', title: '过早计时', type: '节奏', description: '- 尚未开始就开始倒数。', videoFrames: [0], citations: [], evidenceIds: [] };
  db.prepare("INSERT INTO analysis_history (id, file_name, started_at, duration_ms, status) VALUES (?, '挑战', 1, 1000, 'complete')").run(id);
  db.prepare("INSERT INTO analysis_results (job_id, report, video_mime) VALUES (?, ?, 'video/mp4')").run(id, JSON.stringify({
    kind: 'commentary', reviewFrameTimesUs: { 0: 0 }, evidence: [], commentary: { version: 3, status: 'complete', problems: [item] } }));
  db.close();
  await mkdir(join(dir, 'analysis-videos'), { recursive: true });
  await run('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'color=blue:s=128x96:r=10:d=1',
    '-c:v', 'libx264', '-f', 'mp4', join(dir, 'analysis-videos', id + '.video')]);
  const api = '/api/issue-pages/' + id;
  const page = await (await fetch(base + api, { method: 'POST' })).json();
  const url = new URL(page.url);
  assert.equal(url.origin, origin);
  const image = url.pathname + '/images/p1/0.jpg';
  assert.equal((await fetch(share + image)).headers.get('content-type'), 'image/jpeg');
  assert.equal((await fetch(share + image, { method: 'HEAD' })).status, 200);
  for (const suffix of ['', '.md', '.html']) {
    const response = await fetch(share + url.pathname + suffix);
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.match(text, /过早计时/);
    assert.ok(!text.includes(id));
    if (!suffix) assert.ok(text.includes(image));
    if (suffix === '.html') assert.match(text, /data:image\/jpeg;base64,/);
    if (suffix === '.md') assert.doesNotMatch(text, /\.jpg|data:image|<img/);
  }
  for (const path of ['/issue-view.css', '/brand/mark.svg']) assert.equal((await fetch(share + path)).status, 200);
  for (const path of ['/', '/history', '/issues?analysis=' + id, '/settings', '/app.js', '/api/history/' + id + '/result',
    '/api/model-settings', '/api/jobs/queue', api, page.items[0].images[0], '/api/history/' + id + '/video',
    url.pathname + '/video']) assert.equal((await fetch(share + path)).status, 404);
  for (const method of ['POST', 'PUT', 'DELETE']) {
    assert.equal((await fetch(share + api, { method })).status, 404);
    assert.equal((await fetch(share + url.pathname, { method })).status, 404);
    assert.equal((await fetch(share + image, { method })).status, 404);
  }
  assert.equal((await app.stop())[0], 0);
});

test('dev owns both listeners, handles port conflicts and respects the shared data directory lock', async t => {
  const dir = await sandbox(t);
  const occupied = createServer();
  occupied.listen(0, '127.0.0.1');
  await once(occupied, 'listening');
  try {
    const conflict = launch(t, dir, ['scripts/dev.mjs'], { TOTOLOOK_PROMPTFOO_PORT: String(occupied.address().port) });
    assert.equal((await conflict.exit)[0], 1);
    assert.match(conflict.stderr(), /端口.*已被占用.*TOTOLOOK_PROMPTFOO_PORT/);
    await assert.rejects(readFile(join(dir, 'history.sqlite')), { code: 'ENOENT' });

    const proxy = createServer();
    proxy.listen(0, '127.0.0.1');
    await once(proxy, 'listening');
    const proxyPort = proxy.address().port;
    await new Promise(resolve => proxy.close(resolve));
    const childConflict = launch(t, dir, ['scripts/dev.mjs'], {
      TOTOLOOK_PORT: String(occupied.address().port), TOTOLOOK_PROMPTFOO_PORT: String(proxyPort),
    });
    assert.equal((await childConflict.exit)[0], 1);
    assert.match(childConflict.stderr(), /EADDRINUSE/);
    await assert.rejects(fetch(`http://127.0.0.1:${proxyPort}/setup`));
  } finally {
    occupied.close();
  }

  const app = launch(t, dir, ['scripts/dev.mjs']);
  const [base, promptfoo] = await Promise.all([app.address('Playfeel 游感'), app.address('Promptfoo 调优')]);
  const viewer = JSON.parse(await readFile(join(dir, 'promptfoo', 'results', 'viewer.json'), 'utf8'));
  assert.equal(viewer.port, Number(new URL(promptfoo).port));
  const experiments = await fetch(base + '/testbench').then(response => response.text());
  assert.match(experiments, /experiments-app\.js/);
  assert.equal((await fetch(base + '/api/experiments')).status, 200);
  const page = await fetch(base + '/testbench/advanced').then(response => response.text());
  assert.ok(page.includes(`${promptfoo}/setup`));
  const version = page.match(/<script src="\/testbench\.js(\?v=[a-f0-9]+)"/)[1];
  assert.ok(experiments.includes('/experiments-player.css' + version));
  assert.equal((await fetch(base + '/experiments-player.css' + version)).status, 200);
  for (const script of scoringScripts) {
    const path = script + version;
    assert.ok(experiments.includes(`<link rel="modulepreload" href="${path}">`), path);
    assert.equal((await fetch(base + path)).status, 200, path);
  }
  for (const script of benchScripts) {
    const path = script + version;
    assert.ok(page.includes(`<link rel="modulepreload" href="${path}">`), path);
    assert.equal((await fetch(base + path)).status, 200, path);
  }
  assert.equal((await fetch(base + '/api/testbench')).status, 200);
  const setup = await fetch(promptfoo + '/setup').then(response => response.text());
  assert.match(setup, /totolook-promptfoo-setup.*\{"revision":null,"config":null\}/);
  assert.match(setup, /\/assets\/index-[^" ]+\.js/);
  const workbench = join(dir, 'promptfoo', 'workbench');
  await mkdir(join(workbench, 'video-segmentation'), { recursive: true });
  await writeFile(join(workbench, 'promptfooconfig.yaml'), JSON.stringify({
    description: 'Reading', providers: ['echo'], prompts: ['read'], tests: [],
  }));
  await writeFile(join(workbench, 'video-segmentation', 'promptfooconfig.yaml'), JSON.stringify({
    description: 'Segmentation', providers: ['echo'], prompts: ['segment'], tests: [],
  }));
  const segmentQuery = '?test=video-segmentation';
  assert.match(await fetch(promptfoo + '/setup').then(response => response.text()), /"description":"Reading"/);
  assert.match(await fetch(promptfoo + '/setup' + segmentQuery).then(response => response.text()), /"description":"Segmentation"/);
  assert.equal((await fetch(promptfoo + '/setup?test=unknown')).status, 404);
  const readingRevision = await fetch(promptfoo + '/__totolook/revision').then(response => response.json());
  const segmentRevision = await fetch(promptfoo + '/__totolook/revision' + segmentQuery).then(response => response.json());
  assert.notEqual(readingRevision.revision, segmentRevision.revision);
  assert.equal((await fetch(promptfoo + '/api/eval/job', { method: 'POST', headers: {
    'x-totolook-promptfoo-test': 'video-segmentation', 'x-totolook-promptfoo-revision': readingRevision.revision,
  } })).status, 409);
  assert.equal((await fetch(promptfoo + '/__totolook/revision', { headers: { origin: 'https://example.com' } })).status, 403);
  const second = launch(t, dir, ['dist/server/index.js']);
  assert.equal((await second.exit)[0], 1);
  assert.match(second.stderr(), /这份游感数据正在使用/);
  assert.equal((await app.stop('SIGINT'))[0], 0);
  await assert.rejects(fetch(base));
  await assert.rejects(fetch(promptfoo));
  const pub = launch(t, dir, ['dist/server/index.js']);
  assert.equal((await fetch(await pub.address('Playfeel 游感'))).status, 200);
});

test('npm stop shuts down every instance in its project and leaves another project alone', async t => {
  const dir = await sandbox(t);
  const root = resolve(import.meta.dirname, '..');
  const project = join(dir, 'project with spaces');
  await mkdir(project);
  await Promise.all([
    cp(join(root, 'scripts'), join(project, 'scripts'), { recursive: true }),
    copyFile(join(root, 'package.json'), join(project, 'package.json')),
    symlink(join(root, 'node_modules'), join(project, 'node_modules'), 'dir'),
    symlink(join(root, 'dist'), join(project, 'dist'), 'dir'),
  ]);
  const { env, pid } = await fakeTailnet(dir);
  const pub = launch(t, join(dir, 'public-data'), [join(project, 'dist/server/index.js'), '--tailnet', '--port', '0'], env, project);
  const dev = launch(t, join(dir, 'dev-data'), ['scripts/dev.mjs'], {}, project);
  const unrelated = launch(t, join(dir, 'unrelated-data'), ['dist/server/index.js']);
  const [publicUrl, devUrl, promptfoo, unrelatedUrl] = await Promise.all([
    pub.address('Playfeel 游感'), dev.address('Playfeel 游感'), dev.address('Promptfoo 调优'), unrelated.address('Playfeel 游感'),
  ]);
  const tailnetPid = Number(await readFile(pid, 'utf8'));
  process.kill(tailnetPid, 0);
  const stop = () => run('npm', ['run', 'stop'], { cwd: project, timeout: 30_000 });
  assert.match((await stop()).stdout, /已停止 2 个 Playfeel 实例/);
  assert.equal((await pub.exit)[0], 0);
  assert.equal((await dev.exit)[0], 0);
  for (const url of [publicUrl, devUrl, promptfoo]) await assert.rejects(fetch(url));
  assert.throws(() => process.kill(tailnetPid, 0), { code: 'ESRCH' });
  assert.equal((await fetch(unrelatedUrl)).status, 200);
  assert.match((await stop()).stdout, /没有运行中的 dev 或 pub/);
});
