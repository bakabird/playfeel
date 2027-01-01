import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { dump, load } from 'js-yaml';
import { cuesFromSound, dialogueFromWhisper } from '../dist/server/audio.js';
import scopeVideoRead from '../scripts/omp-video-read.mjs';
import { useLegacyCommentaryAB, usePreTierQueue } from './fixtures/legacy-queue.mjs';
import { videoFileError } from '../dist/client/video-upload.js';
import { probe } from '../dist/server/media.js';
import { builtinPromptScore } from '../dist/tuning/prompt-scoring.js';
import { JOB_ID_HEADER, LIBRARY_VIDEO_ENCODING, LIBRARY_VIDEO_HEADER, MAX_UPLOAD_BYTES, MODEL_SETTINGS_PATH, MODEL_THINKING_LEVELS_PATH, OBSERVATION_MODEL_HEADER, ONE_SHOT_EXPERIMENT_HEADER, PERSONA_MODELS_HEADER, PERSONA_SELECTION_HEADER, PROMPT_TEMPLATES_PATH, RECOMMENDATION_EXPERIMENT, VIDEO_LIBRARY_PATH, VIDEO_TRANSFER_DIGEST_HEADER } from '../dist/contracts.js';

const run = promisify(execFile);
const fake = resolve(import.meta.dirname, 'fixtures/omp.mjs');
const promptFake = resolve(import.meta.dirname, 'fixtures/omp-prompt-scorer.mjs');

test('built-in prompt scorers cover length and readability', () => {
  const length = builtinPromptScore({ kind: 'length', name: '提示词字数', enabled: true, minLength: 8, maxLength: 8 },
    '甲 乙\n丙丁戊己庚辛');
  assert.equal(length.score, 100);
  assert.match(length.metrics[0].value, /8/);
  assert.equal(builtinPromptScore({ kind: 'length', name: '提示词字数', enabled: true, minLength: 8, maxLength: 10 },
    '甲乙丙丁戊己').score, 98);

  const readable = builtinPromptScore({ kind: 'readability', name: '提示词可读性', enabled: true },
    '使用 read 读取录像。描述画面中的关键变化、角色动作、界面反馈和操作结果。不要凭空补充录像中没有出现的信息。');
  assert.equal(readable.score, 100);
  const longSentence = builtinPromptScore({ kind: 'readability', name: '提示词可读性', enabled: true }, '甲'.repeat(61));
  assert.equal(longSentence.score, 99);
  const dense = builtinPromptScore({ kind: 'readability', name: '提示词可读性', enabled: true },
    '必须读取。分析描述。列出输出。检查区分。标出结果。不要猜测。禁止补写。避免臆断。严禁虚构。');
  assert.ok(dense.score < 100);
  assert.ok(dense.findings.some(finding => /指令密度/.test(finding.message)));
  assert.ok(dense.findings.some(finding => /负面约束密度/.test(finding.message)));
});

test('video selection accepts a source above the upload limit and rejects an empty file', () => {
  const chunk = new Blob([new Uint8Array(1024 * 1024)]);
  const parts = Array(MAX_UPLOAD_BYTES / chunk.size + 1).fill(chunk);
  const large = new File(parts, 'large.mov');
  assert.ok(large.size > MAX_UPLOAD_BYTES);
  assert.equal(videoFileError(large), undefined);
  assert.match(videoFileError(new File([], 'empty.mp4')), /非空/);
});

test('sound windows yield timestamped music and effects and skip weak detections', () => {
  const score = (label, confidence) => ({ label, confidence });
  const cues = cuesFromSound([
    { start: 0, end: 3, scores: [score('music', 0.2), score('cheering', 0.3)] },
    { start: 1.5, end: 4.5, scores: [score('piano', 0.9)] },
    { start: 3, end: 6, scores: [score('piano', 0.8)] },
    { start: 4.5, end: 7.5, scores: [score('telephone_bell_ringing', 0.95)] },
  ], 7800);
  assert.deepEqual(cues.map(({ kind, startMs, endMs }) => [kind, startMs, endMs]), [
    ['music', 3000, 6000], ['sound', 6000, 7500],
  ]);
});

test('Whisper timestamps are bounded and non-speech placeholders are skipped', () => {
  const cues = dialogueFromWhisper({ transcription: [
    { text: '[BLANK_AUDIO]', offsets: { from: 0, to: 100 } },
    { text: ' 桥已经开了。 ', offsets: { from: 400, to: 6000 } },
    { text: '超出视频', offsets: { from: 6500, to: 7000 } },
  ] }, 5000);
  assert.deepEqual(cues, [{
    kind: 'dialogue', startMs: 400, endMs: 5000, observation: '音轨对白转写：桥已经开了。',
  }]);
});

const shutdowns = new WeakMap();

