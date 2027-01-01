import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { LIBRARY_VIDEO_ENCODING, BEHAVIOR_TEST, ELEMENT_TEST, EVENT_TEST, FEEDBACK_TEST, GAMEPLAY_TEST,
  INTERFACE_TEST, SEGMENT_TEST, VIDEO_READING_TEST } from '../dist/contracts.js';

process.env.TOTOLOOK_OMP = join(import.meta.dirname, 'fixtures/recognition-omp.mjs');
const { ModelCatalog } = await import('../dist/server/models.js');
const { VideoLibrary } = await import('../dist/server/library.js');
const { Testbench } = await import('../dist/server/testbench.js');
const { testbenchFlows } = await import('../dist/server/testbench-flows.js');
const { listPublishedPlans, readPublishedPlan, runPublishedPlan, PlanExecutionError } = await import('../dist/server/published-plans.js');

const { videoFrameTimes } = await import('../scripts/experiment-video-frames.mjs');
const videoId = 'a'.repeat(64);
const other = 'b'.repeat(64);
const signal = new AbortController().signal;
const observation = { frame: 0, scene: '模拟', position: '左上', state: '出现' };
const common = { name: '图形', appearance: '轮廓', role: '未知', representativeFrame: 0 };
const replies = {
  seg: JSON.stringify({ segments: [{ startMs: 0, title: '模拟片段', summary: '仅用于编排验收' }] }),
  read: '模拟画面描述',
  alt: '模拟第二份画面描述',
  objects: JSON.stringify({ entries: [{ ...common, observations: [observation] }] }),
  ui: JSON.stringify({ entries: [{ ...common, observations: [{ ...observation, text: null, teaching: '未知' }] }] }),
  event: '{"events":[]}',
};
const ref = stageId => ({ stageId });
const pin = ({ id, shelfId }) => ({ materialId: id, shelfId });
const last = (run, id) => run.stages.find(item => item.stageId === id).attempts.at(-1);
const statuses = run => Object.fromEntries(run.stages.map(state => [state.stageId, state.status]));
const version = ({ planId, version }) => ({ planId, version });
const ids = inputs => Object.fromEntries(Object.entries(inputs).map(([key, value]) => [key, value.id]));
const hash = async file => createHash('sha256').update(await readFile(file)).digest('hex');
const now = () => Date.now();

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'totolook-plan-'));
  process.env.TOTOLOOK_PLAN_REPLIES = JSON.stringify(replies);
  const trace = join(dir, 'trace.jsonl');
  process.env.TOTOLOOK_PLAN_TRACE = trace;
  const database = join(dir, 'history.sqlite');
  let db;
  let bench;
  const open = async () => {
    db?.close();
    db = new DatabaseSync(database);
    if (!bench) {
      assert.deepEqual(listPublishedPlans(db), []);
      assert.equal(readPublishedPlan(db, randomUUID()), undefined);
    }
    const library = new VideoLibrary(db, join(dir, 'video-library'));
    bench = new Testbench(db, library, new ModelCatalog(db), dir);
    await bench.recover();
    return bench;
  };
  t.after(async () => {
    db.close();
    await rm(dir, { force: true, recursive: true });
  });
  await open();
  const path = join(dir, 'upload.mp4');
  await mkdir(join(dir, 'video-library'));
  const sample = process.env.TOTOLOOK_PLAN_SAMPLE;
  const duration = sample ? 190949 : 1000;
  if (sample) await copyFile(sample, path);
  else await promisify(execFile)('ffmpeg', ['-v', 'error', '-nostdin', '-f', 'lavfi',
    '-i', 'testsrc2=s=128x96:r=10', '-t', '1', '-c:v', 'libx264', path]);
  for (const id of [videoId, other]) {
    await copyFile(path, join(dir, 'video-library', id + '.mp4'));
    db.prepare('INSERT INTO library_videos (id, file_name, alias, byte_size, duration_ms, mime) VALUES (?, ?, ?, 10, ?, ?)')
      .run(id, '同名.mp4', '同名', duration, 'video/mp4');
  }
  const stage = (id, testId, sources = {}) => {
    const { model, values, outputShelf } = bench.state().tests.find(test => test.id === testId).config;
    return { id, testId, model, values: { ...values, initialPrompt: id }, sources, outputShelf };
  };
  const save = (stages, options) => bench.plans.save({ planId: randomUUID(), name: '隔离方案', videoId, stages, baseVersion: 0, ...options });
  const wait = async id => {
    const start = now();
    while (now() - start < 60000) {
      const run = bench.plans.run(id);
      if (run.finishedAt) return run;
      await delay(20);
    }
    assert.fail('调度超时');
  };
  const start = async snapshot => wait(bench.plans.start(randomUUID(), { ...version(snapshot), videoId }, signal).id);
  const retry = (run, stageId, mode = 'current') => wait(bench.plans.retry(run.id, {
    mode, inputIds: ids(mode === 'original' ? last(run, stageId).inputs : run.nextInputs[stageId]),
    stageId, attempt: run.stages.find(item => item.stageId === stageId).attempts.length,
  }, signal).id);
  const seg = stage('seg', SEGMENT_TEST);
  const read = stage('read', VIDEO_READING_TEST, { segments: ref('seg') });
  const objects = stage('objects', ELEMENT_TEST, { segments: ref('seg') });
  const ui = stage('ui', INTERFACE_TEST, { segments: ref('seg') });
  const event = stage('event', EVENT_TEST, { segments: ref('seg'), elements: ref('objects'), interface: ref('ui') });
  return { bench, db, dir, path, open, start, save, wait, retry, trace, seg, read, stage, objects, ui, event };
}

