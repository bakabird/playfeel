import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { MODEL_SETTINGS_PATH } from '../dist/contracts.js';
import { parseExperiment, parseVote } from '../dist/server/experiment-config.js';
import { ExperimentStore, newRun, pairTrials, publicDetail } from '../dist/server/experiment-store.js';
import { anonymousReport } from '../dist/server/experiment-routes.js';
import { service, until, upload } from './fixtures/home-plan.mjs';

const base = '/api/experiments';
const arm = { omitted: [], borrowed: [], route: 'linked', skip: [] };
const flow = { mode: 'deep', setId: 'set', kind: 'flow', repeats: 1, target: '', pairing: 'baseline',
  arms: [arm, { ...arm, route: 'independent' }], models: [] };
const vote = id => ({ pairId: id, choice: 'left', dimensions: { fact: 'right' }, tags: ['建议可执行'], note: '需要核对反馈。' });
const ratings = {
  left: { overview: { fact: 'yes', clarity: 'poor' },
    problems: [{ fact: 'no', discovery: 'fair', depth: 'yes', clarity: 'good' }] },
  right: { overview: { fact: 'yes', clarity: 'poor' },
    problems: [{ fact: 'no', discovery: 'good', depth: 'no', clarity: 'good' }] },
};
const scored = id => ({ ...vote(id), ratings, dimensions: { whole: 'right', fact: 'right', clarity: 'left', depth: 'tie' } });
const derived = { whole: 'right', fact: 'left', discovery: 'right', depth: 'left', clarity: 'right' };

test('blind votes validate item scales and derive comparisons independently of the overall vote', () => {
  assert.deepEqual(parseVote(vote('x')), vote('x'));
  assert.deepEqual(parseVote(scored('x')), { ...scored('x'), dimensions: derived });
  const partial = { ...ratings, right: { overview: { fact: 'yes' }, problems: [{}] } };
  assert.deepEqual(parseVote({ ...scored('x'), ratings: partial }).dimensions, { whole: 'right', fact: 'right' });
  const invalid = [null, {}, { left: ratings.left }, { ...ratings, leftId: 'test' },
    ...[{ overview: { depth: 'yes' } }, { problems: [{ action: 'yes' }] }, { overview: { fact: 'good' } }, { problems: [null] },
      { problems: [{ whole: 'left' }] }, { problems: [{ depth: 'good' }] }, { problems: [{ discovery: 'yes' }] }]
      .map(changes => ({ ...ratings, right: { ...ratings.right, ...changes } }))];
  for (const item of invalid) assert.throws(() => parseVote({ ...scored('x'), ratings: item }), /逐项评分/);
});

test('retired ratings stay out of new votes and visible history without changing stored ballots', () => {
  assert.throws(() => parseVote({ ...vote('x'), dimensions: { action: 'right' } }), /盲评/);
  const old = structuredClone(scored('x'));
  old.dimensions.action = 'left';
  old.ratings.left.problems[0].action = 'yes';
  old.ratings.right.problems[0].action = 'no';
  const ticket = { id: 'x', videoId: 'v', leftId: 'a', rightId: 'b', vote: old };
  for (const status of ['ready', 'sealed']) {
    const [visible] = publicDetail({ status, tickets: [ticket], trials: [] }).tickets;
    assert.deepEqual(visible.vote, scored('x'));
    assert.equal(visible.leftId, status === 'ready' ? undefined : 'a');
  }
  assert.equal(old.ratings.left.problems[0].action, 'yes');
  assert.equal(old.dimensions.action, 'left');
});