async function sandbox(t) {
  const dir = await mkdtemp(join(tmpdir(), 'totolook-test-'));
  const services = [];
  shutdowns.set(t, services);
  t.after(async () => {
    await Promise.all(services.map(stop => stop()));
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

async function clip(dir, { seconds = 1.7, rate = 7, audio = false, webm = false, quicktime = false, size = '64x64' } = {}) {
  const file = join(dir, webm ? 'test.webm' : 'test.mp4');
  const audioOptions = audio ? ['-f', 'lavfi', '-i', 'sine=frequency=440', '-c:a', 'aac'] : [];
  const codec = webm ? ['-c:v', 'libvpx'] : ['-c:v', 'libx264', '-preset', 'ultrafast'];
  await run('ffmpeg', [
    '-nostdin', '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'color=c=lime:s=' + size + ':r=' + rate,
    ...audioOptions, '-t', String(seconds), ...codec, '-pix_fmt', 'yuv420p',
    ...(quicktime ? ['-f', 'mov'] : []), file,
  ]);
  return file;
}

async function server(t, dir, mode, overrides = {}) {
  const child = spawn(process.execPath, ['dist/server/index.js', '--dev'], {
    env: {
      ...process.env, TMPDIR: dir, TOTOLOOK_PORT: '0', TOTOLOOK_OMP: fake,
      TOTOLOOK_HISTORY_PATH: join(dir, 'history.sqlite'),
      TOTOLOOK_MODEL: 'magpie/codex/gpt-6.2-sol', TOTOLOOK_TEST_OMP: mode, ...overrides,
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const exit = once(child, 'close');
  async function stop() {
    child.kill();
    await exit;
  }
  shutdowns.get(t).push(stop);
  const lines = createInterface({ input: child.stdout });
  const first = await Promise.race([once(lines, 'line'), exit]);
  const base = first[0]?.toString().match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
  assert.ok(base, 'local server started');
  return { base, stop, async crash() { child.kill('SIGKILL'); await exit; } };
}

async function legacyQueueServer(t, dir, mode, overrides) {
  const instance = await server(t, dir, mode, overrides);
  function install(fixture) {
    const db = new DatabaseSync(join(dir, 'history.sqlite'), { timeout: 5000 });
    try {
      fixture(db);
    } finally {
      db.close();
    }
  }
  install(usePreTierQueue);
  return { ...instance, enableLegacyAB: () => install(useLegacyCommentaryAB) };
}

async function storeVideo(base, body, fileName = '测试录像.mp4') {
  const id = createHash('sha256').update(body).digest('hex');
  const response = await fetch(base + VIDEO_LIBRARY_PATH + '/' + id + '/upload?offset=0&size=' + body.length, {
    method: 'PUT', headers: {
      'content-type': 'application/octet-stream',
      'x-totolook-filename': encodeURIComponent(fileName),
      [VIDEO_TRANSFER_DIGEST_HEADER]: id,
    }, body,
  });
  return { id, status: response.status, value: await response.json() };
}

async function submit(base, body, fileName, selection, models, observationModel, oneShot = false) {
  const stored = await storeVideo(base, body, fileName);
  if (stored.status !== 200) return stored;
  const response = await fetch(base + '/api/jobs', {
    method: 'POST', headers: {
      [LIBRARY_VIDEO_HEADER]: stored.id,
      ...(oneShot ? { [ONE_SHOT_EXPERIMENT_HEADER]: '1' } : {}),
      ...(selection === undefined ? {} : { [PERSONA_SELECTION_HEADER]: selection }),
      ...(models === undefined ? {} : { [PERSONA_MODELS_HEADER]: JSON.stringify(models) }),
      ...(observationModel === undefined ? {} : {
        [OBSERVATION_MODEL_HEADER]: JSON.stringify({ id: observationModel.id, modelId: observationModel.modelId,
          thinkingLevel: observationModel.thinkingLevel }),
      }),
    },
  });
  return { status: response.status, value: await response.json() };
}

async function result(base, id) {
  const until = Date.now() + 15_000;
  while (Date.now() < until) {
    const response = await fetch(base + '/api/jobs/' + id);
    assert.equal(response.status, 200);
    const job = await response.json();
    assert.equal(job.report, undefined);
    if (job.phase === 'complete' || job.phase === 'failed' || job.phase === 'interrupted') {
      return (await fetch(base + '/api/history/' + id + '/result').then(response => response.json())).job;
    }
    await new Promise(resolve => setTimeout(resolve, 35));
  }
  assert.fail('Job did not finish');
}

async function observationSession(endpoint) {
  const history = await fetch(endpoint).then(response => response.json());
  const observations = history.sessions.filter(session => session.stage === 'observing');
  assert.equal(observations.length, 1);
  const path = endpoint + '/sessions/' + observations[0].id;
  const detail = await fetch(path).then(response => response.json());
  return { path, detail };
}

test('the native OMP reader is scoped to the staged video and its selectors', () => {
  const original = process.env.TOTOLOOK_OMP_VIDEO;
  const video = '/tmp/totolook-job/upload.mp4';
  process.env.TOTOLOOK_OMP_VIDEO = video;
  let guard;
  scopeVideoRead({ on: (event, run) => { assert.equal(event, 'tool_call'); guard = run; } });
  if (original === undefined) delete process.env.TOTOLOOK_OMP_VIDEO;
  else process.env.TOTOLOOK_OMP_VIDEO = original;
  for (const selector of ['', ':1', ':35s', ':00:35', ':1m20s', ':transcript']) {
    assert.deepEqual(guard({ toolName: 'read', input: { path: 'upload.mp4' + selector } }), { input: { path: video + selector } });
  }
  for (const path of ['../upload.mp4', '/etc/hosts', 'https://example.com/upload.mp4',
    'upload.mp4:raw', 'upload.mp4;secret.txt', 'upload.mp4:1s;secret.txt']) {
    assert.equal(guard({ toolName: 'read', input: { path } }).block, true);
  }
  assert.equal(guard({ toolName: 'bash', input: { path: video } }).block, true);
});

test('one OMP observation reads the complete MP4 and records its observation', async t => {
  const dir = await sandbox(t);
  const video = await readFile(await clip(dir, { seconds: 34 }));
  const { base } = await legacyQueueServer(t, dir, 'normal');
  const start = await submit(base, video, undefined, 'mainstream-casual');
  const job = await result(base, start.value.id);
  assert.equal(job.phase, 'complete');
  assert.deepEqual(job.report.evidence, []);
  const { detail } = await observationSession(base + '/api/history/' + job.id);
  assert.equal(detail.status, 'complete');
  assert.match(detail.message, /upload\.mp4（34\.000 秒）/);
  assert.match(detail.reply, /测试色板/);
  assert.equal(detail.turns, undefined);
});

test('analysis fails clearly if OMP exits or returns prose without reading any frames', async t => {
  for (const [mode, expected] of [['visual-exit', /提前退出/], ['native-unavailable', /没有读取到可用/]]) {
    await t.test(mode, async t => {
      const dir = await sandbox(t);
      const video = await readFile(await clip(dir));
      const { base } = await legacyQueueServer(t, dir, mode);
      const start = await submit(base, video, undefined, 'mainstream-casual');
      const job = await result(base, start.value.id);
      assert.equal(job.phase, 'failed');
      assert.match(job.error, expected);
      const history = await fetch(base + '/api/history/' + job.id).then(response => response.json());
      assert.deepEqual(history.sessions.map(session => session.stage), ['observing']);
    });
  }
});

test('analysis uses two OMP calls and persists the overview and recommendations', async t => {
  const dir = await sandbox(t);
  const video = await readFile(await clip(dir));
  const first = await legacyQueueServer(t, dir, 'normal');
  const start = await submit(first.base, video, undefined, 'mainstream-casual,unwinder');
  assert.equal(start.status, 202);
  const job = await result(first.base, start.value.id);
  assert.equal(job.phase, 'complete');
  assert.equal(job.report.kind, 'commentary');
  assert.equal(job.report.comparison, undefined);
  const summary = job.report.commentary;
  assert.match(summary.overview, /目标可辨识/);
  assert.equal(summary.status, 'complete');
  assert.deepEqual(summary.recommendations.map(item => item.tier), ['strong', 'explore', 'low']);
  for (const item of summary.recommendations) {
    assert.ok(item.current && item.target && item.solution && item.tradeoff);
    assert.deepEqual(item.evidenceIds, []);
  }

  const endpoint = '/api/history/' + job.id;
  const detail = await fetch(first.base + endpoint).then(response => response.json());
  assert.equal(detail.experiment, undefined);
  assert.equal(detail.hasResult, true);
  assert.deepEqual(detail.sessions.map(({ label }) => label), ['画面观察', '评论输出']);
  const [visual, commentary] = detail.sessions;
  assert.equal(commentary.status, 'complete');
  assert.equal(commentary.model, summary.modelId);
  assert.ok(visual.finishedAt <= commentary.startedAt);
  const observation = await fetch(first.base + endpoint + '/sessions/' + visual.id).then(response => response.json());
  const logged = await fetch(first.base + endpoint + '/sessions/' + commentary.id).then(response => response.json());
  assert.equal(logged.turns, undefined);
  const input = JSON.parse(logged.message);
  const angleNames = (await fetch(first.base + '/api/personas').then(response => response.json())).map(({ label }) => label);
  assert.equal(angleNames.length, 10);
  assert.ok(observation.message.endsWith(angleNames.join('、')));
  assert.deepEqual(input.angles.map(({ angle }) => angle), angleNames);
  assert.ok(input.angles.every(({ focus }) => focus));
  assert.equal(input.observation, observation.reply);
  assert.deepEqual(input.evidence, job.report.evidence);
  assert.equal(logged.imageCount, 0);
  assert.equal(logged.readVideo, undefined);
  assert.doesNotMatch(logged.nativeSession.resumeCommand, /TOTOLOOK_OMP_VIDEO/);
  assert.deepEqual(logged.videoReview.published, summary);
  const [review] = logged.videoReview.rounds;
  assert.equal(review.draft.overview, undefined);
  assert.ok(review.findings.every(finding => Array.isArray(finding.issues)));
  assert.match(logged.systemPrompt, /通过后才写 overview/);
  assert.equal((await fetch(first.base + endpoint + '/preference', { method: 'PUT' })).status, 404);

  await first.stop();
  const second = await legacyQueueServer(t, dir, 'normal');
  const replay = await fetch(second.base + endpoint + '/result').then(response => response.json());
  assert.deepEqual(replay.job.report, job.report);
  assert.equal(replay.job.phase, 'complete');
});

test('legacy queued A/B shares observation and permits an optional video read in B', async t => {
  for (const [mode, statusA, statusB, readVideo] of [
    ['normal', 'complete', 'complete', true],
    ['commentary-ab-skip', 'complete', 'complete', false],
    ['commentary-ab-read-error', 'complete', 'complete', false],
    ['commentary-ab-repair', 'complete', 'complete', true],
    ['commentary-ab-a-fails', 'failed', 'complete', true],
    ['commentary-ab-b-fails', 'complete', 'failed', true],
    ['commentary-ab-both-fail', 'failed', 'failed', true],
  ]) {
    await t.test(mode, async t => {
      const dir = await sandbox(t);
      const { base, enableLegacyAB } = await legacyQueueServer(t, dir, mode);
      enableLegacyAB();
      const video = await storeVideo(base, await readFile(await clip(dir)));
      const id = randomUUID();
      assert.equal((await queueJob(base, video, id)).status, 202);
      const job = await result(base, id);
      assert.equal(job.phase, statusA === 'failed' && statusB === 'failed' ? 'failed' : 'complete');
      assert.equal(job.report.commentary.status, statusA);
      assert.equal(job.report.comparison.commentary.status, statusB);
      assert.equal(job.report.comparison.readVideo, readVideo);
      const endpoint = base + '/api/history/' + id;
      const history = await fetch(endpoint).then(r => r.json());
      assert.equal(history.commentaryAB, true);
      assert.deepEqual(history.sessions.map(session => [session.label, session.status]),
        [['画面观察', 'complete'], ['评论输出 A', statusA], ['评论输出 B', statusB]]);
      const [visual, a, b] = await Promise.all(history.sessions.map(session => fetch(endpoint + '/sessions/' + session.id).then(r => r.json())));
      assert.equal(a.variant, 'A');
      assert.equal(b.variant, 'B');
      assert.ok(visual.finishedAt <= a.startedAt && a.finishedAt <= b.startedAt);
      assert.equal(a.model, b.model);
      assert.equal(a.thinkingLevel, b.thinkingLevel);
      assert.equal(a.message, b.message);
      const input = JSON.parse(b.message);
      assert.equal(input.observation, visual.reply);
      assert.deepEqual(input.evidence, job.report.evidence);
      assert.ok(b.systemPrompt.startsWith(a.systemPrompt + '\n'));
      assert.match(b.systemPrompt, /upload\.mp4:35s/);
      assert.equal(a.readVideo, undefined);
      assert.equal(b.readVideo, readVideo);
      assert.doesNotMatch(a.nativeSession.resumeCommand, /TOTOLOOK_OMP_VIDEO/);
      assert.match(b.nativeSession.resumeCommand, /TOTOLOOK_OMP_VIDEO/);
      if (statusA === 'failed') assert.match(a.error, /请求受限/);
      if (statusB === 'failed') assert.match(b.error, /请求受限/);
      if (mode === 'commentary-ab-repair') assert.deepEqual(b.turns.map(turn => turn.status), ['failed', 'complete']);
      if (mode === 'normal') {
        const parameters = await fetch(endpoint + '/parameters').then(r => r.json());
        assert.equal(parameters.commentaryAB, true);
        assert.equal((await fetch(base + b.nativeSession.exportUrl)).status, 200);
      }
    });
  }
});

test('commentary checks image support before starting a new analysis without experiment headers', async t => {
  const dir = await sandbox(t);
  const { base } = await server(t, dir, 'normal', { TOTOLOOK_MODEL: 'test-provider/text-only' });
  const video = await storeVideo(base, await readFile(await clip(dir)));
  const id = randomUUID();
  const response = await queueJob(base, video, id);
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error, '评论输出模型须支持图像输入。');
  assert.equal((await fetch(base + '/api/history/' + id)).status, 404);
});

test('stopping during a dispatched review interrupts the job and retains the parent draft', async t => {
  const dir = await sandbox(t);
  const first = await legacyQueueServer(t, dir, 'review-wait');
  const video = await storeVideo(first.base, await readFile(await clip(dir)));
  const id = randomUUID();
  assert.equal((await queueJob(first.base, video, id)).status, 202);
  const deadline = Date.now() + 5000;
  while ((await queueState(first.base)).active?.phase !== 'auditing') {
    assert.ok(Date.now() < deadline, 'the parent dispatched its review');
    await new Promise(resolve => setTimeout(resolve, 35));
  }
  await first.stop();
  const { base } = await legacyQueueServer(t, dir, 'normal');
  const endpoint = base + '/api/history/' + id;
  const history = await fetch(endpoint).then(r => r.json());
  assert.equal(history.status, 'interrupted');
  assert.equal(history.sessions.length, 2);
  const session = await fetch(endpoint + '/sessions/' + history.sessions[1].id).then(r => r.json());
  assert.equal(session.videoReview.rounds.length, 1);
  assert.equal(session.videoReview.rounds[0].draft.recommendations[0].id, 'r1');
  assert.equal(session.videoReview.published.status, 'failed');
});

test('commentary shares a hard budget across format repair and active child review, then advances the queue', async t => {
  const dir = await sandbox(t);
  const first = randomUUID();
  const second = randomUUID();
  const { base } = await legacyQueueServer(t, dir, 'review-hard', {
    TOTOLOOK_TEST_SLOW_JOB: first, TOTOLOOK_COMMENTARY_HARD_MS: '2200',
  });
  const video = await storeVideo(base, await readFile(await clip(dir)));
  for (const id of [first, second]) assert.equal((await queueJob(base, video, id)).status, 202);
  assert.equal((await result(base, first)).phase, 'failed');
  const endpoint = base + '/api/history/' + first;
  const history = await fetch(endpoint).then(r => r.json());
  const author = history.sessions.find(item => item.stage === 'synthesizing');
  const session = await fetch(endpoint + '/sessions/' + author.id).then(r => r.json());
  assert.match(session.error, /评论输出已达到硬时限/);
  assert.deepEqual(session.turns.map(turn => turn.status), ['failed', 'failed']);
  assert.equal(session.videoReview.rounds[0].draft.recommendations[0].id, 'r1');
  assert.equal(session.videoReview.published.status, 'failed');
  assert.equal(await readFile(join(dir, 'review-aborted'), 'utf8'), author.id);
  assert.equal((await result(base, second)).phase, 'complete');
});

test('shutdown interrupts commentary B and keeps the completed A result and video reading record', async t => {
  const dir = await sandbox(t);
  const first = await legacyQueueServer(t, dir, 'commentary-ab-wait');
  first.enableLegacyAB();
  const video = await storeVideo(first.base, await readFile(await clip(dir)));
  const id = randomUUID();
  assert.equal((await queueJob(first.base, video, id)).status, 202);
  const path = '/api/history/' + id;
  let reading;
  const deadline = Date.now() + 5000;
  while (!reading && Date.now() < deadline) {
    const history = await fetch(first.base + path).then(r => r.json());
    reading = history.sessions.some(session => session.variant === 'B' && session.readVideo === true);
    if (!reading) await new Promise(resolve => setTimeout(resolve, 35));
  }
  assert.equal(reading, true);
  await first.stop();
  const { base } = await legacyQueueServer(t, dir, 'normal');
  const { job } = await fetch(base + path + '/result').then(r => r.json());
  assert.equal(job.phase, 'interrupted');
  assert.equal(job.report.commentary.status, 'complete');
  assert.equal(job.report.comparison.commentary.status, 'failed');
  assert.equal(job.report.comparison.readVideo, true);
  const history = await fetch(base + path).then(r => r.json());
  assert.equal(history.sessions[2].readVideo, true);
});

test('commentary corrects invalid JSON and an overlong overview in the same OMP session', async t => {
  for (const [mode, expected] of [
    ['commentary-invalid-json', /无法解析为 JSON/],
    ['commentary-overlong', /overview 有 268 个字符，须缩短到 260 个以内/],
  ]) {
    await t.test(mode, async t => {
      const dir = await sandbox(t);
      const video = await readFile(await clip(dir));
      const { base } = await legacyQueueServer(t, dir, mode);
      const start = await submit(base, video);
      const job = await result(base, start.value.id);
      assert.equal(job.phase, 'complete');
      assert.match(job.report.commentary.overview, /目标可辨识/);
      const endpoint = base + '/api/history/' + job.id;
      const { sessions } = await fetch(endpoint).then(r => r.json());
      assert.deepEqual(sessions.map(({ label, status }) => [label, status]), [['画面观察', 'complete'], ['评论输出', 'complete']]);
      const sessionEndpoint = endpoint + '/sessions/' + sessions[1].id;
      const commentary = await fetch(sessionEndpoint).then(r => r.json());
      assert.deepEqual(commentary.turns.map(({ attempt, status }) => [attempt, status]), [[1, 'failed'], [2, 'complete']]);
      const [first, repair] = await Promise.all(commentary.turns.map(({ id }) => fetch(sessionEndpoint + '/turns/' + id).then(r => r.json())));
      assert.match(first.error, expected);
      assert.match(repair.message, expected);
      assert.equal(first.message, commentary.message);
      assert.equal(repair.reply, commentary.reply);
      assert.equal(JSON.parse(repair.reply).overview, job.report.commentary.overview);
      const nativePath = join(dir, 'omp-sessions', job.id, 'sessions', commentary.id, 'native_' + commentary.id + '.jsonl');
      const entries = (await readFile(nativePath, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
      assert.equal(entries.filter(entry => entry.type === 'session').length, 1);
      assert.deepEqual(entries.filter(entry => entry.type === 'message').map(entry => entry.message.content[0].text),
        [first.message, first.reply, repair.message, repair.reply]);
    });
  }
});

test('one unsuccessful format correction keeps both replies, the observation and replayable video', async t => {
  const dir = await sandbox(t);
  const video = await readFile(await clip(dir));
  const first = await legacyQueueServer(t, dir, 'recommendation-fails');
  const start = await submit(first.base, video, undefined, 'mainstream-casual');
  const job = await result(first.base, start.value.id);
  assert.equal(job.phase, 'failed');
  assert.deepEqual(job.report.commentary, { status: 'failed' });
  assert.match(job.error, /评论未能生成/);
  const endpoint = '/api/history/' + job.id;
  const detail = await fetch(first.base + endpoint).then(response => response.json());
  assert.equal(detail.status, 'failed');
  assert.equal(detail.hasResult, true);
  assert.deepEqual(detail.sessions.map(({ status }) => status), ['complete', 'failed']);
  const observation = await fetch(first.base + endpoint + '/sessions/' + detail.sessions[0].id).then(r => r.json());
  assert.match(observation.reply, /测试色板/);
  const sessionEndpoint = endpoint + '/sessions/' + detail.sessions[1].id;
  const commentary = await fetch(first.base + sessionEndpoint).then(r => r.json());
  assert.match(commentary.reply, /稳定目标提示/);
  assert.match(commentary.error, /recommendations\[0\]\.tradeoff 必须是非空文本/);
  assert.deepEqual(commentary.turns.map(({ attempt, status }) => [attempt, status]), [[1, 'failed'], [2, 'failed']]);
  await first.stop();

  const { base } = await legacyQueueServer(t, dir, 'normal');
  const items = (await fetch(base + '/api/history').then(response => response.json())).items;
  assert.equal(items.find(item => item.id === job.id).hasResult, true);
  const replay = await fetch(base + endpoint + '/result').then(response => response.json());
  const [original, repair] = await Promise.all(commentary.turns.map(({ id }) => fetch(base + sessionEndpoint + '/turns/' + id).then(r => r.json())));
  assert.match(original.reply, /稳定目标提示/);
  assert.match(repair.message, /recommendations\[0\]\.tradeoff 必须是非空文本/);
  assert.equal(repair.error, commentary.error);
  assert.equal(repair.reply, commentary.reply);
  assert.equal(replay.job.phase, 'failed');
  assert.equal(replay.job.error, job.error);
  assert.deepEqual(replay.job.report, job.report);
  assert.equal((await fetch(base + replay.videoUrl, { method: 'HEAD' })).status, 200);
});

function oneShotPreference(base, id, preference, origin = base) {
  return fetch(base + '/api/history/' + id + '/one-shot-preference', {
    method: 'PUT', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify({ preference }),
  });
}

function legacyAngleReport({ evidence, commentary }, oneShot = false) {
  return {
    kind: 'angle', evidence,
    reviews: [{ personaId: 'unwinder', modelId: commentary.modelId, text: '旧角度评测。', evidenceIds: [] }],
    recommendationSummary: commentary,
    ...(oneShot ? { oneShotRecommendation: { ...commentary, overview: '旧 One-shot 改动建议。' } } : {}),
  };
}

test('legacy angle and One-shot reports and the saved preference still replay', async t => {
  const dir = await sandbox(t);
  const mp4 = await readFile(await clip(dir));
  const first = await legacyQueueServer(t, dir, 'normal');
  const records = [];
  for (const oneShot of [false, true]) {
    const { value: { id } } = await submit(first.base, mp4);
    const job = await result(first.base, id);
    assert.equal(job.phase, 'complete');
    records.push({ id, report: legacyAngleReport(job.report, oneShot) });
  }
  await first.stop();

  const database = new DatabaseSync(join(dir, 'history.sqlite'));
  for (const { id, report } of records) {
    database.prepare('UPDATE analysis_results SET report = ? WHERE job_id = ?').run(JSON.stringify(report), id);
    database.prepare("UPDATE omp_sessions SET stage = 'reviewing', label = 'Audiovisual Atmosphere' WHERE job_id = ? AND stage = 'synthesizing'").run(id);
  }
  const comparison = records[1];
  database.prepare("INSERT INTO one_shot_choices VALUES (?, 'B')").run(comparison.id);
  database.close();

  const { base } = await legacyQueueServer(t, dir, 'normal');
  for (const { id, report } of records) {
    const endpoint = base + '/api/history/' + id;
    const replay = await fetch(endpoint + '/result').then(r => r.json());
    assert.deepEqual(replay.job.report, report);
    assert.equal(replay.job.phase, 'complete');
    assert.equal((await fetch(base + replay.videoUrl, { method: 'HEAD' })).status, 200);
    const history = await fetch(endpoint).then(r => r.json());
    const review = history.sessions.find(session => session.stage === 'reviewing');
    assert.equal(review.label, 'Audiovisual Atmosphere');
    assert.equal((await fetch(endpoint + '/sessions/' + review.id)).status, 200);
  }
  const replay = await fetch(base + '/api/history/' + comparison.id + '/result').then(r => r.json());
  assert.equal(replay.oneShotPreference, 'B');
  assert.equal((await oneShotPreference(base, comparison.id, 'A', 'https://external.invalid')).status, 403);
  assert.equal((await oneShotPreference(base, comparison.id, 'C')).status, 400);
  assert.equal((await oneShotPreference(base, comparison.id, 'A')).status, 200);
});

test('request parameters save the actual selections before completion and can be read without submitting another job', async t => {
  const dir = await sandbox(t);
  const video = await readFile(await clip(dir));
  const { base, stop } = await legacyQueueServer(t, dir, 'partial');
  const initial = await fetch(base + MODEL_SETTINGS_PATH).then(r => r.json());
  const settings = await fetch(base + MODEL_SETTINGS_PATH, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ revision: initial.revision, models: [
      { alias: '原评测模型', modelId: 'test-provider/review/model-v1', thinkingLevel: 'high' },
      { alias: '原画面模型', modelId: 'test-vision/observer', thinkingLevel: 'medium' },
    ] }),
  });
  assert.equal(settings.status, 200);
  const { models: [review, observation] } = await settings.json();
  const choice = ({ id, modelId }) => ({ id, modelId });
  const recorded = ({ id, modelId, thinkingLevel }) => ({ id, modelId, thinkingLevel });
  const start = await submit(base, video, '原录像.mp4', 'unwinder,crew', { crew: choice(review) }, choice(observation), true);
  assert.equal(start.status, 202);
  const endpoint = '/api/history/' + start.value.id;
  const parameters = await fetch(base + endpoint + '/parameters').then(r => r.json());
  assert.equal(parameters.inferred, false);
  assert.equal(parameters.angles.length, 10);
  assert.ok(parameters.angles.every(({ model }) => model === undefined));
  assert.deepEqual(parameters.observationModel, recorded(observation));
  assert.equal(parameters.oneShot, false);
  assert.equal(parameters.video.fileName, '原录像.mp4');
  const complete = await result(base, start.value.id);
  assert.equal(complete.report.commentary.status, 'complete');
  assert.equal((await fetch(base + '/api/history').then(r => r.json())).items.length, 1);
  assert.equal((await fetch(base + '/api/history/' + randomUUID() + '/parameters')).status, 404);
  await stop();

  const restarted = await legacyQueueServer(t, dir, 'normal');
  assert.deepEqual(await fetch(restarted.base + endpoint + '/parameters').then(r => r.json()), parameters);
  const replay = await fetch(restarted.base + endpoint + '/result').then(r => r.json());
  assert.deepEqual(replay.job.report, complete.report);
  assert.equal((await fetch(restarted.base + VIDEO_LIBRARY_PATH + '/' + parameters.video.id, { method: 'DELETE' })).status, 200);
  const missing = await fetch(restarted.base + endpoint + '/parameters').then(r => r.json());
  assert.equal(missing.video, undefined);
  assert.deepEqual(missing.angles, parameters.angles);
});

test('older requests recover known angles and models and match only the original library file', async t => {
  const dir = await sandbox(t);
  const video = await readFile(await clip(dir));
  const first = await legacyQueueServer(t, dir, 'partial');
  const start = await submit(first.base, video, '相同文件名.mp4', 'unwinder,crew', undefined, undefined, true);
  assert.equal(start.status, 202);
  const id = start.value.id;
  const job = await result(first.base, id);
  assert.equal(job.phase, 'complete');
  const endpoint = '/api/history/' + id;
  const different = await readFile(await clip(dir, { seconds: 3 }));
  const duplicate = await storeVideo(first.base, different, '相同文件名.mp4');
  assert.equal(duplicate.status, 200);
  await first.stop();

  const db = new DatabaseSync(join(dir, 'history.sqlite'));
  db.prepare('UPDATE analysis_history SET parameters = NULL WHERE id = ?').run(id);
  db.prepare('UPDATE analysis_results SET report = ? WHERE job_id = ?').run(JSON.stringify(legacyAngleReport(job.report, true)), id);
  db.prepare("UPDATE omp_sessions SET message = ? WHERE job_id = ? AND stage = 'observing'")
    .run('录像：upload.mp4（1.700 秒）\n关注：视听氛围、合作与社交', id);
  db.prepare("UPDATE omp_sessions SET stage = 'reviewing', label = 'Audiovisual Atmosphere' WHERE job_id = ? AND stage = 'synthesizing'").run(id);
  db.close();

  const { base } = await legacyQueueServer(t, dir, 'normal');
  const prefill = await fetch(base + endpoint + '/parameters').then(r => r.json());
  assert.equal(prefill.inferred, true);
  assert.equal(prefill.oneShot, true);
  assert.deepEqual(prefill.angles.map(({ id }) => id), ['unwinder', 'crew']);
  assert.notEqual(prefill.video.id, duplicate.id);
  const model = { modelId: 'magpie/codex/gpt-6.2-sol', thinkingLevel: 'low' };
  assert.deepEqual(prefill.observationModel, model);
  assert.deepEqual(prefill.angles.map(({ model }) => model), [model, undefined]);
  assert.equal((await fetch(base + VIDEO_LIBRARY_PATH + '/' + prefill.video.id, { method: 'DELETE' })).status, 200);
  const missing = await fetch(base + endpoint + '/parameters').then(r => r.json());
  assert.equal(missing.video, undefined);
  assert.deepEqual(missing.angles, prefill.angles);
});

test('native OMP sessions export and retain restore data after a restart and library deletion', async t => {
  const dir = join(await sandbox(t), "archive's data");
  await mkdir(dir);
  const mp4 = await readFile(await clip(dir));
  const first = await legacyQueueServer(t, dir, 'normal');
  const start = await submit(first.base, mp4, undefined, 'unwinder', undefined, undefined, true);
  const job = await result(first.base, start.value.id);
  assert.equal(job.phase, 'complete');
  const endpoint = '/api/history/' + job.id;
  const { sessions } = await fetch(first.base + endpoint).then(r => r.json());
  assert.equal(sessions.length, 2);
  const workspace = join(dir, 'omp-sessions', job.id);
  const video = join(workspace, 'upload.mp4');
  const id = createHash('sha256').update(mp4).digest('hex');
  assert.equal((await stat(video)).ino, (await stat(join(dir, 'video-library', id + '.mp4'))).ino);
  assert.equal((await fetch(first.base + VIDEO_LIBRARY_PATH + '/' + id, { method: 'DELETE' })).status, 200);
  await first.stop();

  const { base } = await legacyQueueServer(t, dir, 'normal');
  assert.deepEqual(await readFile(video), mp4);
  for (const session of sessions) {
    const path = endpoint + '/sessions/' + session.id;
    const detail = await fetch(base + path).then(r => r.json());
    assert.equal(detail.nativeSession.exportUrl, path + '/export');
    const command = detail.nativeSession.resumeCommand;
    assert.ok(command.includes("'--resume'"));
    assert.ok(command.includes("'--cwd'"));
    assert.ok(command.includes("'--system-prompt'"));
    const usesVideo = session.stage === 'observing';
    assert.equal(command.includes('TOTOLOOK_OMP_VIDEO='), usesVideo);
    assert.ok(command.includes(usesVideo ? "'read'" : "'task'"));
    if (!usesVideo) assert.match(command, /TOTOLOOK_REVIEW_SESSION/);
    const directory = join(workspace, 'sessions', session.id);
    assert.equal(await readFile(join(directory, 'system-prompt.txt'), 'utf8'), detail.systemPrompt);
    const native = await readFile(join(directory, 'native_' + session.id + '.jsonl'), 'utf8');
    assert.match(native, /"role":"assistant"/);
    const exported = await fetch(base + detail.nativeSession.exportUrl);
    assert.equal(exported.status, 200);
    assert.equal(exported.headers.get('cache-control'), 'no-store');
    assert.equal(exported.headers.get('content-encoding'), 'gzip');
    const csp = exported.headers.get('content-security-policy');
    assert.match(csp, /sandbox allow-scripts;/);
    assert.match(csp, /connect-src 'none'/);
    assert.match(await exported.text(), /Exported by the OMP fixture/);
  }

  const db = new DatabaseSync(join(dir, 'history.sqlite'));
  try {
    db.prepare("UPDATE omp_sessions SET video_review = '{' WHERE id = ?").run(sessions[1].id);
  } finally {
    db.close();
  }
  assert.equal((await fetch(base + endpoint + '/sessions/' + sessions[1].id + '/export')).status, 200);
  const missingId = sessions[0].id;
  const missingSession = endpoint + '/sessions/' + missingId;
  assert.equal((await fetch(base + '/api/history/' + randomUUID() + '/sessions/' + missingId + '/export')).status, 404);
  await rm(join(workspace, 'sessions', missingId, 'native_' + missingId + '.jsonl'));
  assert.equal((await fetch(base + missingSession).then(r => r.json())).nativeSession, undefined);
  assert.equal((await fetch(base + missingSession + '/export')).status, 404);
});

test('an active native session can be exported and becomes resumable after its model call fails', async t => {
  const dir = await sandbox(t);
  const mp4 = await readFile(await clip(dir));
  const first = await legacyQueueServer(t, dir, 'visual-wait');
  const start = await submit(first.base, mp4, undefined, 'unwinder');
  const endpoint = '/api/history/' + start.value.id;
  let detail;
  const limit = Date.now() + 5000;
  while (!detail?.nativeSession && Date.now() < limit) {
    const history = await fetch(first.base + endpoint).then(response => response.json());
    const observing = history.sessions.find(session => session.stage === 'observing');
    if (observing) detail = await fetch(first.base + endpoint + '/sessions/' + observing.id).then(response => response.json());
    if (!detail?.nativeSession) await new Promise(resolve => setTimeout(resolve, 30));
  }
  assert.equal(detail.status, 'running');
  assert.equal(detail.nativeSession.resumeCommand, undefined);
  assert.equal((await fetch(first.base + detail.nativeSession.exportUrl)).status, 200);
  await first.stop();

  const { base } = await legacyQueueServer(t, dir, 'normal');
  const restored = await fetch(base + endpoint + '/sessions/' + detail.id).then(r => r.json());
  assert.equal(restored.status, 'failed');
  assert.match(restored.nativeSession.resumeCommand, /--resume/);
  assert.equal((await fetch(base + restored.nativeSession.exportUrl)).status, 200);
});

test('commentary can succeed with no suggested changes and records provider failures', async t => {
  for (const [mode, phase] of [['commentary-empty', 'complete'], ['commentary-provider-fails', 'failed']]) {
    await t.test(mode, async t => {
      const dir = await sandbox(t);
      const mp4 = await readFile(await clip(dir));
      const { base } = await legacyQueueServer(t, dir, mode);
      const start = await submit(base, mp4);
      const job = await result(base, start.value.id);
      assert.equal(job.phase, phase);
      const endpoint = base + '/api/history/' + job.id;
      const history = await fetch(endpoint).then(r => r.json());
      assert.equal(history.sessions.length, 2);
      if (phase === 'complete') {
        assert.match(job.report.commentary.overview, /目标可辨识/);
        assert.deepEqual(job.report.commentary.recommendations, []);
      } else {
        const commentary = await fetch(endpoint + '/sessions/' + history.sessions[1].id).then(r => r.json());
        assert.match(commentary.error, /请求受限/);
        assert.equal(commentary.turns, undefined);
        assert.equal((await fetch(endpoint + '/video', { method: 'HEAD' })).status, 200);
      }
    });
  }
});

test('legacy experiment headers do not change the unified analysis flow', async t => {
  const dir = await sandbox(t);
  const video = await readFile(await clip(dir));
  const { base } = await legacyQueueServer(t, dir, 'normal');
  const stored = await storeVideo(base, video);
  const start = await fetch(base + '/api/jobs', {
    method: 'POST', headers: {
      [LIBRARY_VIDEO_HEADER]: stored.id,
      [PERSONA_SELECTION_HEADER]: 'unknown',
      [PERSONA_MODELS_HEADER]: 'obsolete',
      [ONE_SHOT_EXPERIMENT_HEADER]: '1',
      'x-totolook-commentary-ab': '1',
      'x-totolook-analysis-experiment': 'review-angle-workflow-v1',
    },
  });
  assert.equal(start.status, 202);
  const job = await result(base, (await start.json()).id);
  assert.equal(job.phase, 'complete');
  assert.equal(job.report.kind, 'commentary');
  assert.equal(job.report.commentary.status, 'complete');
  const history = await fetch(base + '/api/history/' + job.id).then(reply => reply.json());
  assert.deepEqual(history.sessions.map(({ label }) => label), ['画面观察', '评论输出']);
  assert.equal(history.oneShotExperiment, undefined);
  assert.equal(history.commentaryAB, undefined);
  assert.equal(job.report.comparison, undefined);
});

test('legacy library media is normalized on startup and still resolves by its original fingerprint', async t => {
  const dir = await sandbox(t);
  const webm = await readFile(await clip(dir, { webm: true }));
  const first = await server(t, dir, 'normal');
  const stored = await storeVideo(first.base, webm, 'legacy.webm');
  assert.equal(stored.status, 200);
  const { video } = stored.value;
  const path = join(dir, 'video-library', video.id + '.mp4');
  assert.equal(video.mime, 'video/mp4');
  assert.equal(video.size, (await stat(path)).size);
  assert.equal((await probe(path, AbortSignal.timeout(5000))).format, 'mp4');
  await fetch(first.base + VIDEO_LIBRARY_PATH + '/' + video.id, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ alias: '历史录像' }),
  });
  await first.stop();

  const legacy = join(dir, 'video-library', video.id + '.video');
  await rename(path, legacy);
  await writeFile(legacy, webm);
  const db = new DatabaseSync(join(dir, 'history.sqlite'));
  db.prepare("UPDATE library_videos SET mime = 'video/webm', byte_size = ? WHERE id = ?").run(webm.length, video.id);
  db.close();

  const second = await server(t, dir, 'normal');
  assert.deepEqual(await readdir(join(dir, 'video-library')), [video.id + '.mp4']);
  const playback = await fetch(second.base + VIDEO_LIBRARY_PATH + '/' + video.id + '/video');
  assert.equal(playback.headers.get('content-type'), 'video/mp4');
  assert.equal((await probe(path, AbortSignal.timeout(5000))).format, 'mp4');
  const reused = await storeVideo(second.base, webm, 'other.webm');
  assert.equal(reused.status, 200);
  assert.equal(reused.value.video.alias, '历史录像');
  assert.equal(reused.value.video.size, (await stat(path)).size);
});

test('shared library resumes converted uploads, deduplicates original content and analyzes saved videos after restart', async t => {
  const dir = await sandbox(t);
  const original = await readFile(await clip(dir, { quicktime: true }));
  const video = await readFile(await clip(dir));
  const size = video.length;
  const cut = Math.floor(size / 2);
  const hash = createHash('sha256').update(original).digest('hex');
  const digest = createHash('sha256').update(video).digest('hex');
  assert.notEqual(hash, digest);
  const type = { 'Content-Type': 'application/octet-stream' };
  const transfer = { ...type, [VIDEO_TRANSFER_DIGEST_HEADER]: digest };
  const first = await legacyQueueServer(t, dir, 'normal');
  const endpoint = VIDEO_LIBRARY_PATH + '/' + hash;
  const upload = first.base + endpoint + '/upload';
  assert.equal((await fetch(upload)).status, 410);
  const interrupted = request(upload + '?offset=0&size=' + size, {
    method: 'PUT', headers: { ...transfer, 'Content-Length': size },
  });
  interrupted.on('error', () => {});
  t.after(() => interrupted.destroy());
  interrupted.write(video.subarray(0, cut));
  const until = Date.now() + 4000;
  let saved = 0;
  while (Date.now() < until && saved !== cut) {
    const staging = (await readdir(dir)).find(name => name.startsWith('totolook-staged-'));
    if (staging) saved = (await stat(join(dir, staging, 'upload.video')).catch(() => undefined))?.size ?? 0;
    if (saved !== cut) await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(saved, cut);
  assert.equal((await fetch(upload)).status, 409);
  interrupted.destroy();
  let confirmed;
  while (Date.now() < until) {
    const reply = await fetch(upload);
    if (reply.status !== 409) {
      confirmed = await reply.json();
      break;
    }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.deepEqual(confirmed, { offset: cut, size, digest });
  const mismatched = await fetch(upload + '?offset=' + cut + '&size=' + size, {
    method: 'PUT', headers: { ...transfer, [VIDEO_TRANSFER_DIGEST_HEADER]: hash }, body: video.subarray(cut),
  });
  assert.equal(mismatched.status, 409);
  const stored = await fetch(upload + '?offset=' + cut + '&size=' + size, {
    method: 'PUT', headers: { ...transfer, 'X-TotoLook-Filename': 'first.mov' }, body: video.subarray(cut),
  });
  assert.equal(stored.status, 200);
  const { video: entry } = await stored.json();
  assert.equal(entry.id, hash);
  assert.equal(entry.fileName, 'first.mov');
  assert.deepEqual(await readFile(join(dir, 'video-library', hash + '.mp4')), video);

  const duplicate = await fetch(upload + '?offset=0&size=' + size, {
    method: 'PUT', headers: { ...transfer, 'X-TotoLook-Filename': 'other.mp4' }, body: video,
  });
  assert.deepEqual((await duplicate.json()).video, entry);
  const wrongId = '0'.repeat(64);
  const bad = await fetch(first.base + VIDEO_LIBRARY_PATH + '/' + wrongId + '/upload?size=' + size + '&offset=0', {
    method: 'PUT', headers: { ...type, [VIDEO_TRANSFER_DIGEST_HEADER]: wrongId }, body: video,
  });
  assert.equal(bad.status, 400);
  assert.equal((await fetch(first.base + VIDEO_LIBRARY_PATH + '/' + wrongId)).status, 404);
  assert.equal((await readdir(join(dir, 'video-library'))).length, 1);

  const renamed = await fetch(first.base + endpoint, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ alias: '  开场镜头  ' }),
  });
  assert.equal(renamed.status, 200);
  assert.equal((await renamed.json()).alias, '开场镜头');
  await first.stop();

  const second = await legacyQueueServer(t, dir, 'normal');
  const { items } = await fetch(second.base + VIDEO_LIBRARY_PATH + '?q=' + encodeURIComponent('开场'))
    .then(reply => reply.json());
  assert.equal(items.length, 1);
  assert.equal(items[0].alias, '开场镜头');
  assert.equal(items[0].fileName, 'first.mov');
  const existing = await fetch(second.base + endpoint + '/upload').then(reply => reply.json());
  assert.deepEqual(existing, { offset: size, size, video: items[0] });
  const media = await fetch(second.base + endpoint + '/video', { headers: { Range: 'bytes=0-15' } });
  assert.equal(media.status, 206);
  assert.deepEqual(Buffer.from(await media.arrayBuffer()), video.subarray(0, 16));

  const headers = { ...type, [LIBRARY_VIDEO_HEADER]: hash };
  const jobId = randomUUID();
  const jobHeaders = { ...headers, [JOB_ID_HEADER]: jobId, [PERSONA_SELECTION_HEADER]: 'mainstream-casual' };
  const jobRequest = () => fetch(second.base + '/api/jobs', { method: 'POST', headers: jobHeaders });
  const [job, retry] = await Promise.all([jobRequest(), jobRequest()]);
  assert.equal(job.status, 202);
  assert.equal((await job.json()).id, jobId);
  assert.equal(retry.status, 202);
  assert.equal((await retry.json()).id, jobId);
  assert.equal((await result(second.base, jobId)).phase, 'complete');
  const replay = await fetch(second.base + '/api/history/' + jobId + '/result').then(reply => reply.json());
  assert.equal(replay.fileName, '开场镜头');
  assert.equal((await stat(join(dir, 'analysis-videos', jobId + '.video'))).ino,
    (await stat(join(dir, 'video-library', hash + '.mp4'))).ino);

  const updatedVideo = await readFile(await clip(dir, { size: '128x72' }));
  const updatedDigest = createHash('sha256').update(updatedVideo).digest('hex');
  const encoding = LIBRARY_VIDEO_ENCODING;
  const upgrade = second.base + endpoint + '/upload?encoding=' + encoding;
  const upgradeRequest = (transferDigest) => fetch(upgrade + '&offset=0&size=' + updatedVideo.length, {
    method: 'PUT', headers: { ...type, [VIDEO_TRANSFER_DIGEST_HEADER]: transferDigest }, body: updatedVideo,
  });
  assert.equal((await fetch(upgrade)).status, 410);
  assert.equal((await upgradeRequest(digest)).status, 400);
  assert.deepEqual((await fetch(second.base + endpoint).then(reply => reply.json())), items[0]);
  const upgraded = await upgradeRequest(updatedDigest);
  assert.equal(upgraded.status, 200);
  const updated = { ...items[0], encoding, size: updatedVideo.length };
  assert.deepEqual((await upgraded.json()).video, updated);
  assert.deepEqual((await fetch(upgrade).then(reply => reply.json())).video, updated);
  assert.deepEqual((await fetch(second.base + endpoint + '/upload').then(reply => reply.json())).video, updated);
  const playback = await fetch(second.base + endpoint + '/video?encoding=' + encoding);
  assert.deepEqual(Buffer.from(await playback.arrayBuffer()), updatedVideo);
  assert.deepEqual(await readdir(join(dir, 'video-library')), [hash + '-' + encoding + '.mp4']);
  assert.deepEqual(await readFile(join(dir, 'analysis-videos', jobId + '.video')), video);
});

