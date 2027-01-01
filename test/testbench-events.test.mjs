import assert from 'node:assert/strict';
import test from 'node:test';
import { eventInputs, eventMaterial, trackEventReads } from '../dist/server/testbench-events.js';

const video = { id: 'v', durationMs: 7000 };
const timeline = [0, 32000, 66667, 131234, 4701234, 5000000, 6911222];
const seen = new Map(timeline.map((timeUs, frame) => [frame, timeUs]));
const segments = [{ title: '甲', startMs: 0, endMs: 5000 }, { title: '乙', startMs: 5000, endMs: 7000 }];
const elements = { schemaVersion: 1, type: 'elements', videoId: video.id, durationMs: video.durationMs,
  entries: [{ id: 'E01', name: '圆圈' }] };
const materials = { elements: { id: 'a', version: 3, text: JSON.stringify(elements) }, segments: { id: 'b', version: 1 } };
const image = frame => ({ frame, state: '位置 ' + frame });
const event = { title: '圆圈向左移动', elementIds: ['E01'], interfaceIds: [], before: image(1), during: image(2),
  after: image(3), hypotheses: [], questions: ['是否会继续移动？'] };
const reply = (...events) => JSON.stringify({ events });
const parse = (text, observed = seen, times = timeline, inputs = materials) =>
  eventMaterial(text, eventInputs(video, inputs, segments, 'f'.repeat(64)), times, observed);

test('events sort deterministically, handle real boundaries and use actual timestamps for variable-rate clips', () => {
  const start = { ...event, before: null, during: image(0), after: image(1) };
  const end = { ...event, before: image(5), during: image(6), after: null };
  const middle = { ...event, before: image(3), during: image(4), after: image(5) };
  const result = parse(reply(end, middle, start));
  assert.deepEqual(result, parse(reply(start, end, middle)));
  assert.deepEqual(result.entries.map(item => [item.id, item.timeUs, item.clip, item.segments.map(ref => ref.index)]), [
    ['EV001', 0, { startUs: 0, endUs: 1032000 }, [1]],
    ['EV002', 4701234, { startUs: 0, endUs: 6000000 }, [1, 2]],
    ['EV003', 6911222, { startUs: 4000000, endUs: 7000000 }, [2]],
  ]);
  assert.deepEqual(result.entries[0].observations.map(item => item.phase), ['during', 'after']);
  assert.deepEqual(result.entries[2].observations.map(item => item.phase), ['before', 'during']);
  assert.deepEqual(parse(reply()).entries, []);
  assert.throws(() => parse(reply(), new Map()), /未取得/);
  assert.throws(() => parse(reply({ ...start, after: null }), new Map([[0, 0]]), [0]), /不同/);
});

test('events reject unobserved frames, skipped gaps, impossible times, foreign sources and invalid references', () => {
  for (const patch of [{ title: ' ' }, { before: null }, { after: null }, { during: null }, { before: image(2) },
    { during: image(5) }, { after: image(0) }, { before: { ...image(0), timeUs: 0 } }, { id: 'EV9' }, { clip: {} },
    { image: 'bad' }, { after: { frame: 3, state: ' ' } }, { hypotheses: '结果' }, { questions: [null] },
    { elementIds: [] }, { elementIds: ['E01', 'E01'] }, { elementIds: ['E99'] }, { interfaceIds: ['UI01'] },
    { elementIds: ['a:E01'] }, { elementIds: ['__proto__'] }, { elementIds: [null] },
    ...[-1, 1.5, Number.MAX_SAFE_INTEGER + 1, '2', null, 7].map(index => ({ during: image(index) }))]) {
    assert.throws(() => parse(reply({ ...event, ...patch })), /记录无效/);
  }
  for (const text of ['bad', '{}', '{"events":null}', reply(event, event)]) assert.throws(() => parse(text), /记录无效/);
  for (const invalidTime of [-1, 66666, 66667.5, 7000000, NaN]) {
    assert.throws(() => parse(reply(event), new Map(seen).set(2, invalidTime)), /帧 2/);
  }
  const gap = new Map(seen);
  gap.delete(1);
  assert.throws(() => parse(reply({ ...event, before: image(0) }), gap), /帧 1/);
  const other = { ...elements, videoId: 'other' };
  assert.throws(() => parse(reply(event), seen, timeline, { ...materials,
    elements: { ...materials.elements, text: JSON.stringify(other) } }), /录像不符/);
});

