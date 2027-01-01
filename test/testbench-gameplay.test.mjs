import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { ELEMENT_TEST, EVENT_TEST, GAMEPLAY_TEST, INTERFACE_TEST, SEGMENT_TEST, VIDEO_READING_TEST } from '../dist/contracts.js';

process.env.TOTOLOOK_OMP = join(import.meta.dirname, 'fixtures/recognition-omp.mjs');
const { Testbench } = await import('../dist/server/testbench.js');
const { testbenchFlows } = await import('../dist/server/testbench-flows.js');
const { gameplayCatalog, gameplayMaterial, gameplayReferenceGuide, reviseGameplay } = await import('../dist/server/testbench-gameplay.js');
const { ModelCatalog } = await import('../dist/server/models.js');
const { VideoLibrary } = await import('../dist/server/library.js');

const video = { id: 'a'.repeat(64), durationMs: 1000 };
const signal = new AbortController().signal;
const timeline = Array.from({ length: 10 }, (_, i) => i * 100000);
const seen = new Map(timeline.map((time, i) => [i, time]));
const observation = (frame, state) => ({ frame, state, position: '上方', scene: '菜单' });
const icon = { name: '色块', appearance: '绿色', representativeFrame: 0, role: '未知', observations: [observation(0, '浅绿')] };
const panel = { ...icon, name: '动作文字', observations: [
  { ...observation(0, '文字'), text: '切换', teaching: '未知' },
  { ...observation(5, '文字'), text: '放大', teaching: '未知' },
  { ...observation(9, '仅图标'), text: null, teaching: '未知' },
] };
const event = frame => ({ title: '色块改变', elementIds: ['E01'], interfaceIds: [], hypotheses: [], questions: [],
  before: { frame: frame - 1, state: '亮' }, during: { frame, state: '暗' }, after: { frame: frame + 1, state: '更暗' } });
const proof = (frame, kind = 'support', patch = {}) => ({
  frame, kind, eventIds: [], elementIds: [], interfaceIds: ['UI01'], state: frame === 0 ? '显示切换' : '显示放大', ...patch,
});
const change = (frame, id) => proof(frame, 'support', { eventIds: [id], elementIds: ['E01'], interfaceIds: [], state: '明暗变化' });
const rule = (category, claim, status = 'unknown', basis = 'inference', observations = []) => ({
  category, scope: '菜单', claim, status, basis, reason: '不同状态需要单独核对', check: '对照输入记录', observations,
});
const controls = rule('controls', '此时提示切换', 'confirmed', 'text', [proof(0)]);
const interaction = rule('interactions', '亮度可能对应选择', 'hypothesis', 'inference', [proof(0), proof(5, 'counter')]);
const goal = rule('goals', '最终目标未知');
const loop = rule('loop', '先后两次变暗', 'confirmed', 'pattern', [change(1, 'EV001'), change(7, 'EV002')]);
const entries = [controls, interaction, goal, loop];
const corrected = rule('controls', '始终提示切换', 'refuted', 'text', [proof(5, 'counter')]);
const edit = { ruleId: 'R001', rule: corrected, author: '测试署名', note: '回看第 5 帧' };

function exampleInputs() {
  const inputs = {};
  const add = (type, data) => {
    const text = JSON.stringify({ type, schemaVersion: 1, videoId: video.id, durationMs: video.durationMs, ...data });
    inputs[type] = { id: type + '-id', version: 1, video, text, type };
  };
  const timed = frame => ({ frame, timeUs: timeline[frame] });
  add('segments', { segments: [{ title: '甲', startMs: 0, endMs: 500 }, { title: '乙', startMs: 500, endMs: 1000 }] });
  add('elements', { entries: [{ id: 'E01', name: icon.name, observations: [timed(0)] }] });
  add('interface', { entries: [{ id: 'UI01', name: panel.name,
    observations: panel.observations.map(obs => ({ ...obs, ...timed(obs.frame) })) }] });
  const sources = Object.fromEntries(Object.entries(inputs).map(([key, item]) => [key, { materialId: item.id, version: 1 }]));
  add('events', { sources, entries: [1, 7].map((frame, i) => ({
    id: 'EV00' + (i + 1), title: '变暗', timeUs: timeline[frame], elements: [{ id: 'E01', name: icon.name }], interface: [],
    observations: [timed(frame - 1), timed(frame), timed(frame + 1)],
  })) });
  return inputs;
}

test('gameplay maps only same-frame references, distinguishing direct and event-backed elements', () => {
  const catalog = gameplayCatalog(video, exampleInputs());
  const guide = gameplayReferenceGuide(catalog);
  assert.match(guide, /^0: E01 EV001 UI01="切换"$/m);
  assert.match(guide, /^1: EV001\(E01\)$/m);
  assert.match(guide, /^5: UI01="放大"$/m);
  assert.match(guide, /^9: UI01$/m);
  assert.doesNotMatch(guide, /^4:/m);
  const ref = catalog.frames.get(0).interface[0];
  ref.text = '换行\n"示例"';
  assert.ok(gameplayReferenceGuide(catalog).includes('UI01=' + JSON.stringify(ref.text)));
  ref.text = '字'.repeat(200);
  assert.match(gameplayReferenceGuide(catalog), /UI01=见界面物料/);
  for (let i = 10; i < 3000; i++) catalog.frames.set(i, catalog.frames.get(5));
  assert.ok(gameplayReferenceGuide(catalog).length < 16100);
  assert.match(gameplayReferenceGuide(catalog), /索引未列完/);
});

