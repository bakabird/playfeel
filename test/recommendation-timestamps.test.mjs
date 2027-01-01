import assert from 'node:assert/strict';
import { test } from 'node:test';
import { problemTimeline, recordingTimeReferences } from '../dist/client/recommendations.js';

test('titled problems form a single chronological list regardless of type, markdown and evidence source', () => {
  const item = { title: '临近结算的读数', description: '**目标**只露出一半。\n\n- 3s', type: '信息辨识',
    videoFrames: [], citations: [], evidenceIds: [] };
  const timeline = problemTimeline([
    { ...item, id: 'p1', videoFrames: [50] },
    { ...item, id: 'p2', type: '节奏', evidenceIds: ['start'] },
    { ...item, id: 'p3', citations: [{ frame: 15 }], videoFrames: [50, 15] },
    { ...item, id: 'p4', videoFrames: [11] },
  ], { 15: 500000, 50: 1666667 }, new Map([['start', { startMs: 0 }]]));
  assert.equal(timeline.length, 1);
  assert.equal(timeline[0].importance, undefined);
  assert.deepEqual(timeline[0].rows.map(({ item, times }) => [item.id, times]), [
    ['p2', [0]], ['p3', [500, 1666.667]], ['p1', [1666.667]], ['p4', []],
  ]);
});

test('gameplay issues use verified frame and sound times within each importance group', () => {
  const issue = { description: '99s', importance: 'major', videoFrames: [], citations: [], evidenceIds: [] };
  const ordered = problemTimeline([
    { ...issue, id: 'p1', importance: 'minor', videoFrames: [0] },
    { ...issue, id: 'p2', videoFrames: [99] },
    { ...issue, id: 'p3', videoFrames: [30, 35], citations: [{ frame: 30 }, { frame: 10 }], evidenceIds: ['same'] },
    { ...issue, id: 'p4', evidenceIds: ['early'] },
    { ...issue, id: 'p5', importance: 'minor', citations: [{ frame: 10 }] },
  ], { 0: 0, 10: 333333, 30: 1000000, 35: 1166667 }, new Map([['same', { startMs: 1000 }], ['early', { startMs: 100 }]]));
  assert.deepEqual(ordered.map(group => [group.importance, group.rows.map(({ item, times }) => [item.id, times])]), [
    ['major', [['p4', [100]], ['p3', [333.333, 1000, 1166.667]], ['p2', []]]],
    ['minor', [['p1', [0]], ['p5', [333.333]]]],
  ]);
  assert.deepEqual(problemTimeline([]), []);
});

function references(text, durationMs = 190_949, allowImplicit = true) {
  return recordingTimeReferences(text, durationMs, allowImplicit).map(reference => {
    assert.equal(text.slice(reference.start, reference.start + reference.text.length), reference.text);
    return [reference.text, reference.ms];
  });
}

test('suggestions identify single, fractional, and repeated recording times', () => {
  assert.deepEqual(references('88s 看到火焰团。184 秒拉墙，106.5s 推箱，88 秒回到原位。'), [
    ['88s', 88_000], ['184 秒', 184_000], ['106.5s', 106_500], ['88 秒', 88_000],
  ]);
  assert.deepEqual(references('0s 开场，0.125 秒显示标题。'), [['0s', 0], ['0.125 秒', 125]]);
});

test('suggestions identify both ends of ranges and shared units in lists', () => {
  assert.deepEqual(references('122~189 秒与 78、106、154 秒，128s/168s/190s 的画面。'), [
    ['122', 122_000], ['189 秒', 189_000], ['78', 78_000], ['106', 106_000], ['154 秒', 154_000],
    ['128s', 128_000], ['168s', 168_000], ['190s', 190_000],
  ]);
  assert.deepEqual(references('从 2.25s 至 3 秒时出现光标。'), [['2.25s', 2250], ['3 秒', 3000]]);
  assert.deepEqual(references('已收集 2，154 秒画面显示星星。'), [['154 秒', 154_000]]);
});

test('suggestions distinguish durations from recording references', () => {
  assert.deepEqual(references('进入新关 1–2 秒内，0.5 秒长按确认，等待 2s，持续 1、2 秒，1 秒后重开。'), []);
  assert.deepEqual(references('录像第 88 秒、画面在 106.5s 变化，184 秒处有按钮。', 190_949, false), [
    ['88 秒', 88_000], ['106.5s', 106_500], ['184 秒', 184_000],
  ]);
  assert.deepEqual(references('184 秒按住按钮，88s 松手。', 190_949, false), []);
});

test('suggestions keep invalid and out-of-bounds timestamps as text', () => {
  assert.deepEqual(references('-3s，190~191 秒，190.949s，200 秒，v1.2s，0.1234s。'), [['190', 190_000]]);
  assert.deepEqual(references('0s、1s、2s', 2000), [['0s', 0], ['1s', 1000]]);
});