test('matrix validates step dependencies, fixed inputs, model levels and review paths', () => {
  const setup = candidate => parseExperiment({ ...flow, arms: [arm, { ...arm, ...candidate }] }, {});
  assert.throws(() => setup({ omitted: ['events'] }), /前置/);
  assert.throws(() => setup({ omitted: ['events', 'interface'], borrowed: ['events'] }), /前置/);
  assert.deepEqual(setup({ omitted: ['events'], borrowed: ['events'] }).arms[1].borrowed, ['events']);
  assert.throws(() => setup({ borrowed: ['events'] }), /借用/);
  assert.throws(() => setup({ route: 'local', skip: ['overall.fact'] }), /关闭/);
  assert.throws(() => setup({}), /重复/);
  assert.throws(() => parseExperiment({ ...flow, mode: 'quick' }, {}), /类型/);
  const models = [{ id: '', modelId: 'mock/main', thinkingLevel: 'low' }, { id: 'x', modelId: 'mock/main', thinkingLevel: 'high' }];
  const settings = { defaultModelId: 'mock/main', defaultThinkingLevel: 'low',
    models: [{ ...models[1], alias: 'main', allowedThinkingLevels: ['low', 'high'] }] };
  const model = { ...flow, kind: 'model', target: 'local.fact', models, arms: [] };
  assert.equal(parseExperiment(model, settings).models[1].thinkingLevel, 'high');
  assert.throws(() => parseExperiment({ ...model, target: 'overall.author', mode: 'quick' }, settings), /目标/);
  assert.throws(() => parseExperiment({ ...model, models: [models[0], { ...models[1], thinkingLevel: 'low' }] }, settings), /重复/);
  assert.throws(() => parseExperiment({ ...model, models: [models[0], { ...models[1], thinkingLevel: 'auto' }] }, settings), /Thinking/);
  assert.throws(() => parseVote({ ...vote('x'), dimensions: { unknown: 'left' } }), /盲评/);
});

test('pairing isolates repetitions, counts only successful trials, keeps stable sides and locks votes', () => {
  const store = new ExperimentStore(':memory:');
  for (const pairing of ['baseline', 'all']) {
    const run = newRun(randomUUID(), { ...flow, pairing, repeats: 2, arms: [...flow.arms, { ...arm, route: 'overall' }] },
      { videos: [{ id: '1' }, { id: '2' }] });
    assert.equal(run.total, 12);
    for (const item of run.trials) item.status = 'complete';
    run.trials[1].status = 'failed';
    pairTrials(run);
    assert.equal(run.tickets.length, pairing === 'baseline' ? 7 : 10);
    for (const pair of run.tickets) {
      const [a, b] = [pair.leftId, pair.rightId].map(id => run.trials.find(trial => trial.id === id));
      assert.equal(a.videoId, b.videoId);
      assert.equal(a.repeat, b.repeat);
      assert.notEqual(a.group, b.group);
      if (pairing === 'baseline') assert.ok(!a.group || !b.group);
    }
    assert.deepEqual(publicDetail(run).trials, []);
    assert.equal(publicDetail(run).tickets[0].leftId, undefined);
    store.create(run, {});
    store.save(run);
    const pair = run.tickets[0];
    assert.throws(() => store.review(run.id), /所有/);
    store.review(run.id, vote(pair.id));
    store.review(run.id, { ...vote(pair.id), choice: 'unable' });
    assert.equal(store.read(run.id).voted, 1);
    assert.equal(store.read(run.id).tickets[0].leftId, pair.leftId);
    for (const other of run.tickets.slice(1)) store.review(run.id, vote(other.id));
    store.review(run.id);
    assert.equal(publicDetail(store.read(run.id)).tickets[0].leftId, pair.leftId);
    assert.throws(() => store.review(run.id, vote(pair.id)), /不可/);
  }
});

test('anonymous reports include only the final text and evidence times', () => {
  const problem = { scope: 'local', title: '测试', description: '- 描述。', type: '反馈', id: 'sensitive',
    citations: [{ frame: 12, materialId: 'sensitive' }], videoFrames: [2], evidenceIds: [] };
  const report = anonymousReport({ kind: 'commentary', evidence: [], reviewFrameTimesUs: { 2: 2000, 12: 10000 },
    commentary: { modelId: 'sensitive', status: 'complete', overview: '- 概述。', problems: [problem] } });
  assert.deepEqual(report.problems[0].timesMs, [2, 10]);
  assert.doesNotMatch(JSON.stringify(report), /sensitive|scope|local/);
});

