import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { SuggestionQueue } from '../dist/server/experiment-suggestions.js';
import { experimentRequest } from '../dist/server/experiment-routes.js';
import { ExperimentStore, newRun, pairTrials } from '../dist/server/experiment-store.js';

const draft = {
  ratings: {
    left: { overview: { fact: 'yes' }, problems: [{ discovery: 'good' }, { clarity: 'fair' }] },
    right: { overview: { clarity: 'poor' }, problems: [{ fact: 'no' }, {}, { depth: 'yes' }] },
  },
  whole: 'left', choice: 'right', tags: ['遗漏重要问题'], note: '上菜时的订单。',
  alignment: { matches: [{ left: 1, right: 2 }], different: [{ left: 1, right: 0 }] },
};
const suggested = [{ left: 1, right: 1 }];
const config = { kind: 'flow', pairing: 'baseline', repeats: 1, arms: [{}, {}] };

function create(store, videos = 1, auto = false) {
  const run = newRun(randomUUID(), config, { videos: Array.from({ length: videos }, () => ({ id: randomUUID() })) });
  store.create(run, {});
  for (const item of run.trials) item.status = 'complete';
  pairTrials(run);
  if (auto) store.complete(run);
  else store.save(run);
  return run;
}

function setup(store, run, suggest = async () => suggested) {
  const { id } = run;
  const isolated = { savedReport: key => ({
    kind: 'commentary', evidence: [], commentary: { overview: '概述', modelId: 'hidden', status: 'complete',
      problems: Array.from({ length: run.tickets.some(t => t.leftId === key) ? 2 : 3 }, (_, index) => ({
        title: '问题' + index, type: '反馈', description: '说明', evidenceIds: [], citations: [], videoFrames: [],
      })) },
  }) };
  const shutdown = new AbortController();
  const suggestions = new SuggestionQueue(store, isolated, shutdown.signal, suggest);
  const history = { library: { list: () => ({ items: [] }) }, models: { read: () => ({}) } };
  const runner = { isolated, suggestions, store, history, read: id => store.read(id) };
  async function api(path = '', body) {
    const url = new URL('http://localhost/api/experiments/runs/' + id + path);
    const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
    req.method = body === undefined ? 'GET' : 'POST';
    req.headers = { 'content-type': 'application/json' };
    let result;
    const res = { req, setHeader() {}, writeHead(status) { assert.equal(status, 200); }, end(value) { result = JSON.parse(value); } };
    await experimentRequest({ req, res, url, sameOrigin: true }, runner);
    return result;
  }
  return { api, suggestions, shutdown };
}

test('reopening a pair restores the full draft and keeps machine suggestions separate from submitted labels', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'playfeel-drafts-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const path = join(folder, 'bench.sqlite');
  const store = new ExperimentStore(path);
  const run = create(store);
  const pairId = run.tickets[0].id;
  const pair = '/pairs/' + pairId;
  const save = '/draft/' + pairId;
  const suggest = '/suggest/' + pairId;
  const { api } = setup(store, run);
  const initial = await api(pair);
  assert.equal(initial.revision, 0);
  assert.equal(initial.suggestion, undefined);
  assert.equal(await api(suggest), null);
  assert.equal(store.nextSuggestion(), undefined);
  assert.deepEqual(await api(suggest, {}), { status: 'pending', matches: [] });
  await setImmediate();
  assert.deepEqual(await api(save, { draft, revision: 0 }), { revision: 1 });
  const other = setup(new ExperimentStore(path), run).api;
  const opened = await other(pair);
  assert.deepEqual(opened.suggestion, { status: 'complete', matches: suggested });
  assert.deepEqual(await other(suggest), opened.suggestion);
  assert.deepEqual(opened.draft, draft);
  assert.equal(opened.vote, undefined);
  assert.doesNotMatch(JSON.stringify(opened), /hidden|leftId|rightId/);
  assert.equal((await other()).tickets[0].hasDraft, true);
  assert.equal((await other()).voted, 0);
  const { whole, ...fields } = draft;
  const body = { ...fields, pairId, dimensions: { whole } };
  const legacy = { ...body, alignment: undefined };
  await assert.rejects(api(save, { draft: null, revision: 0 }), { status: 409 });
  await assert.rejects(api('/vote', legacy), { status: 409 });
  await assert.rejects(api('/vote', { ...body, revision: 0 }), { status: 409 });
  assert.deepEqual((await other(pair)).draft, draft);
  await other('/vote', { ...body, revision: 1 });
  const confirmed = await api(pair);
  assert.equal(confirmed.revision, 2);
  assert.equal(confirmed.draft, undefined);
  assert.deepEqual(confirmed.vote.alignment, draft.alignment);
  assert.deepEqual(confirmed.suggestion.matches, suggested);
  assert.equal((await api()).voted, 1);
  await assert.rejects(api(save, { draft, revision: 1 }), { status: 409 });
  await assert.rejects(api('/vote', legacy), { status: 409 });
  await api(save, { draft: { ...draft, choice: 'unable' }, revision: 2 });
  await assert.rejects(other('/seal', {}), /草稿/);
  assert.equal((await api(pair)).vote.choice, 'right');
  assert.deepEqual(await api(save, { draft: null, revision: 3 }), { revision: 4 });
  await other('/seal', {});
  const sealed = await api(pair);
  assert.deepEqual(sealed.vote, confirmed.vote);
  assert.equal(sealed.leftId, run.tickets[0].leftId);
  await assert.rejects(api(save, { draft, revision: 4 }), { status: 409 });
  await assert.rejects(api(suggest, {}), { status: 409 });
  await assert.rejects(api('/vote', { ...body, revision: 4 }), { status: 409 });
});