test('gameplay repair locates multiple bad references and missing quotations without accepting mismatches', () => {
  const catalog = gameplayCatalog(video, exampleInputs());
  const parse = observations => gameplayMaterial(JSON.stringify({ entries: entries.with(0, { ...controls, observations }) }),
    video, catalog, timeline, seen);
  assert.throws(() => parse([proof(5, 'support', { eventIds: ['EV001'], elementIds: ['E01'] }),
    proof(1, 'support', { elementIds: ['E01'] }), proof(4)]), error => {
    assert.match(error.message, /entries\[0\].*帧 5 .*eventIds.*elementIds.*UI01="放大"/);
    assert.match(error.message, /帧 1 .*interfaceIds.*仅由事件关联.*EV001\(E01\)/);
    assert.match(error.message, /帧 4 .*三组均填/);
    return true;
  });
  assert.throws(() => parse([proof(5, 'support', { state: '放' })]), /逐字.*帧 5 可用 UI01="放大"/);
  assert.equal(parse([proof(5)]).entries[0].evidenceCheck, 'same-frame-quotes');
});

test('gameplay requires verified observations and separates scope, status, conflicts and evidence', () => {
  const inputs = exampleInputs();
  const catalog = gameplayCatalog(video, inputs);
  const parse = (rules, frames = seen, times = timeline) => gameplayMaterial(JSON.stringify({ entries: rules }), video, catalog, times, frames);
  const data = parse([...entries, corrected]);
  assert.deepEqual(data.entries[0].origin, { kind: 'model', independentlyVerified: false });
  assert.equal(data.entries[0].evidenceCheck, 'same-frame-quotes');
  assert.equal(data.entries[3].evidenceCheck, 'separate-events');
  assert.equal(data.entries[0].observations[0].stateOrigin, 'model');
  assert.throws(() => gameplayMaterial(JSON.stringify({ entries, sourceSha256: video.id }), video, catalog, timeline, seen), /字段/);
  assert.throws(() => parse(entries.with(0, { ...controls, origin: { kind: 'human' } })), /字段/);
  assert.throws(() => parse(entries.with(0, { ...controls, observations: [proof(0, 'support', { stateOrigin: 'human' })] })), /字段/);
  const different = { ...inputs, interface: { ...inputs.interface, text: JSON.stringify({
    ...JSON.parse(inputs.interface.text), sourceSha256: video.id,
  }) } };
  assert.throws(() => gameplayCatalog(video, different, undefined, 'c'.repeat(64)), /录像内容/);
  assert.deepEqual(data.entries.map(item => item.status), ['confirmed', 'hypothesis', 'unknown', 'confirmed', 'refuted']);
  assert.deepEqual(data.entries[1].observations.map(obs => obs.kind), ['support', 'counter']);
  assert.equal(data.entries[1].observations[1].segment.index, 2);
  assert.equal(data.entries[1].observations[1].interface[0].text, '放大');
  const uncatalogued = proof(3, 'counter', { interfaceIds: [], state: '额外反例' });
  const mixed = { ...interaction, observations: [proof(0), uncatalogued] };
  assert.equal(parse(entries.with(1, mixed)).entries[1].observations[1].timeUs, 300000);
  assert.throws(() => parse(entries.with(1, { ...mixed, status: 'confirmed', basis: 'text' })), /冲突/);
  assert.throws(() => parse(entries.with(1, { ...mixed, status: 'refuted', observations: [uncatalogued] })), /引用/);
  const changeControl = patch => parse([{ ...controls, ...patch }, ...entries.slice(1)]);
  for (const patch of [{ category: 'constructor' }, { category: 'other' }, { claim: ' ' }, { id: 'R000' }, { status: 'ok' },
    { status: 'refuted' }, { basis: 'inference' }, { basis: 'pattern' }, { check: '' }, { scope: '' }, { observations: [] },
    { observations: [proof(9)] }, { observations: [proof(0), proof(5, 'support', { state: '错字' })] }, { observations: [proof(0), proof(0)] }, { observations: [proof(0), proof(5, 'counter')] },
    { observations: [proof(0, 'context')] }, { status: 'hypothesis', observations: [] },
    { basis: 'pattern', observations: [change(1, 'EV001'), change(2, 'EV001')] }]) {
    assert.throws(() => changeControl(patch), /说明书无效/);
  }
  for (const patch of [{ frame: -1 }, { frame: 1.5 }, { frame: '0' }, { frame: 10 }, { frame: null }, { frame: 2 },
    { eventIds: ['EV002'] }, { interfaceIds: ['UI02'] }, { elementIds: ['E02'] }, { interfaceIds: ['UI01', 'UI01'] },
    { interfaceIds: [] }, { state: '未出现的字' }, { eventIds: ['E01'] }, { state: '' }, { kind: 'other' }, { timeUs: 0 }, { materialId: 'other' }]) {
    assert.throws(() => changeControl({ observations: [{ ...proof(0), ...patch }] }), /说明书无效/);
  }
  assert.throws(() => parse(entries.slice(1)), /四类/);
  assert.throws(() => parse([...entries, controls]), /重复/);
  assert.throws(() => parse(entries, new Map()), /未实际取帧/);
  assert.throws(() => parse(entries, new Map(seen).set(7, 700001)), /时码/);
  assert.throws(() => parse(entries, new Map([...seen].filter(([frame]) => frame !== 7))), /帧 7/);
  assert.throws(() => parse(entries, new Map(seen).set(7, 1000000), timeline.with(7, 1000000)), /帧 7/);
  for (const key of ['elements', 'segments', 'interface']) {
    assert.throws(() => gameplayCatalog(video, { ...inputs, [key]: { ...inputs[key], version: 2 } }), /版本/);
    assert.throws(() => gameplayCatalog(video, { ...inputs, [key]: { ...inputs[key], id: 'another' } }), /版本/);
  }
  const events = JSON.parse(inputs.events.text);
  delete events.sources.interface;
  const read = () => gameplayCatalog(video, { ...inputs, events: { ...inputs.events, text: JSON.stringify(events) } });
  assert.doesNotThrow(read);
  events.entries[0].interface.push({ id: 'UI01', name: panel.name });
  assert.throws(read, /引用/);
});

