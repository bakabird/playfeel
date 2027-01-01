import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { VideoArchive } from '../dist/server/archive.js';
import { campaignRoutes } from '../dist/server/campaign-routes.js';
import { History } from '../dist/server/history.js';
import { sendError, webRequest } from '../dist/server/http.js';
import { InputError } from '../dist/server/process.js';

const report = {
  kind: 'commentary', evidence: [], reviewFrameTimesUs: { 25: 3_000_000 },
  commentary: { status: 'complete', version: 3, modelId: 'model', overview: '- 《小岛》节奏舒缓。\n- 玩家用贝壳兑换种子。',
    problems: [{ title: '图标无法区分', type: '辨识', description: '- 两种种子的图标相同。', videoFrames: [25], citations: [], evidenceIds: [] }] },
};

const post = (draft, headers = {}) => ({
  method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(draft),
});

async function fixture(t, render) {
  const root = await mkdtemp(join(tmpdir(), 'playfeel-campaign-'));
  const history = new History(join(root, 'history.sqlite'));
  const db = new DatabaseSync(history.databasePath);
  const videos = new VideoArchive(join(root, 'analysis-videos'));
  await mkdir(join(root, 'analysis-videos'));
  async function add(status = 'complete', result = report, archive = true) {
    const id = randomUUID();
    db.prepare('INSERT INTO analysis_history (id, file_name, status, started_at, duration_ms) VALUES (?, ?, ?, ?, ?)')
      .run(id, 'island.mp4', status, Date.now(), 12_000);
    history.storeResult(id, result, 'video/mp4');
    if (archive) await writeFile(videos.path(id), 'recording');
    return id;
  }
  const id = await add();
  const stop = new AbortController();
  let handle;
  function reload() { handle = campaignRoutes(history, videos, stop.signal, render); }
  reload();
  const server = createServer(async (req, res) => {
    try { await handle(webRequest(req, res, '127.0.0.1')); }
    catch (error) { sendError(req, res, error); }
  });
  t.after(async () => {
    stop.abort();
    server.closeAllConnections();
    server.close();
    db.close();
    await rm(root, { recursive: true, force: true });
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const request = (path = '', options) => fetch('http://127.0.0.1:' + server.address().port + '/api/campaign' + path, options);
  const json = async path => (await request(path)).json();
  const path = '/' + id;
  const { draft } = await json(path);
  async function wait(output, status) {
    for (let i = 0; i < 150; i++) {
      const { job } = await json(output);
      if (job.status === status) return job;
      await delay(10);
    }
    assert.fail('Expected ' + status);
  }
  return { root, history, db, videos, add, id, path, draft, stop, reload, request, json, wait };
}

test('campaign lists archived problem reports and rejects foreign, invalid and out-of-bounds exports', async t => {
  const { add, id, path, draft, request, json } = await fixture(t, async () => assert.fail());
  const absent = await add('complete', report, false);
  await add('running');
  await add('complete', { kind: 'angle', reviews: [] });
  await add('complete', { ...report, commentary: { ...report.commentary, problems: [] } });
  const { sources, exports } = await json('');
  assert.deepEqual(sources.map(item => item.id), [id]);
  assert.deepEqual(exports, []);
  assert.equal(draft.game, '小岛');
  assert.equal((await request('/' + absent)).status, 404);
  assert.equal((await request('/' + randomUUID(), post(draft))).status, 404);
  assert.equal((await request(path, post(draft, { Origin: 'https://example.com' }))).status, 403);
  assert.equal((await request(path, post(draft, { 'Content-Type': 'text/plain' }))).status, 415);
  assert.equal((await request(path, post({ ...draft, problems: [{ ...draft.problems[0], endMs: 12_001 }] }))).status, 400);
  assert.equal((await request(path, post({ ...draft, video: '/outside' }))).status, 400);
  assert.equal((await request(path, post({ ...draft, game: 'x'.repeat(70_000) }))).status, 400);
  assert.deepEqual((await json('')).exports, []);
});

test('long reports keep all issues available for selection while each export stays within its own limit', async t => {
  const supplied = [];
  const { add, request, json, wait, reload } = await fixture(t, async ({ draft, directory }) => {
    supplied.push(draft.problems);
    await writeFile(join(directory, 'video.mp4'), 'rendered');
    await writeFile(join(directory, 'subtitles.srt'), '字幕');
  });
  const problems = Array.from({ length: 12 }, (_, i) => ({
    ...report.commentary.problems[0], id: 'p' + (i + 1), title: '图标辨识 ' + (i + 1),
  }));
  const path = '/' + await add('complete', { ...report, commentary: { ...report.commentary, problems } });
  const { problemLimit } = await json('');
  assert.equal(problemLimit, 9);
  const { draft } = await json(path);
  assert.deepEqual(draft.problems.map(p => p.title), problems.map(p => p.title));
  assert.equal((await request(path, post(draft))).status, 400);
  const selection = draft.problems.slice(-problemLimit);
  const { job } = await (await request(path, post({ ...draft, problems: selection }))).json();
  await wait('/exports/' + job.id, 'complete');
  assert.deepEqual(supplied, [selection]);
  reload();
  assert.deepEqual((await json(path)).draft.problems, selection);
  assert.deepEqual((await json(path + '?original=1')).draft, draft);
});

test('campaign exports an edited copy once, serves range and subtitle downloads, and reopens the project', async t => {
  const release = Promise.withResolvers();
  const started = Promise.withResolvers();
  const { history, videos, id, path, draft, request, json, wait, reload } = await fixture(t, async input => {
    input.onProgress(40);
    input.onProgress(1);
    started.resolve(input);
    await release.promise;
    await writeFile(join(input.directory, 'video.mp4'), 'rendered');
    await writeFile(join(input.directory, 'subtitles.srt'), '字幕');
  });
  const edited = { ...draft, game: "小岛 (Let's Play)", headline: '到海边换种子' };
  const result = await request(path, post(edited));
  assert.equal(result.status, 202);
  const { job } = await result.json();
  const input = await started.promise;
  assert.deepEqual(input.draft, edited);
  assert.equal(input.video, videos.path(id));
  const output = '/exports/' + job.id;
  assert.equal((await json(output)).job.progress, 40);
  assert.equal((await request(output + '/video')).status, 409);
  assert.equal((await request(path, post(edited))).status, 409);
  release.resolve();
  assert.equal((await wait(output, 'complete')).progress, 100);
  reload();
  assert.deepEqual((await json(path)).draft, edited);
  assert.deepEqual((await json(path + '?original=1')).draft, draft);
  assert.equal((await json('')).exports[0].status, 'complete');
  assert.deepEqual((await json(output)).draft, edited);
  assert.deepEqual(history.savedReport(id), report);
  assert.equal(await readFile(videos.path(id), 'utf8'), 'recording');
  const head = await request(output + '/video', { method: 'HEAD' });
  assert.equal(head.headers.get('content-length'), '8');
  assert.match(head.headers.get('content-disposition'), /^inline/);
  const part = await request(output + '/video', { headers: { Range: 'bytes=1-3' } });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('content-range'), 'bytes 1-3/8');
  assert.equal(await part.text(), 'end');
  assert.equal((await request(output + '/video', { headers: { Range: 'bytes=99-' } })).status, 416);
  const video = await request(output + '/video?download=1');
  assert.match(video.headers.get('content-disposition'), /^attachment/);
  assert.match(video.headers.get('content-disposition'), /%28Let%27s%20Play%29\.mp4$/);
  assert.equal(await video.text(), 'rendered');
  const subtitles = await request(output + '/subtitles');
  assert.match(subtitles.headers.get('content-disposition'), /\.srt/);
  assert.equal(await subtitles.text(), '字幕');
  await rm(join(input.directory, 'video.mp4'));
  reload();
  assert.equal((await json(output)).job.status, 'failed');
});

test('failed exports preserve the draft and stale queued records cannot publish partial files', async t => {
  const { root, id, db, path, draft, request, json, wait, reload } = await fixture(t, async () => { throw new InputError('无法合成旁白。'); });
  const { job } = await (await request(path, post(draft))).json();
  const output = '/exports/' + job.id;
  assert.match((await wait(output, 'failed')).error, /旁白/);
  assert.equal((await request(output + '/subtitles')).status, 409);
  const dir = join(root, 'campaign', job.id);
  await writeFile(join(dir, 'manifest.json'), JSON.stringify({ job, draft }));
  await writeFile(join(dir, 'video.mp4'), 'partial');
  reload();
  assert.match((await json(output)).job.error, /中断/);
  assert.equal((await request(output + '/video')).status, 409);
  assert.deepEqual((await json(path)).draft, draft);
  db.prepare('INSERT INTO analysis_inputs (job_id, settings) VALUES (?, ?)').run(id, JSON.stringify({ research: { sourceSha256: '0'.repeat(64) } }));
  const retry = await (await request(path, post(draft))).json();
  assert.match((await wait('/exports/' + retry.job.id, 'failed')).error, /原录像/);
});

test('stopping the service aborts rendering and blocks further admissions', async t => {
  const { path, draft, request, wait, stop } = await fixture(t, async ({ signal }) => {
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    signal.throwIfAborted();
  });
  const { job } = await (await request(path, post(draft))).json();
  stop.abort();
  assert.match((await wait('/exports/' + job.id, 'failed')).error, /中断/);
  assert.equal((await request(path, post(draft))).status, 503);
});