test('event diagnostics identify all missing ranges in reply order and recheck newly read frames', () => {
  const later = { ...event, before: image(3), during: image(4), after: image(6) };
  const earlier = { ...event, before: image(0), during: image(1), after: image(3) };
  const text = reply(later, earlier);
  const observed = new Map([[6, timeline[6]], [3, timeline[3]], [0, 0], [4, timeline[4] + 1]]);
  assert.throws(() => parse(text, observed), /第 1 条（3–6）缺帧 4–5[\s\S]*第 2 条（0–3）缺帧 1–2[\s\S]*"frames":\[1,2,4,5\]/);
  for (const index of [4, 5, 1, 2]) observed.set(index, timeline[index]);
  assert.deepEqual(parse(text, observed), parse(text));
  assert.throws(() => parse(reply({ ...event, after: image(Number.MAX_SAFE_INTEGER) })), /第 1 条 after.*0 到 6/);
});

test('sampled comparisons check the cited frames, never invent intervening observations and keep real timestamps', () => {
  const sample = { ...event, evidenceMode: 'sampled', title: '圆圈的三个位置', before: image(0), during: image(3), after: image(6) };
  const observed = new Map([0, 3, 6].map(frame => [frame, timeline[frame]]));
  const [entry] = parse(reply(sample), observed).entries;
  assert.equal(entry.evidenceMode, 'sampled');
  assert.deepEqual(entry.observations.map(item => [item.frame, item.timeUs]), [...observed]);
  assert.equal(entry.verification.causality, 'unknown');
  assert.throws(() => parse(reply(sample), new Map(observed).set(3, 131235)), /采样点缺帧 3.*\n[^]*"frames":\[3\]/);
  assert.throws(() => parse(reply(sample), new Map(observed).set(3, 0), timeline.with(3, 0)), /时码须严格递增/);
  for (const evidenceMode of ['other', null, true]) assert.throws(() => parse(reply({ ...sample, evidenceMode })), /evidenceMode/);
  for (const evidenceMode of ['continuous', undefined]) {
    assert.throws(() => parse(reply({ ...sample, evidenceMode }), observed), /缺帧 1–2、4–5/);
    assert.equal(parse(reply({ ...sample, evidenceMode })).entries[0].evidenceMode, 'continuous');
  }
});

test('sampled states do not authorize transient claims, precise triggers or causal narratives', () => {
  const sample = { ...event, evidenceMode: 'sampled', title: '三个位置', before: image(0), after: image(6) };
  for (const text of ['圆圈碰撞后消失', '按下后立即闪烁', '精确触发时刻', '圆圈一路滑向左侧', '由于靠近导致通关',
    '圆圈从左向右移动', '按键使门打开', '第 30 帧首次亮起', '光点一晃而过']) {
    assert.throws(() => parse(reply({ ...sample, title: text })), /第 1 条/);
    assert.throws(() => parse(reply({ ...sample, after: { frame: 6, state: text } })), /第 1 条/);
  }
  const neutral = { ...sample, during: { frame: 2, state: '显示“触发机关”' }, hypotheses: ['圆圈碰撞后消失'] };
  assert.equal(parse(reply(neutral)).entries[0].hypotheses[0], neutral.hypotheses[0]);
  assert.equal(parse(reply({ ...sample, title: '屏幕提示为「碰撞」' })).entries.length, 1);
  const continuous = { ...event, evidenceMode: 'continuous', title: '面板消失' };
  assert.equal(parse(reply(continuous)).entries[0].evidenceMode, 'continuous');
  assert.throws(() => parse(reply(continuous), new Map([[1, timeline[1]], [3, timeline[3]]])), /缺帧 2/);
});