test('deleting a library video preserves a running analysis and its archived replay', async t => {
  const dir = await sandbox(t);
  const video = await readFile(await clip(dir));
  const id = createHash('sha256').update(video).digest('hex');
  const libraryPath = VIDEO_LIBRARY_PATH + '/' + id;
  const archivePath = join(dir, 'video-library', id + '.mp4');
  const upload = base => fetch(base + libraryPath + '/upload?offset=0&size=' + video.length, {
    method: 'PUT', headers: { 'Content-Type': 'application/octet-stream', 'X-TotoLook-Filename': 'recording.mp4', [VIDEO_TRANSFER_DIGEST_HEADER]: id }, body: video,
  });
  const first = await legacyQueueServer(t, dir, 'normal');
  assert.equal((await upload(first.base)).status, 200);
  const remove = (origin = first.base) => fetch(first.base + libraryPath, { method: 'DELETE', headers: { Origin: origin } });
  assert.equal((await remove('https://external.invalid')).status, 403);
  assert.equal((await fetch(first.base + libraryPath)).status, 200);

  const database = new DatabaseSync(join(dir, 'history.sqlite'));
  try {
    database.exec("CREATE TRIGGER deny_library_delete BEFORE DELETE ON library_videos BEGIN SELECT RAISE(ABORT, 'delete failed'); END");
    assert.equal((await remove()).status, 500);
    assert.deepEqual(await readFile(archivePath), video);
    assert.equal((await fetch(first.base + libraryPath)).status, 200);
    database.exec('DROP TRIGGER deny_library_delete');
  } finally {
    database.close();
  }

  const start = await fetch(first.base + '/api/jobs', {
    method: 'POST', headers: {
      'Content-Type': 'application/octet-stream', [LIBRARY_VIDEO_HEADER]: id, [PERSONA_SELECTION_HEADER]: 'mainstream-casual',
    },
  });
  assert.equal(start.status, 202);
  const { id: jobId } = await start.json();
  const deletes = await Promise.all([remove(), remove()]);
  assert.deepEqual(deletes.map(response => response.status).sort(), [200, 404]);
  assert.deepEqual(await deletes.find(response => response.ok).json(), { deleted: true });
  const listed = await fetch(first.base + VIDEO_LIBRARY_PATH).then(response => response.json());
  assert.deepEqual(listed.items, []);
  await assert.rejects(stat(archivePath), { code: 'ENOENT' });
  assert.deepEqual(await readdir(join(dir, 'video-library')), []);
  assert.equal((await fetch(first.base + libraryPath + '/video')).status, 404);
  const job = await result(first.base, jobId);
  assert.equal(job.phase, 'complete', job.error);
  await first.stop();

  const { base } = await legacyQueueServer(t, dir, 'normal');
  assert.equal((await fetch(base + libraryPath)).status, 404);
  assert.equal((await fetch(base + libraryPath + '/upload')).status, 410);
  const replay = await fetch(base + '/api/history/' + jobId + '/result').then(response => response.json());
  assert.deepEqual(replay.job.report, job.report);
  const ranged = await fetch(base + replay.videoUrl, { headers: { Range: 'bytes=0-15' } });
  assert.equal(ranged.status, 206);
  assert.deepEqual(Buffer.from(await ranged.arrayBuffer()), video.subarray(0, 16));
  assert.equal((await upload(base)).status, 200);
  assert.equal((await fetch(base + libraryPath)).status, 200);
});

test('page data arrives with HTML and modules preload once with versioned compressed assets', async t => {
  const { base } = await server(t, await sandbox(t), 'normal');
  const page = await fetch(base);
  assert.equal(page.headers.get('content-encoding'), 'gzip');
  assert.equal(page.headers.get('cache-control'), 'no-store');
  const html = await page.text();
  assert.doesNotMatch(html, /id="(?:persona-controls|persona-templates|one-shot-experiment)"/);
  assert.match(html, /id="observation-model"/);
  assert.match(html, /id="commentary-model"/);
  assert.match(html, /id="commentary-thinking"/);
  assert.ok(html.indexOf('id="commentary-title"') < html.indexOf('id="commentary-advice-title"'));
  const startup = JSON.parse(html.match(/<script id="workbench-data" type="application\/json">([^<]+)/)[1]);
  assert.equal(startup.personas.length, 10);
  assert.equal(startup.models.defaultModelId, 'magpie/codex/gpt-6.2-sol');
  const app = html.match(/<script src="(\/app\.js\?v=[a-f0-9]+)"/)[1];
  const version = app.split('?')[1];
  assert.ok(html.includes('<link rel="modulepreload" href="/en.js?' + version + '">'));
  assert.ok(html.includes('<link rel="modulepreload" href="/home-models.js?' + version + '">'));
  const compressed = await fetch(base + app, { headers: { 'accept-encoding': 'br, gzip' } });
  assert.equal(compressed.headers.get('content-encoding'), 'br');
  assert.match(compressed.headers.get('cache-control'), /immutable/);
  assert.match(await compressed.text(), new RegExp("from '/contracts\\.js\\?" + version + "'"));
  const plain = await fetch(base + app, { headers: { 'accept-encoding': 'br;q=0,gzip;q=0' } });
  assert.equal(plain.headers.get('content-encoding'), null);
  const validated = await fetch(base + '/app.js', { headers: { 'if-none-match': compressed.headers.get('etag') } });
  assert.equal(validated.status, 304);
  const history = await fetch(base + '/history').then(response => response.text());
  assert.match(history, /id="history-reader"/);
  const markdown = history.match(/<link rel="modulepreload" href="(\/markdown-it\.js\?v=[a-f0-9]+)">/);
  assert.ok(markdown);
  const renderer = await fetch(base + markdown[1]);
  assert.equal(renderer.status, 200);
  assert.match(renderer.headers.get('content-type'), /application\/javascript/);
  assert.equal((await fetch(base + '/templates.js')).status, 404);
});

test('debug templates preserve legacy observation and snapshot both prompts and requests', async t => {
  const dir = await sandbox(t);
  const mp4 = await readFile(await clip(dir));
  const database = new DatabaseSync(join(dir, 'history.sqlite'));
  const oldObservation = '用 OMP 的 read 查看录像。';
  const oldRequests = {
    observation: '  观察旧指令。\n字面量 \\{{videoFile}} 和 {{other}}。',
    commentary: '评论旧指令。\n保留 "{{observation}}" 和 \\{{evidence}}。',
  };
  const observationReply = '第一行含有引号 " 和反斜杠 \\。\n第二行保留 {{evidence}}。';
  const environment = { TOTOLOOK_TEST_OBSERVATION: observationReply };
  database.exec('CREATE TABLE prompt_templates (id INTEGER PRIMARY KEY, revision INTEGER NOT NULL, overrides TEXT NOT NULL)');
  database.prepare('INSERT INTO prompt_templates VALUES (1, 8, ?)').run(JSON.stringify({
    observation: oldObservation, review: '旧角度评测。', oneShot: '旧 One-shot。', recommendations: '旧建议。',
    requests: oldRequests,
  }));
  database.close();
  const first = await legacyQueueServer(t, dir, 'request-templates', environment);
  const page = await fetch(first.base + '/debug');
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /href="\/debug" aria-current="page"/);
  for (const key of ['observation', 'commentary']) {
    assert.match(html, new RegExp('id="prompt-' + key + '"'));
    assert.match(html, new RegExp('id="request-' + key + '"'));
    assert.match(html, new RegExp('id="restore-request-' + key + '"'));
    assert.match(html, new RegExp('id="request-' + key + '-variables"'));
  }
  assert.doesNotMatch(html, /id="prompt-(?:review|recommendations|oneShot)"/);
  assert.match(html, /src="\/debug\.js\?v=/);

  const read = base => fetch(base + PROMPT_TEMPLATES_PATH).then(reply => reply.json());
  const save = (base, revision, templates, requests, origin = base) => fetch(base + PROMPT_TEMPLATES_PATH, {
    method: 'PUT', headers: { 'content-type': 'application/json', Origin: origin },
    body: JSON.stringify({ revision, templates, requests }),
  });
  const initial = await read(first.base);
  assert.deepEqual(initial.templates, { ...initial.defaults, observation: oldObservation });
  assert.ok(initial.requests.observation.startsWith(initial.defaultRequests.observation + '\n'));
  assert.match(initial.requests.commentary, /\{\{observation:json\}\}/);
  assert.equal((await save(first.base, initial.revision, { ...initial.defaults, commentary: '  ' })).status, 400);
  assert.equal((await save(first.base, initial.revision, initial.defaults, { observation: '' })).status, 400);
  assert.equal((await save(first.base, initial.revision, initial.defaults, initial.requests, 'https://external.invalid')).status, 403);
  for (const [key, token, stage] of [
    ['observation', '{{evidence}}', '画面观察'],
    ['commentary', '{{unknownVariable}}', '评论输出'],
    ['commentary', '{{observation:unknown}}', '评论输出'],
  ]) {
    const invalid = await save(first.base, initial.revision, initial.templates, { ...initial.requests, [key]: token });
    assert.equal(invalid.status, 400);
    const { error } = await invalid.json();
    assert.ok(error.includes(stage));
    assert.ok(error.includes(token));
  }

  async function usedPrompts(base, jobId) {
    const endpoint = base + '/api/history/' + jobId;
    const { sessions } = await fetch(endpoint).then(reply => reply.json());
    return Object.fromEntries(await Promise.all(sessions.map(async ({ stage, id }) => {
      const { systemPrompt, message } = await fetch(endpoint + '/sessions/' + id).then(reply => reply.json());
      const native = await readFile(join(dir, 'omp-sessions', jobId, 'sessions', id, 'native_' + id + '.jsonl'), 'utf8');
      const sent = native.trimEnd().split('\n').map(line => JSON.parse(line)).find(row => row.message?.role === 'user');
      assert.equal(sent.message.content[0].text, message);
      return [stage, { systemPrompt, message }];
    })));
  }

  const migrated = await submit(first.base, mp4);
  assert.equal(migrated.status, 202);
  assert.equal((await result(first.base, migrated.value.id)).phase, 'complete');
  const migratedUsed = await usedPrompts(first.base, migrated.value.id);
  assert.match(migratedUsed.observing.message, /^录像：upload\.mp4（\d+\.\d{3} 秒）\n关注：/);
  assert.ok(migratedUsed.observing.message.endsWith('\n' + oldRequests.observation));
  assert.match(JSON.parse(migratedUsed.synthesizing.message).request, /体验问题/);
  const archived = new DatabaseSync(join(dir, 'history.sqlite'), { readOnly: true });
  assert.equal(JSON.parse(archived.prepare('SELECT overrides FROM prompt_templates').get().overrides).legacyCommentary.request, oldRequests.commentary);
  archived.close();

  const edits = { observation: oldObservation + '\n第一版观察。', commentary: '第一版评论。' };
  const requests = {
    observation: '{{durationSeconds}} 秒观察 {{videoFile}}，重申 {{videoFile}}，字面量 \\{{notAVariable}}。',
    commentary: '# 短评\n{{observation}}\n\n时长 {{durationMs}} 毫秒，线索 {{evidence}}。',
  };
  const saved = await save(first.base, initial.revision, edits, requests);
  assert.equal(saved.status, 200);
  const current = await saved.json();
  assert.deepEqual(current.templates, edits);
  assert.deepEqual(current.requests, requests);
  assert.equal((await save(first.base, initial.revision, initial.defaults)).status, 409);

  const start = await submit(first.base, mp4);
  assert.equal(start.status, 202);
  const secondEdits = { ...edits, commentary: '第二版评论。' };
  const secondRequests = { observation: '下一轮观察指令。', commentary: '' };
  const updated = await save(first.base, current.revision, secondEdits, secondRequests);
  assert.equal(updated.status, 200);
  const done = await result(first.base, start.value.id);
  assert.equal(done.report.commentary.status, 'complete');
  const used = await usedPrompts(first.base, start.value.id);
  assert.ok(used.observing.systemPrompt.startsWith(edits.observation + '\n'));
  assert.match(used.observing.systemPrompt, /最多 60 帧/);
  assert.equal(used.observing.message,
    (done.durationMs / 1000).toFixed(3) + ' 秒观察 upload.mp4，重申 upload.mp4，字面量 {{notAVariable}}。');
  assert.ok(used.synthesizing.systemPrompt.startsWith(edits.commentary + '\n'));
  assert.match(used.synthesizing.systemPrompt, /只返回 JSON 对象/);
  assert.equal(used.synthesizing.message, '# 短评\n' + observationReply + '\n\n时长 ' + done.durationMs + ' 毫秒，线索 []。');
  await first.stop();

  const second = await legacyQueueServer(t, dir, 'request-templates', environment);
  const restored = await read(second.base);
  assert.deepEqual(restored.templates, secondEdits);
  assert.deepEqual(restored.requests, secondRequests);
  assert.deepEqual(await usedPrompts(second.base, start.value.id), used);
  const next = await submit(second.base, mp4);
  assert.equal((await result(second.base, next.value.id)).phase, 'complete');
  const nextUsed = await usedPrompts(second.base, next.value.id);
  assert.equal(nextUsed.observing.message, secondRequests.observation);
  assert.ok(nextUsed.synthesizing.systemPrompt.startsWith(secondEdits.commentary + '\n'));
  assert.equal(nextUsed.synthesizing.message, '');
  const reset = await save(second.base, restored.revision, restored.defaults, {
    ...restored.requests, commentary: restored.defaultRequests.commentary,
  });
  assert.equal(reset.status, 200);
  const resetSettings = await reset.json();
  assert.deepEqual(resetSettings.templates, initial.defaults);
  assert.deepEqual(resetSettings.requests, { ...secondRequests, commentary: initial.defaultRequests.commentary });
  const restoredRun = await submit(second.base, mp4);
  assert.equal((await result(second.base, restoredRun.value.id)).phase, 'complete');
  const { synthesizing } = await usedPrompts(second.base, restoredRun.value.id);
  const payload = JSON.parse(synthesizing.message);
  assert.equal(payload.observation, observationReply);
  assert.match(payload.request, /概述短评/);
  assert.equal(payload.angles.length, 10);
  assert.deepEqual(payload.evidence, []);
});

test('named templates share local storage and require confirmation of the current revision', async t => {
  const dir = await sandbox(t);
  const legacyId = '00000000-0000-0000-0000-000000000001';
  const legacy = new DatabaseSync(join(dir, 'history.sqlite'));
  legacy.exec(`CREATE TABLE persona_templates (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, name_key TEXT NOT NULL UNIQUE,
    persona_ids TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1
  )`);
  legacy.prepare('INSERT INTO persona_templates VALUES (?, ?, ?, ?, ?)')
    .run(legacyId, 'Legacy', 'legacy', '["crew"]', 1);
  legacy.close();
  const first = await server(t, dir, 'normal');
  const path = '/api/persona-templates';
  const request = (base, method, input, suffix = '', headers = {}) => fetch(base + path + suffix, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    ...(input === undefined ? {} : { body: JSON.stringify(input) }),
  });
  const list = async base => fetch(base + path).then(response => response.json());

  assert.deepEqual(await list(first.base), [{ id: legacyId, name: 'Legacy', personaIds: ['crew'], revision: 1 }]);
  assert.equal((await request(first.base, 'DELETE', undefined, '/' + legacyId + '?revision=1')).status, 200);
  const defaultModelId = (await fetch(first.base + MODEL_SETTINGS_PATH).then(response => response.json())).defaultModelId;
  for (const input of [
    { name: '  ', personaIds: ['unwinder'] },
    { name: '剧情', personaIds: [] },
    { name: '剧情', personaIds: ['unknown'] },
    { name: '无模型', personaIds: ['unwinder'], modelIds: {} },
    { name: '模型错配', personaIds: ['unwinder'], modelIds: { crew: defaultModelId } },
  ]) {
    assert.equal((await request(first.base, 'POST', input)).status, 400);
  }
  const crossOrigin = await request(first.base, 'POST', { name: '无效', personaIds: ['unwinder'] }, '', {
    origin: 'https://example.com',
  });
  assert.equal(crossOrigin.status, 403);

  const retired = await request(first.base, 'POST', {
    name: '下架模型', personaIds: ['unwinder'], modelIds: { unwinder: 'retired/model' },
  });
  assert.equal(retired.status, 409);
  const created = await request(first.base, 'POST', {
    name: '   Focus   ', personaIds: ['unwinder'], modelIds: { unwinder: defaultModelId },
  });
  assert.equal(created.status, 201);
  const original = await created.json();
  assert.equal(original.name, 'Focus');
  assert.equal(original.revision, 1);
  assert.deepEqual(original.modelIds, { unwinder: defaultModelId });
  const duplicate = await request(first.base, 'POST', { name: ' focus ', personaIds: ['storyseeker'] });
  assert.equal(duplicate.status, 409);
  assert.deepEqual((await duplicate.json()).template, original);
  assert.deepEqual(await list(first.base), [original]);
  await first.stop();

  const { base } = await server(t, dir, 'normal');
  assert.deepEqual(await list(base), [original]);
  const id = '/' + original.id;
  const unconfirmed = await request(base, 'PUT', { personaIds: ['storyseeker'] }, id);
  assert.equal(unconfirmed.status, 400);
  const firstWindow = await request(base, 'PUT', {
    revision: 1, personaIds: ['storyseeker'], modelIds: { storyseeker: defaultModelId },
  }, id);
  assert.equal(firstWindow.status, 200);
  const updated = await firstWindow.json();
  assert.deepEqual(updated, { ...original, personaIds: ['storyseeker'], modelIds: { storyseeker: defaultModelId }, revision: 2 });
  const secondWindow = await request(base, 'PUT', { revision: 1, personaIds: ['maker'] }, id);
  assert.equal(secondWindow.status, 409);
  assert.deepEqual((await secondWindow.json()).template, updated);
  assert.deepEqual(await list(base), [updated]);

  const staleDelete = await request(base, 'DELETE', undefined, id + '?revision=1');
  assert.equal(staleDelete.status, 409);
  assert.deepEqual((await staleDelete.json()).template, updated);
  const savedAgain = await request(base, 'PUT', {
    revision: 2, personaIds: ['maker'], modelIds: { maker: defaultModelId },
  }, id);
  assert.equal(savedAgain.status, 200);
  assert.deepEqual(await savedAgain.json(), { ...updated, personaIds: ['maker'], modelIds: { maker: defaultModelId }, revision: 3 });
  assert.equal((await request(base, 'DELETE', undefined, id + '?revision=3')).status, 200);
  assert.deepEqual(await list(base), []);
});

test('shutdown cancels a running native observation request', async t => {
  const dir = await sandbox(t);
  const mp4 = await readFile(await clip(dir));
  const first = await legacyQueueServer(t, dir, 'visual-wait');
  const { value: { id } } = await submit(first.base, mp4, undefined, 'unwinder');
  const endpoint = '/api/history/' + id;
  const until = Date.now() + 15_000;
  let sent = false;
  while (!sent && Date.now() < until) {
    const history = await fetch(first.base + endpoint).then(response => response.json());
    sent = history.sessions.some(session => session.stage === 'observing' && session.sentAt);
    if (!sent) await new Promise(resolve => setTimeout(resolve, 35));
  }
  assert.ok(sent);
  await first.stop();
  const { base } = await legacyQueueServer(t, dir, 'normal');
  const history = await fetch(base + endpoint).then(response => response.json());
  assert.equal(history.status, 'interrupted');
  assert.equal(history.sessions.length, 1);
  const { detail } = await observationSession(base + endpoint);
  assert.equal(detail.status, 'failed');
  assert.match(detail.error, /已取消/);
});