const omittedQuote = { ...controls, observations: [proof(0, 'support', { interfaceIds: [], state: '错字' }), proof(5)] };
const contradiction = { ...controls, category: 'interactions', status: 'refuted', observations: [proof(0, 'counter')] };

test('only a repaired model draft can drop mismatched references without borrowing evidence', () => {
  const catalog = gameplayCatalog(video, exampleInputs());
  const wrong = { ...controls, observations: [
    proof(0, 'support', { eventIds: ['EV002'], interfaceIds: ['UI01', 'UI99'] }),
    proof(1, 'context', { elementIds: ['E01'], interfaceIds: [], state: '色块变暗' }),
  ] };
  const text = JSON.stringify({ entries: entries.with(0, wrong) });
  assert.throws(() => gameplayMaterial(text, video, catalog, timeline, seen), /引用/);
  const data = gameplayMaterial(text, video, catalog, timeline, seen, { afterRepair: true });
  assert.deepEqual(data.adjustments, { droppedRules: 0, unknownRules: 0, droppedReferences: 3 });
  const first = data.entries[0];
  assert.equal(first.status, 'confirmed');
  assert.equal(first.evidenceCheck, 'same-frame-quotes');
  assert.deepEqual(first.observations.map(o => [o.frame, o.kind, o.events, o.elements, o.interface.map(ui => ui.id)]),
    [[0, 'support', [], [], ['UI01']], [1, 'context', [], [], []]]);
  assert.throws(() => reviseGameplay('parent', data, catalog, { ...edit, rule: wrong }), /引用/);
});

test('repaired gameplay keeps conflicting observations, isolates malformed rules and still requires a usable manual', () => {
  const catalog = gameplayCatalog(video, exampleInputs());
  const observed = new Map(seen);
  observed.delete(3);
  const parse = rows => gameplayMaterial(JSON.stringify({ entries: rows }), video, catalog, timeline, observed, { afterRepair: true });
  const conflict = { ...interaction, status: 'confirmed', basis: 'text' };
  const single = { ...loop, observations: [change(1, 'EV001')] };
  const unseen = { ...controls, claim: '反例未取帧', observations: [proof(0), proof(3, 'counter', { interfaceIds: [] })] };
  const malformed = { ...controls, claim: '反例结构无效', observations: [proof(0), proof(5, 'counter', { state: '' })] };
  const data = parse([controls, conflict, unseen, malformed, goal, single]);
  assert.deepEqual(data.adjustments, { droppedRules: 2, unknownRules: 2, droppedReferences: 0 });
  assert.deepEqual(data.entries.map(r => r.claim), entries.map(r => r.claim));
  assert.equal(data.entries[0].status, 'confirmed');
  for (const index of [1, 3]) {
    const item = data.entries[index];
    assert.equal(item.status, 'unknown');
    assert.equal(item.basis, 'inference');
    const expected = index === 1 ? conflict : single;
    const evidence = o => [o.frame, o.kind, o.state];
    assert.deepEqual(item.observations.map(evidence), expected.observations.map(evidence));
  }
  assert.throws(() => parse([unseen, interaction, goal, loop]), /四类/);
  assert.throws(() => parse([omittedQuote, conflict, { ...single, category: 'goals', claim: '目标' }, single]), /说明书无效/);
  assert.throws(() => parse(entries.with(1, contradiction)), /合并/);
});

test('every text support needs its own nonempty same-frame quote, including human edits', () => {
  const catalog = gameplayCatalog(video, exampleInputs());
  const parse = first => gameplayMaterial(JSON.stringify({ entries: entries.with(0, first) }), video, catalog, timeline, seen);
  const parent = parse(controls);
  for (const rule of [omittedQuote, { ...controls, observations: [proof(0), proof(9)] },
    { ...controls, observations: [proof(0, 'support', { state: '错字' }), proof(5)] }]) {
    assert.throws(() => parse(rule), /逐字/);
    assert.throws(() => reviseGameplay('parent', parent, catalog, { ...edit, rule }), /逐字/);
  }
  for (const text of [null, '', '  ', '未知', '30\nREMAIN\n未知']) {
    const inputs = exampleInputs();
    const ui = JSON.parse(inputs.interface.text);
    ui.entries[0].observations[0].text = text;
    inputs.interface.text = JSON.stringify(ui);
    const bad = { ...controls, observations: [proof(0, 'support', { state: text?.trim() || '未知' }), proof(5)] };
    assert.match(gameplayReferenceGuide(gameplayCatalog(video, inputs)), /^0: .* UI01$/m);
    assert.throws(() => gameplayMaterial(JSON.stringify({ entries: entries.with(0, bad) }),
      video, gameplayCatalog(video, inputs), timeline, seen), /逐字/);
  }
  const changed = reviseGameplay('parent', parent, catalog, { ...edit, rule: { ...controls, reason: '只改判断理由' } });
  assert.equal(changed.entries[0].origin.kind, 'human');
  assert.equal(changed.entries[0].observations[0].stateOrigin, 'model');
  const context = { ...omittedQuote, observations: [proof(0, 'context', { interfaceIds: [] }), proof(5)] };
  assert.doesNotThrow(() => parse(context));
  assert.doesNotThrow(() => parse({ ...omittedQuote, status: 'hypothesis' }));
});