test('one repair includes local frame targets for a transient claim and unrelated citation errors', () => {
  const first = { ...event, evidenceMode: 'sampled', title: '圆圈消失', before: image(0), during: image(3), after: image(6) };
  const second = { ...event, elementIds: ['E02'], interfaceIds: ['UI09'] };
  const observed = new Map([0, 3, 6].map(frame => [frame, timeline[frame]]));
  assert.throws(() => parse(reply(first, second), observed), error => {
    assert.match(error.message, /第 1 条.*连续帧/);
    assert.match(error.message, /第 2 条.*缺帧 1–2.*E02.*UI09/);
    assert.match(error.message, /"frames":\[1,2,4\]/);
    return true;
  });
});

test('repair proposes sorted deduplicated batches, focuses long gaps and cannot discard the entire first submission', () => {
  const times = Array.from({ length: 103 }, (_, i) => i * 66000);
  const rows = [10, 0, 6].map(i => ({ ...event, before: image(i), during: image(i + 1), after: image(i + 6) }));
  const attempt = { proposedEvents: false };
  const run = (text, observed) => eventMaterial(text, eventInputs(video, materials, segments, 'f'.repeat(64)), times, observed, attempt);
  assert.throws(() => run(reply(...rows), new Map([[3, times[3]]])), error => {
    const reads = error.message.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line));
    assert.deepEqual(reads, [
      { path: 'upload.mp4', frames: [0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11, 12] },
      { path: 'upload.mp4', frames: [13, 14, 15, 16] },
    ]);
    return true;
  });
  assert.throws(() => run(reply(), seen), /清空/);
  const long = { ...event, title: '三个位置', before: image(0), during: image(60), after: image(102) };
  const seenLong = new Map([0, 60, 102].map(i => [i, times[i]]));
  assert.throws(() => run(reply(long), seenLong), /改为 sampled[^]*"frames":\[59,61\]/);
  assert.equal(run(reply({ ...long, evidenceMode: 'sampled' }), seenLong).entries.length, 1);
});

test('key event runs must finish reading every page from the selected workspace', () => {
  const access = trackEventReads({ paths: ['INDEX.md', 'materials/elements.json'], onRead() {} });
  const one = { path: 'INDEX.md', success: true, callId: '1', page: 1, pages: 1 };
  const first = { ...one, path: 'materials/elements.json', pages: 2 };
  assert.throws(() => access.verify(), /INDEX.*elements/);
  access.onRead(one);
  access.onRead(first);
  access.onRead(first);
  access.onRead({ ...first, page: 2, success: false });
  assert.throws(() => access.verify(), /elements.*缺第 2 页/);
  access.onRead({ ...first, page: 2 });
  access.verify();
});

test('only timing and reference checks are authoritative, regardless of what model text claims', () => {
  const claims = [
    { title: '玩家必然获胜', during: { frame: 2, state: '由于按下向上键，已经确认取得胜利' } },
    { title: '光圈开启了通道', during: { frame: 2, state: '靠近后门就会打开' } },
    { title: '画面出现文字', during: { frame: 2, state: '画面上写着“胜利”' } },
  ];
  for (const claim of claims) {
    const [entry] = parse(reply({ ...event, ...claim })).entries;
    assert.equal(entry.title, claim.title);
    assert.equal(entry.titleStatus, 'unverified_model_text');
    assert.deepEqual(entry.verification, {
      frameTimes: 'checked', referenceIds: 'checked', input: 'unknown', causality: 'unknown', outcome: 'unknown',
    });
    assert.equal(entry.observations[1].state, claim.during.state);
    assert.ok(entry.observations.every(item => item.stateStatus === 'unverified_model_text'));
    assert.deepEqual(entry.hypotheses, []);
    assert.deepEqual(entry.questions, event.questions);
  }
  for (const patch of [{ titleStatus: 'verified' }, { verification: { outcome: 'confirmed' } },
    { during: { ...event.during, stateStatus: 'verified' } }]) {
    assert.throws(() => parse(reply({ ...event, ...patch })), /记录无效/);
  }
});
