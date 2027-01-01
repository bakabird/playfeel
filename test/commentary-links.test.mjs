import assert from 'node:assert/strict';
import test from 'node:test';
import { candidateLinks } from '../dist/server/commentary-links.js';

function example() {
  const video = { videoId: 'recording', durationMs: 183000, sourceSha256: 'b'.repeat(64) };
  const sources = { segments: { materialId: 'cuts', version: 2 }, elements: { materialId: 'objects', version: 1 },
    interface: { materialId: 'ui', version: 3 } };
  const segment = { index: 7, title: '环形垃圾场' };
  const panel = { id: 'E01', name: '目标面板' };
  const machine = { id: 'UI12', name: '能量压轧机' };
  const support = { kind: 'support', frame: 1680, timeUs: 112000000, segment, events: [], elements: [panel],
    interface: [{ id: 'UI03', name: '目标面板' }] };
  const rule = { id: 'R013', status: 'confirmed', basis: 'text', evidenceCheck: 'same-frame-quotes', observations: [support] };
  const manual = { ...video, sources: { ...structuredClone(sources), events: { materialId: 'events', version: 4 } }, entries: [rule] };
  const entry = { id: 'EV004', elements: [panel, { id: 'E07', name: '红色能量压轧机' }], interface: [machine], segments: [segment],
    clip: { startUs: 107000000, endUs: 112666667 }, observations: [
      { frame: 1620, timeUs: 108000000 }, { frame: 1645, timeUs: 109666667 }, { frame: 1675, timeUs: 111666667 },
    ] };
  const events = { ...video, sources, entries: [entry] };
  return { manual, events, rule, support, entry, candidates: () => candidateLinks(manual, events, 'events', 4) };
}

test('frame candidates use presentation time and the event samples, leaving both materials untouched', () => {
  const { manual, events, support, entry, candidates } = example();
  const before = structuredClone({ manual, events });
  assert.deepEqual(candidates(), [{ ruleId: 'R013', supportFrame: 1680, eventId: 'EV004', eventFrame: 1675,
    kind: 'nearby', distanceUs: 333333 }]);
  assert.deepEqual({ manual, events }, before);
  support.timeUs = 112166667;
  assert.equal(candidates()[0].distanceUs, 500000);
  support.timeUs++;
  assert.deepEqual(candidates(), []);
  Object.assign(support, { frame: 1650, timeUs: 110666667 });
  assert.deepEqual(candidates()[0], { ruleId: 'R013', supportFrame: 1650, eventId: 'EV004', eventFrame: 1645,
    kind: 'interval', distanceUs: 1000000 });
  Object.assign(support, entry.observations[1]);
  assert.equal(candidates()[0].kind, 'sameFrame');
  support.frame++;
  assert.deepEqual(candidates(), []);
});

test('time alone cannot link different subjects, source versions, recordings or ineligible evidence', () => {
  for (const invalidate of [
    ({ manual }) => manual.sources.events.materialId = 'another',
    ({ manual }) => manual.sources.events.version++,
    ({ events }) => events.sources.elements.version++,
    ({ events }) => events.sources.interface.version++,
    ({ events }) => delete events.sources.interface,
    ({ events }) => events.sources.segments.materialId = 'different',
    ({ events }) => events.durationMs++,
    ({ manual }) => manual.videoId = 'different',
    ({ manual }) => manual.sourceSha256 = 'c'.repeat(64),
    ({ support }) => support.kind = 'counter',
    ({ support }) => delete support.elements,
    ({ entry }) => delete entry.interface,
    ({ support }) => support.segment = { index: 8, title: '环形垃圾场' },
    ({ support }) => support.elements = [{ id: 'E03', name: '绿色废料压轧机' }],
    ({ support }) => support.interface = [{ id: 'UI11', name: '废料压轧机' }],
    ({ support }) => support.elements = [{ id: 'E01', name: '其他元素' }],
    ({ rule }) => rule.status = 'hypothesis',
    ({ rule }) => rule.evidenceCheck = 'none',
  ]) {
    const data = example();
    invalidate(data);
    assert.deepEqual(data.candidates(), [], String(invalidate));
  }
  const { support, entry, events, candidates } = example();
  delete events.sources.interface;
  entry.interface = [];
  assert.equal(candidates().length, 1);
  events.sources.interface = { materialId: 'ui', version: 3 };
  entry.interface = [{ id: 'UI12', name: '能量压轧机' }];
  support.elements = [];
  support.interface = entry.interface;
  assert.equal(candidates().length, 1);
});

test('only the best candidate for each unlinked rule and event is retained, with a bounded index', () => {
  const { support, rule, manual, entry, candidates } = example();
  for (let i = 0; i < 15; i++) manual.entries.push({ ...structuredClone(rule), id: 'extra' + i });
  rule.observations.push({ ...support, ...entry.observations[0], events: [] });
  const list = candidates();
  assert.equal(list.length, 12);
  assert.equal(list[0].kind, 'sameFrame');
  assert.equal(list.filter(item => item.ruleId === rule.id).length, 1);
  rule.observations[1].events.push({ id: entry.id });
  assert.ok(!candidates().some(item => item.ruleId === rule.id));
});