test('validates typed graphs, required inputs, cycles, model, prompts and shelf before a run', async t => {
  const { save, bench, seg, read, event, stage } = await fixture(t);
  await assert.rejects(save([]), /阶段/);
  await assert.rejects(save([seg, seg]), /编号/);
  await assert.rejects(save([read]), /不存在/);
  await assert.rejects(save([{ ...event, sources: {} }]), /必需/);
  await assert.rejects(save([{ ...seg, sources: { unknown: ref('seg') } }]), /未声明/);
  await assert.rejects(save([{ ...read, sources: { segments: ref('read') } }]), /自身/);
  await assert.rejects(save([stage('seg', VIDEO_READING_TEST), read]), /类型/);
  await assert.rejects(save([{ ...seg, outputShelf: 'library' }]), /货架/);
  await assert.rejects(save([{ ...seg, values: { ...seg.values, initialPrompt: '' } }]), /提示词/);
  await assert.rejects(save([{ ...seg, model: { ...seg.model, thinkingLevel: 'max' } }]), /档位|Thinking/);
  await assert.rejects(save([{ ...read, sources: { segments: { ...ref('seg'), materialId: 'x' } } }]), /只能选择/);
  const base = testbenchFlows.get(VIDEO_READING_TEST);
  const flow = { ...base, id: 'loop', inputs: [base.inputs[0], { key: 'dep', type: 'description', required: true, purpose: '依赖' }] };
  testbenchFlows.set(flow.id, flow);
  t.after(() => testbenchFlows.delete(flow.id));
  await assert.rejects(save([stage('alone', flow.id)]), /必需/);
  await assert.rejects(save([stage('one', flow.id, { dep: ref('two') }), stage('two', flow.id, { dep: ref('one') })]), /循环/);
  assert.deepEqual(bench.plans.versions(), []);
  const manual = { id: 'manual', modelId: 'fixture/manual', thinkingLevel: 'medium' };
  await assert.rejects(save([{ ...seg, model: { ...manual, thinkingLevel: 'max' } }]), /Thinking Level/);
  const saved = await save([{ ...seg, model: manual }]);
  assert.equal(saved.stages[0].model.thinkingLevel, 'medium');
});