test('saved model aliases preserve their thinking settings and legacy templates', async t => {
  const dir = await sandbox(t);
  const mp4 = await readFile(await clip(dir));
  const first = await legacyQueueServer(t, dir, 'model-routing');
  const read = base => fetch(base + MODEL_SETTINGS_PATH).then(response => response.json());
  const save = (base, revision, models, defaultThinkingLevel) => fetch(base + MODEL_SETTINGS_PATH, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ revision, models, defaultThinkingLevel }),
  });
  const defaults = await read(first.base);
  const capabilities = modelId => fetch(first.base + MODEL_THINKING_LEVELS_PATH + '?' + new URLSearchParams({ modelId }));
  assert.deepEqual(defaults.models, []);
  assert.equal(defaults.defaultThinkingLevel, 'low');
  assert.equal((await save(first.base, defaults.revision, [{ alias: 'Invalid', modelId: 'fuzzy-only' }])).status, 400);
  const modelId = 'test-provider/review/model-v1';
  assert.deepEqual((await (await capabilities(defaults.defaultModelId)).json()).thinkingLevels, ['off', 'auto', 'low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepEqual((await (await capabilities(modelId)).json()).thinkingLevels, ['off', 'minimal', 'low', 'high']);
  assert.deepEqual((await (await capabilities('test-provider/no-thinking')).json()).thinkingLevels, []);
  assert.equal((await capabilities('test-provider/missing')).status, 502);
  assert.equal((await capabilities('incomplete')).status, 400);
  assert.equal((await save(first.base, defaults.revision, [], 'minimal')).status, 400);
  assert.equal((await save(first.base, defaults.revision, [{ alias: 'Invalid', modelId, thinkingLevel: 'max' }])).status, 400);
  assert.equal((await save(first.base, defaults.revision, [{ alias: 'Invalid', modelId: 'test-provider/no-thinking', thinkingLevel: 'high' }])).status, 400);
  assert.equal((await save(first.base, defaults.revision, [{ alias: 'Invalid', modelId, thinkingLevel: 'ultra' }])).status, 400);
  assert.equal((await save(first.base, defaults.revision, [], 'invalid')).status, 400);
  const created = await save(first.base, defaults.revision, [
    { alias: '  轻快  ', modelId, thinkingLevel: 'high' },
    { alias: '相同模型另一个档位', modelId, thinkingLevel: 'minimal' },
    { alias: '不提供思考档位', modelId: 'test-provider/no-thinking', thinkingLevel: 'off' },
    { alias: 'LUNA', modelId: 'test-vision/luna', thinkingLevel: 'max', allowedThinkingLevels: ['low', 'max'] },
  ], 'auto');
  assert.equal(created.status, 200);
  const settings = await created.json();
  const [option, alternate] = settings.models;
  assert.equal(option.alias, '轻快');
  assert.equal(option.thinkingLevel, 'high');
  assert.deepEqual(settings.models.map(model => model.allowedThinkingLevels), [['high'], ['minimal'], ['off'], ['low', 'max']]);
  assert.equal(settings.defaultThinkingLevel, 'auto');
  assert.equal((await save(first.base, defaults.revision, [])).status, 409);
  await first.stop();
  const legacy = new DatabaseSync(join(dir, 'history.sqlite'));
  legacy.prepare('UPDATE model_settings SET models = ? WHERE id = 1')
    .run(JSON.stringify(settings.models.map(({ allowedThinkingLevels, ...model }) =>
      allowedThinkingLevels.length === 1 ? model : { ...model, allowedThinkingLevels })));
  legacy.close();

  const { base, stop } = await legacyQueueServer(t, dir, 'model-routing');
  assert.deepEqual(await read(base), settings);
  const templatesPath = base + '/api/persona-templates';
  const savedTemplate = await fetch(templatesPath, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
      name: '模型档位', personaIds: ['unwinder'], modelIds: { unwinder: modelId }, modelOptionIds: { unwinder: alternate.id },
    }),
  });
  assert.equal(savedTemplate.status, 201);
  const template = (await fetch(templatesPath).then(response => response.json()))[0];
  assert.equal(template.modelOptionIds.unwinder, alternate.id);
  const started = await submit(base, mp4);
  assert.equal(started.status, 202);
  const changed = await save(base, settings.revision, [
    { ...option, modelId: 'test-provider/review/model-v2', thinkingLevel: 'off', allowedThinkingLevels: ['off'] }, alternate,
  ], 'low');
  assert.equal(changed.status, 200);
  const job = await result(base, started.value.id);
  assert.equal(job.phase, 'complete', job.error);
  assert.equal(job.report.commentary.modelId, defaults.defaultModelId);
  const entries = await fetch(base + '/api/history/' + job.id).then(response => response.json());
  assert.equal(entries.sessions.length, 2);
  for (const session of entries.sessions) {
    assert.equal(session.model, defaults.defaultModelId);
    assert.equal(session.thinkingLevel, 'auto');
    assert.equal(session.effectiveThinkingLevel, 'medium');
  }
  await stop();

  const restarted = await legacyQueueServer(t, dir, 'model-routing');
  const archived = await fetch(restarted.base + '/api/history/' + job.id + '/result').then(response => response.json());
  assert.deepEqual(archived.job.report, job.report);
});

test('a saved default and a per-request observation model route OMP sessions independently', async t => {
  const dir = await sandbox(t);
  const mp4 = await readFile(await clip(dir));
  const first = await legacyQueueServer(t, dir, 'model-routing');
  const read = base => fetch(base + MODEL_SETTINGS_PATH).then(response => response.json());
  const initial = await read(first.base);
  const textModel = 'test-provider/review/model-v1';
  const defaultModel = 'test-vision/default-v2';
  const imageModel = 'test-vision/observer';
  const save = defaultModelId => fetch(first.base + MODEL_SETTINGS_PATH, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
      revision: initial.revision, defaultModelId, defaultThinkingLevel: 'medium', models: [
        { alias: '文本', modelId: textModel, thinkingLevel: 'low' },
        { alias: '观察', modelId: imageModel, thinkingLevel: 'high' },
      ],
    }),
  });
  assert.equal((await save(textModel)).status, 400);
  const saved = await save(defaultModel);
  assert.equal(saved.status, 200);
  const settings = await saved.json();
  await first.stop();
  const { base } = await legacyQueueServer(t, dir, 'model-routing');
  assert.deepEqual(await read(base), settings);
  const [text, image] = settings.models;
  const capability = await fetch(base + MODEL_THINKING_LEVELS_PATH + '?' + new URLSearchParams({ modelId: imageModel }))
    .then(response => response.json());
  assert.deepEqual(capability.input, ['image', 'text']);
  assert.equal((await submit(base, mp4, undefined, 'unwinder', undefined, text)).status, 400);
  assert.equal((await submit(base, mp4, undefined, 'unwinder', undefined, { ...image, modelId: textModel })).status, 409);
  const template = await fetch(base + '/api/persona-templates', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
      name: '独立画面观察', personaIds: ['unwinder'], modelIds: { unwinder: defaultModel },
      observationModel: { id: image.id, modelId: imageModel },
    }),
  });
  assert.equal(template.status, 201);
  assert.deepEqual((await template.json()).observationModel, { id: image.id, modelId: imageModel });
  for (const observation of [image, undefined]) {
    const started = await submit(base, mp4, undefined, 'unwinder', undefined, observation);
    assert.equal(started.status, 202);
    assert.equal((await result(base, started.value.id)).phase, 'complete');
    const data = await fetch(base + '/api/history/' + started.value.id).then(response => response.json());
    const visual = data.sessions.find(session => session.stage === 'observing');
    const commentary = data.sessions.find(session => session.stage === 'synthesizing');
    assert.equal(data.sessions.length, 2);
    assert.equal(visual.model, observation ? imageModel : defaultModel);
    assert.equal(visual.thinkingLevel, observation ? 'high' : 'medium');
    assert.equal(commentary.model, defaultModel);
    assert.equal(commentary.thinkingLevel, 'medium');
  }
});

function queueJob(base, video, id, observation) {
  return fetch(base + '/api/jobs', {
    method: 'POST', headers: { [LIBRARY_VIDEO_HEADER]: video.id, [JOB_ID_HEADER]: id,
      ...(observation ? { [OBSERVATION_MODEL_HEADER]: JSON.stringify(observation) } : {}) },
  });
}

async function queueState(base) {
  const response = await fetch(base + '/api/jobs/queue');
  assert.equal(response.status, 200);
  return response.json();
}

async function observeQueuedJob(base, id) {
  const endpoint = base + '/api/history/' + id;
  const until = Date.now() + 5000;
  while (Date.now() < until) {
    const history = await fetch(endpoint).then(response => response.json());
    if (history.sessions.some(session => session.stage === 'observing' && session.sentAt)) return;
    await new Promise(resolve => setTimeout(resolve, 35));
  }
  assert.fail('The queued job did not begin observing: ' + id);
}

async function queueVideos(base, dir) {
  const items = [];
  for (const seconds of [2, 3, 4]) {
    const item = await storeVideo(base, await readFile(await clip(dir, { seconds })), '录像 ' + seconds + '.mp4');
    assert.equal(item.status, 200);
    items.push({ id: item.id, job: randomUUID(), fileName: item.value.video.fileName });
  }
  return items;
}

test('manual stop interrupts only the active job and releases the queue', async t => {
  const dir = await sandbox(t);
  const { base } = await legacyQueueServer(t, dir, 'visual-wait');
  const video = await storeVideo(base, await readFile(await clip(dir)));
  const first = randomUUID();
  const second = randomUUID();
  const stop = id => fetch(base + '/api/jobs/' + id + '/stop', { method: 'POST' });
  assert.equal((await queueJob(base, video, first)).status, 202);
  await observeQueuedJob(base, first);
  assert.equal((await queueJob(base, video, second)).status, 202);
  assert.equal((await stop(second)).status, 409);
  assert.equal((await stop(first)).status, 202);
  const stopped = await result(base, first);
  assert.equal(stopped.phase, 'interrupted');
  assert.match(stopped.error, /手动停止/);
  assert.equal((await observationSession(base + '/api/history/' + first)).detail.status, 'interrupted');
  await observeQueuedJob(base, second);
  assert.equal((await stop(first)).status, 409);
  assert.equal((await queueState(base)).active.id, second);
  assert.equal((await stop(second)).status, 202);
  assert.equal((await result(base, second)).phase, 'interrupted');
  assert.deepEqual(await queueState(base), { active: null, waiting: [] });
});

test('the analysis queue is FIFO, deduplicates retries and uses each submission snapshot', async t => {
  const dir = await sandbox(t);
  const { base } = await legacyQueueServer(t, dir, 'queue-gated');
  const readModels = () => fetch(base + MODEL_SETTINGS_PATH).then(r => r.json());
  const saveModels = input => fetch(base + MODEL_SETTINGS_PATH, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
  });
  const initial = await readModels();
  const alias = { alias: 'LUNA', modelId: 'test-vision/luna', thinkingLevel: 'max', allowedThinkingLevels: ['low', 'max'] };
  for (const levels of [[], ['low', 'low'], ['max', 'minimal'], ['low']]) {
    assert.equal((await saveModels({ revision: initial.revision, models: [{ ...alias, allowedThinkingLevels: levels }] })).status, 400);
  }
  const saved = await saveModels({ revision: initial.revision, models: [alias] });
  assert.equal(saved.status, 200);
  const settings = await saved.json();
  const [preset] = settings.models;
  const { id, modelId } = preset;
  const observation = { id, modelId, thinkingLevel: 'low' };
  const [first, second, third] = await queueVideos(base, dir);
  assert.equal((await queueJob(base, first, first.job)).status, 202);
  await observeQueuedJob(base, first.job);

  const submissions = await Promise.all([queueJob(base, second, second.job, observation), queueJob(base, second, second.job, observation)]);
  for (const response of submissions) {
    assert.equal(response.status, 202);
    const snapshot = await response.json();
    assert.equal(snapshot.id, second.job);
    assert.equal(snapshot.phase, 'queued');
  }
  assert.equal((await queueJob(base, third, third.job, { id, modelId })).status, 202);
  assert.equal((await queueJob(base, third, second.job)).status, 409);
  const queued = await queueState(base);
  assert.deepEqual(queued.active, { id: first.job, fileName: first.fileName, phase: 'observing', progress: 46 });
  assert.deepEqual(queued.waiting, [
    { id: second.job, fileName: second.fileName, position: 1 },
    { id: third.job, fileName: third.fileName, position: 2 },
  ]);
  const queuedReplay = await fetch(base + '/api/history/' + second.job + '/result').then(r => r.json());
  assert.equal(queuedReplay.job.phase, 'queued');
  const history = await fetch(base + '/api/history').then(r => r.json());
  assert.equal(history.items.find(({ id }) => id === second.job).status, 'queued');

  assert.equal((await saveModels({ revision: settings.revision, models: [{ ...preset, allowedThinkingLevels: ['max'] }],
    defaultModelId: 'test-vision/queue-new-default', defaultThinkingLevel: 'high' })).status, 200);
  const stale = await queueJob(base, third, randomUUID(), observation);
  assert.equal(stale.status, 409);
  assert.match((await stale.json()).error, /已停用/);
  const prompts = await fetch(base + PROMPT_TEMPLATES_PATH).then(r => r.json());
  assert.equal((await fetch(base + PROMPT_TEMPLATES_PATH, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ revision: prompts.revision, templates: prompts.templates,
      requests: { ...prompts.requests, observation: '只适用于新请求。' } }),
  })).status, 200);
  assert.equal((await fetch(base + VIDEO_LIBRARY_PATH + '/' + second.id, { method: 'DELETE' })).status, 200);

  const changed = fetch(base + '/api/jobs/' + second.job + '?phase=queued&progress=0', { signal: AbortSignal.timeout(5000) });
  await writeFile(join(dir, 'queue-gate-' + first.job), 'fail');
  assert.equal((await result(base, first.job)).phase, 'failed');
  const progress = await changed;
  assert.equal(progress.status, 200);
  assert.notEqual((await progress.json()).phase, 'queued');

  await observeQueuedJob(base, second.job);
  assert.equal((await queueState(base)).active.id, second.job);
  assert.deepEqual((await queueState(base)).waiting, [{ id: third.job, fileName: third.fileName, position: 1 }]);
  assert.equal((await queueJob(base, second, second.job)).status, 202);
  await writeFile(join(dir, 'queue-gate-' + second.job), 'complete');
  assert.equal((await result(base, second.job)).phase, 'complete');
  const { detail } = await observationSession(base + '/api/history/' + second.job);
  assert.equal(detail.model, preset.modelId);
  assert.equal(detail.thinkingLevel, 'low');
  assert.equal(detail.effectiveThinkingLevel, 'low');
  assert.doesNotMatch(detail.message, /只适用于新请求/);
  const prefill = await fetch(base + '/api/history/' + second.job + '/parameters').then(r => r.json());
  assert.deepEqual(prefill.observationModel, observation);

  await observeQueuedJob(base, third.job);
  assert.equal((await queueState(base)).active.id, third.job);
  assert.deepEqual((await queueState(base)).waiting, []);
  await writeFile(join(dir, 'queue-gate-' + third.job), 'complete');
  assert.equal((await result(base, third.job)).phase, 'complete');
  const { detail: defaultLevel } = await observationSession(base + '/api/history/' + third.job);
  assert.equal(defaultLevel.thinkingLevel, 'max');
  assert.deepEqual(await queueState(base), { active: null, waiting: [] });
  assert.deepEqual(await readdir(join(dir, 'analysis-queue')), []);
  assert.deepEqual((await readdir(dir)).filter(name => name.startsWith('totolook-')), []);
});

test('restart interrupts the active analysis and resumes the durable waiting queue in order', async t => {
  const dir = await sandbox(t);
  const serverBefore = await legacyQueueServer(t, dir, 'visual-wait');
  const [first, second, third] = await queueVideos(serverBefore.base, dir);
  for (const item of [first, second, third]) {
    if (item === third) serverBefore.enableLegacyAB();
    assert.equal((await queueJob(serverBefore.base, item, item.job)).status, 202);
  }
  await observeQueuedJob(serverBefore.base, first.job);
  assert.deepEqual((await queueState(serverBefore.base)).waiting.map(({ id }) => id), [second.job, third.job]);
  await serverBefore.crash();

  const database = new DatabaseSync(join(dir, 'history.sqlite'));
  const { settings: rawSettings } = database.prepare('SELECT settings FROM analysis_queue WHERE job_id = ?').get(second.job);
  const legacySettings = JSON.parse(rawSettings);
  delete legacySettings.requestTemplates;
  delete legacySettings.commentaryAB;
  delete legacySettings.reviewVersion;
  legacySettings.prompts.requests = { observation: '旧队列中的观察指令 {{videoFile}}。', commentary: '' };
  database.prepare('UPDATE analysis_queue SET settings = ? WHERE job_id = ?').run(JSON.stringify(legacySettings), second.job);
  database.close();

  const { base } = await legacyQueueServer(t, dir, 'queue-gated');
  const ended = await fetch(base + '/api/history/' + first.job).then(r => r.json());
  assert.equal(ended.status, 'interrupted');
  assert.equal(ended.sessions.length, 1);
  assert.ok(ended.sessions[0].sentAt);
  assert.equal(ended.sessions[0].status, 'interrupted');
  const prior = await fetch(base + '/api/jobs/' + first.job).then(r => r.json());
  assert.equal(prior.phase, 'interrupted');
  assert.equal((await (await queueJob(base, first, first.job)).json()).phase, 'interrupted');
  assert.equal((await (await queueJob(base, third, third.job)).json()).phase, 'queued');
  await observeQueuedJob(base, second.job);
  assert.equal((await queueState(base)).active.id, second.job);
  assert.deepEqual((await queueState(base)).waiting.map(({ id }) => id), [third.job]);
  await writeFile(join(dir, 'queue-gate-' + second.job), 'complete');
  const secondResult = await result(base, second.job);
  assert.equal(secondResult.phase, 'complete');
  assert.equal(secondResult.report.comparison, undefined);
  const secondEndpoint = base + '/api/history/' + second.job;
  const { detail } = await observationSession(secondEndpoint);
  assert.ok(detail.message.endsWith('\n' + legacySettings.prompts.requests.observation));
  const { sessions } = await fetch(secondEndpoint).then(response => response.json());
  const commentary = sessions.find(session => session.stage === 'synthesizing');
  const { message, videoReview } = await fetch(secondEndpoint + '/sessions/' + commentary.id).then(response => response.json());
  assert.equal(JSON.parse(message).request, undefined);
  assert.equal(videoReview, undefined);
  await observeQueuedJob(base, third.job);
  await writeFile(join(dir, 'queue-gate-' + third.job), 'complete');
  const thirdResult = await result(base, third.job);
  assert.equal(thirdResult.phase, 'complete');
  assert.equal(thirdResult.report.comparison.commentary.status, 'complete');
  const thirdParameters = await fetch(base + '/api/history/' + third.job + '/parameters').then(r => r.json());
  assert.equal(thirdParameters.commentaryAB, true);
  assert.deepEqual(await queueState(base), { active: null, waiting: [] });
});

test('history preserves the completed OMP requests and replies after restart', async t => {
  const dir = await sandbox(t);
  const mp4 = await readFile(await clip(dir));
  const first = await legacyQueueServer(t, dir, 'partial');
  const { value: { id } } = await submit(first.base, mp4);
  assert.equal((await result(first.base, id)).phase, 'complete');
  await first.stop();

  const { base } = await legacyQueueServer(t, dir, 'normal');
  const list = await fetch(base + '/api/history').then(res => res.json());
  assert.equal(list.items.length, 1);
  assert.equal(list.items[0].fileName, '测试录像.mp4');
  assert.equal(list.items[0].id, id);
  assert.equal(list.items[0].status, 'complete');
  assert.equal(list.items[0].sessionCount, 2);

  const endpoint = base + '/api/history/' + id;
  const job = await fetch(endpoint).then(res => res.json());
  assert.equal(job.sessions.length, 2);
  assert.ok(job.sessions.every(session => !('message' in session) && !('images' in session)));
  const observation = job.sessions.find(session => session.stage === 'observing');
  const observePath = endpoint + '/sessions/' + observation.id;
  const observe = await fetch(observePath).then(res => res.json());
  assert.match(observe.systemPrompt, /OMP 的 read/);
  assert.equal(observe.model, 'magpie/codex/gpt-6.2-sol');
  assert.ok(observe.sentAt >= observe.startedAt && observe.finishedAt >= observe.sentAt);
  assert.equal(observe.imageCount, 0);
  assert.match(observe.message, /upload\.mp4/);
  assert.match(observe.reply, /测试色板/);
  assert.equal(observe.turns, undefined);

  const commentary = job.sessions.find(session => session.stage === 'synthesizing');
  assert.equal(commentary.status, 'complete');
  const details = await fetch(endpoint + '/sessions/' + commentary.id).then(res => res.json());
  assert.match(details.reply, /稳定目标提示/);
  assert.equal(JSON.parse(details.message).observation, observe.reply);
  const otherJob = '7f69a071-5682-41b3-a9ed-f86a348ead88';
  const missing = await fetch(base + '/api/history/' + otherJob + '/sessions/' + observation.id);
  assert.equal(missing.status, 404);
});

