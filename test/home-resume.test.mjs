import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { isolated, replay, submission, until } from './fixtures/home-plan.mjs';
import { useLegacyResearchQueue } from './fixtures/legacy-queue.mjs';
import { commentaryDeadlineError } from '../dist/server/omp.js';

const post = { method: 'POST' };
const record = id => '/api/history/' + id;

test('new commentary remains active beyond the old hard budget and keeps idle protection', async t => {
  const { server, video, plan, db } = await isolated(t, 'unlimited');
  const { id } = await server.json('/api/jobs', submission(video, plan));
  const { job } = await replay(server, id);
  assert.equal(job.phase, 'complete', job.error);
  const settings = JSON.parse(db.prepare('SELECT settings FROM analysis_inputs WHERE job_id = ?').get(id).settings);
  assert.equal(settings.research.commentary.hardMs, null);
  const author = db.prepare("SELECT system_prompt, started_at, finished_at FROM omp_sessions WHERE job_id = ? AND stage = 'synthesizing'").get(id);
  assert.doesNotMatch(author.system_prompt, /上次评论超时|共用 \d+ 秒/);
  assert.ok(author.finished_at - author.started_at > 50);
});

test('only a timed-out author retry with all research reused receives the reduced review budget', async t => {
  const { server, video, plan, db, start } = await isolated(t, 'tamper');
  useLegacyResearchQueue(db);
  const { id } = await server.json('/api/jobs', submission(video, plan));
  const { job } = await replay(server, id);
  assert.equal(job.phase, 'failed');
  assert.ok(job.plan.stages.every(stage => stage.status === 'complete'));
  const author = db.prepare("SELECT system_prompt FROM omp_sessions WHERE job_id = ? AND stage = 'synthesizing'");
  assert.doesNotMatch(author.get(id).system_prompt, /上次评论超时/);
  await server.stop();
  const timedOut = db.prepare("UPDATE omp_sessions SET error = ? WHERE job_id = ? AND stage = 'synthesizing'");
  timedOut.run(commentaryDeadlineError, id);
  const next = await start('tamper');
  const resumed = await next.json(record(id) + '/resume', post);
  const result = await replay(next, resumed.id);
  assert.equal(result.job.phase, 'failed');
  assert.ok(result.job.plan.stages.every(stage => stage.reusedFrom === id));
  assert.match(author.get(resumed.id).system_prompt, /上次评论超时。本次首稿最多 3 条/);
  assert.match(author.get(resumed.id).system_prompt, /优先围绕一处单帧能直接核实/);
  assert.deepEqual(await next.json(record(resumed.id) + '/snapshot'), await next.json(record(id) + '/snapshot'));
  await next.stop();
  timedOut.run(commentaryDeadlineError, resumed.id);
  const last = await start('normal');
  const retry = await last.json(record(resumed.id) + '/resume', post);
  const { job: finished } = await replay(last, retry.id);
  assert.equal(finished.phase, 'complete', finished.error);
  assert.ok(finished.plan.stages.every(stage => stage.reusedFrom === id));
  assert.match(author.get(retry.id).system_prompt, /评论连续超时。本次只送审最有把握的 1 条/);
  assert.deepEqual(await last.json(record(retry.id) + '/snapshot'), await last.json(record(id) + '/snapshot'));
});