test('malformed snapshots do not hide or block other experiments', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'playfeel-corrupt-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'bench.sqlite');
  const store = new ExperimentStore(path);
  const db = new DatabaseSync(path);
  for (const id of ['broken', 'valid']) store.create(newRun(id, flow, { videos: [{ id: 'v' }] }), {});
  db.prepare("UPDATE experiments SET summary='{' WHERE id='broken'").run();
  db.close();
  assert.deepEqual(store.list().map(run => run.id), ['valid']);
  assert.throws(() => store.read(store.pending()), /损坏/);
  assert.equal(store.pending(), 'valid');
});

const post = data => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) });

test('development workbench runs isolated comparisons, persists anonymous tickets and reveals only after sealing', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'playfeel-experiment-'));
  let server;
  t.after(async () => {
    await server?.stop();
    await rm(dir, { recursive: true, force: true });
  });
  server = await service(dir, 'experiment', true);
  const video = join(dir, 'game.mp4');
  execFileSync('ffmpeg', ['-nostdin', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=128x96:r=10:d=3', '-c:v', 'libx264', video]);
  const videoId = await upload(server, video);
  const { revision } = await server.json(MODEL_SETTINGS_PATH);
  const { models: [candidate] } = await server.json(MODEL_SETTINGS_PATH, { ...post({ revision,
    models: [{ alias: '观察', modelId: 'mock/eye', thinkingLevel: 'medium' }] }), method: 'PUT' });
  const create = post({ name: '试验集', videoIds: [videoId] });
  assert.equal((await server.request(base + '/sets', { ...create, headers: { ...create.headers, origin: 'https://invalid.invalid' } })).status, 403);
  const { sets: [set] } = await server.json(base + '/sets', create);
  assert.equal((await server.request(base + '/sets', create)).status, 409);
  const config = { ...flow, setId: set.id, mode: 'quick', kind: 'model', target: 'local.author', arms: [],
    models: [{ id: '', modelId: 'mock/default', thinkingLevel: 'low' }, candidate] };
  const { runs: [run] } = await server.json(base + '/runs', post(config));
  const path = base + '/runs/' + run.id;
  const detail = await until(() => server.json(path), value => !['queued', 'running'].includes(value.status), 1500);
  assert.equal(detail.status, 'ready', JSON.stringify(detail));
  assert.equal(detail.tickets.length, 1);
  assert.equal(detail.trials.length, 0);
  const pair = detail.tickets[0].id;
  const url = path + '/pairs/' + pair;
  const ticket = await server.json(url);
  assert.ok(ticket.left.overview && ticket.right.overview);
  assert.doesNotMatch(JSON.stringify(ticket), /mock\/|leftId|rightId/);
  assert.equal((await server.request(ticket.videoUrl, { headers: { range: 'bytes=0-100' } })).status, 206);
  assert.equal((await server.request(path + '/trials/' + randomUUID())).status, 409);
  assert.equal((await server.request(path + '/seal', post({}))).status, 409);
  await server.json(path + '/vote', post(vote(pair)));
  await server.stop();
  server = await service(dir, 'experiment', true);
  assert.deepEqual((await server.json(url)).vote, vote(pair));
  for (const [side, problems] of [['left', []], ['right', [{}, {}]]]) {
    const wrong = { ...ratings, [side]: { ...ratings[side], problems } };
    assert.equal((await server.request(path + '/vote', post({ ...scored(pair), ratings: wrong }))).status, 400);
  }
  assert.deepEqual((await server.json(url)).vote, vote(pair));
  await server.json(path + '/vote', post(scored(pair)));
  const reviewed = await server.json(url);
  assert.doesNotMatch(JSON.stringify(reviewed), /mock\/|leftId|rightId/);
  assert.deepEqual(reviewed.vote, { ...scored(pair), dimensions: derived });
  assert.equal((await server.request(path + '/vote', post(vote(pair)))).status, 409);
  assert.deepEqual((await server.json(url)).vote, reviewed.vote);
  const revisionVote = { ...scored(pair), choice: 'tie', ratings: { ...ratings, left: { overview: {}, problems: [{}] } } };
  await server.json(path + '/vote', post(revisionVote));
  await server.stop();
  server = await service(dir, 'experiment', true);
  assert.deepEqual((await server.json(url)).vote, { ...revisionVote, dimensions: { whole: 'right' } });
  await server.json(path + '/seal', post({}));
  const sealed = await server.json(path);
  assert.equal(sealed.status, 'sealed');
  assert.equal(sealed.trials.length, 2);
  assert.equal(sealed.voted, 1);
  assert.deepEqual(sealed.tickets[0].vote.ratings, revisionVote.ratings);
  assert.equal((await server.request(path + '/vote', post(scored(pair)))).status, 409);
  assert.equal((await server.request(path + '/vote', post(vote(pair)))).status, 409);
  const trace = await server.json(path + '/trials/' + sealed.trials.find(t => t.group === 1).id);
  assert.ok(trace.steps.some(step => step.reused && step.content));
  const other = join(dir, 'other.mp4');
  await writeFile(other, 'not the same video');
  await rename(other, join(dir, 'experiments', 'inputs', run.id, videoId, 'upload.mp4'));
  assert.equal((await server.request(ticket.videoUrl)).status, 409);
  assert.equal((await server.json('/api/history')).items.length, 0);
  assert.equal((await server.json('/api/jobs/queue')).active, null);
});

