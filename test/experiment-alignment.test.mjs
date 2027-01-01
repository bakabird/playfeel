import test from 'node:test';
import assert from 'node:assert/strict';
import { issueGroups, changeMatch } from '../dist/client/experiments-alignment.js';

test('a match takes one turn, skipping both originals and keeping the displayed sides stable', () => {
  assert.deepEqual(issueGroups(3, 3, [{ left: 1, right: 2 }]),
    [{ left: 0 }, { right: 0 }, { left: 1, right: 2 }, { right: 1 }, { left: 2 }]);
  assert.deepEqual(issueGroups(3, 3, [{ left: 2, right: 0 }, { left: 0, right: 1 }]),
    [{ left: 0, right: 1 }, { left: 2, right: 0 }, { left: 1 }, { right: 2 }]);
  assert.deepEqual(issueGroups(0, 0, []), []);
  assert.deepEqual(issueGroups(0, 2, []), [{ right: 0 }, { right: 1 }]);
  assert.deepEqual(issueGroups(4, 1, []), [{ left: 0 }, { right: 0 }, { left: 1 }, { left: 2 }, { left: 3 }]);
});

test('replacing both endpoints leaves unmatched items unlabelled and never drops ratings', () => {
  const state = { matches: [{ left: 0, right: 1 }, { left: 1, right: 0 }], different: [] };
  const first = { left: 0, right: 0 };
  changeMatch(state, first, 'pair');
  assert.deepEqual(state, { matches: [first], different: [] });
  const groups = issueGroups(2, 2, state.matches);
  assert.deepEqual(groups, [first, { right: 1 }, { left: 1 }]);
  const ratings = { left: [100, 0], right: [50, 100] };
  assert.deepEqual(groups.map(g => Object.entries(g).map(([s, i]) => ratings[s][i])), [[100, 50], [100], [0]]);
  changeMatch(state, first, 'split');
  assert.deepEqual(state, { matches: [], different: [] });
  changeMatch(state, first, 'different');
  changeMatch(state, first, 'different');
  assert.deepEqual(state, { matches: [], different: [first] });
  changeMatch(state, first, 'pair');
  assert.deepEqual(state, { matches: [first], different: [] });
});