test('a disputed claim cannot be split across categories in one scope', () => {
  const catalog = gameplayCatalog(video, exampleInputs());
  const parse = second => gameplayMaterial(JSON.stringify({ entries: entries.with(1, second) }), video, catalog, timeline, seen);
  const parent = parse(interaction);
  assert.throws(() => parse(contradiction), /合并/);
  assert.throws(() => reviseGameplay('parent', parent, catalog, { ...edit, ruleId: 'R002', rule: contradiction }), /合并/);
  assert.doesNotThrow(() => parse({ ...contradiction, scope: '另一处' }));
});

test('pinned inputs include valid event references and reject stale upstream recording snapshots', () => {
  const inputs = exampleInputs();
  const events = JSON.parse(inputs.events.text);
  const copy = first => ({ ...inputs, events: { ...inputs.events, text: JSON.stringify({
    ...events, entries: events.entries.with(0, { ...events.entries[0], ...first }),
  }) } });
  for (const patch of [{ id: 'EV002' }, { elements: [] }, { elements: [{ id: 'E91' }] },
    { elements: [{ id: 'E01', name: '错误名称' }] }, { interface: [{ id: 'UI01', name: '错误名称' }] },
    { observations: [] }, { observations: events.entries[0].observations.toReversed() }]) {
    assert.throws(() => gameplayCatalog(video, copy(patch)), /引用/);
  }
  const all = { ...inputs, description: { ...inputs.elements, type: 'description', id: 'description-id', text: '文字' } };
  for (const [key, item] of Object.entries(all)) {
    assert.throws(() => gameplayCatalog(video, { ...all, [key]: { ...item, version: 0 } }), /物料/);
    assert.throws(() => gameplayCatalog(video, { ...all, [key]: { ...item, video: { ...video, id: 'b'.repeat(64) } } }), /物料/);
    assert.throws(() => gameplayCatalog(video, { ...all, [key]: { ...item, video: { ...video, sourceSha256: 'b'.repeat(64) } } },
      undefined, 'c'.repeat(64)), /录像内容/);
  }
});

test('text as a basis requires a transcript for the relevant side of the claim', () => {
  const catalog = gameplayCatalog(video, exampleInputs());
  const parse = first => gameplayMaterial(JSON.stringify({ entries: entries.with(0, first) }), video, catalog, timeline, seen);
  const parent = parse(controls);
  const counter = { ...change(1, 'EV001'), kind: 'counter' };
  const invalid = { ...corrected, observations: [counter] };
  for (const rule of [invalid, { ...invalid, observations: [counter, proof(5, 'counter')] },
    { ...invalid, observations: [proof(5, 'counter', { state: '文字不匹配' })] },
    { ...invalid, status: 'hypothesis', observations: [change(1, 'EV001')] },
    { ...invalid, status: 'unknown', observations: [] }]) {
    assert.throws(() => parse(rule), /逐字/);
    assert.throws(() => reviseGameplay('parent', parent, catalog, { ...edit, rule }), /逐字/);
  }
  assert.equal(parse(corrected).entries[0].evidenceCheck, 'same-frame-quotes');
  assert.doesNotThrow(() => parse({ ...invalid, basis: 'pattern' }));
});

test('a video alone cannot run gameplay in an external adapter', async () => {
  const flow = testbenchFlows.get(GAMEPLAY_TEST);
  for (const materials of [undefined, {}, { segments: {}, elements: {}, events: {} }]) {
    await assert.rejects(flow.run({ video, materials }), /固定版本/);
  }
});

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'testbench-gameplay-'));
  const dir = join(root, 'video-library');
  const path = join(dir, video.id + '.mp4');
  let db;
  let store;
  const restart = async () => {
    db?.close();
    db = new DatabaseSync(join(root, 'history.sqlite'));
    store = new Testbench(db, new VideoLibrary(db, dir), new ModelCatalog(db), root);
    await store.recover();
    return store;
  };
  t.after(async () => {
    db?.close();
    delete process.env.TOTOLOOK_TEST_TIMES;
    delete process.env.TOTOLOOK_TEST_OBSERVATION;
    await rm(root, { force: true, recursive: true });
  });
  await restart();
  await mkdir(dir);
  await promisify(execFile)('ffmpeg', ['-v', 'error', '-nostdin', '-f', 'lavfi', '-i', 'testsrc2=s=128x96:r=10',
    '-t', '1', '-c:v', 'libx264', path]);
  db.prepare('INSERT INTO library_videos (id, file_name, alias, byte_size, duration_ms, mime) VALUES (?, ?, ?, 8, 1000, ?)')
    .run(video.id, '样片.mp4', '样片', 'video/mp4');
  process.env.TOTOLOOK_TEST_TIMES = JSON.stringify(timeline.map(time => (time / 1e6).toFixed(1) + 's'));
  const config = id => store.state().tests.find(test => test.id === id).config;
  const finish = async id => {
    for (let i = 0; i < 400; i++) {
      const run = await store.run(id);
      if (!run.pending) return run;
      await delay(25);
    }
    assert.fail('模拟运行超时');
  };
  const start = async (testId, reply, selected = {}, draft = config(testId)) => {
    process.env.TOTOLOOK_TEST_OBSERVATION = typeof reply === 'string' ? reply : JSON.stringify(reply);
    const run = await store.start(randomUUID(), {
      testId, config: draft, videoIds: [video.id], materialIds: { [video.id]: selected },
    }, signal);
    return finish(run.id);
  };
  const result = async run => {
    assert.equal(run.complete, 1, run.items[0].error);
    return store.description(run.items[0].id);
  };
  async function upstream() {
    const segments = await result(await start(SEGMENT_TEST, { segments: [{ startMs: 0, title: '菜单', summary: '定位' }] }));
    const elements = await result(await start(ELEMENT_TEST, { entries: [icon] }));
    const ui = await result(await start(INTERFACE_TEST, { entries: [panel] }));
    const sources = { segments: segments.id, elements: elements.id, interface: ui.id };
    const events = await result(await start(EVENT_TEST, { events: [event(1), event(7)] }, sources));
    return { ...sources, events: events.id };
  }
  const selected = await upstream();
  const workspace = id => join(root, 'testbench-sessions', id, 'workspace');
  return { store, restart, selected, start, finish, result, config, path, workspace, upstream, db: () => db };
}