test('resuming a failed plan reuses the original versions, requeues exactly once and survives restart', async t => {
  const { server, plan, video, db, dir, start } = await isolated(t, 'fail');
  const { id } = await server.json('/api/jobs', submission(video, plan));
  const { job } = await replay(server, id);
  assert.equal(job.phase, 'failed', job.error);
  assert.deepEqual(job.plan.stages.map(stage => stage.status), ['complete', 'complete', 'complete', 'failed', 'blocked']);
  const path = record(id);
  const snapshot = await server.json(path + '/snapshot');
  assert.equal((await server.json(path)).canResume, true);
  assert.equal((await server.request(path + '/resume', { ...post, headers: { origin: 'http://invalid.example' } })).status, 403);
  assert.equal((await server.request(record(randomUUID()) + '/resume', post)).status, 404);
  await server.stop();
  const waiting = await start('wait');
  const blocker = await waiting.json('/api/jobs', submission(video, plan));
  await until(() => waiting.json('/api/jobs/' + blocker.id), value => value.plan.stages[0].status === 'running');
  assert.equal((await waiting.request(record(blocker.id) + '/resume', post)).status, 409);
  db.exec(`UPDATE model_settings SET default_model_id = 'mock/changed', default_thinking_level = 'medium';
    UPDATE prompt_templates SET revision = 2, overrides = '{"commentary":"changed"}';
    DELETE FROM analysis_plan_publications`);
  await waiting.json('/api/library/' + video, { method: 'DELETE' });
  const ids = await Promise.all([1, 2, 3].map(async () => {
    const response = await waiting.request(path + '/resume', post);
    assert.equal(response.status, 202);
    return (await response.json()).id;
  }));
  const [next] = ids;
  assert.notEqual(next, id);
  assert.deepEqual(ids, [next, next, next]);
  assert.deepEqual((await waiting.json('/api/jobs/queue')).waiting.map(row => row.id), [next]);
  const queued = await waiting.json(record(next));
  assert.equal(queued.resumedFrom, id);
  assert.equal(queued.status, 'queued');
  assert.deepEqual(queued.planProgress.stages.map(stage => stage.status), ['complete', 'complete', 'complete', 'waiting', 'waiting']);
  assert.deepEqual(await waiting.json(record(next) + '/snapshot'), snapshot);
  await waiting.stop('SIGKILL');
  const rejected = await start('reject');
  const resumed = (await replay(rejected, next)).job;
  assert.equal(resumed.phase, 'failed');
  assert.ok(resumed.plan.stages.every(stage => stage.status === 'complete'));
  assert.equal(resumed.materials.events.dependencies.elements.id, job.materials.elements.id);
  for (const [stage, original] of Object.entries(job.materials)) {
    assert.deepEqual(resumed.materials[stage], original);
    assert.equal(resumed.plan.stages.find(row => row.id === stage).reusedFrom, id);
  }
  assert.deepEqual(await rejected.json(path + '/resume', post), { id: next });
  const original = await rejected.json(path);
  assert.equal(original.resumedBy, next);
  assert.equal(original.status, 'failed');
  assert.deepEqual(original.planProgress, job.plan);
  await rejected.stop();
  const app = await start('normal');
  const last = (await app.json(record(next) + '/resume', post)).id;
  const result = (await replay(app, last)).job;
  assert.equal(result.phase, 'complete', result.error);
  assert.equal(result.report.commentary.modelId, 'mock/default');
  assert.deepEqual(result.materials, resumed.materials);
  assert.deepEqual(result.plan.stages.map(stage => stage.reusedFrom), [id, id, id, next, next]);
  assert.equal((await app.json(record(last))).resumedFrom, next);
  assert.equal((await app.request(record(last) + '/resume', post)).status, 409);
  assert.equal((await app.request(record(last) + '/materials/' + job.materials.elements.id + '/0.jpg')).status, 200);
  for (const stage of result.plan.stages) {
    const endpoint = '/research/' + stage.materialId + '/final';
    const output = await app.json(record(last) + endpoint);
    assert.equal(output.text, result.materials[stage.id].text);
    assert.deepEqual(output, await app.json(record(stage.reusedFrom) + endpoint));
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM analysis_materials').get().count, 5);
  const sessions = jobId => readdir(join(dir, 'omp-sessions', jobId, 'research'));
  assert.deepEqual((await sessions(next)).sort(), [result.materials.events.id, result.materials.gameplay.id].sort());
  assert.deepEqual(await sessions(last), []);
});

test('an interrupted research session can resume from its own recording, preserving the original archive', async t => {
  const { server, plan, video, start, dir, db } = await isolated(t, 'slow');
  const { id } = await server.json('/api/jobs', submission(video, plan));
  const path = record(id);
  await until(() => server.json('/api/jobs/' + id), job => job.plan.stages[0].status === 'complete');
  await server.stop('SIGKILL');
  db.prepare(`UPDATE analysis_inputs SET progress = json_remove(json_set(progress, '$.stages[0].status', 'running'),
    '$.stages[0].finishedAt', '$.stages[0].materialId') WHERE job_id = ?`).run(id);
  const app = await start('normal');
  const interrupted = await app.json(path);
  assert.equal(interrupted.planProgress.stages[0].status, 'complete');
  assert.equal(interrupted.planProgress.stages[0].materialId, interrupted.planProgress.stages[0].sessionId);
  assert.equal(interrupted.status, 'interrupted');
  assert.equal(interrupted.canResume, true);
  const file = join(dir, 'omp-sessions', id, 'upload.mp4');
  await rename(file, file + '.original');
  assert.equal((await app.request(path + '/resume', post)).status, 409);
  await writeFile(file, 'different recording');
  assert.equal((await app.request(path + '/resume', post)).status, 409);
  assert.equal((await app.json(path)).resumedBy, undefined);
  await rename(file + '.original', file);
  const next = await app.json(path + '/resume', post);
  const result = (await replay(app, next.id)).job;
  assert.equal(result.phase, 'complete', result.error);
  const [segment] = interrupted.planProgress.stages;
  assert.deepEqual(result.plan.stages[0], { ...segment, reusedFrom: id });
  assert.equal(result.materials.elements.dependencies.segments.id, segment.materialId);
  assert.equal((await app.json(path)).status, 'interrupted');
});

test('resume checks archived material and evidence before enqueue, confirms changes and preserves healthy branches', async t => {
  const { server, plan, video, start, dir, db } = await isolated(t, 'reject');
  const { id } = await server.json('/api/jobs', submission(video, plan));
  const { job } = await replay(server, id);
  assert.equal(job.phase, 'failed');
  assert.ok(job.plan.stages.every(stage => stage.status === 'complete'));
  await server.stop();
  const app = await start('normal');
  const url = record(id) + '/resume';
  const confirm = confirmation => ({ ...post, headers: { 'x-totolook-confirm-rerun': confirmation } });
  async function preview(options = post) {
    const response = await app.request(url, options);
    assert.equal(response.status, 409);
    const result = await response.json();
    assert.ok(result.error);
    assert.match(result.confirmation, /^[a-f0-9]{64}$/);
    assert.ok(result.rerun.every(stage => stage.label && stage.reason));
    assert.equal((await app.json(record(id))).resumedBy, undefined);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM analysis_history').get().count, 1);
    assert.deepEqual(await readdir(join(dir, 'analysis-queue')), []);
    return result;
  }
  const workspace = stage => join(dir, 'omp-sessions', id, 'research', job.materials[stage].id, 'workspace');
  const segments = join(workspace('segments'), 'results', 'segments.json');
  await rename(segments, segments + '.original');
  const missing = await preview();
  assert.deepEqual(missing.rerun.map(stage => stage.id), ['segments', 'elements', 'interface', 'events', 'gameplay']);
  assert.match(missing.rerun[0].reason, /归档物料/);
  await rename(segments + '.original', segments);

  const evidence = join(workspace('elements'), 'evidence', '0.jpg');
  await rename(evidence, evidence + '.original');
  await writeFile(evidence, 'changed');
  const damaged = await preview(confirm(missing.confirmation));
  assert.notEqual(missing.confirmation, damaged.confirmation);
  assert.deepEqual(damaged.rerun.map(stage => stage.id), ['elements', 'events', 'gameplay']);
  assert.match(damaged.rerun[0].reason, /证据截图/);
  assert.ok(damaged.rerun.slice(1).every(stage => stage.reason.includes('上游')));

  const [next, duplicate] = await Promise.all([1, 2].map(() => app.json(url, confirm(damaged.confirmation))));
  assert.deepEqual(duplicate, next);
  const result = (await replay(app, next.id)).job;
  assert.equal(result.phase, 'complete', result.error);
  for (const stage of result.plan.stages) {
    if (['segments', 'interface'].includes(stage.id)) {
      assert.equal(stage.reusedFrom, id);
      assert.deepEqual(result.materials[stage.id], job.materials[stage.id]);
    } else {
      assert.equal(stage.reusedFrom, undefined);
      assert.notEqual(stage.materialId, job.materials[stage.id].id);
    }
  }
  assert.equal(result.materials.events.dependencies.elements.id, result.materials.elements.id);
  assert.equal(result.materials.events.dependencies.interface.id, job.materials.interface.id);
  assert.equal(result.materials.gameplay.dependencies.events.id, result.materials.events.id);
  assert.equal((await readdir(join(dir, 'omp-sessions', next.id, 'research'))).length, 3);
});

test('resume isolates unreadable saved material metadata and rechecks archived inputs when a waiting job starts', async t => {
  const { server, plan, video, start, dir, db } = await isolated(t, 'fail');
  const { id } = await server.json('/api/jobs', submission(video, plan));
  const { job } = await replay(server, id);
  assert.equal(job.phase, 'failed');
  await server.stop();
  const app = await start('wait');
  const blocker = await app.json('/api/jobs', submission(video, plan));
  await until(() => app.json('/api/jobs/' + blocker.id), value => value.plan.stages[0].status === 'running');
  const url = record(id) + '/resume';
  db.prepare("UPDATE analysis_materials SET data = ? WHERE job_id = ? AND stage_id = 'interface'").run('{', id);
  const saved = (await app.json(record(id) + '/result')).job;
  assert.equal(saved.phase, 'failed');
  assert.deepEqual(saved.materials, { segments: job.materials.segments, elements: job.materials.elements });
  const response = await app.request(url, post);
  assert.equal(response.status, 409);
  const damaged = await response.json();
  assert.deepEqual(damaged.rerun.map(stage => stage.id), ['interface']);
  const next = await app.json(url, { ...post, headers: { 'x-totolook-confirm-rerun': damaged.confirmation } });
  const segments = join(dir, 'omp-sessions', id, 'research', job.materials.segments.id, 'workspace', 'results', 'segments.json');
  await rename(segments, segments + '.missing');
  await app.stop();
  const normal = await start('normal');
  const result = (await replay(normal, next.id)).job;
  assert.equal(result.phase, 'failed');
  assert.match(result.error, /归档物料/);
  assert.ok(!result.plan.stages.some(stage => stage.startedAt && !stage.reusedFrom));
  const retry = await normal.request(record(next.id) + '/resume', post);
  assert.equal(retry.status, 409);
  const stale = await retry.json();
  assert.deepEqual(stale.rerun.map(stage => stage.id), ['segments', 'elements']);
});