test('the same analysis restores its report and seekable original recording after restart', async t => {
  const dir = await sandbox(t);
  const mp4 = await readFile(await clip(dir));
  const first = await legacyQueueServer(t, dir, 'normal');
  const { value: { id } } = await submit(first.base, mp4);
  const endpoint = '/api/history/' + id;
  const live = await fetch(first.base + endpoint + '/result').then(res => res.json());
  assert.equal(live.job.id, id);
  const original = await result(first.base, id);
  await first.stop();

  const { base } = await legacyQueueServer(t, dir, 'normal');
  const replay = await fetch(base + endpoint + '/result').then(res => res.json());
  assert.equal(replay.fileName, '测试录像.mp4');
  assert.equal(replay.job.phase, 'complete');
  assert.deepEqual(replay.job.report, original.report);
  assert.equal(replay.videoUrl, endpoint + '/video');

  const head = await fetch(base + replay.videoUrl, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-type'), 'video/mp4');
  assert.equal(Number(head.headers.get('content-length')), mp4.length);
  assert.match(head.headers.get('cache-control'), /^private/);
  const etag = head.headers.get('etag');
  assert.ok(etag);
  const unchanged = await fetch(base + replay.videoUrl, { headers: { 'if-none-match': etag } });
  assert.equal(unchanged.status, 304);
  const slice = await fetch(base + replay.videoUrl, { headers: { range: 'bytes=4-11', 'if-range': etag } });
  assert.equal(slice.status, 206);
  assert.equal(slice.headers.get('content-range'), 'bytes 4-11/' + mp4.length);
  assert.deepEqual(Buffer.from(await slice.arrayBuffer()), mp4.subarray(4, 12));
  const tail = await fetch(base + replay.videoUrl, { headers: { range: 'bytes=-8' } });
  assert.equal(tail.status, 206);
  assert.deepEqual(Buffer.from(await tail.arrayBuffer()), mp4.subarray(-8));
  const outdated = await fetch(base + replay.videoUrl, { headers: { range: 'bytes=4-11', 'if-range': '"old"' } });
  assert.equal(outdated.status, 200);
  assert.deepEqual(Buffer.from(await outdated.arrayBuffer()), mp4);
  const invalid = await fetch(base + replay.videoUrl, { headers: { range: 'bytes=' + mp4.length + '-' } });
  assert.equal(invalid.status, 416);
  assert.equal(invalid.headers.get('content-range'), 'bytes */' + mp4.length);
});

test('history migration archives old frame comparisons and serves retained recommendations, attachments and votes', async t => {
  const dir = await sandbox(t);
  const videoFile = await clip(dir);
  const video = await readFile(videoFile);
  const frameFile = join(dir, 'image.jpg');
  await run('ffmpeg', ['-v', 'error', '-i', videoFile, '-frames:v', '1', '-update', '1', frameFile]);
  const jpeg = await readFile(frameFile);
  const first = await legacyQueueServer(t, dir, 'normal');
  const off = await submit(first.base, video, undefined, 'unwinder');
  const offId = off.value.id;
  assert.equal((await result(first.base, offId)).phase, 'complete');
  const on = await submit(first.base, video, undefined, 'unwinder');
  const onId = on.value.id;
  const completed = await result(first.base, onId);
  assert.equal(completed.phase, 'complete');
  const { detail: observation } = await observationSession(first.base + '/api/history/' + onId);
  const turnId = randomUUID();
  await first.stop();
  const dbFile = join(dir, 'history.sqlite');
  const legacy = new DatabaseSync(dbFile);
  legacy.exec(`CREATE TABLE analysis_experiments (job_id TEXT PRIMARY KEY, experiment TEXT, preferred_variant TEXT, preferred_at INTEGER);
    CREATE TABLE analysis_experiment_choices (job_id TEXT, experiment TEXT, preferred_variant TEXT, preferred_at INTEGER, PRIMARY KEY (job_id, experiment));
    CREATE TABLE frame_sampling_settings (id INTEGER PRIMARY KEY, revision INTEGER, parameters TEXT);
    INSERT INTO frame_sampling_settings VALUES (1, 3, '{"windowSeconds":45}');
    ALTER TABLE omp_session_turns ADD COLUMN images TEXT DEFAULT '[]';
    ALTER TABLE omp_sessions ADD COLUMN images TEXT DEFAULT '[]';
    ALTER TABLE omp_sessions ADD COLUMN observation_mode TEXT;
    DROP TABLE omp_attachments;`);
  const { recommendationSummary, ...priorReport } = legacyAngleReport(completed.report);
  const comparison = { experiment: RECOMMENDATION_EXPERIMENT, ...recommendationSummary };
  legacy.prepare('UPDATE analysis_results SET report = ? WHERE job_id = ?')
    .run(JSON.stringify({ ...priorReport, comparison }), onId);
  legacy.prepare('INSERT INTO analysis_experiments VALUES (?, ?, ?, ?)').run(onId, RECOMMENDATION_EXPERIMENT, 'B', 1);
  legacy.exec('DROP TABLE recommendation_choices');
  legacy.prepare('INSERT INTO analysis_experiment_choices VALUES (?, ?, ?, ?)').run(offId, 'frame-query-only-v1', 'A', 1);
  legacy.prepare('UPDATE omp_sessions SET observation_mode = ?, batch_count = 1, native_file = NULL WHERE id = ?').run('interactive', observation.id);
  legacy.prepare(`INSERT INTO omp_session_turns (id, session_id, batch, attempt, started_at, status, message, image_count, images)
    VALUES (?, ?, 1, 1, ?, 'complete', '观察录像', 1, ?)`)
    .run(turnId, observation.id, Date.now(), JSON.stringify([{ type: 'image', mimeType: 'image/jpeg', data: jpeg.toString('base64') }]));
  legacy.close();
  const migration = await run(process.execPath, ['scripts/migrate-query-history.mjs', dbFile]);
  const { archive, archivedJobs, archivedRecordings } = JSON.parse(migration.stdout);
  assert.equal(archivedJobs, 1);
  assert.equal(archivedRecordings, 1);
  assert.deepEqual(await readFile(join(archive, 'analysis-videos', offId + '.video')), video);
  const backup = new DatabaseSync(join(archive, 'history.sqlite'), { readOnly: true });
  assert.equal(backup.prepare('SELECT preferred_variant FROM analysis_experiment_choices WHERE job_id = ?').get(offId).preferred_variant, 'A');
  backup.close();
  assert.match((await run(process.execPath, ['scripts/migrate-query-history.mjs', dbFile])).stdout, /已完成迁移/);

  const { base } = await legacyQueueServer(t, dir, 'normal');
  const history = base + '/api/history/';
  assert.equal((await fetch(history + offId + '/result')).status, 404);
  const retained = await fetch(history + onId + '/result').then(response => response.json());
  assert.equal(retained.preferredVariant, 'B');
  assert.equal(retained.job.phase, 'complete');
  assert.deepEqual(retained.job.report.comparison, comparison);
  const endpoint = history + onId + '/sessions/' + observation.id;
  const legacySession = await fetch(endpoint).then(response => response.json());
  assert.equal(legacySession.label, '抽帧加查询观察');
  assert.equal(legacySession.nativeSession, undefined);
  assert.equal((await fetch(endpoint + '/export')).status, 404);
  const turnPath = endpoint + '/turns/' + turnId;
  const details = await fetch(turnPath).then(response => response.json());
  assert.equal(details.imageCount, 1);
  assert.equal(details.images, undefined);
  const attachment = await fetch(turnPath + '/attachments/0');
  assert.deepEqual(Buffer.from(await attachment.arrayBuffer()), jpeg);
  assert.equal((await fetch(turnPath + '/attachments/0', { headers: { 'if-none-match': attachment.headers.get('etag') } })).status, 304);
  assert.equal((await fetch(turnPath.replace(onId, offId) + '/attachments/0')).status, 404);
});

test('a current report can attach its recording when the archive is missing', async t => {
  const dir = await sandbox(t);
  const mp4 = await readFile(await clip(dir));
  const first = await legacyQueueServer(t, dir, 'normal');
  const { value: { id } } = await submit(first.base, mp4, undefined, 'unwinder');
  const original = await result(first.base, id);
  assert.equal(original.phase, 'complete');
  await first.stop();
  await rm(join(dir, 'analysis-videos', id + '.video'));

  const { base } = await legacyQueueServer(t, dir, 'normal');
  const endpoint = base + '/api/history/' + id;
  const replay = await fetch(endpoint + '/result').then(res => res.json());
  assert.deepEqual(replay.job.report, original.report);
  assert.equal(replay.videoUrl, undefined);

  const upload = async file => {
    const stored = await storeVideo(base, file);
    assert.equal(stored.status, 200);
    return fetch(endpoint + '/video', { method: 'PUT', headers: { [LIBRARY_VIDEO_HEADER]: stored.id } });
  };
  const wrong = await readFile(await clip(dir, { seconds: 8 }));
  assert.equal((await upload(wrong)).status, 400);
  const linked = await upload(mp4);
  assert.equal(linked.status, 200);
  assert.equal((await upload(mp4)).status, 409);
  const restored = await fetch(endpoint + '/result').then(res => res.json());
  assert.equal(restored.videoUrl, '/api/history/' + id + '/video');
  const downloaded = await fetch(base + restored.videoUrl);
  assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), mp4);
});

test('QuickTime video named MP4 can be analyzed and replayed as MP4', async t => {
  const dir = await sandbox(t);
  const source = await clip(dir, { quicktime: true, audio: true });
  const quicktime = await readFile(source);
  assert.equal((await probe(source, AbortSignal.timeout(20_000))).format, 'mov');

  const { base } = await legacyQueueServer(t, dir, 'normal');
  const begun = await submit(base, quicktime, 'QuickTime录屏.mp4', 'unwinder');
  assert.equal(begun.status, 202);
  const job = await result(base, begun.value.id);
  assert.equal(job.phase, 'complete', job.error);
  assert.equal(job.report.commentary.status, 'complete');
  assert.match((await observationSession(base + '/api/history/' + job.id)).detail.reply, /测试色板/);
  assert.deepEqual(await readFile(source), quicktime);

  const replay = await fetch(base + '/api/history/' + job.id + '/result').then(res => res.json());
  assert.equal(replay.fileName, 'QuickTime录屏.mp4');
  const footage = await fetch(base + replay.videoUrl, { headers: { range: 'bytes=0-15' } });
  assert.equal(footage.status, 206);
  assert.equal(footage.headers.get('content-type'), 'video/mp4');
  const brand = Buffer.from(await footage.arrayBuffer()).subarray(4, 12).toString();
  assert.equal(brand, 'ftypisom');
  const archived = await probe(join(dir, 'analysis-videos', job.id + '.video'), AbortSignal.timeout(20_000));
  assert.equal(archived.format, 'mp4');
  assert.equal(archived.hasAudio, true);
});

test('invalid media, an oversized upload, and an overlong clip are reported', async t => {
  const dir = await sandbox(t);
  const mp4 = await readFile(await clip(dir, { seconds: 601, rate: 1 }));
  const { base } = await legacyQueueServer(t, dir, 'normal');
  const corrupt = await storeVideo(base, Buffer.from('broken mp4'));
  assert.equal(corrupt.status, 400);
  assert.match(corrupt.value.error, /视频/);
  const tooLong = await storeVideo(base, mp4);
  assert.equal(tooLong.status, 400);
  assert.match(tooLong.value.error, /10 分钟/);
  const id = '0'.repeat(64);
  const endpoint = base + VIDEO_LIBRARY_PATH + '/' + id + '/upload?offset=0&size=' + (MAX_UPLOAD_BYTES + 1);
  const sizeStatus = await new Promise((resolve, reject) => {
    const req = request(endpoint, { method: 'PUT', headers: {
      'content-length': MAX_UPLOAD_BYTES + 1, 'content-type': 'application/octet-stream', [VIDEO_TRANSFER_DIGEST_HEADER]: id,
    } }, res => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject).end();
  });
  assert.equal(sizeStatus, 413);
  assert.equal((await fetch(base + '/api/uploads/' + randomUUID())).status, 404);
  assert.equal((await fetch(base + '/api/jobs', { method: 'POST', body: mp4 })).status, 400);
});

test('audio recognition failure leaves visual feedback available', async t => {
  const dir = await sandbox(t);
  const mp4 = await readFile(await clip(dir, { audio: true }));
  const { base } = await legacyQueueServer(t, dir, 'normal', { TOTOLOOK_WHISPER: join(dir, 'missing-whisper') });
  const started = await submit(base, mp4);
  const job = await result(base, started.value.id);
  assert.equal(job.phase, 'complete', job.error);
  assert.equal(job.report.commentary.status, 'complete');
  assert.match(job.warnings.join(' '), /对白转写不可用/);
});

test('provider errors complete the job with a readable error', async t => {
  for (const [mode, error] of [['rate-limit', /请求受限/], ['gateway-timeout', /连接保活超时（HTTP 502）/], ['websocket-loss', /模型连接中断/]]) {
    await t.test(mode, async t => {
      const dir = await sandbox(t);
      const mp4 = await readFile(await clip(dir));
      const { base } = await legacyQueueServer(t, dir, mode);
      const started = await submit(base, mp4);
      const job = await result(base, started.value.id);
      assert.equal(job.phase, 'failed');
      assert.match(job.error, error);
      const { detail } = await observationSession(base + '/api/history/' + started.value.id);
      assert.equal(detail.error, job.error);
      assert.doesNotMatch(detail.error, /PRIVATE_VALUE|登录/);
    });
  }
});

test('the RPC subprocess is aborted when its caller deadline expires', async () => {
  const { stdout } = await run(process.execPath, ['--input-type=module', '-e', [
    "import { askOmp } from './dist/server/omp.js';",
    "try { await askOmp('test', 'test', AbortSignal.timeout(100), { modelId:'magpie/codex/gpt-6.2-sol', thinkingLevel:'low' }, () => {}); process.exitCode = 1; }",
    "catch (error) { console.log(error.message); }",
  ].join(' ')], {
    env: { ...process.env, TOTOLOOK_OMP: fake, TOTOLOOK_TEST_OMP: 'hang' },
    timeout: 3000,
  });
  assert.match(stdout, /已取消/);
});

test('home analysis resets its idle timer for model and tool progress but not heartbeats', async t => {
  const dir = await sandbox(t);
  const preload = 'const schedule = globalThis.setTimeout; globalThis.setTimeout = (callback, ms, ...args) => schedule(callback, ms === 600_000 ? 800 : ms, ...args);';
  const { base } = await legacyQueueServer(t, dir, 'idle-progress', {
    NODE_OPTIONS: [process.env.NODE_OPTIONS, '--import=data:text/javascript,' + encodeURIComponent(preload)].filter(Boolean).join(' '),
  });
  const video = await storeVideo(base, await readFile(await clip(dir)));
  const id = randomUUID();
  assert.equal((await queueJob(base, video, id)).status, 202);
  const job = await result(base, id);
  assert.equal(job.phase, 'failed');
  assert.match(job.error, /连续 10 分钟无进展/);
  const { detail } = await observationSession(base + '/api/history/' + id);
  assert.ok(detail.finishedAt - detail.sentAt >= 2100);
});

