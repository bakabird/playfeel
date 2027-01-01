import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { resumeOptions, resumeRun } from '../dist/server/experiment-resume.js';
import { ExperimentStore, newRun, pairTrials } from '../dist/server/experiment-store.js';
import { service, until, upload } from './fixtures/home-plan.mjs';

const base = '/api/experiments';
const path = id => base + '/runs/' + id;
const post = data => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) });
const linked = { omitted: [], borrowed: [], route: 'linked', skip: [] };
const independent = { ...linked, route: 'independent' };
const vote = pairId => post({ pairId, choice: 'tie', dimensions: {}, tags: [], note: '保留这张票' });
const finished = (server, id) => until(() => server.json(path(id)), run => !['running', 'queued'].includes(run.status), 2400);

test('resume isolates selected recordings and failed repetitions, releasing cancelled selections', () => {
  const store = new ExperimentStore(':memory:');
  const [a, b, c] = ['a', 'b', 'c'].map(letter => letter.repeat(64));
  const videos = [a, b, c].map(id => ({ id }));
  const config = { kind: 'flow', repeats: 2, pairing: 'baseline', arms: [linked, independent] };
  const parent = newRun('original', config, { videos });
  const frozen = Object.fromEntries(videos.map(({ id }) => [id, {
    research: { video: { id, sourceSha256: id }, sourceSha256: id, snapshot: { stages: [] } },
  }]));
  const history = {
    planProgress: () => undefined,
    getJob: () => undefined,
    sourceDigest: id => parent.trials.find(trial => trial.id === id).videoId,
    savedReport: () => ({ kind: 'commentary', commentary: { status: 'complete', problems: [] } }),
  };
  for (const item of parent.trials) {
    const failed = (item.videoId === a && item.repeat === 2 && item.group === 1) || (item.videoId === b && item.repeat === 1);
    item.status = failed ? 'failed' : 'complete';
  }
  pairTrials(parent);
  store.create(parent, frozen);
  store.save(parent);
  const options = () => resumeOptions(parent, store, history).videos.map(item => item.videoId).sort();
  assert.deepEqual(options(), [a, b]);
  assert.throws(() => resumeRun(parent, [a, c], store, history), /没有失败项/);
  const { run, inputs } = resumeRun(parent, [a], store, history);
  assert.deepEqual(run.set.videos, [{ id: a }]);
  assert.deepEqual(inputs, { [a]: frozen[a] });
  assert.deepEqual(run.trials.map(item => [item.repeat, item.status]), [[2, 'complete'], [2, 'waiting']]);
  store.create(run, inputs);
  assert.deepEqual(options(), [b]);
  run.status = 'cancelled';
  store.save(run);
  assert.deepEqual(options(), [a, b]);
  const both = resumeRun(parent, [a, b], store, history).run;
  assert.equal(both.total, 4);
  assert.equal(both.reused, 1);
  assert.equal(both.trials.filter(item => item.videoId === b && item.repeat === 1 && item.status === 'waiting').length, 2);
});