test('gameplay rejects mismatches before queuing, fails on partial reads, archives exact versions and verifies retries', async t => {
  const { store, selected, start, finish, config, result, workspace } = await fixture(t);
  const original = config(GAMEPLAY_TEST);
  const newer = await result(await start(ELEMENT_TEST, { entries: [icon] }));
  const count = store.runs().length;
  for (const patch of [{ interface: undefined }, { segments: undefined }, { events: selected.interface }, { elements: newer.id }]) {
    await assert.rejects(start(GAMEPLAY_TEST, { entries }, { ...selected, ...patch }), /版本/);
  }
  assert.equal(store.runs().length, count);
  const long = await result(await start(VIDEO_READING_TEST, '长'.repeat(13000)));
  const partial = await start(GAMEPLAY_TEST, { entries }, { ...selected, description: long.id });
  assert.match(partial.items[0].error, /完整读取 materials\/description.md/);
  assert.equal(partial.items[0].workspaces[0].reads.find(r => r.path.endsWith('description.md')).pages, 2);
  for (const [index, invalid, pattern] of [[0, omittedQuote, /逐字/], [1, contradiction, /合并/]]) {
    const rejected = await start(GAMEPLAY_TEST, { entries: entries.with(index, invalid) }, selected);
    assert.match(rejected.items[0].error, pattern);
  }
  const failed = await start(GAMEPLAY_TEST, { entries: [controls] }, selected);
  assert.equal(failed.failed, 1);
  assert.equal(store.descriptions(original.outputShelf, 1).items.length, 0);
  const id = failed.items[0].id;
  const retry = randomUUID();
  process.env.TOTOLOOK_TEST_OBSERVATION = JSON.stringify({ entries });
  store.retry(failed.id, id, retry, signal);
  const manual = await result(await finish(failed.id));
  assert.equal(manual.version, 1);
  assert.equal(manual.playbackSha256, manual.gameplay.sourceSha256);
  assert.equal(manual.rawReply, process.env.TOTOLOOK_TEST_OBSERVATION);
  assert.equal(manual.workspaces.length, 2);
  assert.equal(manual.workspaces[1].reads.length, 5);
  assert.deepEqual(JSON.parse(manual.text), manual.gameplay);
  assert.equal(await readFile(join(workspace(retry), 'results/gameplay.json'), 'utf8'), manual.text);
  for (const [key, materialId] of Object.entries(selected)) {
    assert.equal(manual.gameplay.sources[key].materialId, materialId);
    assert.equal(await readFile(join(workspace(retry), 'materials', key + '.json'), 'utf8'), (await store.description(materialId)).text);
  }
  assert.match(manual.prompts.initialPrompt, /反例/);
  assert.doesNotMatch(manual.prompts.initialPrompt + manual.prompts.systemPrompt, /果冻迷宫|开炮|放星星|检视|2232/);
  assert.ok(await store.image(id, video.id, 0));
  assert.equal(await store.image(id, video.id, 9), undefined);
  assert.equal(await store.image(id, 'b'.repeat(64), 0), undefined);
  const description = await result(await start(VIDEO_READING_TEST, '辅助定位'));
  const next = await result(await start(GAMEPLAY_TEST, { entries }, { ...selected, description: description.id }));
  assert.equal(next.gameplay.sources.description.materialId, description.id);
  assert.equal(next.workspaces[0].reads.length, 6);
});

