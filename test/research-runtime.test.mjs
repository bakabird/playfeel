import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { defaults, stageLimits, stageReminders } from '../dist/server/research-runtime.js';
import { isolated, replay, submission, until } from './fixtures/home-plan.mjs';

test('research time limits apply by output type and stage, with reminders relative to the soft deadline', () => {
  const plan = { stages: [{ id: 'custom', outputType: 'segments' }, { id: 'events', outputType: 'events' }] };
  assert.deepEqual(stageLimits(plan, '{}').custom, { softMs: 1500000, hardMs: 2100000, idleMs: 600000 });
  const limits = stageLimits(plan, '{"*":{"idleMs":60000},"segments":{"softMs":1200000},"custom":{"hardMs":1900000}}');
  assert.deepEqual(limits.custom, { idleMs: 60000, softMs: 1200000, hardMs: 1900000 });
  assert.deepEqual(limits.events, { ...defaults, idleMs: 60000 });
  assert.deepEqual(stageReminders(defaults).map(item => item.offset), [900000, 1200000, 1380000, 1470000, 1500000]);
  for (const bad of ['bad', '{"events":{"softMs":2100000}}', '{"*":{"idleMs":0}}', '{"segments":{"timeout":1}}']) {
    assert.throws(() => stageLimits(plan, bad), /TOTOLOOK_STAGE_LIMITS/);
  }
});