test('deep experiments compare linked, independent, local and overall reports with optional research', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'playfeel-deep-experiment-'));
  const server = await service(dir, 'experiment', true);
  t.after(async () => {
    await server.stop();
    await rm(dir, { recursive: true, force: true });
  });
  const file = join(dir, 'example.mp4');
  execFileSync('ffmpeg', ['-nostdin', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=128x96:r=10:d=3', '-c:v', 'libx264', file]);
  const id = await upload(server, file);
  const { sets: [set] } = await server.json(base + '/sets', post({ name: '深评', videoIds: [id] }));
  async function compare(variants) {
    const { runs: [run] } = await server.json(base + '/runs', post({ ...flow, setId: set.id, ...variants }));
    const path = base + '/runs/' + run.id;
    const detail = await until(() => server.json(path), value => !['queued', 'running'].includes(value.status), 2400);
    assert.equal(detail.status, 'ready', JSON.stringify(detail));
    for (const ticket of detail.tickets) await server.json(path + '/vote', post({ ...vote(ticket.id), choice: 'tie' }));
    await server.json(path + '/seal', post({}));
    const sealed = await server.json(path);
    assert.equal(sealed.failed, 0, JSON.stringify(sealed.trials.filter(item => item.status !== 'complete')));
    assert.equal(sealed.pairs, variants.arms.length - 1);
    return async group => (await server.json(path + '/trials/' + sealed.trials.find(t => t.group === group).id)).steps;
  }
  const steps = await compare({ arms: [arm, { ...arm, route: 'independent' },
    { ...arm, route: 'local', skip: ['local.grammar'] },
    { ...arm, route: 'overall', omitted: ['behavior'] },
    { ...arm, omitted: ['events'], borrowed: ['events'] }] });
  assert.equal((await steps(1)).filter(item => item.reused).length, 8);
  assert.ok((await steps(2)).every(item => !item.label.includes('整体深评') && !item.label.includes('文法审查')));
  assert.ok((await steps(3)).every(item => !item.label.includes('局部速评')));
  assert.ok((await steps(4)).some(item => item.label.includes('事件') && item.reused));
  const mask = await compare({ kind: 'mask', arms: [arm, { ...arm, omitted: ['gameplay'] }] });
  assert.equal((await mask(1)).filter(item => item.reused).length, 8);
  const { runs: [pending] } = await server.json(base + '/runs', post({ ...flow, setId: set.id }));
  const path = base + '/runs/' + pending.id;
  await server.json(path + '/cancel', post({}));
  assert.equal((await server.json(path)).status, 'cancelled');
});