test('historic event titles stay unverified in the manual, editor, revision and downstream copy', async t => {
  const { store, selected, start, result, db, workspace } = await fixture(t);
  const raw = JSON.parse((await store.description(selected.events)).text);
  const entry = raw.entries[0];
  entry.title = '玩家必然获胜';
  entry.observations[1].state = '由于按下向上键，已经确认取得胜利';
  delete entry.titleStatus;
  delete entry.verification;
  for (const obs of entry.observations) delete obs.stateStatus;
  const historical = JSON.stringify(raw);
  db().prepare('UPDATE testbench_descriptions SET text = ? WHERE id = ?').run(historical, selected.events);
  const manual = await result(await start(GAMEPLAY_TEST, { entries }, selected));
  const upstream = JSON.parse(await readFile(join(workspace(manual.id), 'materials/events.json'), 'utf8')).entries[0];
  assert.equal(upstream.titleStatus, 'unverified_model_text');
  assert.equal(upstream.observations[1].stateStatus, 'unverified_model_text');
  for (const key of ['input', 'causality', 'outcome']) assert.equal(upstream.verification[key], 'unknown');
  assert.match(manual.workspaces[0].index, /模型转述/);
  assert.match(manual.prompts.initialPrompt, /模型转述/);
  const expected = { id: entry.id, name: entry.title, titleStatus: 'unverified_model_text' };
  const revised = await store.description((await store.revise(manual.id, randomUUID(), edit)).id);
  for (const detail of [manual, revised]) {
    assert.deepEqual(detail.gameplay.entries[3].observations[0].events[0], expected);
    assert.deepEqual(detail.review.frames.find(item => item.frame === 1).events[0], expected);
    assert.equal(detail.gameplay.entries[2].status, 'unknown');
  }
  const base = testbenchFlows.get(VIDEO_READING_TEST);
  const reader = { ...base, id: 'gameplay-event-reader', inputs: [base.inputs[0],
    { key: 'gameplay', type: 'gameplay', required: true, purpose: '玩法说明书' }] };
  testbenchFlows.set(reader.id, reader);
  t.after(() => testbenchFlows.delete(reader.id));
  const downstream = await result(await start(reader.id, '读取证据', { gameplay: revised.id }));
  const copy = JSON.parse(await readFile(join(workspace(downstream.id), 'materials/gameplay.json'), 'utf8'));
  assert.deepEqual(copy.entries[3].observations[0].events[0], expected);
  assert.match(downstream.workspaces[0].index, /待核实的模型标题/);
  assert.equal(db().prepare('SELECT text FROM testbench_descriptions WHERE id = ?').get(selected.events).text, historical);
});

test('edits append immutable versions, keep downstream inputs and repeatable video-scoped scoring through restart', async t => {
  const { store, selected, start, restart, finish, result, workspace, path } = await fixture(t);
  const original = await result(await start(GAMEPLAY_TEST, { entries }, selected));
  const base = testbenchFlows.get(VIDEO_READING_TEST);
  const downstream = { ...base, id: 'gameplay-reader', inputs: [base.inputs[0],
    { key: 'gameplay', type: 'gameplay', required: true, purpose: '玩法说明书' }] };
  testbenchFlows.set(downstream.id, downstream);
  t.after(() => testbenchFlows.delete(downstream.id));
  const read = id => start(downstream.id, '读取说明书', { gameplay: id }).then(result);
  const earlier = await read(original.id);
  for (const patch of [{ author: '' }, { note: '' }, { ruleId: 'R999' }, { rule: controls }, { rule: { ...corrected, observations: [] } },
    { rule: { ...controls, observations: [proof(8)] } }, { rule: { ...controls, observations: [proof(4)] } },
    { rule: { ...goal, status: 'confirmed' } }, { rootId: original.id }]) {
    await assert.rejects(store.revise(original.id, randomUUID(), { ...edit, ...patch }), /说明书无效/);
  }
  await assert.rejects(store.revise(original.id, randomUUID(), { ...edit, rule: omittedQuote }), /逐字/);
  await assert.rejects(store.revise(original.id, randomUUID(), { ...edit, ruleId: 'R002', rule: contradiction }), /合并/);
  await assert.rejects(store.revise(original.id, randomUUID(), { ...edit, rule: { ...corrected, origin: { kind: 'human' } } }), /字段/);
  await assert.rejects(store.revise(selected.events, randomUUID(), edit), /找不到/);
  const key = randomUUID();
  const [saved, duplicate] = await Promise.all([store.revise(original.id, key, edit), store.revise(original.id, key, edit)]);
  assert.deepEqual(duplicate, saved);
  await assert.rejects(store.revise(original.id, key, { ...edit, note: '更改请求' }), /已使用/);
  await assert.rejects(store.revise(original.id, randomUUID(), edit), /已有人工修订/);
  const revised = await store.description(saved.id);
  assert.equal(revised.version, 2);
  assert.equal(revised.parentId, original.id);
  assert.equal(revised.prompts, null);
  assert.equal(revised.legacy, false);
  assert.equal(revised.rawReply, undefined);
  assert.deepEqual(revised.workspaces, []);
  assert.deepEqual(revised.dependencies, original.dependencies);
  assert.ok(revised.gameplay.revision.createdAt);
  assert.equal(revised.gameplay.revision.author, edit.author);
  assert.equal(revised.gameplay.revision.note, edit.note);
  assert.deepEqual(revised.review.previous, original.gameplay.entries[0]);
  assert.equal(revised.gameplay.entries[0].claim, corrected.claim);
  assert.equal((await store.run(original.runId)).items.length, 1);
  assert.equal((await store.run(original.runId)).items[0].id, original.id);
  assert.equal((await store.description(original.id)).review.successorId, saved.id);
  assert.equal((await store.description(original.id)).text, original.text);
  assert.deepEqual(await store.image(saved.id, video.id, 5), await store.image(original.id, video.id, 5));
  assert.equal(await store.image(saved.id, video.id, 9), undefined);
  const later = await read(saved.id);
  assert.match(later.workspaces[0].index, /人工修订/);
  assert.ok(later.workspaces[0].index.includes(original.id));
  for (const [target, item] of [[earlier, original], [later, revised]]) {
    assert.equal((await store.run(target.runId)).items[0].dependencies[0].material.id, item.id);
    assert.equal(await readFile(join(workspace(target.id), 'materials/gameplay.json'), 'utf8'), item.text);
  }
  const second = await store.revise(saved.id, randomUUID(), {
    ...edit, ruleId: 'R003', rule: { ...goal, reason: '缺少其他场景' }, author: '另一人',
  });
  const third = await read(second.id);
  const body = JSON.parse(await readFile(join(workspace(third.id), 'materials/gameplay.json'), 'utf8'));
  assert.equal(body.entries[0].origin?.author, edit.author);
  assert.equal(body.entries[2].origin.author, '另一人');
  assert.equal(body.entries[2].origin.parentId, saved.id);
  assert.deepEqual(body.entries[0].origin, { kind: 'human', ...revised.gameplay.revision });
  assert.equal(body.entries[1].origin.independentlyVerified, false);
  assert.equal(body.entries[0].observations[0].stateOrigin, 'human');
  assert.equal(body.entries[1].observations[0].stateOrigin, 'model');
  assert.match(third.workspaces[0].index, /模型判断未经独立确认/);
  assert.equal(body.sourceSha256, original.gameplay.sourceSha256);
  assert.equal(revised.gameplay.sourceSha256, original.gameplay.sourceSha256);
  const question = { name: '操作状态复验', ruleId: 'R001', model: original.model, required: ['分开两种提示'], optional: [] };
  const caseId = randomUUID();
  const before = store.state();
  for (const patch of [{ ruleId: 'R990' }, { scope: 'any' }, { required: [] }, { required: [' '] }]) {
    assert.throws(() => store.addGameplayCase(saved.id, randomUUID(), { ...question, ...patch }));
  }
  assert.deepEqual(store.addGameplayCase(saved.id, caseId, question), store.addGameplayCase(saved.id, caseId, question));
  assert.throws(() => store.addGameplayCase(saved.id, caseId, { ...question, name: '不同' }), /已使用/);
  assert.deepEqual(store.state(), before);
  const again = await restart();
  const current = await again.description(saved.id);
  assert.equal(current.text, revised.text);
  assert.equal(current.review.cases[0].materialId, saved.id);
  assert.equal(current.review.cases[0].scorer.questions[0].objectId, video.id);
  assert.deepEqual(again.rescoreOptions(selected.events), []);
  assert.throws(() => again.rescore(selected.events, randomUUID(), { scorerIds: ['case:' + caseId] }, signal), /打分器/);
  assert.deepEqual((await again.run(earlier.runId)).items[0].dependencies, earlier.dependencies);
  const generated = await result(await start(GAMEPLAY_TEST, { entries }, selected));
  assert.equal(generated.version, 4);
  for (const item of [original, revised, generated]) {
    const [option] = again.rescoreOptions(item.id);
    assert.equal(option.source, 'case');
    again.rescore(item.id, randomUUID(), { scorerIds: [option.id] }, signal);
    await finish(item.runId);
    const [score] = (await again.description(item.id)).scores;
    assert.equal(score.source, 'case');
    assert.equal(score.caseId, caseId);
    assert.equal(score.result.questions[0].criteria[0].standard, question.required[0]);
  }
  await rm(path);
  const extra = { ...edit, ruleId: null, rule: rule('controls', '图标含义', 'unknown', 'inference', [proof(9, 'context')]) };
  const last = await again.revise(second.id, randomUUID(), extra);
  const final = await (await restart()).description(last.id);
  assert.equal(final.videoAvailable, false);
  assert.equal(final.version, 5);
  assert.equal(final.gameplay.entries.at(-1).id, 'R005');
  assert.equal(final.gameplay.revision.parentId, second.id);
  assert.equal(final.gameplay.revision.rootId, original.id);
  assert.deepEqual(final.scores, []);
  assert.equal(final.review.frames.find(frame => frame.frame === 9).imageId, selected.interface);
  const restored = await restart();
  assert.deepEqual(await restored.image(last.id, video.id, 9), await restored.image(selected.interface, video.id, 9));
  await rm(join(workspace(original.id), 'evidence/0.jpg'));
  await assert.rejects(restored.revise(last.id, randomUUID(), { ...edit, rule: controls }), /归档截图/);
  assert.equal((await restored.description(last.id)).versions.length, 5);
});