test('two plans on one video produce different materials, real overlapping workers, serial dependencies and pinned versions', async t => {
  const { db, bench, start, save, stage, seg, read, objects, ui, event, trace, retry } = await fixture(t);
  const plans = bench.plans;
  const serial = await save([read, seg]);
  const comprehensive = await save([seg, objects, ui, event, stage('alt', VIDEO_READING_TEST, { segments: ref('seg') })]);
  const a = await start(serial);
  const b = await start(comprehensive);
  assert.deepEqual(statuses(a), { seg: 'complete', read: 'complete' });
  assert.deepEqual(statuses(b), { seg: 'complete', objects: 'complete', ui: 'complete', event: 'complete', alt: 'complete' });
  assert.equal(plans.start(a.id, { ...version(serial), videoId }, signal).id, a.id);
  assert.throws(() => plans.start(a.id, { ...version(serial), videoId: other }, signal), /编号/);
  assert.ok(last(a, 'read').startedAt >= last(a, 'seg').finishedAt);
  assert.ok(last(b, 'event').startedAt >= Math.max(last(b, 'objects').finishedAt, last(b, 'ui').finishedAt));
  const log = (await readFile(trace, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  let active = 0;
  let peak = 0;
  for (const { event } of log) {
    active += event === 'start' ? 1 : -1;
    peak = Math.max(peak, active);
  }
  assert.equal(peak, 2);
  assert.equal(active, 0);
  assert.equal(new Set(log.map(entry => entry.pid)).size, a.stages.length + b.stages.length);
  const stats = run => ({ duration: run.finishedAt - run.startedAt, stages: run.stages.map(({ stageId, attempts: [attempt] }) =>
    [stageId, attempt.startedAt - run.startedAt, attempt.finishedAt - run.startedAt, attempt.output.type, attempt.output.version]) });
  t.diagnostic(JSON.stringify({ serial: stats(a), parallel: stats(b), workers: log }));
  const source = last(a, 'seg').output;
  assert.equal(source.version, 1);
  assert.equal(last(b, 'seg').output.version, 2);
  {
    const material = await bench.description(last(b, 'event').output.id);
    assert.equal(material.dependencies.length, 3);
    assert.equal(material.workspaces[0].files.length, 3);
    assert.equal(material.workspaces[0].reads.filter(entry => entry.success).length, 4);
    assert.equal(material.events.sources.elements.materialId, last(b, 'objects').output.id);
  }
  assert.equal((await bench.description(last(a, 'read').output.id)).text, replies.read);
  assert.equal((await bench.description(last(b, 'alt').output.id)).text, replies.alt);
  assert.deepEqual(bench.runs(), []);
  const pinned = stage('read', VIDEO_READING_TEST, { segments: pin(source) });
  await assert.rejects(save([pinned], { videoId: other }), /录像/);
  await assert.rejects(save([stage('read', VIDEO_READING_TEST, { segments: { ...pin(source), shelfId: 'wrong' } })]), /货架/);
  const fixed = await save([pinned]);
  assert.throws(() => plans.start(randomUUID(), { ...version(fixed), videoId: other }, signal), /录像/);
  const c = await start(fixed);
  assert.equal(last(c, 'read').inputs.segments.id, source.id);
  assert.deepEqual(c.updates[0].affected, ['read']);
  assert.equal(c.updates[0].latest.version, 2);
  assert.throws(() => plans.publish(fixed), /固定录像/);
  const updated = await retry(b, 'seg');
  assert.deepEqual(statuses(updated), { seg: 'complete', objects: 'stale', ui: 'stale', event: 'stale', alt: 'stale' });
  assert.equal(last(updated, 'seg').output.version, 3);
  assert.equal(last(updated, 'objects').inputs.segments.version, 2);
  assert.equal(last(updated, 'event').output.id, last(b, 'event').output.id);
  assert.throws(() => plans.retry(b.id, { stageId: 'event', attempt: 1 }, signal), /上游/);
  assert.equal(plans.run(a.id).updates[0].latest.version, 3);
  const rebuilt = await retry(updated, 'objects');
  assert.equal(last(rebuilt, 'objects').inputs.segments.version, 3);
  assert.equal(rebuilt.stages.find(item => item.stageId === 'objects').attempts[0].inputs.segments.version, 2);
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
});

test('failed stage blocks its children only, retries use the same frozen model and preserve old sessions across restarts', async t => {
  const { open, bench, db, seg, read, stage, save, start, retry } = await fixture(t);
  const plan = await save([seg, read, stage('alt', VIDEO_READING_TEST)]);
  assert.throws(() => bench.plans.publish(plan), /验证/);
  process.env.TOTOLOOK_PLAN_REPLIES = JSON.stringify({ ...replies, seg: 'not json' });
  const first = await start(plan);
  assert.deepEqual(statuses(first), { seg: 'failed', read: 'blocked', alt: 'complete' });
  assert.match(last(first, 'seg').error, /分段/);
  assert.throws(() => bench.plans.publish(plan), /验证/);
  assert.throws(() => bench.retry(last(first, 'seg').runId, last(first, 'seg').id, randomUUID(), signal), /分析方案/);
  db.prepare("UPDATE model_settings SET default_model_id = 'new/replacement'").run();
  const restarted = await open();
  assert.deepEqual(restarted.plans.run(first.id), first);
  process.env.TOTOLOOK_PLAN_REPLIES = JSON.stringify(replies);
  const second = await retry(first, 'seg');
  assert.equal(second.status, 'complete');
  assert.equal(second.stages[0].attempts.length, 2);
  assert.equal(second.stages[0].attempts[0].id, last(first, 'seg').id);
  assert.equal(last(second, 'seg').output.version, 1);
  assert.equal(last(second, 'alt').id, last(first, 'alt').id);
  assert.equal(last(second, 'read').inputs.segments.id, last(second, 'seg').output.id);
  assert.equal(last(second, 'seg').output.model.modelId, seg.model.modelId);
  assert.throws(() => restarted.plans.retry(second.id, { stageId: 'seg', attempt: 1 }, signal), /已更改/);
  const failedChild = await restarted.run(last(first, 'seg').runId);
  assert.equal(failedChild.items[0].workspaces.length, 1);
  assert.match(failedChild.items[0].workspaces[0].repair.reason, /视频分段格式无效/);
  assert.equal(failedChild.items[0].status, 'failed');
  assert.deepEqual((await open()).plans.run(first.id), second);
});

test('reads only published snapshots and executes queued versions on staged video without library, model aliases or Testbench', async t => {
  const { open, bench, db, dir, path, save, start, seg, read, stage } = await fixture(t);
  const { plans } = bench;
  const first = await save([seg, read]);
  assert.equal(readPublishedPlan(db, first.planId), undefined);
  const run = await start(first);
  assert.equal(run.status, 'complete');
  assert.deepEqual(listPublishedPlans(db), []);
  plans.publish(first);
  const snapshot = readPublishedPlan(db, first.planId);
  assert.equal(snapshot.version, 1);
  const next = { planId: first.planId, baseVersion: 1, name: '另一个版本' };
  const second = await save([stage('alt', VIDEO_READING_TEST)], next);
  await assert.rejects(save([seg], next), /新版本/);
  assert.equal(second.version, 2);
  assert.equal(listPublishedPlans(db)[0].version, 1);
  assert.throws(() => plans.publish(second), /验证/);
  await start(second);
  plans.publish(second);
  assert.equal(listPublishedPlans(db).length, 1);
  assert.equal(readPublishedPlan(db, first.planId).version, 2);
  assert.equal(plans.versions().filter(item => item.published).length, 1);
  db.exec("DELETE FROM library_videos; UPDATE model_settings SET default_model_id = 'another/model'");
  const before = db.prepare('SELECT count(*) AS n FROM testbench_materials').get().n;
  const directory = join(dir, 'formal');
  const progress = [];
  const video = { ...run.video, id: 'c'.repeat(64) };
  const execute = () => runPublishedPlan({ snapshot, video, path, directory, signal, onProgress: state => progress.push(state) });
  const execution = execute();
  snapshot.stages[0].model.modelId = 'mutated/model';
  const result = await execution;
  assert.equal(result.sourceSha256, await hash(path));
  assert.equal(result.materials.read.origin, 'model');
  assert.equal(result.materials.read.independentlyVerified, false);
  assert.deepEqual(result.materials.read.evidence, []);
  assert.equal(result.materials.read.sourceSha256, result.sourceSha256);
  assert.equal(result.stages[1].attempts[0].sourceSha256, result.sourceSha256);
  assert.match(result.materials.read.workspace.index, /未经独立确认/);
  assert.equal(result.snapshot.version, 1);
  assert.equal(result.materials.seg.model.modelId, seg.model.modelId);
  assert.equal(result.materials.read.video.id, video.id);
  assert.equal(result.materials.read.dependencies.segments.id, result.materials.seg.id);
  assert.equal(result.materials.read.workspace.reads.filter(entry => entry.success).length, 2);
  assert.deepEqual(progress.map(state => state.status), ['running', 'complete', 'running', 'complete']);
  assert.equal(progress[0].attempts[0].output, undefined);
  assert.equal(result.materials.read.text, replies.read);
  assert.ok(!(await readdir(join(directory, result.materials.read.id, 'workspace'))).includes('upload.mp4'));
  assert.ok((await readFile(path)).length);
  assert.equal(db.prepare('SELECT count(*) AS n FROM testbench_materials').get().n, before);
  snapshot.stages[0].model.modelId = seg.model.modelId;
  process.env.TOTOLOOK_PLAN_REPLIES = JSON.stringify({ ...replies, seg: 'bad' });
  await assert.rejects(execute(), error => error instanceof PlanExecutionError && error.result.stages[1].status === 'blocked');
  const controller = new AbortController();
  const cancelled = runPublishedPlan({ snapshot, video, path, directory, signal: controller.signal });
  await delay(60);
  controller.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
  assert.ok(!(await readdir(directory)).some(name => name.endsWith('.tmp')));
  plans.publish(first);
  const reader = new DatabaseSync(join(dir, 'history.sqlite'), { readOnly: true });
  assert.equal(readPublishedPlan(reader, first.planId).version, 1);
  reader.close();
  const restarted = await open();
  assert.equal(restarted.plans.snapshot(first.planId, 1).stages[0].model.modelId, seg.model.modelId);
  assert.equal(restarted.plans.run(run.id).status, 'complete');
});

test('restart recovers in-flight stages and keeps existing independent runs and successful stages intact', async t => {
  const { db, open, bench, save, start, retry, seg, read } = await fixture(t);
  const independent = await bench.start(randomUUID(), {
    testId: SEGMENT_TEST, videoIds: [videoId], config: { ...bench.state().tests.find(test => test.id === SEGMENT_TEST).config,
      values: seg.values },
  }, signal);
  while ((await bench.run(independent.id)).pending) await delay(20);
  const original = await bench.run(independent.id);
  const run = await start(await save([seg, read]));
  const attempt = last(run, 'read');
  const running = { ...attempt, id: randomUUID(), runId: randomUUID(), startedAt: Date.now() };
  delete running.output;
  delete running.finishedAt;
  run.stages[1].attempts.push(running);
  run.stages[1].status = 'running';
  db.prepare("UPDATE analysis_plan_runs SET stages = ?, status = 'running', finished_at = NULL WHERE id = ?")
    .run(JSON.stringify(run.stages), run.id);
  const restarted = await open();
  const interrupted = restarted.plans.run(run.id);
  assert.deepEqual(statuses(interrupted), { seg: 'complete', read: 'failed' });
  assert.match(last(interrupted, 'read').error, /重启/);
  assert.equal(interrupted.stages[1].attempts[0].output.id, attempt.id);
  const complete = await retry(interrupted, 'read');
  assert.equal(complete.status, 'complete');
  assert.equal(last(complete, 'seg').id, last(run, 'seg').id);
  assert.deepEqual(await restarted.run(independent.id), original);
  assert.equal(restarted.runs().length, 1);
});

test('dev HTTP persists a killed server run, rejects cross-origin writes, resumes blocked children and publishes the verified version', async t => {
  const { seg, read, dir, db } = await fixture(t);
  let server;
  let origin;
  const launch = async wait => {
    const child = spawn(process.execPath, ['dist/server/index.js', '--dev'], {
      env: { ...process.env, TOTOLOOK_PORT: '0', TOTOLOOK_HISTORY_PATH: join(dir, 'history.sqlite'), TOTOLOOK_PLAN_DELAY: String(wait) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const closed = once(child, 'close');
    server = async signal => {
      child.kill(signal);
      await closed;
    };
    const [line] = await Promise.race([once(createInterface({ input: child.stdout }), 'line'), closed]);
    origin = String(line).match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
    assert.ok(origin, '独立服务启动失败');
  };
  t.after(async () => { if (server) await server('SIGTERM'); });
  const request = async (path, method = 'GET', body, expected = 200, from = origin) => {
    const response = await fetch(origin + '/api/testbench' + path, {
      method, headers: { 'content-type': 'application/json', origin: from }, body: JSON.stringify(body),
    });
    const result = await response.json();
    assert.equal(response.status, expected, JSON.stringify(result.error));
    return result;
  };
  const runId = randomUUID();
  const path = '/plan-runs/' + runId;
  const until = async predicate => {
    for (let index = 0; index < 600; index++) {
      const run = await request(path);
      if (predicate(run)) return run;
      await delay(30);
    }
    assert.fail('方案运行状态未更新');
  };
  await launch(1000);
  const draft = { planId: randomUUID(), baseVersion: 0, name: '接口验收', stages: [seg, read] };
  await request('/plans', 'POST', draft, 403, 'https://example.invalid');
  const saved = await request('/plans', 'POST', draft, 201);
  const prefix = '/plans/' + saved.planId + '/1';
  assert.deepEqual(await request(prefix), saved);
  await request('/plans/publish', 'POST', version(saved), 400);
  const body = { ...version(saved), videoId };
  await request(path, 'PUT', body, 202);
  await request(path, 'PUT', body, 202);
  assert.equal((await request(prefix + '/runs')).length, 1);
  await until(run => run.stages[0].status === 'running');
  await server('SIGKILL');
  const offline = Date.now();
  await delay(250);
  await launch(10);
  const interrupted = await request(path);
  assert.deepEqual(statuses(interrupted), { seg: 'failed', read: 'blocked' });
  const recovered = last(interrupted, 'seg');
  assert.match(recovered.error, /重启/);
  assert.ok(recovered.recoveredAt >= offline + 240);
  assert.equal(recovered.finishedAt, recovered.startedAt);
  await request(path + '/retry', 'POST', { stageId: 'seg', attempt: 1 }, 202);
  const run = await until(run => run.finishedAt);
  assert.equal(run.status, 'complete');
  assert.equal(run.stages[0].attempts.length, 2);
  assert.equal(last(run, 'read').inputs.segments.id, last(run, 'seg').output.id);
  await request('/plans/publish', 'POST', version(saved));
  assert.equal((await request('/plans'))[0].published, true);
  assert.equal(readPublishedPlan(db, saved.planId).version, 1);
  await server('SIGTERM');
  server = undefined;
});

test('stale pages cannot switch inputs and failed retries can preserve the original versions', async t => {
  const { bench, save, start, retry, seg, read, trace } = await fixture(t);
  const snapshot = await save([seg, read]);
  process.env.TOTOLOOK_PLAN_REPLIES = JSON.stringify({ ...replies, read: '' });
  const failed = await start(snapshot);
  assert.equal(failed.status, 'failed');
  process.env.TOTOLOOK_PLAN_REPLIES = JSON.stringify(replies);
  const changed = await retry(failed, 'seg');
  const first = last(failed, 'seg').output;
  const second = last(changed, 'seg').output;
  assert.deepEqual(changed.updates.map(update => [update.input.id, update.latest.id, update.affected]),
    [[first.id, second.id, ['read']]]);
  const log = await readFile(trace, 'utf8');
  const stale = { stageId: 'read', attempt: 1, mode: 'current', inputIds: ids(failed.nextInputs.read) };
  for (const inputIds of [stale.inputIds, undefined, {}, { segments: second.id, bad: second.id }]) {
    assert.throws(() => bench.plans.retry(changed.id, { ...stale, inputIds }, signal), /刷新并确认/);
  }
  assert.equal(await readFile(trace, 'utf8'), log);
  assert.deepEqual(bench.plans.run(changed.id), changed);
  const original = await retry(changed, 'read', 'original');
  assert.equal(last(original, 'read').inputs.segments.id, first.id);
  assert.deepEqual(statuses(original), { seg: 'complete', read: 'stale' });
  assert.throws(() => bench.plans.publish(snapshot), /验证/);
  const fresh = await retry(original, 'read');
  assert.equal(last(fresh, 'read').inputs.segments.id, second.id);
  assert.equal(fresh.status, 'complete');
  assert.deepEqual(fresh.updates, []);
  assert.deepEqual(fresh.lineage.map(entry => entry.material.id), [first.id, second.id]);
  const newer = await retry(fresh, 'seg');
  assert.throws(() => bench.plans.retry(newer.id, {
    ...stale, attempt: 3, inputIds: ids(fresh.nextInputs.read),
  }, signal), /刷新并确认/);
  assert.deepEqual(bench.plans.run(newer.id), newer);
});

test('cross-plan ancestry reaches the original material and identifies unknown legacy inputs', async t => {
  const { bench, db, save, start, retry, stage, seg, objects, event } = await fixture(t);
  const a = await start(await save([seg, objects], { name: '来源方案' }));
  const source = last(a, 'seg').output;
  const pinned = last(a, 'objects').output;
  const consumer = stage('event', event.testId, { segments: ref('seg'), elements: pin(pinned) });
  const b = await start(await save([consumer, { ...seg, model: { id: 'manual', modelId: 'fixture/alt' } }]));
  assert.equal(b.status, 'complete', JSON.stringify(b.stages.map(item => item.reason)));
  assert.deepEqual(b.updates, []);
  const updated = await retry(a, 'seg');
  const detail = bench.plans.run(b.id);
  assert.equal(detail.status, 'complete');
  assert.equal(last(detail, consumer.id).output.id, last(b, consumer.id).output.id);
  assert.equal(last(detail, consumer.id).inputs.elements.id, pinned.id);
  assert.equal(detail.lineage.length, 3);
  const parent = detail.lineage.find(item => item.material.id === pinned.id);
  assert.deepEqual(parent.inputs, { segments: source.id });
  assert.deepEqual(parent.plan, { planId: a.planId, name: '来源方案', version: 1, runId: a.id });
  assert.equal(parent.sourceSha256, a.sourceSha256);
  assert.deepEqual(detail.updates, [{ input: source, latest: last(updated, 'seg').output,
    through: [pinned.id], affected: [consumer.id] }]);
  db.prepare('UPDATE testbench_materials SET prompts = NULL WHERE id = ?').run(source.id);
  db.prepare('DELETE FROM testbench_material_recordings WHERE material_id = ?').run(source.id);
  assert.equal(bench.plans.run(b.id).lineage.find(item => item.material.id === source.id).sourceSha256, a.sourceSha256);
  db.prepare("UPDATE testbench_run_items SET video = json_remove(video, '$.sourceSha256') WHERE id = ?").run(source.id);
  const old = bench.plans.run(b.id).lineage.find(item => item.material.id === source.id);
  assert.equal(old.inputs, null);
  assert.equal(old.sourceSha256, undefined);
});

test('a recording is pinned once across a library replacement and incompatible retries cannot verify or publish', async t => {
  const { bench, db, dir, path, seg, objects, ui, save, wait, retry, trace, stage } = await fixture(t);
  const library = new VideoLibrary(db, join(dir, 'video-library'));
  const source = await hash(path);
  await library.save(source, source, path, dir, 'original.mp4', signal);
  const encoded = join(dir, 'encoded.mp4');
  await promisify(execFile)('ffmpeg', ['-v', 'error', '-nostdin', '-i', path, '-vf', 'fps=5', '-c:v', 'libx264', encoded]);
  const replacement = await hash(encoded);
  assert.notEqual(source, replacement);
  const original = testbenchFlows.get(SEGMENT_TEST);
  testbenchFlows.set(SEGMENT_TEST, { ...original, async run(input) {
    const output = await original.run(input);
    await library.save(source, replacement, encoded, dir, 'new.mp4', signal, LIBRARY_VIDEO_ENCODING);
    return output;
  } });
  t.after(() => {
    testbenchFlows.set(SEGMENT_TEST, original);
    delete process.env.TOTOLOOK_TEST_TIMES;
  });
  const snapshot = await save([seg, objects, ui], { videoId: source });
  const frame = { ...common, representativeFrame: 2, observations: [{ ...observation, frame: 2 }] };
  process.env.TOTOLOOK_PLAN_REPLIES = JSON.stringify({ ...replies, objects: JSON.stringify({ entries: [frame] }), ui: 'bad' });
  process.env.TOTOLOOK_TEST_TIMES = '["0s","0.2s","0.4s","0.6s"]';
  const run = plan => wait(bench.plans.start(randomUUID(), { ...version(plan), videoId: source }, signal).id);
  const first = await run(snapshot);
  assert.deepEqual(statuses(first), { seg: 'complete', objects: 'complete', ui: 'failed' });
  assert.equal(first.sourceSha256, source);
  assert.ok(first.stages.every(item => item.attempts[0].sourceSha256 === source));
  assert.equal(first.video.sourceSha256, source);
  const segments = await bench.description(last(first, 'seg').id);
  assert.equal(segments.videoAvailable, false);
  assert.equal(segments.sourceMismatch, true);
  const old = await bench.description(last(first, 'objects').id);
  assert.equal(old.recognition.entries[0].observations[0].timeUs, 200000);
  assert.equal(old.sourceMismatch, true);
  assert.equal(old.recognition.sourceSha256, source);
  const log = await readFile(trace, 'utf8');
  process.env.TOTOLOOK_PLAN_REPLIES = JSON.stringify(replies);
  const changed = await retry(first, 'ui', 'original');
  assert.equal(changed.sourceSha256, source);
  assert.equal(changed.status, 'failed');
  assert.match(changed.stages[2].reason, /录像内容已变更/);
  assert.deepEqual(changed.stages[2].attempts, first.stages[2].attempts);
  assert.equal(bench.plans.versions()[0].verified, false);
  assert.throws(() => bench.plans.publish(snapshot), /验证/);
  const pinned = stage('read', VIDEO_READING_TEST, { segments: pin(last(first, 'seg').output) });
  const incompatible = await run(await save([pinned], { videoId: source }));
  assert.equal(incompatible.status, 'failed');
  assert.match(incompatible.stages[0].reason, /录像内容不匹配/);
  assert.equal(incompatible.stages[0].attempts.length, 0);
  assert.equal(incompatible.lineage[0].sourceSha256, source);
  assert.equal(await readFile(trace, 'utf8'), log);
  db.prepare('UPDATE analysis_plan_runs SET source_sha256 = NULL WHERE id = ?').run(first.id);
  assert.throws(() => bench.plans.retry(first.id, { stageId: 'ui', attempt: 1 }, signal), /没有可核验/);
});

test('the published runner isolates the staged file and separates evidence frames from model descriptions', async t => {
  const { bench, db, dir, path, save, start, seg, objects } = await fixture(t);
  const plan = await save([seg, objects]);
  const run = await start(plan);
  bench.plans.publish(plan);
  const snapshot = readPublishedPlan(db, plan.planId);
  const directory = join(dir, 'archived');
  const source = await hash(path);
  const flow = testbenchFlows.get(SEGMENT_TEST);
  testbenchFlows.set(SEGMENT_TEST, { ...flow, async run(input) {
    const output = await flow.run(input);
    await rm(path);
    return output;
  } });
  t.after(() => testbenchFlows.set(SEGMENT_TEST, flow));
  const result = await runPublishedPlan({ snapshot, video: run.video, directory, path, signal });
  const item = result.materials.objects;
  assert.equal(item.sourceSha256, source);
  assert.equal(item.independentlyVerified, false);
  const digest = await hash(join(directory, item.id, 'workspace', 'evidence', '0.jpg'));
  assert.deepEqual(item.evidence, [{ frame: 0, timeUs: 0, sha256: digest }]);
  assert.equal(JSON.parse(item.text).entries[0].observations[0].state, observation.state);
  assert.equal((await readdir(directory)).some(name => name.endsWith('.tmp')), false);
});

function researchReplies() {
  const sample = frame => ({ frame, state: '位置变化 ' + frame });
  const events = [2, 5].map(frame => ({
    title: '形状改变', elementIds: ['E01'], interfaceIds: ['UI01'], hypotheses: [], questions: [],
    before: sample(frame - 1), during: sample(frame), after: sample(frame + 1),
  }));
  const occurrences = events.map((event, index) => ({
    eventId: 'EV00' + (index + 1), observations: [event.before, event.during, event.after],
  }));
  const rule = (category, claim) => ({
    category, scope: '当前界面', claim, status: 'unknown', basis: 'inference', reason: '缺少其他场景',
    check: '核对录像和输入', observations: [],
  });
  const controls = { ...rule('controls', '提示切换'), status: 'confirmed', basis: 'text',
    observations: [{ kind: 'support', frame: 0, state: '显示切换', interfaceIds: ['UI01'], eventIds: [], elementIds: [] }] };
  const answer = entries => JSON.stringify({ entries, questions: [] });
  return {
    ...replies,
    ui: JSON.stringify({ entries: [{ ...common, observations: [{ ...observation, text: '切换', teaching: '未知' }] }] }),
    event: JSON.stringify({ events }),
    gameplay: JSON.stringify({ entries: [controls, rule('interactions', '交互未知'), rule('goals', '目标未知'), rule('loop', '循环未知')] }),
    behavior: answer([{ kind: 'repeat', occurrences, hypotheses: ['可能在尝试切换'], questions: [] }]),
    feedback: answer(occurrences.map((item, i) => ({ ...item, changes: { state: i ? [4, 5] : [1, 2] }, questions: [] }))),
  };
}

test('all eight research stages preserve evidence, IDs and versioned event sources in the bench and published runner', async t => {
  const { bench, open, save, start, retry, seg, read, objects, ui, event, stage, path, dir } = await fixture(t);
  const shared = { ...event.sources, events: ref('event') };
  const gameplay = stage('gameplay', GAMEPLAY_TEST, { ...shared, description: ref('read') });
  const behavior = stage('behavior', BEHAVIOR_TEST, shared);
  const feedback = stage('feedback', FEEDBACK_TEST, shared);
  const base = [seg, read, objects, ui, event];
  for (const consumer of [gameplay, behavior, feedback]) {
    const wrong = { ...consumer, sources: { ...consumer.sources, elements: ref('another') } };
    await assert.rejects(save([...base, { ...objects, id: 'another' }, wrong]), /关键事件引用/);
  }
  const withoutInterface = { ...shared };
  delete withoutInterface.interface;
  await assert.rejects(save([...base, { ...feedback, sources: withoutInterface }]), /关键事件引用/);
  const plan = await save([...base, gameplay, behavior, feedback]);
  const answers = researchReplies();
  const times = (await videoFrameTimes(path, signal)).slice(0, 7).map(timeUs => (Math.ceil(timeUs / 1000) / 1000) + 's');
  process.env.TOTOLOOK_TEST_TIMES = JSON.stringify(times);
  t.after(() => { delete process.env.TOTOLOOK_TEST_TIMES; });
  process.env.TOTOLOOK_PLAN_REPLIES = JSON.stringify({ ...answers, gameplay: 'bad' });
  const failed = await start(plan);
  assert.deepEqual(failed.stages.filter(item => item.status !== 'complete').map(item => item.stageId), ['gameplay'],
    JSON.stringify(failed.stages.map(item => [item.stageId, item.reason])));
  const digest = await hash(path);
  assert.equal(last(failed, 'gameplay').sourceSha256, digest);
  assert.throws(() => bench.plans.publish(plan), /验证/);
  const restarted = await open();
  process.env.TOTOLOOK_PLAN_REPLIES = JSON.stringify(answers);
  const run = await retry(failed, 'gameplay', 'original');
  assert.equal(run.status, 'complete', last(run, 'gameplay').error);
  assert.equal(run.video.sourceSha256, digest);
  const output = id => last(run, id).output;
  const fixed = Object.fromEntries(Object.entries(shared).map(([key, input]) => [key, pin(output(input.stageId))]));
  const newer = await start(await save([seg]));
  await assert.rejects(save([{ ...feedback, sources: { ...fixed, segments: pin(last(newer, 'seg').output) } }]), /关键事件引用/);
  const reuse = await save([{ ...feedback, sources: fixed }]);
  const reused = await start(reuse);
  assert.equal(reused.status, 'complete', last(reused, 'feedback').error);
  assert.equal(last(reused, 'feedback').inputs.events.id, output('event').id);
  assert.throws(() => restarted.plans.publish(reuse), /固定录像/);
  for (const id of ['gameplay', 'behavior', 'feedback']) {
    const prior = last(failed, id);
    const attempt = last(run, id);
    if (id !== 'gameplay') assert.equal(attempt.id, prior.id);
    assert.ok(prior.startedAt >= last(run, 'event').finishedAt);
    const detail = await restarted.description(attempt.id);
    assert.equal(detail.playbackSha256, digest);
    assert.equal(detail[id].sourceSha256, digest);
    assert.deepEqual(detail[id].sources.events, { materialId: output('event').id, version: output('event').version });
    assert.equal(detail[id].sources.elements.materialId, output('objects').id);
    assert.equal(detail[id].sources.interface.materialId, output('ui').id);
    assert.equal(detail[id].sources.segments.materialId, output('seg').id);
    assert.equal(detail.workspaces[0].reads.filter(read => read.success).length, id === 'gameplay' ? 6 : 5);
    const frame = id === 'gameplay' ? 0 : 2;
    assert.ok((await restarted.image(attempt.id, videoId, frame)).length);
    if (id === 'gameplay') {
      assert.equal(detail.gameplay.entries[0].id, 'R001');
      assert.equal(detail.gameplay.sources.description.materialId, output('read').id);
    } else {
      assert.equal(detail[id].modelAssessment, 'unverified');
      assert.equal(detail.eventDescriptions.materialId, output('event').id);
      assert.equal(detail.eventDescriptions.entries[0].id, 'EV001');
    }
  }
  const published = restarted.plans.publish(plan);
  const database = new DatabaseSync(join(dir, 'history.sqlite'), { readOnly: true });
  const snapshot = readPublishedPlan(database, published.planId);
  database.close();
  const directory = join(dir, 'published');
  const execute = video => runPublishedPlan({ snapshot, video, directory, path, signal });
  await assert.rejects(execute({ ...run.video, sourceSha256: other }), /暂存录像/);
  assert.deepEqual(await readdir(directory), []);
  const result = await execute({ ...run.video, id: other, sourceSha256: undefined });
  const materials = result.materials;
  assert.equal(Object.keys(materials).length, 8);
  assert.equal(result.video.sourceSha256, digest);
  assert.notEqual(materials.event.id, output('event').id);
  const firstEvent = JSON.parse(materials.event.text).entries[0];
  assert.equal(firstEvent.elements[0].id, 'E01');
  assert.equal(firstEvent.titleStatus, 'unverified_model_text');
  assert.equal(firstEvent.verification.outcome, 'unknown');
  assert.equal(firstEvent.observations[0].stateStatus, 'unverified_model_text');
  for (const id of ['gameplay', 'behavior', 'feedback']) {
    const item = materials[id];
    const data = JSON.parse(item.text);
    assert.equal(data.videoId, other);
    assert.equal(data.sourceSha256, digest);
    assert.equal(data.sources.events.materialId, materials.event.id);
    assert.equal(item.dependencies.events.id, materials.event.id);
    assert.equal(item.workspace.files.find(file => file.key === 'events').materialId, materials.event.id);
    const eventFile = join(directory, item.id, 'workspace', item.workspace.files.find(file => file.key === 'events').path);
    assert.deepEqual(JSON.parse(await readFile(eventFile, 'utf8')).entries[0], firstEvent);
    assert.ok(item.evidence.length);
    for (const proof of item.evidence) {
      assert.equal(proof.sha256, await hash(join(directory, item.id, 'workspace', 'evidence', proof.frame + '.jpg')));
    }
  }
  t.diagnostic(JSON.stringify({ digest, stages: run.stages.map(({ stageId, attempts }) => [stageId, attempts.length,
    attempts.at(-1).output.version, attempts.at(-1).finishedAt - attempts.at(-1).startedAt]),
    published: result.finishedAt - result.startedAt, evidence: Object.values(materials).map(item => [item.type, item.evidence.length]) }));
  const regenerated = await retry(run, 'event');
  for (const id of ['gameplay', 'behavior', 'feedback']) {
    assert.equal(statuses(regenerated)[id], 'stale');
    assert.equal(last(regenerated, id).inputs.events.id, output('event').id);
  }
  const update = restarted.plans.run(reused.id).updates.find(item => item.input.id === output('event').id);
  assert.equal(update.latest.id, last(regenerated, 'event').id);
  assert.deepEqual(update.affected, ['feedback']);
});