test('both drafts and votes validate one-to-one matches, distinct negatives and report sizes', async () => {
  const store = new ExperimentStore(':memory:');
  const run = create(store, 2);
  const pairId = run.tickets[0].id;
  const save = '/draft/' + pairId;
  const { api } = setup(store, run);
  const submit = value => api('/vote', { ...value, pairId, dimensions: {}, revision: 0 });
  await assert.rejects(api(save, { draft, revision: 5 }), { status: 409 });
  const hit = { left: 0, right: 0 };
  for (const alignment of [
    {}, null, { matches: [hit] }, { matches: [hit, hit], different: [] },
    { matches: [hit], different: [hit] }, { matches: [], different: [hit, hit] },
    { matches: [hit, { left: 1, right: 0 }], different: [] },
    { matches: [hit, { left: 0, right: 1 }], different: [] },
    { matches: [{ left: 2, right: 0 }], different: [] },
    { matches: [], different: [{ left: 1, right: 3 }] },
    { matches: [{ left: 1.5, right: 0 }], different: [] },
    { matches: [{ left: 0, right: -1 }], different: [] },
  ]) {
    await assert.rejects(api(save, { revision: 0, draft: { ...draft, alignment } }));
    await assert.rejects(submit({ ...draft, alignment }));
  }
  for (const bad of [{ note: 'x'.repeat(2001) }, { tags: [1] }, { whole: 'bad' }, { choice: 'y' },
    { ratings: { ...draft.ratings, left: { overview: {}, problems: [] } } }]) {
    await assert.rejects(api(save, { revision: 0, draft: { ...draft, ...bad } }));
  }
  assert.equal((await api()).voted, 0);
  assert.equal(store.reviewState(run.id, pairId).revision, 0);
  await api(save, { revision: 0, draft: { ...draft, choice: undefined, whole: undefined } });
  assert.equal((await api()).tickets[1].hasDraft, undefined);
});

test('a failed vote rolls back both the draft deletion and revision increment', async () => {
  const store = new ExperimentStore(':memory:');
  const run = create(store);
  const pairId = run.tickets[0].id;
  const { api } = setup(store, run);
  await api('/vote', { pairId, choice: 'tie', dimensions: {}, tags: [], note: '' });
  await assert.rejects(api('/draft/' + pairId, { draft, revision: 0 }), { status: 409 });
  await api('/draft/' + pairId, { draft, revision: 1 });
  store.save = () => { throw new Error('write failed'); };
  await assert.rejects(api('/vote', { ...draft, pairId, revision: 2, dimensions: {} }), /write failed/);
  const after = await api('/pairs/' + pairId);
  assert.equal(after.revision, 2);
  assert.equal(after.vote.choice, 'tie');
  assert.deepEqual(after.draft, draft);
});

test('the matcher processes new pairs once in sequence, survives errors and retries only explicit requests', async () => {
  const store = new ExperimentStore(':memory:');
  const old = create(store);
  const run = create(store, 2, true);
  const [first, second] = run.tickets.map(t => t.id);
  let calls = 0;
  const task = Promise.withResolvers();
  const { suggestions, api } = setup(store, run, async (left, right, signal) => {
    calls++;
    assert.equal(signal.aborted, false);
    assert.doesNotMatch(JSON.stringify([left, right]), /hidden|leftId|rightId/);
    if (calls === 1) return task.promise;
    return suggested;
  });
  suggestions.start();
  const suggest = '/suggest/' + first;
  await api(suggest, {});
  assert.equal(calls, 1);
  await api('/draft/' + first, { draft, revision: 0 });
  task.reject(new Error('hidden'));
  await setImmediate();
  assert.equal(calls, 2);
  assert.deepEqual(store.reviewState(run.id, first).suggestion, { status: 'failed', matches: [] });
  assert.deepEqual(store.reviewState(run.id, second).suggestion.matches, suggested);
  assert.equal(store.reviewState(old.id, old.tickets[0].id).suggestion, undefined);
  await api(suggest, {});
  await setImmediate();
  assert.equal(calls, 3);
  assert.deepEqual(await api(suggest, {}), { status: 'complete', matches: suggested });
  assert.equal(calls, 3);
  const opened = await api('/pairs/' + first);
  assert.deepEqual(opened.draft, draft);
  assert.equal(opened.revision, 1);
  assert.equal(store.nextSuggestion(), undefined);
});

test('interrupted requests can resume but a late suggestion cannot change a sealed pair', async () => {
  const store = new ExperimentStore(':memory:');
  const run = create(store, 1, true);
  const pairId = run.tickets[0].id;
  const task = Promise.withResolvers();
  const { shutdown, suggestions } = setup(store, run, () => task.promise);
  suggestions.start();
  shutdown.abort();
  task.resolve(suggested);
  await setImmediate();
  assert.equal(store.reviewState(run.id, pairId).suggestion.status, 'pending');
  const replay = Promise.withResolvers();
  const restarted = setup(store, run, () => replay.promise);
  restarted.suggestions.start();
  await restarted.api('/vote', { ...draft, pairId, revision: 0, dimensions: {} });
  await restarted.api('/seal', {});
  replay.resolve(suggested);
  await setImmediate();
  const detail = await restarted.api('/pairs/' + pairId);
  assert.equal(detail.suggestion, undefined);
  assert.deepEqual(detail.vote.alignment, draft.alignment);
});
