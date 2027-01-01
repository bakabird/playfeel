import assert from 'node:assert/strict';
import { execFile, fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { mediaTool } from '../scripts/media-tools.mjs';
import { QUICK_ANALYSIS_TIER } from '../dist/contracts.js';
import { replay, submission, upload } from './fixtures/home-plan.mjs';

const root = join(import.meta.dirname, '..');
const run = promisify(execFile);

test('portable install uploads an MP4 and delivers a reviewed quick report using only the OMP fixture', {
  timeout: 120_000,
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'playfeel smoke-'));
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(TOTOLOOK|PLAYFEEL|OMP)_/i.test(name)));
  const child = fork(join(root, 'dist/server/index.js'), [], {
    cwd: root, execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    env: {
      ...env, TMPDIR: dir, TEMP: dir, TMP: dir, LOCALAPPDATA: dir,
      TOTOLOOK_PORT: '0', TOTOLOOK_HISTORY_PATH: join(dir, 'history.sqlite'),
      TOTOLOOK_OMP: join(import.meta.dirname, 'fixtures/omp.mjs'), TOTOLOOK_MODEL: 'other/original',
      TOTOLOOK_PLAN_MOCK: 'quick-ready', TOTOLOOK_TEST_OMP: 'normal',
      TOTOLOOK_FFMPEG: process.env.TOTOLOOK_FFMPEG, TOTOLOOK_FFPROBE: process.env.TOTOLOOK_FFPROBE,
      TOTOLOOK_WHISPER: join(dir, 'no-whisper'), TOTOLOOK_SOUND_CLASSIFIER: 'portable',
    },
  });
  const closed = once(child, 'exit');
  t.after(async () => {
    if (child.connected) child.disconnect();
    const stop = setTimeout(() => child.kill(), 5000);
    try {
      await closed;
    } finally {
      clearTimeout(stop);
      await rm(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  });
  const [ready] = await Promise.race([once(child, 'message', { signal: t.signal }), closed]);
  assert.equal(ready?.service, 'totolook', 'Playfeel exited before binding its HTTP listener');
  const base = 'http://127.0.0.1:' + ready.port;
  const server = {
    async json(path, options) {
      const response = await fetch(base + path, { ...options, signal: t.signal });
      const data = await response.json();
      assert.ok(response.ok, path + ' ' + JSON.stringify(data));
      return data;
    },
  };
  const page = await fetch(base, { signal: t.signal });
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Playfeel/);
  const headers = { 'Content-Type': 'application/json' };
  const check = '/api/setup-models';
  for (const options of [{}, { method: 'POST' }, { method: 'POST', headers: { ...headers, Origin: 'https://other.example' } }]) {
    const response = await fetch(base + check, options);
    assert.equal(response.status, options.method ? 403 : 405);
  }
  const result = await server.json(check, { method: 'POST', headers });
  assert.deepEqual(result, { status: 'ok', models: ['mock/default', 'mock/no-thinking'] });
  const media = await server.json('/api/setup-check', { method: 'POST', headers });
  assert.deepEqual(media, { media: 'ok', platform: process.platform });
  const initial = await server.json('/api/model-settings');
  assert.equal(initial.defaultModelId, 'other/original');
  const body = JSON.stringify({ ...initial, defaultModelId: result.models[0] });
  await server.json('/api/model-settings', { method: 'PUT', headers, body });
  assert.equal((await server.json('/api/model-settings')).defaultModelId, 'mock/default');
  assert.equal((await fetch(base + '/api/model-settings', { method: 'PUT', headers, body })).status, 409);
  const file = join(dir, 'sample.mp4');
  await run(mediaTool('ffmpeg'), [
    '-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=128x96:r=10:d=3',
    '-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=48000:duration=2,adelay=1000',
    '-c:v', 'libx264', '-c:a', 'aac', '-t', '3', file,
  ], { signal: t.signal });
  const video = await upload(server, file);
  const plans = await server.json('/api/published-plans');
  const quick = plans.find(({ planId }) => planId === QUICK_ANALYSIS_TIER.planId);
  assert.ok(quick);
  const { id } = await server.json('/api/jobs', submission(video, quick));
  const { job } = await replay(server, id);
  assert.equal(job.phase, 'complete', job.error ?? JSON.stringify(job.plan));
  assert.equal(job.plan.planId, quick.planId);
  assert.equal(job.report.commentary.status, 'complete');
  assert.equal(job.report.commentary.modelId, 'mock/default');
  assert.match(job.report.commentary.overview, /模拟评测/);
  assert.deepEqual(job.report.commentary.problems[0].videoFrames, [8]);
  assert.ok(job.report.evidence.some(cue => cue.kind === 'sound' && Math.abs(cue.startMs - 1000) <= 100));
  const path = '/api/history/' + id;
  const { sessions: [session] } = await server.json(path);
  const { videoReview } = await server.json(path + '/sessions/' + session.id);
  assert.deepEqual(videoReview.rounds.map(round => round.role), ['fact', 'grammar']);
});