test('non-home native observation retains its 1500-second timeout', async () => {
  await run(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { mock } from 'node:test';
    import { askOmp } from './dist/server/omp.js';
    mock.timers.enable({ apis: ['setTimeout'] });
    const sent = Promise.withResolvers();
    const model = { modelId: 'magpie/codex/gpt-6.2-sol', thinkingLevel: 'low' };
    const reply = askOmp('test', 'test', new AbortController().signal, model, sent.resolve, '/tmp/upload.mp4');
    const timeout = assert.rejects(reply, /OMP 请求超时/);
    await sent.promise;
    mock.timers.tick(1_499_999);
    mock.timers.tick(1);
    await timeout;
    mock.timers.reset();
  `], {
    env: { ...process.env, TOTOLOOK_OMP: fake, TOTOLOOK_TEST_OMP: 'visual-wait' },
    timeout: 3000,
  });
});

test('test bench video runs can finish past the former deadline and still stop with the server', async t => {
  const dir = await sandbox(t);
  const preload = 'const schedule = globalThis.setTimeout; globalThis.setTimeout = (callback, ms, ...args) => schedule(callback, ms === 1_500_000 ? 200 : ms, ...args);';
  const { base, stop } = await server(t, dir, 'prompt-snapshot', {
    NODE_OPTIONS: [process.env.NODE_OPTIONS, '--import=data:text/javascript,' + encodeURIComponent(preload)].filter(Boolean).join(' '),
    TOTOLOOK_TEST_OBSERVATION: JSON.stringify({ segments: [{ startMs: 0, title: '菜单', summary: '显示开始按钮。' }] }),
  });
  const api = testbenchApi(base);
  const video = await storeVideo(base, await readFile(await clip(dir)));
  const flow = (await api('')).tests.find(test => test.id === 'video-segmentation');
  const payload = { testId: flow.id, config: flow.config, videoIds: [video.id] };
  const completedId = randomUUID();
  await api('/runs/' + completedId, 202, 'PUT', payload);
  const finished = await awaitTestbenchRun(api, completedId, run => !run.pending);
  assert.equal(finished.items[0].status, 'complete', finished.items[0].error);

  const interruptedId = randomUUID();
  await api('/runs/' + interruptedId, 202, 'PUT', payload);
  await awaitTestbenchRun(api, interruptedId, run => run.items[0].status === 'running' && run.items[0].sessionExportUrl);
  await stop();
  const db = new DatabaseSync(join(dir, 'history.sqlite'), { readOnly: true });
  try {
    const item = db.prepare('SELECT status, error FROM testbench_run_items WHERE run_id = ?').get(interruptedId);
    assert.equal(item.status, 'failed');
    assert.match(item.error, /服务重启前未完成/);
  } finally {
    db.close();
  }
});

test('experimental generation waits for the scoped frame reader before sending its prompt', async t => {
  const dir = await sandbox(t);
  const { base } = await server(t, dir, 'experiment-reader-missing');
  const api = testbenchApi(base);
  const video = await storeVideo(base, await readFile(await clip(dir)));
  const { id: testId, config } = (await api('')).tests[0];
  const id = randomUUID();
  await api('/runs/' + id, 202, 'PUT', { testId, config, videoIds: [video.id] });
  const run = await awaitTestbenchRun(api, id, item => !item.pending);
  assert.equal(run.items[0].status, 'failed');
  assert.match(run.items[0].error, /无法初始化 OMP 的录像读取会话/);
});

function testbenchApi(base) {
  return async (path, status = 200, method = 'GET', body) => {
    const response = await fetch(base + '/api/testbench' + path, {
      method,
      ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    });
    const data = await response.json();
    assert.equal(response.status, status, JSON.stringify(data));
    return data;
  };
}

async function awaitTestbenchRun(api, id, finished) {
  for (let attempt = 0; attempt < 250; attempt++) {
    const run = await api('/runs/' + id);
    if (finished(run)) return run;
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  assert.fail('Test bench run did not reach the expected status');
}

test('test bench accepts a manual image model outside the catalog and saves it only for the test', async t => {
  const dir = await sandbox(t);
  const { base, stop } = await server(t, dir, 'normal');
  const api = testbenchApi(base);
  const settings = await fetch(base + MODEL_SETTINGS_PATH).then(response => response.json());
  const test = (await api('')).tests[0];
  const configPath = '/tests/' + test.id + '/config';
  const manual = modelId => ({ ...test.config, model: { id: 'manual', modelId } });
  assert.match((await api(configPath, 400, 'PUT', manual('model'))).error, /完整的模型 ID/);
  assert.match((await api(configPath, 400, 'PUT', manual('test-provider/text-only'))).error, /图像输入/);
  assert.match((await api(configPath, 502, 'PUT', manual('test-vision/missing'))).error, /无法读取/);

  const model = 'test-vision/manual-model';
  const video = await storeVideo(base, await readFile(await clip(dir)));
  assert.equal(video.status, 200);
  const id = randomUUID();
  const config = manual('  ' + model + '  ');
  config.values.initialPrompt = '录像：upload.mp4\n描述画面。';
  const started = await api('/runs/' + id, 202, 'PUT', { testId: test.id, config, videoIds: [video.id] });
  assert.deepEqual(started.config.model, { id: 'manual', alias: model, modelId: model, thinkingLevel: 'low' });
  assert.deepEqual((await api('')).tests[0].config.model, test.config.model);
  const result = await awaitTestbenchRun(api, id, run => !run.pending);
  assert.equal(result.complete, 1);
  assert.equal((await api('/descriptions/' + result.items[0].id)).config.model.modelId, model);

  const saved = await api(configPath, 200, 'PUT', manual('test-vision/no-thinking'));
  assert.equal(saved.model.thinkingLevel, 'off');
  assert.deepEqual(await fetch(base + MODEL_SETTINGS_PATH).then(response => response.json()), settings);
  await stop();
  const restarted = testbenchApi((await server(t, dir, 'normal')).base);
  assert.deepEqual((await restarted('')).tests[0].config.model, saved.model);
});

test('video segmentation stores validated intervals on the segments shelf and keeps its source after restart', async t => {
  const dir = await sandbox(t);
  const segments = [{ startMs: 0, title: '菜单', summary: '显示开始按钮。' },
    { startMs: 800, title: '关卡', summary: '角色进入关卡。' }];
  const first = await server(t, dir, 'empty-segment-system', { TOTOLOOK_TEST_OBSERVATION: JSON.stringify({ segments }) });
  const api = testbenchApi(first.base);
  const video = await storeVideo(first.base, await readFile(await clip(dir)));
  const state = await api('');
  const flow = state.tests.find(test => test.label === '视频分段');
  const shelf = state.shelves.find(shelf => shelf.name === '视频分段信息');
  assert.equal(flow.config.inputShelf, 'library');
  assert.equal(flow.config.outputShelf, shelf.id);
  flow.config.values.systemPrompt = '';
  const configPath = '/tests/' + flow.id + '/config';
  await api(configPath, 400, 'PUT', { ...flow.config, values: { ...flow.config.values, initialPrompt: '  ' } });
  await api(configPath, 200, 'PUT', flow.config);
  assert.equal((await api('')).tests.find(test => test.id === flow.id).config.values.systemPrompt, '');
  const path = '/runs/' + randomUUID();
  const run = await api(path, 202, 'PUT', { testId: flow.id, config: flow.config, videoIds: [video.id] });
  const done = await awaitTestbenchRun(api, run.id, result => !result.pending);
  assert.equal(done.complete, 1);
  const resultPath = '/descriptions/' + done.items[0].id;
  const detail = await api(resultPath);
  assert.equal(detail.testId, flow.id);
  assert.equal(detail.video.id, video.id);
  assert.deepEqual(detail.segments, [{ ...segments[0], endMs: 800 }, { ...segments[1], endMs: detail.video.durationMs }]);
  assert.deepEqual((await api('/shelves/' + shelf.id + '/descriptions')).items.map(r => r.id), [detail.id]);
  assert.deepEqual((await api('/shelves/descriptions/descriptions')).items, []);
  await first.stop();
  const second = await server(t, dir, 'empty-segment-system', { TOTOLOOK_TEST_OBSERVATION: '{"segments":[{"startMs":9000,"title":"越界","summary":"超过片尾"}]}' });
  const restored = testbenchApi(second.base);
  assert.equal((await restored('')).tests.find(test => test.id === flow.id).config.values.systemPrompt, '');
  assert.deepEqual((await restored(resultPath)).segments, detail.segments);
  const next = await restored('/runs/' + randomUUID(), 202, 'PUT', { testId: flow.id, config: flow.config, videoIds: [video.id] });
  const invalid = await awaitTestbenchRun(restored, next.id, result => !result.pending);
  assert.equal(invalid.failed, 1);
  assert.match(invalid.items[0].error, /视频分段格式无效/);
  assert.equal((await restored('/shelves/' + shelf.id + '/descriptions')).items.length, 1);
});

test('test bench runs every selected video with every selected model and keeps their results separate', async t => {
  const dir = await sandbox(t);
  const segments = [{ startMs: 0, title: '菜单', summary: '显示开始按钮。' }];
  const env = { TOTOLOOK_TEST_OBSERVATION: JSON.stringify({ segments }) };
  const first = await server(t, dir, 'empty-segment-system', env);
  const api = testbenchApi(first.base);
  const [one, two] = [await storeVideo(first.base, await readFile(await clip(dir, { seconds: 1.1 }))),
    await storeVideo(first.base, await readFile(await clip(dir, { seconds: 2.1 })))];
  assert.equal(one.status, 200);
  assert.equal(two.status, 200);
  const flow = (await api('')).tests.find(test => test.id === 'video-segmentation');
  const modelSettings = await fetch(first.base + MODEL_SETTINGS_PATH).then(response => response.json());
  const modelResponse = await fetch(first.base + MODEL_SETTINGS_PATH, { method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ revision: modelSettings.revision, models: [
      { alias: 'A', modelId: 'test-vision/first', thinkingLevel: 'low', allowedThinkingLevels: ['low', 'max'] },
      { alias: 'B', modelId: 'test-vision/second', thinkingLevel: 'low', allowedThinkingLevels: ['low', 'max'] },
    ] }) });
  assert.equal(modelResponse.status, 200);
  const [{ id: a, modelId: aModel }, { id: b, modelId: bModel }] = (await modelResponse.json()).models;
  const models = [{ id: a, modelId: aModel, thinkingLevel: 'low' }, { id: b, modelId: bModel, thinkingLevel: 'max' }];
  const config = { ...flow.config, model: models[0], models, values: { ...flow.config.values, systemPrompt: '' },
    promptScorers: flow.config.promptScorers.filter(scorer => scorer.kind === 'length').map(scorer => ({ ...scorer, enabled: true })) };
  const testConfig = '/tests/' + flow.id + '/config';
  assert.match((await api(testConfig, 400, 'PUT', { ...config, models: [models[0], models[0]] })).error, /只能选择一次/);
  const saved = await api(testConfig, 200, 'PUT', config);
  assert.deepEqual(saved.models.map(({ modelId, thinkingLevel }) => [modelId, thinkingLevel]), [[aModel, 'low'], [bModel, 'max']]);
  const payload = { testId: flow.id, config: saved, videoIds: [one.id, two.id] };
  const runPath = '/runs/' + randomUUID();
  const initial = await api(runPath, 202, 'PUT', payload);
  const repeat = await api(runPath, 202, 'PUT', payload);
  assert.deepEqual(repeat.items.map(item => item.id), initial.items.map(item => item.id));
  const complete = await awaitTestbenchRun(api, initial.id, run => !run.pending);
  assert.deepEqual([complete.videoCount, complete.modelCount, complete.total, complete.complete], [2, 2, 4, 4]);
  assert.equal(complete.promptScores.length, 1);
  assert.equal(new Set(complete.items.map(item => item.sessionExportUrl)).size, 4);
  for (const id of payload.videoIds) {
    assert.deepEqual(complete.items.filter(item => item.video.id === id).map(({ model }) => model), saved.models);
  }
  await first.stop();
  const second = await server(t, dir, 'empty-segment-system', env);
  const restored = testbenchApi(second.base);
  assert.deepEqual((await restored('')).tests.find(test => test.id === flow.id).config.models, saved.models);
  const outputs = await restored('/shelves/' + saved.outputShelf + '/descriptions');
  assert.equal(outputs.items.length, 4);
  for (const { id, model } of complete.items) {
    const detail = await restored('/descriptions/' + id);
    assert.deepEqual(outputs.items.find(output => output.id === id)?.model, model);
    assert.deepEqual(detail.config.model, model);
    assert.equal(detail.effectiveThinkingLevel, model.thinkingLevel);
  }
  await rename(join(dir, 'video-library', two.id + '.mp4'), join(dir, 'missing-multi-model.mp4'));
  const partial = await restored('/runs/' + randomUUID(), 202, 'PUT', payload);
  const done = await awaitTestbenchRun(restored, partial.id, run => !run.pending);
  assert.equal(done.complete, 2);
  assert.equal(done.failed, 2);
  assert.ok(done.items.filter(item => item.video.id === two.id).every(item => item.status === 'failed'));
});

test('a failed test bench item can rerun in place with its original settings and separate session', async t => {
  const dir = await sandbox(t);
  const failingModel = 'test-vision/retry-fixture';
  const env = { TOTOLOOK_TEST_OBSERVATION: JSON.stringify({ segments: [{ startMs: 0, title: '菜单', summary: '显示开始按钮。' }] }) };
  const first = await server(t, dir, 'normal', { ...env, TOTOLOOK_TEST_INVALID_SEGMENT_MODEL: failingModel });
  const api = testbenchApi(first.base);
  const video = await storeVideo(first.base, await readFile(await clip(dir)));
  assert.equal(video.status, 200);
  const flow = (await api('')).tests.find(test => test.id === 'video-segmentation');
  const originalPrompt = '按原始方案为录像分段。';
  const config = { ...flow.config, models: [flow.config.model, { id: 'manual', modelId: failingModel }],
    promptScorers: flow.config.promptScorers.filter(scorer => scorer.kind === 'length').map(scorer => ({ ...scorer, enabled: true })),
    values: { ...flow.config.values, initialPrompt: originalPrompt } };
  const runId = randomUUID();
  await api('/runs/' + runId, 202, 'PUT', { testId: flow.id, config, videoIds: [video.id] });
  const original = await awaitTestbenchRun(api, runId, run => !run.pending);
  const successful = original.items.find(item => item.status === 'complete');
  const failed = original.items.find(item => item.status === 'failed');
  assert.equal(failed.model.modelId, failingModel);
  assert.ok(failed.sessionExportUrl);
  assert.equal(original.promptScores.length, 1);
  await first.stop();

  const second = await server(t, dir, 'prompt-snapshot', env);
  const restored = testbenchApi(second.base);
  await restored('/tests/' + flow.id + '/config', 200, 'PUT', { ...flow.config, values: {
    ...flow.config.values, initialPrompt: '这是后来保存的分段提示词。',
  } });
  const path = '/runs/' + runId + '/retry/';
  const retryId = randomUUID();
  await restored('/runs/' + randomUUID() + '/retry/' + failed.id + '/' + retryId, 404, 'PUT', {});
  await restored(path + successful.id + '/' + retryId, 400, 'PUT', {});
  assert.deepEqual(await restored(path + failed.id + '/' + retryId, 202, 'PUT', {}), { id: retryId });
  await restored(path + failed.id + '/' + randomUUID(), 400, 'PUT', {});
  await restored(path + failed.id + '/' + retryId, 202, 'PUT', {});
  const complete = await awaitTestbenchRun(restored, runId, run => !run.pending);
  assert.deepEqual([complete.total, complete.complete, complete.failed], [2, 2, 0]);
  assert.deepEqual(complete.promptScores, original.promptScores);
  assert.deepEqual(complete.items.find(item => item.id === successful.id), successful);
  const retried = complete.items.find(item => item.id === failed.id);
  assert.deepEqual(retried.model, failed.model);
  assert.equal(retried.error, null);
  assert.deepEqual(retried.previousSessionExportUrls, [failed.sessionExportUrl]);
  assert.notEqual(retried.sessionExportUrl, failed.sessionExportUrl);
  const detail = await restored('/descriptions/' + failed.id);
  assert.equal(detail.sessionExportUrl, retried.sessionExportUrl);
  assert.equal(detail.config.values.initialPrompt, originalPrompt);
  for (const url of [retried.sessionExportUrl, failed.sessionExportUrl]) assert.equal((await fetch(second.base + url)).status, 200);
  await restored(path + failed.id + '/' + retryId, 202, 'PUT', {});
  assert.deepEqual((await restored('/runs/' + runId)).items, complete.items);
});

test('test bench stores shared defaults, video references, independent runs and immutable descriptions', async t => {
  const dir = await sandbox(t);
  const { base, stop } = await server(t, dir, 'prompt-snapshot');
  const api = testbenchApi(base);
  const defaults = (await api('')).tests[0];
  assert.equal(defaults.config.inputShelf, 'library');
  assert.equal(defaults.config.outputShelf, 'descriptions');

  const first = await storeVideo(base, await readFile(await clip(dir)), 'First.mp4');
  const second = await storeVideo(base, await readFile(await clip(dir, { seconds: 2.3 })), 'Second.mp4');
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  const shelf = await api('/shelves', 201, 'POST', { name: '混合货架' });
  const other = await api('/shelves', 201, 'POST', { name: '另一货架' });
  const shelfPath = '/shelves/' + shelf.id;
  const firstRef = shelfPath + '/videos/' + first.id;
  const secondRef = shelfPath + '/videos/' + second.id;
  await api('/shelves/library/videos/' + first.id, 400, 'PUT');
  await api('/shelves', 400, 'POST', { name: '资料库' });
  await api(firstRef, 200, 'PUT');
  await api(firstRef, 200, 'PUT');
  await api(secondRef, 200, 'PUT');
  const otherRef = '/shelves/' + other.id + '/videos/' + first.id;
  await api(otherRef, 200, 'PUT');
  await api(otherRef, 200, 'DELETE');
  assert.equal((await api('/shelves/library/videos')).length, 2);
  assert.equal((await api(shelfPath + '/videos')).length, 2);
  await api(otherRef, 200, 'PUT');

  const initialPrompt = '录像：upload.mp4\n实际运行使用的提示词';
  const config = { ...defaults.config, inputShelf: shelf.id, outputShelf: shelf.id,
    values: { ...defaults.config.values, initialPrompt } };
  const payload = { testId: defaults.id, config, videoIds: [first.id, second.id] };
  await api('/runs/' + randomUUID(), 400, 'PUT', { ...payload, config: { ...config, outputShelf: 'library' } });
  const id = randomUUID();
  const launched = await api('/runs/' + id, 202, 'PUT', payload);
  assert.equal(launched.pending, 2);
  const retry = await api('/runs/' + id, 202, 'PUT', payload);
  assert.deepEqual(retry.items.map(item => item.id), launched.items.map(item => item.id));
  assert.equal(new Set(retry.items.map(item => item.id)).size, 2);
  assert.equal((await api('')).tests[0].config.initialPrompt, undefined);
  assert.equal((await api('')).tests[0].config.values.initialPrompt, defaults.config.values.initialPrompt);

  const newConfig = { ...config, values: { ...config.values, initialPrompt: '录像：upload.mp4\n保存的默认提示词' } };
  await api('/tests/' + defaults.id + '/config', 200, 'PUT', newConfig);
  const visible = await awaitTestbenchRun(api, id, run => run.items.some(item => item.status === 'running'));
  assert.equal(visible.pending, 2);
  const complete = await awaitTestbenchRun(api, id, run => !run.pending);
  assert.equal(complete.complete, 2);
  const exportUrls = complete.items.map(item => item.sessionExportUrl);
  assert.equal(new Set(exportUrls).size, 2);
  for (const url of exportUrls) {
    assert.match(url, new RegExp('/runs/' + id + '/sessions/[^/]+/export$'));
    const response = await fetch(base + url);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-security-policy'), /sandbox allow-scripts/);
    assert.match(await response.text(), /Exported by the OMP fixture/);
  }
  const misowned = await fetch(base + exportUrls[0].replace(id, randomUUID()));
  assert.equal(misowned.status, 404);
  const output = await api(shelfPath + '/descriptions');
  assert.equal(output.items.length, 2);
  assert.equal(output.items[0].text, undefined);
  const detail = await api('/descriptions/' + output.items[0].id);
  assert.equal(detail.text, '画面正中是一块测试色板。');
  assert.equal(detail.config.values.initialPrompt, initialPrompt);
  assert.equal(detail.effectiveThinkingLevel, 'low');
  assert.equal(detail.sessionExportUrl, complete.items.find(item => item.id === detail.id).sessionExportUrl);
  assert.equal((await api(shelfPath + '/videos')).length, 2);

  await rename(join(dir, 'video-library', second.id + '.mp4'), join(dir, 'missing.mp4'));
  const repeatedId = randomUUID();
  await api('/runs/' + repeatedId, 202, 'PUT', { ...payload, config: newConfig });
  const partial = await awaitTestbenchRun(api, repeatedId, run => !run.pending);
  assert.equal(partial.complete, 1);
  assert.equal(partial.failed, 1);
  assert.match(partial.items.find(item => item.video.id === second.id).error, /未能读取/);
  assert.equal((await api(shelfPath + '/descriptions')).items.length, 3);
  const deleteVideo = await fetch(base + '/api/library/' + first.id, { method: 'DELETE' });
  assert.equal(deleteVideo.status, 200);
  assert.deepEqual(await api('/shelves/' + other.id + '/videos'), []);
  assert.equal((await api(shelfPath + '/descriptions')).items.length, 3);
  assert.equal((await api('/descriptions/' + detail.id)).text, detail.text);
  await stop();

  const restart = await server(t, dir, 'visual-wait');
  const restarted = testbenchApi(restart.base);
  assert.deepEqual((await restarted('')).tests[0].config, newConfig);
  assert.equal((await restarted('/runs/' + id)).complete, 2);
  assert.equal((await fetch(restart.base + detail.sessionExportUrl)).status, 200);
  await rename(join(dir, 'missing.mp4'), join(dir, 'video-library', second.id + '.mp4'));
  const interruptedId = randomUUID();
  await restarted('/runs/' + interruptedId, 202, 'PUT', { ...payload, videoIds: [second.id] });
  const running = await awaitTestbenchRun(restarted, interruptedId, run =>
    run.items[0].status === 'running' && run.items[0].sessionExportUrl);
  assert.equal((await fetch(restart.base + running.items[0].sessionExportUrl)).status, 200);
  await restart.stop();
  const lastServer = await server(t, dir, 'prompt-snapshot');
  const final = testbenchApi(lastServer.base);
  const interrupted = await final('/runs/' + interruptedId);
  assert.equal(interrupted.failed, 1);
  assert.match(interrupted.items[0].error, /服务重启/);
  assert.equal((await fetch(lastServer.base + interrupted.items[0].sessionExportUrl)).status, 200);
  assert.equal((await final(shelfPath + '/descriptions')).items.length, 3);
});

test('test bench scores matching questions per model and preserves independent results across failures and restarts', async t => {
  const dir = await sandbox(t);
  const { base, stop } = await server(t, dir, 'score-delay');
  const api = testbenchApi(base);
  const state = await api('');
  const testItem = state.tests[0];
  const savedPath = '/tests/' + testItem.id + '/config';
  const first = await storeVideo(base, await readFile(await clip(dir)), '同名录像.mp4');
  const second = await storeVideo(base, await readFile(await clip(dir, { seconds: 2.3 })), '同名录像.mp4');
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  const shelf = await api('/shelves', 201, 'POST', { name: '评分用货架' });
  for (const video of [first, second]) await api('/shelves/' + shelf.id + '/videos/' + video.id, 200, 'PUT');
  const question = (objectId, required, optional) => ({ objectId, required, optional });
  const required = question(first.id, ['指出色板'], []);
  const optional = question(first.id, [], ['说明背景']);
  const good = { name: '评输出', enabled: true, model: { id: 'manual', modelId: 'test-provider/text-only' },
    questions: [required, optional] };
  const bad = { ...good, name: '错误回复', model: { id: 'manual', modelId: 'test-provider/bad-score' } };
  const disabled = { ...good, name: '已禁用', enabled: false, questions: [question(second.id, ['使用相同文件名'], [])] };
  const config = { ...testItem.config, inputShelf: shelf.id,
    values: { ...testItem.config.values, initialPrompt: '录像：upload.mp4\n描述画面。' },
    scorers: [bad, good, disabled], scoringSystemPrompt: '客户端提示词无效' };
  assert.equal(testItem.config.scorers, undefined);
  const invalid = { ...good, questions: [question(first.id, [], [])] };
  assert.match((await api(savedPath, 400, 'PUT', { ...config, scorers: [invalid] })).error, /至少填写/);
  const saved = await api(savedPath, 200, 'PUT', config);
  assert.equal(saved.scoringSystemPrompt, state.scoringSystemPrompt);
  assert.equal(saved.scorers[1].questions.length, 2);
  const rename = await fetch(base + '/api/library/' + first.id, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ alias: '改名后的视频' }),
  });
  assert.equal(rename.status, 200);
  const id = randomUUID();
  const payload = { testId: testItem.id, config: saved, videoIds: [first.id, second.id] };
  await api('/runs/' + id, 202, 'PUT', payload);
  const pending = await awaitTestbenchRun(api, id, run => run.items.some(item => item.scores.some(score => score.status === 'running')));
  assert.ok(pending.pending > 0);
  await api(savedPath, 200, 'PUT', { ...config, scorers: [{ ...good, name: '之后的配置' }] });
  const run = await awaitTestbenchRun(api, id, run => !run.pending);
  assert.equal(run.complete, 2);
  const judged = run.items.find(item => item.video.id === first.id);
  assert.equal(judged.video.alias, '改名后的视频');
  assert.deepEqual(run.items.find(item => item.video.id === second.id).scores, []);
  assert.deepEqual(judged.scores.map(({ name, status, score }) => [name, status, score]),
    [['错误回复', 'failed', undefined], ['评输出', 'complete', 87]]);
  const detail = await api('/descriptions/' + judged.id);
  assert.deepEqual(judged.scores, detail.scores.map(({ modelId, result, source, caseId, ...score }) => score));
  assert.ok(judged.scores.every(score => !('itemId' in score)));
  assert.equal(detail.text, '画面正中是一块测试色板。');
  assert.equal(detail.config.scoringSystemPrompt, state.scoringSystemPrompt);
  assert.equal(detail.config.scorers[1].name, '评输出');
  assert.deepEqual(detail.scores[1].result.questions.map(question => question.criteria.map(({ standard, required, met }) =>
    [standard, required, met])), [[['指出色板', true, true]], [['说明背景', false, false]]]);
  for (const score of detail.scores) {
    assert.match(score.sessionExportUrl, /\/sessions\//);
    assert.equal((await fetch(base + score.sessionExportUrl)).status, 200);
    assert.equal((await fetch(base + score.sessionExportUrl.replace(id, randomUUID()))).status, 404);
  }
  await stop();

  const waitingServer = await server(t, dir, 'score-wait');
  const waiting = testbenchApi(waitingServer.base);
  const interruptedId = randomUUID();
  await waiting('/runs/' + interruptedId, 202, 'PUT', { ...payload, videoIds: [first.id] });
  const scoring = await awaitTestbenchRun(waiting, interruptedId, run => run.items[0].scores.some(score => score.sessionExportUrl));
  assert.equal(scoring.items[0].status, 'complete');
  await waitingServer.stop();
  const finalServer = await server(t, dir, 'normal');
  const final = testbenchApi(finalServer.base);
  const restored = await final('/runs/' + interruptedId);
  assert.equal(restored.pending, 0);
  assert.equal(restored.items[0].status, 'complete');
  assert.deepEqual(restored.items[0].scores.map(score => score.status), ['failed', 'failed']);
  assert.equal((await final('/descriptions/' + judged.id)).scores[1].result.score, 87);
  assert.equal((await fetch(finalServer.base + detail.scores[1].sessionExportUrl)).status, 200);
});

test('test bench rescoring keeps the existing output and every scoring batch after restart and video removal', async t => {
  const dir = await sandbox(t);
  const firstServer = await server(t, dir, 'normal');
  const firstApi = testbenchApi(firstServer.base);
  const testItem = (await firstApi('')).tests[0];
  const video = await storeVideo(firstServer.base, await readFile(await clip(dir)), '重新评分.mp4');
  assert.equal(video.status, 200);
  const scorer = (name, standard, enabled = true) => ({
    name, enabled, model: { id: 'manual', modelId: 'test-provider/text-only' },
    questions: [{ objectId: video.id, required: [standard], optional: [] }],
  });
  const config = { ...testItem.config, values: { ...testItem.config.values, initialPrompt: '录像：upload.mp4\n描述画面。' },
    scorers: [scorer('内容评分', '识别色板')] };
  const runId = randomUUID();
  await firstApi('/runs/' + runId, 202, 'PUT', { testId: testItem.id, config, videoIds: [video.id] });
  const run = await awaitTestbenchRun(firstApi, runId, run => !run.pending);
  const descriptionPath = '/descriptions/' + run.items[0].id;
  const before = await firstApi(descriptionPath);
  assert.equal(before.scores.length, 1);
  await firstServer.stop();

  const db = new DatabaseSync(join(dir, 'history.sqlite'));
  try {
    db.exec(`
      ALTER TABLE testbench_scores RENAME TO new_scores;
      CREATE TABLE testbench_scores (
        id TEXT PRIMARY KEY, item_id TEXT NOT NULL REFERENCES testbench_run_items(id),
        name TEXT NOT NULL, model_id TEXT NOT NULL, status TEXT NOT NULL, score INTEGER,
        result TEXT, error TEXT, native_file TEXT, UNIQUE (item_id, name)
      );
      INSERT INTO testbench_scores SELECT id, item_id, name, model_id, status, score, result, error, native_file FROM new_scores;
      DROP TABLE new_scores;
      DROP TABLE testbench_rescore_batches;
    `);
  } finally {
    db.close();
  }

  const next = await server(t, dir, 'score-delay');
  const api = testbenchApi(next.base);
  const rescoring = descriptionPath + '/rescore';
  assert.deepEqual((await api(descriptionPath)).scores, before.scores);
  assert.equal((await api(rescoring))[0].source, 'original');
  assert.equal((await fetch(next.base + before.scores[0].sessionExportUrl)).status, 200);
  const savePath = '/tests/' + testItem.id + '/config';
  await api(savePath, 200, 'PUT', { ...config, scorers: [scorer('内容评分', '识别色板')] });
  assert.deepEqual((await api(rescoring)).map(option => option.source), ['saved']);
  await api(savePath, 200, 'PUT', { ...config, scorers: [
    scorer('内容评分', '识别画面主体'), scorer('构图评分', '描述前景', false),
  ] });
  const choices = await api(rescoring);
  assert.deepEqual(choices.map(option => [option.source, option.name]), [
    ['saved', '内容评分'], ['saved', '构图评分'], ['original', '内容评分'],
  ]);
  assert.equal((await fetch(next.base + '/api/library/' + video.id, { method: 'DELETE' })).status, 200);
  const batchId = randomUUID();
  await api(rescoring + '/' + randomUUID(), 400, 'PUT', { scorerIds: [] });
  const args = { scorerIds: choices.map(option => option.id) };
  const accepted = await api(rescoring + '/' + batchId, 202, 'PUT', args);
  assert.deepEqual(accepted, { id: batchId });
  const replay = await api(rescoring + '/' + batchId, 202, 'PUT', args);
  assert.deepEqual(replay, accepted);
  const nextBatchId = randomUUID();
  await api(rescoring + '/' + nextBatchId, 202, 'PUT', { scorerIds: [choices[0].id] });
  await api(savePath, 200, 'PUT', { ...config, scorers: [scorer('第三版', '后来更新的标准')] });
  await api(rescoring + '/' + randomUUID(), 400, 'PUT', { scorerIds: [choices[0].id] });
  const pending = await api('/runs/' + runId);
  assert.ok(pending.pending > 0);
  assert.equal(pending.items[0].status, 'complete');
  await awaitTestbenchRun(api, runId, current => !current.pending);
  const after = await api(descriptionPath);
  assert.equal(after.text, before.text);
  assert.equal(after.sessionExportUrl, before.sessionExportUrl);
  assert.deepEqual(after.scores[0], before.scores[0]);
  assert.deepEqual(after.scores.slice(1).map(score => [score.batchId, score.source, score.result.questions[0].criteria[0].standard]), [
    [batchId, 'saved', '识别画面主体'],
    [batchId, 'saved', '描述前景'],
    [batchId, 'original', '识别色板'],
    [nextBatchId, 'saved', '识别画面主体'],
  ]);
  assert.equal(new Set(after.scores.map(score => score.sessionExportUrl)).size, 5);
  for (const score of after.scores) assert.equal((await fetch(next.base + score.sessionExportUrl)).status, 200);
  await next.stop();
  const final = testbenchApi((await server(t, dir, 'normal')).base);
  assert.deepEqual((await final(descriptionPath)).scores, after.scores);
  const restored = await final('/runs/' + runId);
  assert.deepEqual(restored.items[0].scores.map(score => [score.id, score.batchId]), after.scores.map(score => [score.id, score.batchId]));
  assert.deepEqual((await final('/runs')).map(run => run.id), [runId]);
});

test('test bench scores the starting prompt once per run and isolates prompt scoring failures', async t => {
  const dir = await sandbox(t);
  const { base, stop } = await server(t, dir, 'normal', { TOTOLOOK_OMP: promptFake });
  const api = testbenchApi(base);
  const first = await storeVideo(base, await readFile(await clip(dir)), '第一段.mp4');
  const second = await storeVideo(base, await readFile(await clip(dir, { seconds: 2.3 })), '第二段.mp4');
  const testItem = (await api('')).tests[0];
  assert.deepEqual(testItem.config.promptScorers.map(scorer => scorer.kind), ['length', 'readability']);
  const prompt = '录像：upload.mp4\n描述画面中的关键变化，并说明操作反馈。';
  const count = [...prompt].filter(char => !/\s/u.test(char)).length;
  const promptScorers = testItem.config.promptScorers.map(scorer => {
    if (scorer.kind === 'length') return { ...scorer, enabled: true, minLength: count, maxLength: count };
    return scorer;
  });
  promptScorers.push({
    kind: 'model', name: '提示词质检', enabled: true, model: { id: 'manual', modelId: 'test-provider/text-only' },
    questions: [{ required: ['要求读取录像'], optional: ['要求说明操作反馈'] }],
  });
  const config = { ...testItem.config, values: { ...testItem.config.values, initialPrompt: prompt }, promptScorers,
    promptScoringSystemPrompt: '客户端提示词无效' };
  const savedPath = '/tests/' + testItem.id + '/config';
  assert.match((await api(savedPath, 400, 'PUT', { ...config, promptScorers: [
    { ...promptScorers[0], minLength: 20, maxLength: 10 },
  ] })).error, /字数范围/);
  assert.match((await api(savedPath, 400, 'PUT', { ...config, promptScorers: [
    promptScorers[2], promptScorers[2],
  ] })).error, /名称不能重复/);
  assert.match((await api(savedPath, 400, 'PUT', { ...config, promptScorers: [
    { ...promptScorers[2], questions: [] },
  ] })).error, /至少需要一道题/);
  const saved = await api(savedPath, 200, 'PUT', config);
  assert.equal(saved.promptScoringSystemPrompt, (await api('')).promptScoringSystemPrompt);

  const runId = randomUUID();
  await api('/runs/' + runId, 202, 'PUT', { testId: testItem.id, config: saved, videoIds: [first.id, second.id] });
  const run = await awaitTestbenchRun(api, runId, current => !current.pending);
  assert.equal(run.complete, 2);
  assert.deepEqual(run.promptScores.map(score => [score.kind, score.status, score.score]), [
    ['length', 'complete', 100], ['model', 'complete', 88],
  ]);
  assert.equal(new Set(run.promptScores.map(score => score.id)).size, 2);
  const modelScore = run.promptScores.find(score => score.kind === 'model');
  assert.match(modelScore.sessionExportUrl, /\/sessions\//);
  assert.equal((await fetch(base + modelScore.sessionExportUrl)).status, 200);
  const detail = await api('/descriptions/' + run.items[0].id);
  assert.deepEqual(detail.promptScores.map(score => [score.kind, score.result.score]), [
    ['length', 100], ['model', 88],
  ]);
  assert.equal(detail.promptScores[0].result.metrics[0].label, '实际字数');

  const failedConfig = { ...config, promptScorers: [
    { kind: 'length', name: '提示词字数', enabled: true, minLength: 0, maxLength: 20_000 },
    { kind: 'model', name: '坏评分器', enabled: true,
      model: { id: 'manual', modelId: 'test-provider/bad-score' },
      questions: [{ required: ['要求读取录像'], optional: [] }] },
  ] };
  const failedId = randomUUID();
  await api('/runs/' + failedId, 202, 'PUT', { testId: testItem.id, config: failedConfig, videoIds: [first.id] });
  const failed = await awaitTestbenchRun(api, failedId, current => !current.pending);
  assert.equal(failed.complete, 1);
  assert.deepEqual(failed.promptScores.map(score => [score.name, score.status]), [
    ['提示词字数', 'complete'], ['坏评分器', 'failed'],
  ]);
  assert.match(failed.promptScores[1].error, /格式无效/);
  assert.ok(failed.promptScores[1].sessionExportUrl);
  await stop();

  const retiredScorers = [
    { kind: 'structure', name: '提示词结构', enabled: true },
    { kind: 'duplication', name: '提示词重复', enabled: true },
  ];
  const database = new DatabaseSync(join(dir, 'history.sqlite'));
  database.prepare('UPDATE testbench_configs SET config = ? WHERE test_id = ?')
    .run(JSON.stringify({ ...saved, promptScorers: [...saved.promptScorers, ...retiredScorers] }), testItem.id);
  const insert = database.prepare(`INSERT INTO testbench_prompt_scores (id, run_id, snapshot, kind, name, status, score, result)
    VALUES (?, ?, ?, ?, ?, 'complete', 90, ?)`);
  for (const scorer of retiredScorers) {
    insert.run(randomUUID(), runId, JSON.stringify(scorer), scorer.kind, scorer.name, JSON.stringify({ score: 90, reason: '历史评分' }));
  }
  database.close();

  const restarted = testbenchApi((await server(t, dir, 'normal', { TOTOLOOK_OMP: promptFake })).base);
  const currentConfig = (await restarted('')).tests[0].config;
  assert.deepEqual(currentConfig.promptScorers, saved.promptScorers);
  assert.deepEqual((await restarted('/runs/' + runId)).promptScores.map(score => score.kind),
    ['length', 'model', 'structure', 'duplication']);
  assert.deepEqual((await restarted('/descriptions/' + run.items[0].id)).promptScores.map(score => score.result.score),
    [100, 88, 90, 90]);
  await restarted(savedPath, 400, 'PUT', { ...currentConfig, promptScorers: retiredScorers });
});

test('exported tuning experiments compare rounds and rescore with the web service stopped', async t => {
  const dir = await sandbox(t);
  const { base, stop } = await server(t, dir, 'normal');
  const api = testbenchApi(base);
  const video = await storeVideo(base, await readFile(await clip(dir)));
  const testItem = (await api('')).tests[0];
  const config = testItem.config;
  config.values.initialPrompt = '录像：upload.mp4\n描述画面。';
  config.scorers = [{ name: '检查', enabled: true, model: { id: 'manual', modelId: 'test-provider/text-only' },
    questions: [{ objectId: video.id, required: ['色板'], optional: [] }, { objectId: video.id, required: [], optional: ['背景'] }] }];
  const runId = randomUUID();
  await api('/runs/' + runId, 202, 'PUT', { testId: testItem.id, config, videoIds: [video.id] });
  const web = await awaitTestbenchRun(api, runId, r => !r.pending);
  const description = await api('/descriptions/' + web.items[0].id);
  const response = await fetch(base + '/api/testbench/experiment', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ config, videoId: video.id, threshold: 87, scorer: '检查' }) });
  assert.equal(response.status, 200);
  await writeFile(join(dir, 'result.zip'), Buffer.from(await response.arrayBuffer()));
  await stop();
  const cwd = join(dir, 'local experiment');
  await run('unzip', ['-q', join(dir, 'result.zip'), '-d', cwd]);
  const skill = await readFile(join(cwd, '.agents/skills/start-tuning/SKILL.md'), 'utf8');
  assert.match(await readFile(join(cwd, 'frame-selectors.mjs'), 'utf8'), /frameTargets/);
  assert.match(skill, /^name: start-tuning$/m);
  assert.equal(await readFile(join(cwd, '.claude/skills/start-tuning/SKILL.md'), 'utf8'), skill);
  for (const file of ['.omp/commands/start-tuning.md', '.pi/prompts/start-tuning.md']) {
    assert.match(await readFile(join(cwd, file), 'utf8'), /\.agents\/skills\/start-tuning\/SKILL\.md/);
  }
  const options = { cwd, env: { ...process.env, TOTOLOOK_HISTORY_PATH: join(dir, 'history.sqlite'), TOTOLOOK_PROMPTFOO_PORT: '16555', TOTOLOOK_OMP: fake } };
  const cli = async (...args) => JSON.parse((await run(process.execPath, ['tune.mjs', ...args], options)).stdout);
  const a = await cli('run');
  assert.equal(a.output, description.text);
  assert.deepEqual(a.rating.questions, description.scores[0].result.questions);
  async function prompts(parent, id) {
    const session = join(parent, id);
    const log = await readFile(join(session, 'native_' + id + '.jsonl'), 'utf8');
    return { system: await readFile(join(session, 'system-prompt.txt'), 'utf8'),
      user: log.trim().split('\n').map(line => JSON.parse(line)).find(entry => entry.message?.role === 'user').message.content };
  }
  const archived = join(dir, 'testbench-sessions');
  const local = join(cwd, 'rounds', a.id);
  assert.deepEqual(await prompts(local, a.generationSession), await prompts(archived, web.items[0].id));
  assert.deepEqual(await prompts(local, a.rating.sessionId), await prompts(archived, description.scores[0].id));
  assert.equal(a.rating.passed, false);
  await writeFile(join(cwd, 'candidate.md'), config.values.initialPrompt + ' 注意背景。');
  const notesPath = join(cwd, 'candidate.notes.json');
  const notes = { problem: '背景描述缺失', change: '要求复查背景中的 **文字**', expected: '背景可核对 <标签>' };
  await assert.rejects(cli('run', '--prompt', 'candidate.md'), error => JSON.parse(error.stdout).error.includes('candidate.notes.json'));
  await writeFile(notesPath, JSON.stringify({ ...notes, change: ' ' }));
  await assert.rejects(cli('run', '--prompt', 'candidate.md'), error => JSON.parse(error.stdout).error.includes('change'));
  assert.equal((await cli('inspect')).rounds.length, 1);
  await writeFile(notesPath, JSON.stringify(notes));
  const b = await cli('run', '--prompt', 'candidate.md');
  assert.deepEqual(b.notes, notes);
  await rm(notesPath);
  assert.notEqual(a.id, b.id);
  const evaluated = await cli('rescore', a.id);
  assert.notEqual(evaluated.rating.sessionId, a.rating.sessionId);
  const comparison = await cli('compare', a.id, b.id);
  assert.equal(comparison.before.rescores.length, 1);
  assert.equal(comparison.delta, 0);
  assert.equal((await cli('inspect')).rounds.length, 2);
  const log = join(local, a.generationSession, 'native_' + a.generationSession + '.jsonl');
  const calls = ['upload.mp4', 'upload.mp4:00:01.5', '/tmp/upload.mp4:1.5s', 'upload.mp4:00:03'];
  await writeFile(log, JSON.stringify({ message: { role: 'assistant',
    content: calls.map(path => ({ type: 'toolCall', name: 'read', arguments: { path } })) } }) + '\n', { flag: 'a' });
  await cli('run');
  const summary = await cli('summary');
  assert.equal(summary.roundCount, 3);
  assert.equal(summary.promptGroups.length, 2);
  const baseline = summary.promptGroups.find(group => group.baseline);
  assert.deepEqual(baseline.generations.map(g => g.score), [87, 87]);
  assert.deepEqual(baseline.rescores.map(s => s.roundId), [a.id]);
  const first = baseline.generations[0];
  assert.ok(first.generationMs >= 0);
  assert.equal(first.trace.repeatFrameReads, 1);
  assert.deepEqual(first.trace.timepoints, [{ ms: 1500, requests: 2 }, { ms: 3000, requests: 1 }]);
  assert.equal(first.trace.frames.requested, 3);
  assert.equal(first.trace.frames.unknown, 3);
  assert.equal(first.trace.frames.distinctTimepoints, null);
  assert.deepEqual((await cli('compare', a.id, b.id)).before.trace.frames, first.trace.frames);
  for (const removed of ['view', 'markdown-it.mjs', 'licenses']) {
    await assert.rejects(stat(join(cwd, removed)), { code: 'ENOENT' });
  }
  assert.equal(first.evalId, a.evalId);
  assert.equal(first.resultUrl, 'http://127.0.0.1:16555' + a.resultPath);
  assert.equal(evaluated.sourceEvalId, a.evalId);
  const verified = await cli('verify', b.id);
  assert.equal(verified.prompt, b.prompt);
  assert.deepEqual(verified.notes, notes);
  assert.equal(verified.sourceEvalId, b.evalId);
  assert.notEqual(verified.generationSession, b.generationSession);
  assert.equal(new Set([a.evalId, b.evalId, verified.evalId, evaluated.evalId]).size, 4);
  await rm(join(local, '.promptfoo-' + a.id, 'result.json'));
  const recovered = await cli('recover', a.id);
  assert.equal(recovered.evalId, a.evalId);
  assert.equal(recovered.generationSession, a.generationSession);
  const db = new DatabaseSync(join(dir, 'promptfoo', 'results', 'promptfoo.db'), { readOnly: true });
  try {
    const records = db.prepare('SELECT description FROM evals WHERE id IN (?, ?, ?, ?)').all(a.evalId, b.evalId, verified.evalId, evaluated.evalId);
    for (const kind of ['基线', '候选', '独立复验', '复评']) assert.ok(records.some(record => record.description.includes(kind)));
    const grade = db.prepare('SELECT grading_result FROM eval_results WHERE eval_id = ?').get(a.evalId);
    const detail = JSON.parse(grade.grading_result).componentResults[0].metadata.graderOutputs.final;
    assert.match(detail, /87\/100[\s\S]*必须 · .*色板[\s\S]*可选 · .*背景/);
  } finally {
    db.close();
  }
  await assert.rejects(run(process.execPath, ['tune.mjs', 'run'], { cwd, env: { ...options.env, TOTOLOOK_TEST_OMP: 'rate-limit' } }),
    error => JSON.parse(error.stdout).error.includes('受限'));
  const historical = { ...a };
  for (const key of ['operation', 'evalId', 'resultPath', 'resultUrl', 'evalName']) delete historical[key];
  await writeFile(join(local, 'round.json'), JSON.stringify(historical));
  assert.equal((await cli('compare', a.id, b.id)).before.resultLabel, '本地历史轮次');
  await rm(join(cwd, 'totolook-project.json'));
  const legacy = JSON.parse((await run(process.execPath, ['src/tuning/tune.mjs', '--experiment', cwd, 'rescore', a.id],
    { env: options.env })).stdout);
  assert.equal(legacy.sourceRoundId, a.id);
  assert.equal(legacy.sourceEvalId, undefined);
  assert.equal(legacy.rating.score, 87);
  await writeFile(join(cwd, 'totolook-project.json'), JSON.stringify({ root: process.cwd() }));
  const previous = new Set((await cli('inspect')).rounds);
  const child = spawn(process.execPath, ['tune.mjs', 'run'], { cwd, env: {
    ...options.env, TOTOLOOK_TEST_OMP: 'score-wait',
  }, stdio: ['ignore', 'pipe', 'ignore'] });
  const ended = once(child, 'close');
  let stdout = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  let active;
  try {
    const deadline = Date.now() + 8000;
    while (!active && Date.now() < deadline) {
      for (const id of await readdir(join(cwd, 'rounds'))) {
        if (previous.has(id)) continue;
        const progress = join(cwd, 'rounds', id, '.promptfoo-' + id, '0-generation.json');
        if (await stat(progress).catch(() => undefined)) active = id;
      }
      if (!active) await new Promise(resolve => setTimeout(resolve, 30));
    }
    assert.ok(active, 'generation output was saved before interruption');
  } finally {
    child.kill('SIGINT');
  }
  assert.equal((await ended)[0], 1);
  const interrupted = JSON.parse(stdout);
  assert.equal(interrupted.status, 'incomplete');
  assert.equal(interrupted.output, description.text);
  assert.match(interrupted.error, /中断/);
  assert.equal((await cli('rescore', interrupted.id)).rating.score, 87);
  const manifest = await readFile(join(cwd, 'experiment.json'), 'utf8');
  const invalid = JSON.parse(manifest);
  invalid.scorer.model.modelId = 'test-provider/bad-score';
  await writeFile(join(cwd, 'experiment.json'), JSON.stringify(invalid));
  await assert.rejects(cli('run'), error => {
    const failed = JSON.parse(error.stdout);
    return failed.output === description.text && failed.rating.error.includes('评分回复格式无效');
  });
  await writeFile(join(cwd, 'experiment.json'), manifest);
  await writeFile(join(cwd, 'upload.mp4'), 'different video');
  await assert.rejects(cli('compare', a.id, b.id), error => JSON.parse(error.stdout).error.includes('已改变'));
});

test('multi-input tuning exports match general and specific criteria and preserve independent results', async t => {
  const dir = await sandbox(t);
  const { base, stop } = await server(t, dir, 'normal');
  const api = testbenchApi(base);
  const addVideo = async seconds => storeVideo(base, await readFile(await clip(dir, { seconds })), '同名录像.mp4');
  const first = await addVideo(1.1);
  assert.equal(first.status, 200);
  const second = await addVideo(2.1);
  const testItem = (await api('')).tests[0];
  const config = testItem.config;
  config.values.initialPrompt = '录像：upload.mp4\n描述画面。';
  const textModel = { id: 'manual', modelId: 'test-provider/text-only' };
  config.scorers = [
    { name: '甲', enabled: true, model: textModel, questions: [
      { scope: 'any', required: ['所有输入都检查画面'], optional: [] },
      { objectId: first.id, required: ['只检查第一段'], optional: [] },
    ] },
    { name: '乙', enabled: true, model: textModel, questions: [
      { objectId: second.id, required: ['只检查第二段'], optional: [] },
    ] },
  ];
  const saved = await api('/tests/' + testItem.id + '/config', 200, 'PUT', config);
  assert.deepEqual(saved.scorers[0].questions.map(question => question.scope), ['any', 'resource']);
  const third = await addVideo(3.1);
  const id = randomUUID();
  await api('/runs/' + id, 202, 'PUT', { testId: testItem.id, config, videoIds: [first.id, second.id, third.id] });
  const completed = await awaitTestbenchRun(api, id, row => !row.pending);
  const ordered = [first, second, third].map(video => completed.items.find(item => item.video.id === video.id));
  const details = await Promise.all(ordered.map(item => api('/descriptions/' + item.id)));
  assert.deepEqual(details.map(item => item.scores.map(score => [score.name, score.result.questions.length])),
    [[['甲', 2]], [['甲', 1], ['乙', 1]], [['甲', 1]]]);
  const options = await api('/descriptions/' + ordered[2].id + '/rescore');
  assert.deepEqual(options.map(option => [option.name, option.questionCount]), [['甲', 1]]);
  const exportConfig = { config, videoIds: [first.id, second.id], scorers: ['甲', '乙'], threshold: 87 };
  const uncovered = await api('/experiment', 400, 'POST', { ...exportConfig, scorers: ['乙'] });
  assert.match(uncovered.error, /没有命中题目/);
  const response = await fetch(base + '/api/testbench/experiment', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(exportConfig) });
  assert.equal(response.status, 200);
  const archive = join(dir, 'multi.zip');
  await writeFile(archive, Buffer.from(await response.arrayBuffer()));
  assert.equal((await fetch(base + VIDEO_LIBRARY_PATH + '/' + first.id, { method: 'DELETE' })).status, 200);
  const afterDeletion = await api('/descriptions/' + ordered[0].id + '/rescore');
  assert.deepEqual(afterDeletion.map(option => [option.name, option.questionCount]), [['甲', 2]]);
  assert.equal((await api('')).tests[0].config.scorers[0].questions[1].objectId, first.id);
  await stop();
  const cwd = join(dir, 'multi experiment');
  await run('unzip', ['-q', archive, '-d', cwd]);
  const env = { ...process.env, TOTOLOOK_HISTORY_PATH: join(dir, 'history.sqlite'), TOTOLOOK_PROMPTFOO_PORT: '16555', TOTOLOOK_OMP: fake };
  const cli = async (...args) => JSON.parse((await run(process.execPath, ['tune.mjs', ...args], { cwd, env })).stdout);
  const { config: manifest, generationCalls, scoreCalls } = await cli('inspect');
  assert.equal(manifest.version, 2);
  assert.equal(generationCalls, 2);
  assert.equal(scoreCalls, 3);
  assert.deepEqual((await readdir(join(cwd, 'materials'))).sort(), [first.id, second.id].sort());
  const baseline = await cli('run');
  assert.equal(baseline.status, 'failed');
  assert.deepEqual(baseline.materials.map(material => material.ratings.map(rating => [rating.scorer, rating.score, rating.passed])),
    [[['甲', 87, false]], [['甲', 87, false], ['乙', 87, false]]]);
  assert.deepEqual(baseline.materials.map(material => material.output), details.slice(0, 2).map(detail => detail.text));
  const sessions = baseline.materials.flatMap(material => [material.generationSession,
    ...material.ratings.map(rating => rating.sessionId)]);
  assert.equal(new Set(sessions).size, 5);
  for (const sessionId of sessions) {
    assert.ok((await stat(join(cwd, 'rounds', baseline.id, sessionId, 'native_' + sessionId + '.jsonl'))).size > 0);
  }
  await writeFile(join(cwd, 'candidate.md'), manifest.baseline + '\n复查画面。');
  const notesPath = join(cwd, 'candidate.notes.json');
  const notes = { problem: '背景描述缺失', change: '要求复查背景中的 **文字**', expected: '背景可核对 <标签>' };
  await assert.rejects(cli('run', '--prompt', 'candidate.md'), error => JSON.parse(error.stdout).error.includes('candidate.notes.json'));
  await writeFile(notesPath, JSON.stringify({ ...notes, change: ' ' }));
  await assert.rejects(cli('run', '--prompt', 'candidate.md'), error => JSON.parse(error.stdout).error.includes('change'));
  assert.equal((await cli('inspect')).rounds.length, 1);
  await writeFile(notesPath, JSON.stringify(notes));
  const candidate = await cli('run', '--prompt', 'candidate.md');
  assert.deepEqual(candidate.notes, notes);
  await rm(notesPath);
  const baselineDir = join(cwd, 'rounds', baseline.id);
  const beforeRescore = await readdir(baselineDir);
  const rescore = await cli('rescore', baseline.id, '--material', second.id, '--scorer', '乙');
  assert.deepEqual(rescore.ratings.map(rating => [rating.videoId, rating.scorer, rating.score]), [[second.id, '乙', 87]]);
  assert.equal((await readdir(baselineDir)).length, beforeRescore.length + 3);
  const comparison = await cli('compare', baseline.id, candidate.id);
  assert.deepEqual(comparison.comparisons.map(item => item.scores.map(score => score.delta)), [[0], [0, 0]]);
  const summary = await cli('summary');
  assert.equal(summary.promptGroups[0].generations[0].materials.length, 2);
  assert.equal(summary.promptGroups[0].rescores.length, 1);
  const repeat = await cli('run', '--prompt', 'candidate.md');
  assert.deepEqual(repeat.notes, notes);
  assert.equal((await cli('summary')).promptGroups[1].generations.length, 2);
  manifest.scorers[0].model.modelId = 'test-provider/bad-score';
  manifest.threshold = 86;
  await writeFile(join(cwd, 'experiment.json'), JSON.stringify(manifest));
  await assert.rejects(cli('run'), error => {
    const incomplete = JSON.parse(error.stdout);
    assert.equal(incomplete.status, 'incomplete');
    assert.match(incomplete.materials[0].ratings[0].error, /评分回复格式无效/);
    assert.equal(incomplete.materials[1].ratings[1].passed, true);
    return true;
  });
  assert.equal((await cli('summary')).excludedRounds.length, 3);
});

test('prompt scorers are exported as version 4 and gate every tuning round', async t => {
  const dir = await sandbox(t);
  const { base, stop } = await server(t, dir, 'normal', { TOTOLOOK_OMP: promptFake });
  const api = testbenchApi(base);
  const video = await storeVideo(base, await readFile(await clip(dir)), '提示词评分.mp4');
  const testItem = (await api('')).tests[0];
  const config = testItem.config;
  config.values.initialPrompt = '录像：upload.mp4\n描述关键变化和操作反馈。';
  config.scorers = [{ name: '输出检查', enabled: true, model: { id: 'manual', modelId: 'test-provider/text-only' },
    questions: [{ objectId: video.id, required: ['描述色板'], optional: [] }] }];
  config.promptScorers = config.promptScorers.map(scorer => scorer.kind === 'length'
    ? { ...scorer, enabled: true, minLength: 0, maxLength: 20_000 } : scorer);
  config.promptScorers.push({ kind: 'model', name: '提示词检查', enabled: true,
    model: { id: 'manual', modelId: 'test-provider/text-only' },
    questions: [{ required: ['要求读取 upload.mp4'], optional: ['要求说明操作反馈'] }] });
  assert.match((await api('/experiment', 400, 'POST', { config, videoIds: [video.id], scorers: ['输出检查'],
    promptScorers: ['不存在'], generators: [config.model], threshold: 88 })).error, /提示词打分器/);
  assert.match((await api('/experiment', 400, 'POST', { config, videoIds: [video.id], scorers: ['输出检查'],
    promptScorers: ['提示词检查', '提示词检查'], generators: [config.model], threshold: 88 })).error, /选择无效/);
  const response = await fetch(base + '/api/testbench/experiment', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ config, videoIds: [video.id], scorers: ['输出检查'],
      promptScorers: ['提示词字数', '提示词检查'], generators: [config.model], threshold: 88 }) });
  assert.equal(response.status, 200, response.ok ? undefined : await response.text());
  const archive = join(dir, 'prompt-scorers.zip');
  await writeFile(archive, Buffer.from(await response.arrayBuffer()));
  const experimentConfig = JSON.parse((await run('unzip', ['-p', archive, 'experiment.json'])).stdout);
  assert.equal(experimentConfig.version, 4);
  assert.deepEqual(experimentConfig.promptScorers.map(scorer => scorer.kind), ['length', 'model']);
  await stop();

  const cwd = join(dir, 'prompt-scorer experiment');
  await run('unzip', ['-q', archive, '-d', cwd]);
  const env = { ...process.env, TOTOLOOK_HISTORY_PATH: join(dir, 'history.sqlite'), TOTOLOOK_PROMPTFOO_PORT: '16555', TOTOLOOK_OMP: promptFake };
  const cli = async (...args) => JSON.parse((await run(process.execPath, ['tune.mjs', ...args], { cwd, env })).stdout);
  const inspected = await cli('inspect');
  assert.equal(inspected.promptScoreCalls, 2);
  const baseline = await cli('run');
  assert.equal(baseline.status, 'failed');
  assert.deepEqual(baseline.promptRatings.map(rating => [rating.scorer, rating.score, rating.passed]), [
    ['提示词字数', 100, true], ['提示词检查', 88, false],
  ]);
  assert.deepEqual(baseline.materials[0].generations[0].ratings.map(rating => rating.score), [90]);
  const modelSession = baseline.promptRatings[1].sessionId;
  assert.ok((await stat(join(cwd, 'rounds', baseline.id, modelSession, 'native_' + modelSession + '.jsonl'))).size > 0);

  const candidate = join(cwd, 'candidate.md');
  await writeFile(candidate, (await cli('inspect')).config.baseline + '\n增强复核。');
  await writeFile(join(cwd, 'candidate.notes.json'), JSON.stringify({
    problem: '提示词评分未严格超过门槛。', change: '增加增强复核指令。', expected: '提示词评分提高并完成全部输出评分。',
  }));
  const passed = await cli('run', '--prompt', 'candidate.md');
  assert.equal(passed.status, 'passed');
  const summary = await cli('summary');
  assert.equal(summary.version, 4);
  assert.deepEqual(summary.promptScorers.map(scorer => scorer.name), ['提示词字数', '提示词检查']);
  assert.deepEqual(summary.promptGroups[0].generations[0].promptRatings.map(rating => rating.score), [100, 88]);
  const candidateGroup = summary.promptGroups.find(group => !group.baseline);
  assert.deepEqual(candidateGroup.generations[0].promptRatings.map(rating => rating.score), [100, 90]);
  const compared = await cli('compare', baseline.id, passed.id);
  assert.deepEqual(compared.promptComparisons.map(item => [item.scorer, item.delta]), [['提示词字数', 0], ['提示词检查', 2]]);
});

test('the test bench applies Promptfoo YAML and the default runner evaluates its enabled cases', async t => {
  const dir = await sandbox(t);
  const { base } = await server(t, dir, 'normal');
  const api = testbenchApi(base);
  const first = await storeVideo(base, await readFile(await clip(dir, { seconds: 1.1 })), '第一段.mp4');
  const second = await storeVideo(base, await readFile(await clip(dir, { seconds: 2.1 })), '第二段.mp4');
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  const { id: testId, config } = (await api('')).tests[0];
  const settings = await fetch(base + MODEL_SETTINGS_PATH).then(response => response.json());
  const saveModels = await fetch(base + MODEL_SETTINGS_PATH, { method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ revision: settings.revision, models: [
      { alias: 'LUNA', modelId: 'test-vision/luna', thinkingLevel: 'max', allowedThinkingLevels: ['low', 'max'] },
    ] }) });
  assert.equal(saveModels.status, 200);
  const savedModels = await saveModels.json();
  const [preset] = savedModels.models;
  const low = { id: preset.id, modelId: preset.modelId, thinkingLevel: 'low' };
  const max = { ...low, thinkingLevel: 'max' };
  config.model = low;
  const promptScorer = config.promptScorers.find(scorer => scorer.kind === 'length');
  config.promptScorers.push({ name: '模型提示词评分', kind: 'model', model: max, enabled: true,
    questions: [{ required: ['描述目标'], optional: [] }] });
  config.scorers = [{ name: '画面评分', model: low, enabled: true,
    questions: [{ scope: 'any', required: ['识别色板'], optional: [] }] }];
  const savedConfig = await api('/tests/' + testId + '/config', 200, 'PUT', config);
  assert.equal(savedConfig.model.thinkingLevel, 'low');
  assert.equal(savedConfig.scorers[0].model.thinkingLevel, 'low');
  assert.equal(savedConfig.promptScorers.at(-1).model.thinkingLevel, 'max');
  const activeScorers = ['画面评分'];
  const selection = { description: '测试台配置', threshold: 0, generators: [low, max], videoIds: [first.id],
    scorers: activeScorers, promptScorers: [promptScorer.name], promptCase: true, prompts: [
      { label: '基线', raw: '录像：upload.mp4\n描述画面。', enabled: true },
      { label: '草稿', raw: '待修改', enabled: false },
      { label: '候选', raw: '录像：upload.mp4\n描述测试色板。', enabled: true },
    ] };
  const payload = { config, selection, activeScorers, revision: null };
  const initial = await api('/promptfoo');
  assert.equal(initial.revision, null);
  const preview = await api('/promptfoo', 200, 'POST', payload);
  await assert.rejects(readFile(preview.path), { code: 'ENOENT' });
  const yaml = load(preview.yaml);
  assert.deepEqual(yaml.prompts.map(prompt => prompt.label), ['基线', '候选']);
  assert.deepEqual(yaml.tests.map(item => item.description), ['起始提示词', '第一段.mp4']);
  assert.deepEqual(yaml.providers.slice(1).map(provider => provider.label),
    [`${preset.modelId} · low`, `${preset.modelId} · max`]);
  assert.deepEqual(yaml.providers.slice(1).map(provider => provider.config.model.thinkingLevel), ['low', 'max']);
  assert.equal(yaml.tests[1].assert[0].config.scorer.model.thinkingLevel, 'low');
  assert.deepEqual(yaml.tests.map(item => item.providers), [['echo'], ['g1', 'g2']]);
  assert.match((await api('/promptfoo', 400, 'PUT', { ...payload, yaml: 'prompts: [' })).error, /YAML 格式/);
  assert.match((await api('/promptfoo', 400, 'PUT', { ...payload, yaml: dump({ ...yaml, providers: ['exec:invalid'] }) })).error, /请在表单中/);
  const unsafe = { ...selection, prompts: [{ label: '指令', raw: 'exec:invalid', enabled: true }] };
  assert.match((await api('/promptfoo', 400, 'POST', { ...payload, selection: unsafe })).error, /请输入提示词正文/);
  yaml.description = '已应用的实验';
  yaml.prompts[1].raw = '录像：upload.mp4\n描述色板变化。';
  const applied = await api('/promptfoo', 200, 'PUT', { ...payload, yaml: dump(yaml, { noRefs: true }) });
  assert.deepEqual(await api('/promptfoo'), applied);
  assert.equal(await readFile(applied.path, 'utf8'), applied.yaml);
  assert.deepEqual(applied.selection.prompts.map(prompt => prompt.enabled), [true, false, true]);
  assert.equal(applied.selection.prompts[2].raw, yaml.prompts[1].raw);
  assert.match((await api('/promptfoo', 400, 'PUT', payload)).error, /其他位置更新/);
  await assert.rejects(stat(join(dir, 'promptfoo', 'workbench', 'materials', second.id)), { code: 'ENOENT' });

  const { stdout } = await run(process.execPath, ['evals/promptfoo/run.mjs'], { env: {
    ...process.env, TOTOLOOK_HISTORY_PATH: join(dir, 'history.sqlite'), TOTOLOOK_OMP: fake, TOTOLOOK_TEST_OMP: 'normal',
    PROMPTFOO_CONFIG_DIR: join(dir, 'promptfoo-results'), PROMPTFOO_DISABLE_TELEMETRY: 'true', PROMPTFOO_DISABLE_UPDATE: 'true',
  } });
  assert.match(stdout, /6 passed[\s\S]*0 failed[\s\S]*0 errors/);
  assert.equal(load(applied.yaml).description, '已应用的实验');
  const sessions = join(dir, 'promptfoo', 'workbench', 'sessions');
  const native = await Promise.all((await readdir(sessions)).map(id => readFile(join(sessions, id, 'native_' + id + '.jsonl'), 'utf8')));
  assert.ok(native.some(log => log.includes('描述色板变化。')));
  const promptOnly = await api('/promptfoo', 200, 'POST', { ...payload, activeScorers: [],
    selection: { ...selection, videoIds: [], generators: [] } });
  assert.deepEqual(load(promptOnly.yaml).providers, ['echo']);
  assert.equal(load(promptOnly.yaml).tests.length, 1);
  const closed = await fetch(base + MODEL_SETTINGS_PATH, { method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ revision: savedModels.revision, models: [{ ...preset, allowedThinkingLevels: ['max'] }] }) });
  assert.equal(closed.status, 200);
  const resubmitted = await api('/promptfoo', 400, 'PUT', { ...payload, revision: applied.revision });
  assert.match(resubmitted.error, /已停用/);
  assert.equal((await api('')).tests[0].config.model.thinkingLevel, 'low');
  assert.deepEqual((await api('/promptfoo')).selection.generators, [low, max]);
});

test('Promptfoo keeps test configurations independent and validates video segmentation before scoring', async t => {
  const dir = await sandbox(t);
  const { base } = await server(t, dir, 'normal');
  const api = testbenchApi(base);
  const video = await storeVideo(base, await readFile(await clip(dir)));
  assert.equal(video.status, 200);
  const { id: videoId, durationMs } = video.value.video;
  const { tests } = await api('');
  const [reading, segmentation] = tests;
  const readingPath = '/promptfoo/' + reading.id;
  const segmentPath = '/promptfoo/' + segmentation.id;
  const legacyPath = join(dir, 'promptfoo', 'workbench', 'promptfooconfig.yaml');
  const scorer = { name: '录像评分', model: reading.config.model, enabled: true,
    questions: [{ scope: 'any', required: ['说明画面内容'], optional: [] }] };
  function payload(test) {
    return {
      config: { ...test.config, scorers: [scorer] }, activeScorers: [scorer.name], revision: null,
      selection: { description: test.label, threshold: 0, generators: [test.config.model], videoIds: [videoId],
        scorers: [scorer.name], promptScorers: [], promptCase: false,
        prompts: [{ label: '基线', raw: test.config.values.initialPrompt, enabled: true }] },
    };
  }
  const readingPreview = await api(readingPath, 200, 'POST', payload(reading));
  const old = load(readingPreview.yaml);
  delete old.metadata.testId;
  delete old.providers[0].config.flow;
  delete old.tests[0].metadata.materialVideo;
  await mkdir(join(dir, 'promptfoo', 'workbench'), { recursive: true });
  await writeFile(legacyPath, dump(old, { noRefs: true }));
  const restored = await api(readingPath);
  assert.equal(restored.path, legacyPath);
  assert.equal(restored.selection.description, reading.label);
  assert.deepEqual(await api('/promptfoo'), restored);
  assert.equal((await api(segmentPath)).revision, null);
  await api('/promptfoo/unknown', 404);

  const input = payload(segmentation);
  input.config.values = { ...input.config.values, systemPrompt: '' };
  const applied = await api(segmentPath, 200, 'PUT', input);
  assert.equal(applied.path, join(dir, 'promptfoo', 'workbench', segmentation.id, 'promptfooconfig.yaml'));
  assert.deepEqual(await api(segmentPath), applied);
  assert.deepEqual(await api(readingPath), restored);
  const yaml = load(applied.yaml);
  assert.equal(yaml.providers[0].config.flow.testId, segmentation.id);
  assert.equal(yaml.tests[0].metadata.materialVideo.durationMs, durationMs);

  const segments = [{ startMs: 0, title: '菜单', summary: '显示开始按钮。' },
    { startMs: 800, title: '关卡', summary: '角色进入关卡。' }];
  const normalized = { segments: segments.map(({ startMs, title, summary }, index) => ({
    startMs, endMs: segments[index + 1]?.startMs ?? durationMs, title, summary,
  })) };
  const env = { ...process.env, TOTOLOOK_HISTORY_PATH: join(dir, 'history.sqlite'), TOTOLOOK_OMP: fake,
    TOTOLOOK_TEST_OMP: 'empty-segment-system', TOTOLOOK_TEST_OBSERVATION: JSON.stringify({ segments }),
    TOTOLOOK_TEST_EXPECTED_SCORE_INPUT: JSON.stringify(normalized), PROMPTFOO_DISABLE_TELEMETRY: 'true' };
  const args = ['evals/promptfoo/run.mjs', '--test', segmentation.id];
  const { stdout } = await run(process.execPath, args, { env });
  assert.match(stdout, /1 passed[\s\S]*0 failed[\s\S]*0 errors/);
  await assert.rejects(run(process.execPath, args, { env: { ...env,
    TOTOLOOK_TEST_OBSERVATION: JSON.stringify({ segments: [segments[1]] }), PROMPTFOO_FAILED_TEST_EXIT_CODE: '100',
  } }), error => /视频分段格式无效/.test(error.stdout + error.stderr));
});

test('multi-model tuning exports and evaluates every selected generation model independently', async t => {
  const dir = await sandbox(t);
  const { base, stop } = await server(t, dir, 'normal');
  const api = testbenchApi(base);
  const settings = await fetch(base + MODEL_SETTINGS_PATH).then(response => response.json());
  const modelId = 'test-vision/chosen';
  const presets = await fetch(base + MODEL_SETTINGS_PATH, {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ revision: settings.revision, models: [
      { alias: '深入', modelId, thinkingLevel: 'high' }, { alias: '快速', modelId, thinkingLevel: 'low' },
    ] }),
  });
  assert.equal(presets.status, 200);
  const { models: [high, low] } = await presets.json();
  const manual = modelId => ({ id: 'manual', modelId });
  const first = await storeVideo(base, await readFile(await clip(dir, { seconds: 1.1 })), '第一段.mp4');
  const second = await storeVideo(base, await readFile(await clip(dir, { seconds: 2.1 })), '第二段.mp4');
  const { config } = (await api('')).tests[0];
  const inheritedModel = config.model;
  config.model = manual('test-provider/text-only');
  config.values.initialPrompt = '录像：upload.mp4\n描述画面。';
  const scorer = (name, ...criteria) => ({ name, enabled: true, model: manual('test-provider/text-only'), questions: criteria.map(question => ({ ...question, required: ['识别色板'], optional: [] })) });
  config.scorers = [scorer('通用', { scope: 'any' }), scorer('专属', { objectId: first.id }, { objectId: second.id })];
  const payload = { config, videoIds: [first.id, second.id], scorers: ['通用', '专属'], threshold: 87 };
  assert.match((await api('/experiment', 400, 'POST', { ...payload, generators: [] })).error, /至少选择一个/);
  assert.match((await api('/experiment', 400, 'POST', { ...payload, generators: [high, config.model] })).error,
    /第 2 个生成模型（test-provider\/text-only）.*图像输入/);
  assert.match((await api('/experiment', 400, 'POST', { ...payload, generators: [{ ...high, thinkingLevel: 'off' }] })).error,
    /test-vision\/chosen.*Thinking Level 已停用/);
  async function download(name, generators) {
    const response = await fetch(base + '/api/testbench/experiment', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...payload, generators }) });
    assert.equal(response.status, 200, response.ok ? undefined : await response.text());
    const archive = join(dir, name + '.zip');
    await writeFile(archive, Buffer.from(await response.arrayBuffer()));
    return archive;
  }
  const single = await download('single-model', [high]);
  const levels = await download('model-levels', [high, low, manual(modelId)]);
  const archive = await download('multiple-models', [high, manual('test-vision/extra'), high]);
  const archiveConfig = async file => JSON.parse((await run('unzip', ['-p', file, 'experiment.json'])).stdout);
  assert.equal((await archiveConfig(single)).generators.length, 1);
  assert.deepEqual((await archiveConfig(levels)).generators.map(({ model }) => [model.modelId, model.thinkingLevel]),
    [[modelId, 'high'], [modelId, 'low']]);
  assert.deepEqual((await api('')).tests[0].config.model, inheritedModel);
  await stop();

  const cwd = join(dir, 'experiment outside project');
  await run('unzip', ['-q', archive, '-d', cwd]);
  const resolvedCwd = await realpath(cwd);
  const modelLog = join(dir, 'model-calls.jsonl');
  const wrapper = join(dir, 'logged-omp.mjs');
  await writeFile(wrapper, `#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFile } from 'node:fs/promises';
const args = process.argv.slice(2);
const value = flag => args[args.indexOf(flag) + 1];
const model = value('--model');
await appendFile(process.env.TEST_MODEL_LOG, JSON.stringify({ model, level: value('--thinking'), session: value('--session-id'),
  video: process.env.TOTOLOOK_OMP_VIDEO }) + '\\n');
const env = { ...process.env, ...(process.env.TEST_FAIL_GENERATOR === model ? { TOTOLOOK_TEST_OMP: 'visual-exit' } : {}) };
const [code] = await once(spawn(${JSON.stringify(fake)}, args, { env, stdio: 'inherit' }), 'exit');
process.exitCode = code ?? 1;
`, { mode: 0o755 });
  const env = { ...process.env, TOTOLOOK_OMP: wrapper, TEST_MODEL_LOG: modelLog, TOTOLOOK_HISTORY_PATH: join(dir, 'history.sqlite') };
  const cli = async (...args) => JSON.parse((await run(process.execPath, ['tune.mjs', ...args], { cwd, env })).stdout);
  const calls = async () => (await readFile(modelLog, 'utf8')).trim().split('\n').map(JSON.parse);
  const { config: manifest, generationCalls, scoreCalls } = await cli('inspect');
  assert.equal(manifest.version, 3);
  assert.equal(generationCalls, 4);
  assert.equal(scoreCalls, 8);
  assert.deepEqual(manifest.generators.map(({ id, model }) => [id, model.modelId, model.thinkingLevel]),
    [['g1', modelId, 'high'], ['g2', 'test-vision/extra', 'low']]);
  assert.deepEqual((await readdir(join(cwd, 'materials'))).sort(), [first.id, second.id].sort());
  const baseline = await cli('run');
  assert.equal(baseline.status, 'failed');
  const actualCalls = await calls();
  assert.equal(actualCalls.length, 12);
  const sessionIds = new Set();
  for (const material of baseline.materials) {
    for (const [position, generation] of material.generations.entries()) {
      assert.match(generation.output, /测试色板/);
      assert.ok(generation.generationMs >= 0);
      const { model } = manifest.generators[position];
      const call = actualCalls.find(call => call.session === generation.generationSession);
      assert.equal(call.model, model.modelId);
      assert.equal(call.level, model.thinkingLevel);
      assert.equal(call.video, join(resolvedCwd, 'materials', material.video.id, 'upload.mp4'));
      assert.equal(generation.ratings.length, 2);
      for (const rating of generation.ratings) {
        assert.equal(rating.score, 87);
        assert.equal(rating.passed, false);
        assert.equal(actualCalls.find(call => call.session === rating.sessionId).model, 'test-provider/text-only');
        sessionIds.add(rating.sessionId);
      }
      sessionIds.add(generation.generationSession);
    }
  }
  assert.equal(sessionIds.size, 12);
  for (const id of sessionIds) assert.ok((await stat(join(cwd, 'rounds', baseline.id, id, 'native_' + id + '.jsonl'))).size > 0);

  const notes = { problem: '漏掉画面细节', change: '补看背景', expected: '观察输出覆盖' };
  await writeFile(join(cwd, 'candidate.md'), manifest.baseline + '\n复查画面。');
  await writeFile(join(cwd, 'candidate.notes.json'), JSON.stringify(notes));
  const candidate = await cli('run', '--prompt', 'candidate.md');
  assert.deepEqual(candidate.notes, notes);
  const beforeVerify = (await calls()).length;
  const verified = await cli('verify', candidate.id);
  assert.deepEqual((await calls()).slice(beforeVerify).reduce((rows, call) => {
    rows[call.video ? 0 : 1]++;
    return rows;
  }, [0, 0]), [4, 8]);
  assert.ok(verified.materials.every(material => material.generations.every(generation => !sessionIds.has(generation.generationSession))));
  const baselinePath = join(cwd, 'rounds', baseline.id, 'round.json');
  const exactOutput = '  ' + baseline.materials[1].generations[1].output + '\r\n{{literal}}\n';
  baseline.materials[1].generations[1].output = exactOutput;
  await writeFile(baselinePath, JSON.stringify(baseline));
  const beforeRescore = (await calls()).length;
  await assert.rejects(cli('rescore', baseline.id, '--model', 'missing'),
    error => /生成模型标识无效/.test(JSON.parse(error.stdout).error));
  const replayArgs = ['tune.mjs', 'rescore', baseline.id, '--model', 'g2', '--material', second.id, '--scorer', '专属'];
  const repeats = JSON.parse((await run(process.execPath, replayArgs, { cwd, env: {
    ...env, TOTOLOOK_TEST_EXPECTED_SCORE_INPUT: exactOutput,
  } })).stdout);
  assert.deepEqual(repeats.ratings.map(rating => [rating.model, rating.videoId, rating.scorer, rating.score]), [['g2', second.id, '专属', 87]]);
  const rescoreCalls = (await calls()).slice(beforeRescore);
  assert.equal(rescoreCalls.length, 1);
  assert.equal(rescoreCalls[0].video, undefined);
  const summary = await cli('summary');
  assert.deepEqual(summary.promptGroups[0].generations[0].materials.map(material => material.generations.length), [2, 2]);
  assert.equal(summary.promptGroups[0].generations[0].status, 'failed');
  const compared = await cli('compare', baseline.id, candidate.id);
  assert.deepEqual(compared.comparisons.map(material => material.generations.map(generation => [generation.model,
    generation.scores.map(score => score.delta)])), [[['g1', [0, 0]], ['g2', [0, 0]]], [['g1', [0, 0]], ['g2', [0, 0]]]]);
  assert.ok(Object.hasOwn(compared.before.materials[0].generations[0], 'trace'));
  const manifestPath = join(cwd, 'experiment.json');
  const originalLevel = manifest.generators[0].model.thinkingLevel;
  manifest.generators[0].model.thinkingLevel = 'medium';
  await writeFile(manifestPath, JSON.stringify(manifest));
  await assert.rejects(cli('compare', baseline.id, candidate.id), error => /录像或固定配置已改变/.test(JSON.parse(error.stdout).error));
  manifest.generators[0].model.thinkingLevel = originalLevel;
  manifest.threshold = 86;
  await writeFile(manifestPath, JSON.stringify(manifest));
  const passed = await cli('run');
  assert.equal(passed.status, 'passed');
  await assert.rejects(run(process.execPath, ['tune.mjs', 'run'], { cwd, env: { ...env, TEST_FAIL_GENERATOR: modelId } }), error => {
    const incomplete = JSON.parse(error.stdout);
    assert.equal(incomplete.status, 'incomplete');
    for (const material of incomplete.materials) {
      assert.ok(material.generations[0].error);
      assert.ok(material.generations[1].ratings.every(rating => rating.passed));
    }
    return true;
  });
  manifest.scorers[0].model.modelId = 'test-provider/bad-score';
  await writeFile(manifestPath, JSON.stringify(manifest));
  await assert.rejects(cli('run'), error => {
    const incomplete = JSON.parse(error.stdout);
    assert.equal(incomplete.status, 'incomplete');
    assert.match(incomplete.materials[0].generations[0].ratings[0].error, /评分回复格式无效/);
    assert.equal(incomplete.materials[1].generations[1].ratings[1].passed, true);
    return true;
  });
  assert.equal((await cli('summary')).excludedRounds.length, 5);
});
