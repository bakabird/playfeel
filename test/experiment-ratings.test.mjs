import assert from 'node:assert/strict';
import test from 'node:test';
import { emptyRatings, isRatings, ratingDimensions, ratingKeys, scoreDimension } from '../dist/experiment-ratings.js';

test('an overview contributes once with normal weight and only to accuracy and clarity', () => {
  const report = { overview: { fact: 'no', clarity: 'fair' }, problems: [] };
  assert.deepEqual(scoreDimension(report, 'fact'), { score: 0, count: 1, total: 1 });
  assert.deepEqual(scoreDimension(report, 'clarity'), { score: 50, count: 1, total: 1 });
  for (const key of ['depth', 'discovery']) {
    assert.deepEqual(scoreDimension(report, key), { score: undefined, count: 0, total: 0 });
  }
  assert.deepEqual(ratingDimensions({ left: report, right: structuredClone(report) }), { fact: 'tie', clarity: 'tie' });
});

test('importance weights each criterion and editing it updates the same issue only', () => {
  const report = { overview: { fact: 'yes', clarity: 'fair' }, problems: [
    { discovery: 'good', fact: 'yes', clarity: 'good', depth: 'yes' },
    { discovery: 'poor', fact: 'no', clarity: 'poor', depth: 'no' },
  ] };
  assert.deepEqual(scoreDimension(report, 'fact'), { score: 83.3, count: 3, total: 3 });
  assert.deepEqual(scoreDimension(report, 'clarity'), { score: 66.7, count: 3, total: 3 });
  for (const key of ['discovery', 'depth']) {
    assert.deepEqual(scoreDimension(report, key), { score: 75, count: 2, total: 2 });
  }
  const other = structuredClone(report);
  other.problems[0].discovery = 'fair';
  assert.deepEqual(scoreDimension(other, 'depth'), { score: 66.7, count: 2, total: 2 });
  assert.deepEqual(ratingDimensions({ left: report, right: other }, 'right'),
    { fact: 'left', discovery: 'left', depth: 'left', clarity: 'left', whole: 'right' });
  assert.deepEqual(scoreDimension(report, 'depth'), { score: 75, count: 2, total: 2 });
});

test('unrated fields are omitted from the denominator and do not turn a missing comparison into a tie', () => {
  const left = emptyRatings({ overview: 'Hello', problems: [{}, {}, {}] });
  const right = emptyRatings({ overview: 'World', problems: [{}] });
  assert.ok(isRatings({ left, right }));
  for (const key of ratingKeys) assert.equal(scoreDimension(left, key).score, undefined);
  left.problems[0].depth = 'yes';
  left.problems[1].discovery = 'poor';
  left.problems[1].depth = 'no';
  assert.deepEqual(left.problems[2], {});
  assert.deepEqual(scoreDimension(left, 'depth'), { score: 66.7, count: 2, total: 3 });
  assert.deepEqual(ratingDimensions({ left, right }, 'unable'), { whole: 'unable' });
  right.problems[0].depth = 'no';
  assert.deepEqual(ratingDimensions({ left, right }), { depth: 'left' });
  delete left.problems[0].depth;
  assert.deepEqual(ratingDimensions({ left, right }), { depth: 'tie' });
});

test('legacy per-pair tab ratings migrate once and stale bases cannot replace newer votes or drafts', async t => {
  const data = new Map();
  const writes = [];
  let responder;
  const globals = {
    window: { addEventListener() {} },
    document: { getElementById: () => ({ addEventListener() {} }),
      createElement: () => ({ setAttribute() {}, append() {}, classList: { toggle() {} } }) },
    sessionStorage: { getItem: key => data.get(key), removeItem: key => data.delete(key) },
    fetch: async (url, options) => {
      const { revision, draft } = JSON.parse(options.body);
      writes.push({ url, revision, draft });
      return responder ? responder() : Response.json({ revision: revision + 1 });
    },
    Node: class {},
  };
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else delete globalThis[key];
    });
  }
  const { draftEditor } = await import('../dist/client/experiments-draft.js');
  const pair = { id: 'one', revision: 0, left: { problems: [{}] }, right: { problems: [] } };
  const open = (options = {}) => draftEditor('/runs/test', { ...pair, ...options }, new AbortController().signal);
  const initial = { left: emptyRatings(pair.left), right: emptyRatings(pair.right) };
  const previous = structuredClone(initial);
  previous.left.problems[0].depth = 'yes';
  const oldBase = structuredClone(initial);
  oldBase.left.problems[0].action = 'no';
  const oldDraft = structuredClone(previous);
  oldDraft.left.problems[0].action = 'yes';
  data.set('playfeel.ratings.one', JSON.stringify({ base: JSON.stringify(oldBase), ratings: oldDraft }));
  assert.deepEqual(open({ id: 'two' }).data.ratings, initial);
  assert.deepEqual(open({ revision: 1 }).data.ratings, initial);
  const vote = { ratings: structuredClone(initial), dimensions: {} };
  vote.ratings.left.overview.clarity = 'good';
  assert.deepEqual(open({ vote }).data.ratings, vote.ratings);
  assert.equal(writes.length, 0);
  const editor = open();
  assert.deepEqual(editor.data.ratings, previous);
  await editor.flush();
  assert.equal(data.size, 0);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].url, '/api/experiments/runs/test/draft/one');
  assert.deepEqual(writes[0].draft.ratings, previous);
  editor.submitted();
  assert.equal(editor.revision, 2);
  const gate = Promise.withResolvers();
  responder = () => gate.promise;
  editor.data.note = 'first';
  editor.change();
  editor.data.note = 'second';
  editor.change();
  editor.data.note = 'third';
  editor.change();
  assert.equal(writes.length, 2);
  responder = undefined;
  gate.resolve(Response.json({ revision: 3 }));
  await editor.flush();
  assert.deepEqual(writes.slice(1).map(row => [row.revision, row.draft.note]), [[2, 'first'], [3, 'third']]);
  assert.equal(editor.revision, 4);
  assert.equal(editor.pending(), false);
  responder = () => Response.json({}, { status: 409 });
  editor.data.note = 'local edit';
  editor.change();
  await assert.rejects(editor.flush());
  assert.equal(editor.pending(), true);
  assert.equal(editor.data.note, 'local edit');
  await assert.rejects(editor.flush(), /其他页面/);
  assert.equal(writes.length, 4);
});