for (const mode of ['draft-hard', 'draft-idle', 'draft-interrupt']) {
  test(mode + ' keeps unvalidated drafts separate and the same session receives the deadline reminder', async t => {
    const { server, video, plan, dir, start, db } = await isolated(t, mode);
    const { id } = await server.json('/api/jobs', submission(video, plan));
    const path = '/api/history/' + id;
    const snapshot = await server.json(path + '/snapshot');
    assert.equal(snapshot.research.limits.segments.hardMs, mode === 'draft-hard' ? 12000 : 60000);
    assert.deepEqual(snapshot.research.limits.events, defaults);
    const stage = await until(async () => (await server.json(path)).planProgress.stages[0], item => item.reminders?.length);
    assert.equal(stage.draftCount, 2);
    assert.equal(stage.nativeFile, stage.sessionId + '.jsonl');
    const base = path + '/research/' + stage.sessionId;
    assert.equal((await server.json(base + '/stats')).exportUrl, base + '/export');
    assert.equal((await server.request(base + '/final')).status, 404);
    const reminder = JSON.parse((await readFile(join(dir, 'steer.jsonl'), 'utf8')).trim());
    assert.equal(reminder.sessionId, stage.sessionId);
    assert.match(reminder.message, /交稿目标/);
    if (mode !== 'draft-interrupt') await replay(server, id);
    await server.stop(mode === 'draft-interrupt' ? 'SIGKILL' : 'SIGTERM');
    const next = await start('normal');
    const detail = await next.json(path);
    const [first, ...others] = detail.planProgress.stages;
    assert.equal(first.status, mode === 'draft-interrupt' ? 'interrupted' : 'failed');
    if (mode === 'draft-interrupt') assert.equal(first.finishedAt, undefined);
    assert.match(first.reason, mode === 'draft-hard' ? /硬时限/ : mode === 'draft-idle' ? /无进展/ : /中断/);
    assert.ok(others.every(s => !s.startedAt));
    assert.equal(detail.sessions.length, 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM analysis_materials WHERE job_id = ?').get(id).n, 0);
    assert.equal((await next.json(base + '/stats')).frames, 0);
    assert.match(await (await next.request(base + '/export')).text(), /Exported by the OMP fixture/);
    const firstDraft = await next.json(base + '/drafts/1');
    assert.equal(firstDraft.observations, '待核对');
    assert.equal(firstDraft.content, '无法解析的草稿');
    assert.equal((await next.json(base + '/drafts/2')).content, '{"segments":[]}');
    assert.equal((await next.request(base + '/final')).status, 404);
    assert.equal((await next.request(base + '/drafts/3')).status, 404);
    assert.equal((await next.request(base.replace(id, randomUUID()) + '/drafts/1')).status, 404);
  });
}

test('stage finals require the accepted session, correct material and matching reuse source', async t => {
  const { server, video, plan, db } = await isolated(t, 'segments');
  const { id } = await server.json('/api/jobs', submission(video, plan));
  const { job } = await replay(server, id);
  const [stage] = job.plan.stages;
  const material = job.materials[stage.id];
  const endpoint = jobId => '/api/history/' + jobId + '/research/' + stage.sessionId + '/final';
  const missing = async jobId => assert.equal((await server.request(endpoint(jobId))).status, 404);
  const save = db.prepare('UPDATE analysis_inputs SET progress = ? WHERE job_id = ?');
  const update = (jobId, values) => save.run(JSON.stringify({ ...job.plan, stages: [{ ...stage, ...values }] }), jobId);
  for (const values of [{ status: 'running' }, { status: 'failed' }, { id: 'different' }, { materialId: randomUUID() }]) {
    update(id, values);
    await missing(id);
  }
  update(id, { sessionId: undefined });
  const output = await server.json(endpoint(id));
  assert.equal(output.text, material.text);
  const branch = randomUUID();
  db.prepare("INSERT INTO analysis_history (id,file_name,status,started_at) VALUES (?, 'video', 'complete', 1)").run(branch);
  db.prepare("INSERT INTO analysis_inputs (job_id,settings) VALUES (?, '{}')").run(branch);
  db.prepare('INSERT INTO analysis_resumptions (job_id,parent_id) VALUES (?, ?)').run(branch, id);
  update(branch, { reusedFrom: id });
  await missing(branch);
  db.prepare('INSERT INTO analysis_reused_materials (job_id,material_id) VALUES (?, ?)').run(branch, stage.materialId);
  assert.deepEqual(await server.json(endpoint(branch)), output);
  update(branch, { reusedFrom: randomUUID() });
  await missing(branch);
  update(branch, {});
  await missing(branch);
  const replace = db.prepare('UPDATE analysis_materials SET data = ? WHERE material_id = ?');
  replace.run('{', stage.materialId);
  await missing(id);
  for (const invalid of [{ id: randomUUID() }, { workspace: { sessionId: randomUUID() } }, { version: 0 },
    { type: 'unsupported' }, { createdAt: 'invalid' }, { text: 'broken' }, { text: '{"segments":[]}' }]) {
    replace.run(JSON.stringify({ ...material, ...invalid }), stage.materialId);
    await missing(id);
  }
});

test('stage and review exports require an unambiguous native session belonging to the request', async t => {
  const { server, video, plan, dir, db } = await isolated(t, 'segments');
  const { id } = await server.json('/api/jobs', submission(video, plan));
  await replay(server, id);
  const base = '/api/history/' + id;
  const { planProgress, sessions } = await server.json(base);
  const stage = planProgress.stages[0];
  const session = stage.sessionId;
  const root = join(dir, 'omp-sessions', id);
  const folder = join(root, 'research', session);
  const endpoint = '/research/' + session;
  const view = async path => assert.match(await (await server.request(path)).text(), /Exported by the OMP fixture/);
  const missing = async path => assert.equal((await server.request(path)).status, 404);
  const save = db.prepare('UPDATE analysis_inputs SET progress = ? WHERE job_id = ?');
  delete stage.nativeFile;
  delete stage.effectiveThinkingLevel;
  save.run(JSON.stringify(planProgress), id);
  const stats = await server.json(base + endpoint + '/stats');
  assert.equal(stats.effectiveThinkingLevel, stage.model.thinkingLevel);
  await view(stats.exportUrl);
  const other = randomUUID();
  const branch = '/api/history/' + other;
  db.prepare("INSERT INTO analysis_history (id,file_name,status,started_at) VALUES (?, 'video', 'complete', 1)").run(other);
  stage.reusedFrom = id;
  db.prepare("INSERT INTO analysis_inputs (job_id,settings,progress) VALUES (?, '{}', ?)").run(other, JSON.stringify(planProgress));
  await missing(branch + endpoint + '/export');
  db.prepare('INSERT INTO analysis_resumptions (job_id,parent_id) VALUES (?, ?)').run(other, id);
  db.prepare('INSERT INTO analysis_reused_materials (job_id,material_id) VALUES (?, ?)').run(other, session);
  await view(branch + endpoint + '/export');
  db.prepare("UPDATE analysis_materials SET data=json_remove(data,'$.nativeFile') WHERE material_id=?").run(session);
  await rename(join(folder, session + '.jsonl'), join(folder, 'old_' + session + '.jsonl'));
  await view(branch + endpoint + '/export');
  const header = JSON.stringify({ type: 'session', id: session }) + '\n';
  await writeFile(join(folder, 'duplicate_' + session + '.jsonl'), header);
  await missing(base + endpoint + '/export');
  assert.equal((await server.json(base + endpoint + '/stats')).exportUrl, undefined);

  const author = sessions[0].id;
  const detail = '/sessions/' + author;
  const children = join(root, 'sessions', author, author);
  await mkdir(children, { recursive: true });
  const record = db.prepare('UPDATE omp_sessions SET video_review=? WHERE id=?');
  const reviews = names => record.run(JSON.stringify({ rounds: names.map(child => ({ child, frames: [] })) }), author);
  reviews(['First', 'Next', 'Lost']);
  await writeFile(join(children, 'First.jsonl'), header);
  await symlink(join(children, 'First.jsonl'), join(children, 'Next.jsonl'));
  const { videoReview: { rounds } } = await server.json(base + detail);
  const child = detail + '/reviews/1/export';
  assert.equal(rounds[0].exportUrl, base + child);
  await view(base + child);
  assert.equal(rounds[1].exportUrl, undefined);
  assert.equal(rounds[2].exportUrl, undefined);
  await missing(branch + child);
  await missing(base + detail + '/reviews/2/export');
  await missing(base + detail + '/reviews/3/export');
  reviews(['First', 'First']);
  await missing(base + child);
});
