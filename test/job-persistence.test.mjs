import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { isolated, replay, submission, until } from './fixtures/home-plan.mjs';

for (const restart of [false, true]) {
  test('an unsaved report stays pending and commits without another model call' + (restart ? ' after restart' : ''), async t => {
    const { server, plan, video, db, start, dir } = await isolated(t, 'segments');
    db.exec("CREATE TRIGGER block_save BEFORE INSERT ON analysis_results BEGIN SELECT RAISE(ABORT, 'write failed'); END");
    const { id } = await server.json('/api/jobs', submission(video, plan));
    const path = '/api/history/' + id;
    const job = await until(() => server.json('/api/jobs/' + id), item => item.phase === 'saving');
    assert.match(job.warnings.join(''), /暂存/);
    const pending = await server.json(path);
    assert.equal(pending.status, 'saving');
    assert.equal(pending.hasResult, false);
    assert.equal(pending.canResume, undefined);
    assert.equal((await server.json('/api/jobs/queue')).saving[0].id, id);
    const journal = join(dir, 'analysis-pending');
    const stored = JSON.parse(await readFile(join(journal, id + '.json'), 'utf8'));
    assert.equal(stored.job.phase, 'complete');
    assert.equal(stored.job.report.commentary.status, 'complete');
    const app = restart ? await server.stop('SIGKILL').then(() => start('wait')) : server;
    assert.equal((await app.json(path)).status, 'saving');
    db.exec('DROP TRIGGER block_save');
    const saved = await replay(app, id);
    assert.equal(saved.job.phase, 'complete');
    assert.deepEqual(saved.job.report, stored.job.report);
    assert.equal((await app.request(saved.videoUrl)).status, 200);
    const result = await app.json(path);
    assert.equal(result.finishedAt, stored.finishedAt);
    assert.deepEqual(result.sessions, pending.sessions);
    assert.equal(result.hasResult, true);
    assert.deepEqual(await readdir(journal), []);
    assert.deepEqual(await app.json('/api/jobs/queue'), { active: null, waiting: [] });
  });
}

test('permanently invalid queued inputs are isolated, transient SQL failures keep their position', async t => {
  const { server, plan, video, db, start } = await isolated(t, 'segments');
  await server.stop();
  const held = await start('wait');
  const add = () => held.json('/api/jobs', submission(video, plan, randomUUID()));
  const active = await add();
  await until(() => held.json('/api/jobs/queue'), item => item.active?.id === active.id);
  const broken = await add();
  const malformed = await add();
  const invalidPrompt = await add();
  const missingPlan = await add();
  const valid = await add();
  await held.stop('SIGKILL');
  db.prepare("UPDATE analysis_queue SET settings = '{' WHERE job_id = ?").run(broken.id);
  db.prepare("UPDATE analysis_queue SET settings = '{}' WHERE job_id = ?").run(malformed.id);
  db.prepare("UPDATE analysis_queue SET settings = json_remove(json_set(settings, '$.prompts', 'bad'), '$.requestTemplates') WHERE job_id = ?").run(invalidPrompt.id);
  db.prepare("UPDATE analysis_inputs SET progress = NULL WHERE job_id = ?").run(missingPlan.id);
  db.exec("CREATE TRIGGER busy_queue BEFORE DELETE ON analysis_queue BEGIN SELECT RAISE(ABORT, 'busy'); END");
  const resumed = await start('segments');
  assert.equal((await resumed.json('/api/jobs/queue')).waiting.length, 5);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM analysis_queue_rejections').get().n, 0);
  db.exec('DROP TRIGGER busy_queue');
  const finished = await replay(resumed, valid.id);
  assert.equal(finished.job.phase, 'complete', finished.job.error);
  for (const { id } of [broken, malformed, invalidPrompt, missingPlan]) {
    const failure = await resumed.json('/api/history/' + id);
    assert.equal(failure.status, 'failed');
    assert.match(failure.error, /隔离/);
    assert.equal(failure.sessions.length, 0);
    assert.equal(failure.canResume, undefined);
  }
  assert.equal(db.prepare('SELECT settings FROM analysis_queue_rejections WHERE job_id = ?').get(broken.id).settings, '{');
  assert.deepEqual(await resumed.json('/api/jobs/queue'), { active: null, waiting: [] });
});