test('a revision verifies all inherited evidence before publishing, including unchanged rules', async t => {
  const { store, start, result, selected, workspace } = await fixture(t);
  const root = await result(await start(GAMEPLAY_TEST, { entries }, selected));
  const image = join(workspace(root.id), 'evidence/0.jpg');
  const extra = { ...edit, ruleId: 'R003', rule: { ...goal, reason: '缺少其他场景' } };
  await rm(image);
  await assert.rejects(store.revise(root.id, randomUUID(), extra), /归档截图/);
  await writeFile(image, 'broken');
  await assert.rejects(store.revise(root.id, randomUUID(), extra), /归档截图/);
  assert.equal((await store.description(root.id)).versions.length, 1);
});

test('cases bind the archived bytes across same-ID frame rate changes, reimports, migration and restart', async t => {
  const { store, selected, start, restart, finish, result, path, upstream, db } = await fixture(t);
  const manual = inputs => start(GAMEPLAY_TEST, { entries }, inputs).then(result);
  const a = await manual(selected);
  const bytes = await readFile(path);
  const digest = createHash('sha256').update(bytes).digest('hex');
  assert.equal(a.gameplay.sourceSha256, digest);
  assert.equal(a.video.sourceSha256, digest);
  const firstFailure = await start(GAMEPLAY_TEST, { entries: [controls] }, selected);
  assert.equal(firstFailure.failed, 1);
  const failedItem = firstFailure.items[0];
  assert.equal(failedItem.video.sourceSha256, digest);
  const caseId = randomUUID();
  const question = { name: '第 5 帧', ruleId: 'R001', model: a.model, required: ['时间为 0.5 秒'], optional: [] };
  const choose = id => ({ scorerIds: ['case:' + id] });
  store.addGameplayCase(a.id, caseId, question);
  assert.throws(() => store.addGameplayCase(a.id, randomUUID(), question), /同名/);
  await rm(path);
  await promisify(execFile)('ffmpeg', ['-v', 'error', '-nostdin', '-f', 'lavfi', '-i', 'color=red:s=128x96:r=20',
    '-t', '1', '-c:v', 'libx264', path]);
  process.env.TOTOLOOK_TEST_TIMES = JSON.stringify(timeline.map(time => (time / 2e6).toFixed(2) + 's'));
  await assert.rejects(manual(selected), /内容不匹配/);
  const b = await manual(await upstream());
  assert.equal(b.video.sourceSha256, b.gameplay.sourceSha256);
  assert.equal(b.video.id, a.video.id);
  assert.equal(b.video.durationMs, a.video.durationMs);
  assert.equal(b.gameplay.entries[1].observations[1].timeUs, 250000);
  assert.equal(a.gameplay.entries[1].observations[1].timeUs, 500000);
  assert.notEqual(b.gameplay.sourceSha256, digest);
  assert.deepEqual(b.review.cases, []);
  const earlier = await store.description(a.id);
  assert.equal(earlier.sourceMismatch, true);
  assert.equal(earlier.videoAvailable, false);
  assert.equal(earlier.review.cases[0].sourceSha256, digest);
  assert.deepEqual(store.rescoreOptions(b.id), []);
  assert.throws(() => store.rescore(b.id, randomUUID(), choose(caseId), signal), /打分器/);
  const base = testbenchFlows.get(VIDEO_READING_TEST);
  const reader = { ...base, id: 'gameplay-digest-test', inputs: [base.inputs[0],
    { key: 'gameplay', type: 'gameplay', required: true, purpose: '玩法说明书' }] };
  testbenchFlows.set(reader.id, reader);
  t.after(() => testbenchFlows.delete(reader.id));
  await assert.rejects(start(reader.id, '读取说明书', { gameplay: a.id }), /内容不匹配/);
  const otherId = randomUUID();
  store.addGameplayCase(b.id, otherId, { ...question, required: ['时间为 0.25 秒'] });
  const revised = await store.revise(b.id, randomUUID(), edit);
  const again = await restart();
  process.env.TOTOLOOK_TEST_OBSERVATION = JSON.stringify({ entries });
  again.retry(firstFailure.id, failedItem.id, randomUUID(), signal);
  const blocked = await finish(firstFailure.id);
  assert.match(blocked.items[0].error, /恢复原文件或新建运行/);
  assert.deepEqual(blocked.items[0].workspaces, failedItem.workspaces);
  assert.equal(await again.description(failedItem.id), undefined);
  assert.deepEqual((await again.description(revised.id)).review.cases.map(item => item.id), [otherId]);
  assert.throws(() => again.rescore(revised.id, randomUUID(), choose(caseId), signal), /打分器/);
  assert.throws(() => again.rescore(a.id, randomUUID(), choose(otherId), signal), /打分器/);
  again.rescore(a.id, randomUUID(), choose(caseId), signal);
  await finish(a.runId);
  const [score] = (await again.description(a.id)).scores;
  assert.equal(score.result.questions[0].criteria[0].standard, question.required[0]);
  await rm(path);
  await writeFile(path, bytes);
  process.env.TOTOLOOK_TEST_TIMES = JSON.stringify(timeline.map(time => (time / 1e6).toFixed(1) + 's'));
  const retrySession = randomUUID();
  again.retry(firstFailure.id, failedItem.id, retrySession, signal);
  const retried = await result(await finish(firstFailure.id));
  assert.equal(retried.id, failedItem.id);
  assert.equal(retried.video.sourceSha256, digest);
  assert.equal(retried.gameplay.sourceSha256, digest);
  assert.equal(retried.workspaces.at(-1).sessionId, retrySession);
  assert.deepEqual(await again.image(retried.id, video.id, 0), await again.image(a.id, video.id, 0));
  const editRetry = await again.revise(retried.id, randomUUID(), edit);
  assert.deepEqual(await again.image(editRetry.id, video.id, 5), await again.image(a.id, video.id, 5));
  assert.equal((await again.description(editRetry.id)).playbackSha256, digest);
  assert.equal((await again.description(revised.id)).sourceMismatch, true);
  await assert.rejects(start(reader.id, '读取说明书', { gameplay: revised.id }), /内容不匹配/);
  const same = await manual(selected);
  assert.equal(same.gameplay.sourceSha256, digest);
  assert.equal((await again.description(a.id)).playbackSha256, digest);
  assert.deepEqual(same.review.cases.map(item => item.id), [caseId]);
  db().prepare("UPDATE testbench_descriptions SET text = json_remove(text, '$.sourceSha256') WHERE id = ?").run(a.id);
  assert.deepEqual((await again.description(same.id)).review.cases, []);
  assert.deepEqual(again.rescoreOptions(a.id), []);
  assert.throws(() => again.addGameplayCase(a.id, randomUUID(), question), /摘要/);
  assert.throws(() => again.rescore(a.id, randomUUID(), choose(caseId), signal), /打分器/);
  assert.equal((await again.description(a.id)).scores[0].caseId, caseId);
  db().exec('ALTER TABLE testbench_gameplay_cases DROP COLUMN source_sha256');
  const legacy = await restart();
  assert.deepEqual(legacy.rescoreOptions(b.id), []);
  assert.throws(() => legacy.addGameplayCase(b.id, otherId, { ...question, required: ['时间为 0.25 秒'] }), /已使用/);
  assert.throws(() => legacy.rescore(b.id, randomUUID(), choose(otherId), signal), /打分器/);
  assert.equal(db().prepare('SELECT count(*) AS n FROM testbench_gameplay_cases').get().n, 2);
});