async function fixture(t, mode, arms) {
  const dir = await mkdtemp(join(tmpdir(), 'playfeel-experiment-resume-'));
  const root = join(dir, 'experiments');
  let server;
  t.after(async () => {
    await server?.stop();
    await rm(dir, { recursive: true, force: true });
  });
  server = await service(dir, mode, true);
  const file = join(dir, 'game.mp4');
  execFileSync('ffmpeg', ['-nostdin', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=128x96:r=10:d=3', '-c:v', 'libx264', file]);
  const id = await upload(server, file);
  const { sets: [set] } = await server.json(base + '/sets', post({ name: '续跑测试集', videoIds: [id] }));
  const config = { setId: set.id, mode: 'deep', kind: 'flow', repeats: 1, target: '', pairing: 'all', arms, models: [] };
  const { runs: [run] } = await server.json(base + '/runs', post(config));
  const resume = path(run.id) + '/resume';
  assert.equal((await server.request(resume, post({ videoIds: [id] }))).status, 409);
  const parent = await finished(server, run.id);
  const db = new DatabaseSync(join(root, 'history.sqlite'), { readOnly: true });
  t.after(() => db.close());
  const inputs = jobId => db.prepare('SELECT progress, settings FROM analysis_inputs WHERE job_id=?').get(jobId);
  const stages = jobId => JSON.parse(inputs(jobId).progress).stages;
  const restart = async () => {
    await server.stop();
    server = await service(dir, 'experiment', true);
    return server;
  };
  return { root, id, server, db, inputs, stages, parent, resume, restart };
}

async function seal(server, run) {
  assert.equal(run.status, 'ready', JSON.stringify(run.trials));
  assert.equal(run.failed, 0);
  assert.equal(run.completed, run.total);
  assert.deepEqual(run.trials, []);
  for (const ticket of run.tickets) {
    const pair = await server.json(path(run.id) + '/pairs/' + ticket.id);
    assert.ok(pair.left.overview && pair.right.overview);
    assert.equal(pair.leftId, undefined);
    assert.equal(pair.rightId, undefined);
    assert.equal((await server.request(pair.videoUrl, { headers: { range: 'bytes=0-63' } })).status, 206);
    await server.json(path(run.id) + '/vote', vote(ticket.id));
  }
  await server.json(path(run.id) + '/seal', post({}));
  return server.json(path(run.id));
}

test('a failed baseline resumes valid research only, without using the library or running duplicate requests', async t => {
  const { root, id, inputs, stages, parent, resume, restart } = await fixture(t, 'experiment-fail-behavior', [linked, independent]);
  assert.equal(parent.status, 'failed');
  assert.equal(parent.failed, 2);
  const old = parent.trials.find(item => item.group === 0).id;
  const original = stages(old);
  assert.deepEqual(original.filter(item => item.status !== 'complete').map(item => item.id), ['behavior']);
  const server = await restart();
  const { videos: [option] } = await server.json(resume);
  assert.equal(option.videoId, id);
  assert.equal(option.failed, 2);
  assert.equal(option.completed, 0);
  assert.equal(option.stages.length, 7);
  const request = post({ videoIds: [id] });
  assert.equal((await server.request(resume, { ...request, headers: { ...request.headers, origin: 'https://invalid.invalid' } })).status, 403);
  for (const videoIds of [[], [id, id]]) {
    assert.equal((await server.request(resume, post({ videoIds }))).status, 400);
  }
  assert.equal((await server.request(resume, post({ videoIds: ['0'.repeat(64)] }))).status, 409);
  await server.json('/api/library/' + id, { method: 'DELETE' });
  const source = join(root, 'inputs', parent.id, id, 'upload.mp4');
  await rename(source, source + '.original');
  await writeFile(source, 'changed');
  assert.equal((await server.request(resume, request)).status, 409);
  await rename(source + '.original', source);
  const damaged = original.find(item => item.id === 'interface').materialId;
  const archive = join(root, 'omp-sessions', old, 'research', damaged, 'workspace', 'results', 'interface.json');
  await rename(archive, archive + '.original');
  await writeFile(archive, '{}');
  const responses = await Promise.all([server.request(resume, request), server.request(resume, request)]);
  assert.deepEqual(responses.map(item => item.status).sort(), [200, 409]);
  const { runs: [child, previous] } = await server.json(base);
  assert.equal(child.resumeOf, parent.id);
  assert.equal(previous.id, parent.id);
  assert.deepEqual(child.config, parent.config);
  assert.equal(child.total, 2);
  const result = await seal(server, await finished(server, child.id));
  assert.equal(result.pairs, 1);
  const next = result.trials.find(item => item.group === 0).id;
  assert.notEqual(next, old);
  assert.deepEqual(JSON.parse(inputs(next).settings).research.snapshot, JSON.parse(inputs(old).settings).research.snapshot);
  const reused = stages(next).filter(stage => stage.reusedFrom);
  assert.deepEqual(reused.map(stage => stage.id).sort(), ['description', 'elements', 'segments']);
  for (const stage of reused) {
    assert.equal(stage.reusedFrom, old);
    assert.equal(stage.materialId, original.find(item => item.id === stage.id).materialId);
  }
  assert.ok(stages(result.trials.find(item => item.group === 1).id).every(stage => stage.status === 'complete'));
  assert.deepEqual(stages(old), original);
  assert.equal((await server.json(path(parent.id))).status, 'failed');
});

test('a failed variant retains finished groups, original votes and local review, and pairs only new comparisons', async t => {
  const arms = [linked, independent, { ...linked, skip: ['overall.grammar'] }];
  const { server, resume, id, parent, restart, db } = await fixture(t, 'experiment-fail-overall', arms);
  assert.equal(parent.status, 'ready');
  assert.equal(parent.pairs, 1);
  assert.equal(parent.failed, 1);
  const [ticket] = parent.tickets;
  await server.json(path(parent.id) + '/vote', vote(ticket.id));
  const { videos: [option] } = await server.json(resume);
  assert.equal(option.completed, 2);
  assert.equal(option.failed, 1);
  const next = await restart();
  const { runs: [child] } = await next.json(resume, post({ videoIds: [id] }));
  assert.equal(child.resumeOf, parent.id);
  assert.equal(child.reused, 2);
  assert.equal(child.total, 3);
  const result = await seal(next, await finished(next, child.id));
  assert.equal(result.pairs, 2);
  assert.equal((await next.json(path(parent.id))).voted, 1);
  await next.json(path(parent.id) + '/seal', post({}));
  const sealed = await next.json(path(parent.id));
  assert.equal(sealed.tickets[0].id, ticket.id);
  assert.equal(sealed.tickets[0].vote.note, '保留这张票');
  const fresh = result.trials.find(item => !item.reused);
  assert.equal(fresh.group, 2);
  assert.ok(result.tickets.every(item => item.leftId === fresh.id || item.rightId === fresh.id));
  for (const reused of result.trials.filter(item => item.reused)) {
    assert.equal(reused.id, sealed.trials.find(item => item.group === reused.group).id);
    for (const key of ['tokens', 'cost', 'elapsedMs']) assert.equal(reused[key] ?? 0, 0);
  }
  const sessions = db.prepare("SELECT label FROM omp_sessions WHERE job_id=? AND stage='synthesizing'").all(fresh.id);
  assert.ok(sessions.some(item => item.label.includes('整体深评')));
  assert.ok(sessions.every(item => !item.label.includes('局部速评')));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM analysis_history').get().n, 4);
});
