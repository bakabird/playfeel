import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { ELEMENT_TEST, EVENT_TEST, INTERFACE_TEST, LIBRARY_VIDEO_ENCODING, SEGMENT_TEST, VIDEO_READING_TEST } from '../dist/contracts.js';
import { createFrameReader } from '../scripts/experiment-video-frames.mjs';

process.env.TOTOLOOK_OMP = join(import.meta.dirname, 'fixtures/recognition-omp.mjs');
const { Testbench } = await import('../dist/server/testbench.js');
const { testbenchFlows } = await import('../dist/server/testbench-flows.js');
const { recognitionMaterial, withholdUnsupportedQuotes } = await import('../dist/server/testbench-recognition.js');
const { ModelCatalog } = await import('../dist/server/models.js');
const { VideoLibrary } = await import('../dist/server/library.js');

const first = 'a'.repeat(64);
const second = 'b'.repeat(64);
const signal = new AbortController().signal;
const video = { id: first, durationMs: 1000 };
const seen = new Map([[0, 0], [5, 500000]]);
const frame = { frame: 0, scene: '菜单', position: '左上角', state: '白色' };
const entry = { name: '菱形', appearance: '四角', role: '未知', representativeFrame: 0, observations: [frame] };
const element = { ...entry, name: '圆形', representativeFrame: 5, observations: [{ ...frame, frame: 5, state: '发亮' }, frame] };
const text = ' Move\n↑ <b> ';
const panel = { ...entry, name: '方向键', observations: [{ ...frame, text, teaching: 'Move\n↑' }] };
const serialize = (...entries) => JSON.stringify({ entries });
const segment = title => JSON.stringify({ segments: [{ startMs: 0, title, summary: '仅作定位' }] });

test('recognition assigns stable scoped IDs and rejects unusable evidence', () => {
  const parse = (value, type = 'elements') => recognitionMaterial(value, type, video, seen);
  const output = parse(serialize(entry, element));
  assert.deepEqual(parse(serialize(element, entry)), output);
  assert.deepEqual(output.entries.map(item => item.id), ['E01', 'E02']);
  assert.deepEqual(output.entries.find(item => item.name === '圆形').observations.map(item => item.timeUs), [0, 500000]);
  assert.equal(output.entries[0].role, '未知');
  const ui = parse(serialize(panel), 'interface').entries[0];
  assert.equal(ui.id, 'UI01');
  assert.equal(ui.observations[0].text, text);
  const quote = { frame: 0, quote: 'Move' };
  assert.deepEqual(parse(serialize({ ...panel, role: quote }), 'interface').entries[0].role, quote);
  for (const input of ['bad', '{}', serialize(), serialize(panel),
    serialize({ ...entry, appearance: '' }), serialize({ ...entry, id: 'E01' }), serialize({ ...entry, observations: [] }),
    serialize({ ...entry, representativeFrame: 5 }), ...[-1, 1.5, 1, '0', null].map(index =>
      serialize({ ...entry, observations: [{ ...frame, frame: index }] })),
    ...[{ timeUs: 500000 }, { image: '../file' }, { position: ' ' }, { state: null }].map(patch =>
      serialize({ ...entry, observations: [{ ...frame, ...patch }] }))]) {
    assert.throws(() => parse(input), /识别结果无效/);
  }
  for (const input of [entry, { ...panel, observations: [{ ...frame, text: '' }] }]) {
    assert.throws(() => parse(serialize(input), 'interface'), /识别结果无效/);
  }
  assert.throws(() => recognitionMaterial(serialize(entry), 'elements', video, new Map([[0, 1000000]])), /有效取帧/);
});

test('same-frame citations retain their source without copying text across objects or using adjacent frames', () => {
  const quote = 'Wow, you protected your little turret!';
  const role = { frame: 0, quote };
  const target = { ...entry, name: '青色炮塔', role, observations: [{ ...frame, text: '原有标签' }] };
  const source = { ...entry, name: '白色对白框', observations: [{ ...frame, text: quote }] };
  const parse = (...rows) => recognitionMaterial('识别完成\n```json\n' + serialize(...rows) + '\n```\n以上为观察。', 'elements', video, seen);
  const result = parse(target, source);
  assert.deepEqual(result, parse(source, target));
  const item = result.entries.find(row => row.name === target.name);
  const origin = result.entries.find(row => row.name === source.name);
  assert.deepEqual(item.role, { ...role, sourceEntryId: origin.id });
  assert.equal(item.observations[0].text, '原有标签');
  assert.equal(withholdUnsupportedQuotes(result), false);
  origin.observations[0].text = '未知';
  assert.equal(withholdUnsupportedQuotes(result), true);
  assert.equal(item.role, '未知');
  const local = parse({ ...target, observations: [{ ...frame, text: quote }] }, source);
  assert.deepEqual(local.entries.find(row => row.name === target.name).role, role);
  for (const other of [{ ...source, appearance: '' }, { ...source, representativeFrame: 5,
    observations: [{ ...frame, frame: 5, text: quote }] }]) {
    assert.equal(parse(target, other).entries.find(row => row.name === target.name).role, '未知');
  }
  const wrongFrame = parse({ ...target, role: { frame: 5, quote } },
    { ...source, representativeFrame: 5, observations: [{ ...frame, frame: 5, text: quote }] });
  assert.equal(wrongFrame.entries.find(row => row.name === target.name).role, '未知');
});

test('a standalone unknown line cannot supply even part of a quote in another entry', () => {
  const source = { ...entry, observations: [{ ...frame, text: '30\r\nREMAIN\r\n 未知 \r\nROOM' }] };
  function role(quote) {
    const target = { ...entry, name: '数字', role: { frame: 0, quote } };
    const data = recognitionMaterial(serialize(source, target), 'elements', video, seen);
    return data.entries.find(row => row.name === '数字').role;
  }
  assert.equal(role('知'), '未知');
  assert.equal(role('REMAIN\r\n 未'), '未知');
  assert.equal(role('30\r\nREMAIN').quote, '30\r\nREMAIN');
  assert.equal(role('ROOM').quote, 'ROOM');
});

test('recognition discards only unusable entries and observations and reports partial results', () => {
  const incomplete = { ...entry, observations: [{ ...frame, frame: 81 }] };
  const survivor = { ...entry, role: '敌方', observations: [frame, frame, { ...frame, frame: 77 }] };
  const result = recognitionMaterial(serialize(incomplete, survivor, entry, element), 'elements', video, seen);
  assert.deepEqual(result.entries, recognitionMaterial(serialize(entry, element), 'elements', video, seen).entries);
  assert.deepEqual(result.adjustments, { droppedEntries: 2, droppedObservations: 2, unknownRoles: 1, unknownTeachings: 0 });
  const other = { ...panel, name: '按钮', role: { frame: 0, quote: 'Move' }, observations: [{ ...frame, text: null, teaching: 'Move' }] };
  const ui = recognitionMaterial(serialize(panel, other), 'interface', video, seen);
  const button = ui.entries.find(row => row.name === '按钮');
  assert.equal(button.role.sourceEntryId, ui.entries.find(row => row.name === panel.name).id);
  assert.equal(button.observations[0].teaching, '未知');
  assert.equal(ui.adjustments.unknownTeachings, 1);
  assert.equal(withholdUnsupportedQuotes(ui), false);
});

test('recognition identifies every mismatched representative frame in reply order with item-specific choices', () => {
  const other = { ...element, observations: [element.observations[0]] };
  const reply = serialize({ ...other, representativeFrame: 0 }, { ...entry, representativeFrame: 5 });
  assert.throws(() => recognitionMaterial(reply, 'elements', video, seen),
    /第 1 条.*representativeFrame 为 0，可选 5。[\s\S]*第 2 条.*representativeFrame 为 5，可选 0。/);
  assert.equal(recognitionMaterial(serialize(other, entry), 'elements', video, seen).entries.length, 2);
});

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'totolook-recognition-'));
  const videos = join(dir, 'video-library');
  const dbPath = join(dir, 'history.sqlite');
  let db;
  let store;
  let library;
  const restart = async () => {
    db?.close();
    db = new DatabaseSync(dbPath);
    library = new VideoLibrary(db, videos);
    store = new Testbench(db, library, new ModelCatalog(db), dir);
    await store.recover();
    return store;
  };
  t.after(async () => {
    db.close();
    await rm(dir, { recursive: true, force: true });
  });
  await restart();
  await mkdir(videos);
  const path = id => join(videos, id + '.mp4');
  for (const id of [first, second]) {
    await promisify(execFile)('ffmpeg', ['-v', 'error', '-nostdin', '-f', 'lavfi', '-i',
      id === first ? 'testsrc2=s=128x96:r=10' : 'color=c=blue:s=128x96:r=10', '-t', '1', '-c:v', 'libx264', path(id)]);
    db.prepare('INSERT INTO library_videos (id, file_name, alias, byte_size, duration_ms, mime) VALUES (?, ?, ?, 8, 1000, ?)')
      .run(id, '同名.mp4', '同名', 'video/mp4');
  }
  const config = id => store.state().tests.find(test => test.id === id).config;
  const finish = async ({ id }) => {
    for (let attempt = 0; attempt < 400; attempt++) {
      const run = await store.run(id);
      if (!run.pending) return run;
      await delay(25);
    }
    assert.fail('等待模拟模型超时');
  };
  const start = async (testId, reply, options = {}) => {
    process.env.TOTOLOOK_TEST_OBSERVATION = reply;
    const value = { testId, config: config(testId), videoIds: [first], ...options };
    return finish(await store.start(randomUUID(), value, signal));
  };
  const result = async run => {
    assert.equal(run.complete, 1, run.items[0].error);
    return store.description(run.items[0].id);
  };
  const workspace = session => join(dir, 'testbench-sessions', session, 'workspace');
  return { store, db, dir, get library() { return library; }, restart, start, result, config, finish, path, workspace };
}

test('both tests pin same-video segments, preserve raw replies, score and hand JSON to a downstream read', async t => {
  const { store, config, start, result, workspace } = await fixture(t);
  const state = store.state();
  const mixed = store.createShelf('混合');
  for (const [id, name] of [[ELEMENT_TEST, '游戏元素图鉴'], [INTERFACE_TEST, '界面与教学信息']]) {
    assert.equal(state.shelves.find(shelf => shelf.id === config(id).outputShelf).name, name);
    assert.deepEqual(state.tests.find(test => test.id === id).inputs.map(input => input.type), ['video', 'segments']);
    await assert.rejects(start(id, '', { videoIds: [] }), /请选择要运行/);
  }
  const segments = await result(await start(SEGMENT_TEST, segment('第一版')));
  const inputs = { segments: segments.shelfId };
  const materialIds = { [first]: { segments: segments.id } };
  for (const [testId, reply, type] of [[ELEMENT_TEST, serialize(element), 'elements'], [INTERFACE_TEST, serialize(panel), 'interface']]) {
    const draft = { ...config(testId), inputShelves: inputs, outputShelf: mixed.id };
    draft.scorers = [{ name: '编号', enabled: true, model: draft.model, questions: [{ scope: 'any', required: ['有编号'], optional: [] }] }];
    const saved = await store.saveConfig(testId, draft);
    await assert.rejects(start(testId, reply, { config: saved, materialIds: { [second]: materialIds[first] }, videoIds: [second] }), /分段参考/);
    const output = await result(await start(testId, reply, { config: saved, materialIds }));
    assert.equal(output.type, type);
    assert.equal(output.video.id, output.recognition.videoId);
    assert.equal(output.rawReply, reply);
    assert.equal(output.scores[0].result.reason, output.recognition.entries[0].id);
    assert.equal(output.prompts.initialPrompt.includes('INDEX.md'), true);
    assert.equal(output.prompts.initialPrompt.includes(segments.text), false);
    assert.equal(output.dependencies[0].material.id, segments.id);
    assert.equal(output.workspaces[0].reads[1].success, true);
    assert.deepEqual(JSON.parse(output.text), output.recognition);
    assert.equal(await readFile(join(workspace(output.id), 'results', type + '.json'), 'utf8'), output.text);
    assert.equal(store.descriptions(mixed.id, 1, first, type).items[0].id, output.id);
    assert.ok((await store.image(output.id, first, 0)).length);
    if (type === 'interface') assert.equal(output.recognition.entries[0].observations[0].text, text);
  }
  const materials = store.descriptions(mixed.id, 1).items;
  assert.equal(materials.length, 2);
  const base = testbenchFlows.get(VIDEO_READING_TEST);
  const trial = { ...base, id: 'fixture-read', inputs: [base.inputs[0],
    ...materials.map(({ type }) => ({ type, key: type, purpose: type, required: true }))] };
  testbenchFlows.set(trial.id, trial);
  t.after(() => testbenchFlows.delete(trial.id));
  const shelves = { elements: mixed.id, interface: mixed.id };
  const selected = Object.fromEntries(materials.map(item => [item.type, item.id]));
  const options = { config: { ...config(trial.id), inputShelves: shelves } };
  await assert.rejects(start(trial.id, '', options), /选择对应/);
  const downstream = await result(await start(trial.id, '核对', { ...options, materialIds: { [first]: selected } }));
  for (const item of materials) {
    const path = 'materials/' + item.type + '.json';
    assert.ok(downstream.workspaces[0].reads.some(read => read.path === path && read.success));
    assert.equal(await readFile(join(workspace(downstream.id), path), 'utf8'), (await store.description(item.id)).text);
  }
});

test('failed or mismatched evidence does not publish and retry retains the pinned input across restart', async t => {
  const { store, restart, config, start, result, finish, workspace, db } = await fixture(t);
  const source = await result(await start(SEGMENT_TEST, segment('旧版')));
  const options = { config: { ...config(ELEMENT_TEST), inputShelves: { segments: source.shelfId } },
    materialIds: { [first]: { segments: source.id } } };
  const invalid = await start(ELEMENT_TEST, serialize({ ...entry, observations: [{ ...frame, frame: 6 }] }), options);
  assert.match(invalid.items[0].error, /有效取帧/);
  process.env.TOTOLOOK_TEST_BAD_TIME = '1';
  const failed = await start(ELEMENT_TEST, serialize(element), options);
  delete process.env.TOTOLOOK_TEST_BAD_TIME;
  const [item] = failed.items;
  assert.match(item.error, /复核/);
  assert.equal(await store.description(item.id), undefined);
  assert.equal(await store.image(item.id, first, 0), undefined);
  assert.equal(store.descriptions(options.config.outputShelf, 1).items.length, 0);
  await assert.rejects(readdir(workspace(item.id)), { code: 'ENOENT' });
  await start(SEGMENT_TEST, segment('新版'));
  db.prepare("UPDATE testbench_run_items SET status = 'running' WHERE id = ?").run(item.id);
  const restored = await restart();
  assert.match((await restored.run(failed.id)).items[0].error, /重启/);
  const session = randomUUID();
  process.env.TOTOLOOK_TEST_OBSERVATION = serialize(element);
  restored.retry(failed.id, item.id, session, signal);
  const retry = await result(await finish(failed));
  assert.equal(retry.version, 1);
  assert.deepEqual(retry.workspaces.map(attempt => attempt.files[0].materialId), [source.id, source.id]);
  assert.deepEqual((await readdir(join(workspace(session), 'evidence'))).sort(), ['0.jpg', '5.jpg']);
  const published = await result(await start(ELEMENT_TEST, serialize(element), options));
  assert.equal(published.version, 2);
  assert.deepEqual(retry.recognition, published.recognition);
  assert.ok((await (await restart()).image(item.id, first, 5)).length);
});

test('archived screenshots stay bound to the source and item after removal, replacement and restart', async t => {
  const { start, store, path, workspace, restart, library } = await fixture(t);
  const run = await start(ELEMENT_TEST, serialize(element), { videoIds: [first, second] });
  assert.equal(run.complete, 2, run.items[0].error);
  const images = [];
  for (const item of run.items) {
    const id = item.video.id;
    const image = await store.image(item.id, id, 5);
    const original = await createFrameReader(path(id))([{ timeUs: 510000 }], signal);
    assert.deepEqual(image, Buffer.from(original.content[1].data, 'base64'));
    assert.equal((await store.description(item.id)).recognition.entries[0].observations[1].timeUs, 500000);
    assert.equal(await store.image(item.id, id === first ? second : first, 5), undefined);
    assert.equal(await store.image(item.id, id, 1), undefined);
    assert.equal(await store.image(item.id, id, -1), undefined);
    assert.equal(item.dependencies.length, 0);
    images.push(image);
    await library.remove(id);
  }
  assert.notDeepEqual(images[0], images[1]);
  const restored = await restart();
  const [item] = run.items;
  const detail = await restored.description(item.id);
  assert.equal(detail.videoAvailable, false);
  assert.deepEqual(await restored.image(item.id, item.video.id, 5), images[0]);
  await assert.rejects(start(ELEMENT_TEST, serialize(element)), /移出/);
  const file = join(workspace(item.id), 'evidence/5.jpg');
  await rm(file);
  assert.equal(await restored.image(item.id, item.video.id, 5), undefined);
  await writeFile(file, images[1]);
  assert.equal(await restored.image(item.id, item.video.id, 5), undefined);
  assert.deepEqual(await restored.description(item.id), detail);
});

test('reuses an existing named shelf, rolls back failed publication and keeps a single version on rescore', async t => {
  const { db, dir, store, restart, workspace, config, start, result, finish } = await fixture(t);
  const shelf = config(INTERFACE_TEST).outputShelf;
  db.prepare('UPDATE testbench_shelves SET id = ? WHERE id = ?').run('custom', shelf);
  const current = new Testbench(db, new VideoLibrary(db, join(dir, 'video-library')), new ModelCatalog(db), dir);
  const draft = current.state().tests.find(test => test.id === INTERFACE_TEST).config;
  assert.equal(draft.outputShelf, 'custom');
  assert.equal(current.shelves().filter(item => item.name === '界面与教学信息').length, 1);
  draft.scorers = [{ name: '编号', enabled: true, model: draft.model, questions: [{ scope: 'any', required: ['有编号'], optional: [] }] }];
  db.exec("CREATE TRIGGER fail_publish BEFORE INSERT ON testbench_materials BEGIN SELECT RAISE(ABORT, 'stop'); END");
  const run = () => start(INTERFACE_TEST, serialize(panel), { config: draft });
  const failed = await run();
  assert.equal(failed.failed, 1);
  assert.equal(db.prepare('SELECT count(*) AS total FROM testbench_recognitions').get().total, 0);
  assert.equal(await store.description(failed.items[0].id), undefined);
  await assert.rejects(readdir(workspace(failed.items[0].id)), { code: 'ENOENT' });
  db.exec('DROP TRIGGER fail_publish');
  const restored = await restart();
  const good = await run();
  const output = await result(good);
  const options = restored.rescoreOptions(output.id);
  restored.rescore(output.id, randomUUID(), { scorerIds: [options[0].id] }, signal);
  const rescored = await result(await finish(good));
  assert.equal(rescored.version, 1);
  assert.deepEqual(rescored.scores.map(score => score.result.reason), ['UI01', 'UI01']);
  assert.deepEqual(rescored.versions, output.versions);
  assert.deepEqual(rescored.recognition, output.recognition);
});

function downstream(t, fixture, source) {
  const base = testbenchFlows.get(VIDEO_READING_TEST);
  const type = source.type;
  const id = 'check-' + type;
  const inputs = [base.inputs[0], { key: type, type, purpose: type, required: true }];
  const trial = { ...base, id, inputs };
  testbenchFlows.set(id, trial);
  t.after(() => testbenchFlows.delete(id));
  const config = { ...fixture.config(id), inputShelves: { [type]: source.shelfId } };
  const materialIds = { [first]: { [type]: source.id } };
  return { trial, run: () => fixture.start(id, '核对', { config, materialIds }) };
}

test('one wrapped object is accepted without repair and shared evidence survives handoff, but not a broken source', async t => {
  const f = await fixture(t);
  const role = { frame: 0, quote: '你保护了小炮台' };
  const dialog = { ...entry, name: '对白框', observations: [{ ...frame, text: role.quote + '！' }] };
  const raw = '已核对画面。\n```json\n' + serialize({ ...entry, role }, dialog, { ...element, representativeFrame: 8 }) + '\n```\n结束。';
  const output = await f.result(await f.start(ELEMENT_TEST, raw));
  assert.equal(output.rawReply, raw);
  assert.equal(output.workspaces[0].repair, undefined);
  const material = JSON.parse(output.text);
  const source = material.entries.find(row => row.name === dialog.name);
  const target = material.entries.find(row => row.name === entry.name);
  assert.deepEqual(target.role, { ...role, sourceEntryId: source.id });
  assert.equal(material.adjustments.droppedEntries, 1);
  assert.equal(output.unsupportedQuotes, false);
  const next = downstream(t, f, output);
  const result = await f.result(await next.run());
  assert.equal(await readFile(join(f.workspace(result.id), 'materials/elements.json'), 'utf8'), output.text);
  target.role.sourceEntryId = 'E99';
  f.db.prepare('UPDATE testbench_descriptions SET text = ? WHERE id = ?').run(JSON.stringify(material), output.id);
  assert.equal((await f.store.description(output.id)).unsupportedQuotes, true);
  await assert.rejects(next.run(), /文字依据/);
});

test('both recognition flows downgrade ungrounded fields and withhold invalid historical quotes', async t => {
  const f = await fixture(t);
  const role = { frame: 0, quote: '接触后必然获胜' };
  const quoted = { ...entry, role };
  const good = { ...quoted, observations: [{ ...frame, text: role.quote }] };
  const invalid = await f.result(await f.start(ELEMENT_TEST, serialize(quoted)));
  assert.equal(invalid.recognition.entries[0].role, '未知');
  assert.equal(invalid.recognition.adjustments.unknownRoles, 1);
  assert.equal(JSON.parse(invalid.rawReply).entries[0].role.quote, role.quote);
  assert.ok(!invalid.text.includes(role.quote));
  const badTeaching = { ...panel, observations: [{ ...frame, text: '未知', teaching: '知' }] };
  const bad = await f.result(await f.start(INTERFACE_TEST, serialize(badTeaching)));
  assert.equal(bad.recognition.entries[0].observations[0].teaching, '未知');
  assert.equal(bad.recognition.adjustments.unknownTeachings, 1);
  for (const kind of ['interface', 'elements']) {
    for (const text of [null, '未知', ' 未知\n', '仅有另一段文字']) {
      const sample = { ...entry, role: { frame: 0, quote: '知' },
        observations: [{ ...frame, text, ...(kind === 'interface' ? { teaching: '未知' } : {}) }, {
          ...frame, frame: 5, text: '可知', ...(kind === 'interface' ? { teaching: '未知' } : {}),
        }] };
      assert.equal(recognitionMaterial(serialize(sample), kind, video, seen).entries[0].role, '未知');
    }
  }
  const valid = await f.result(await f.start(ELEMENT_TEST, serialize(good)));
  assert.deepEqual(valid.recognition.entries[0].role, role);
  const ui = await f.result(await f.start(INTERFACE_TEST, serialize(panel)));
  for (const output of [valid, ui]) {
    const previous = JSON.parse(output.text);
    delete previous.sourceSha256;
    const observation = previous.entries[0].observations[0];
    if (output.type === 'elements') delete observation.text;
    else Object.assign(observation, { text: '未知', teaching: '知' });
    f.db.prepare('UPDATE testbench_descriptions SET text = ? WHERE id = ?').run(JSON.stringify(previous), output.id);
    const detail = await f.store.description(output.id);
    assert.equal(detail.unsupportedQuotes, true);
    assert.equal(detail.text, JSON.stringify(previous));
    assert.equal(detail.videoAvailable, true);
    const [current] = detail.recognition.entries;
    assert.equal(current.role, '未知');
    if (output.type === 'interface') assert.equal(current.observations[0].teaching, '未知');
    await assert.rejects(downstream(t, f, detail).run(), /文字依据/);
  }
});

test('same source ID with a new timebase blocks playback, stale ranges, handoff and retry but preserves archived evidence', async t => {
  const f = await fixture(t);
  const { db, library, store, dir, path, start, result, finish } = f;
  const sha = bytes => createHash('sha256').update(bytes).digest('hex');
  const generate = async (fps, target, color = 'green') => {
    await promisify(execFile)('ffmpeg', ['-v', 'error', '-y', '-nostdin', '-f', 'lavfi', '-i', 'color=c=blue:s=96x64:r=' + fps,
      '-vf', "drawbox=color=" + color + ":t=fill:enable='eq(n,91)'", '-t', '4', '-c:v', 'libx264', target]);
    return readFile(target);
  };
  const original = await generate(60, path(first));
  const replacement = join(dir, 'replacement.mp4');
  const recoded = await generate(30, replacement);
  db.prepare('UPDATE library_videos SET duration_ms = 4000, byte_size = ? WHERE id = ?').run(original.length, first);
  process.env.TOTOLOOK_TEST_TIMES = '["1.516667s"]';
  t.after(() => { delete process.env.TOTOLOOK_TEST_TIMES; });
  const output = await result(await start(ELEMENT_TEST, serialize({ ...entry, representativeFrame: 91,
    observations: [{ ...frame, frame: 91, state: '绿色' }] })));
  const digest = output.recognition.sourceSha256;
  assert.equal(digest, sha(original));
  assert.equal(output.playbackSha256, digest);
  assert.equal(output.recognition.entries[0].observations[0].timeUs, 1516667);
  const image = await store.image(output.id, first, 91);
  const server = createServer(async (req, res) => {
    if (!await library.stream(req, res, first, digest)) res.writeHead(404).end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const play = () => fetch('http://127.0.0.1:' + server.address().port, { headers: { range: 'bytes=32-63' } });
  const range = await play();
  assert.equal(range.status, 206);
  assert.deepEqual(Buffer.from(await range.arrayBuffer()), original.subarray(32, 64));
  const { trial, run } = downstream(t, f, output);
  const savedRun = trial.run;
  trial.run = async () => { throw new Error('模拟失败'); };
  const failed = await run();
  assert.equal(failed.failed, 1);
  trial.run = savedRun;
  const replace = async () => {
    await library.remove(first);
    await library.save(first, sha(recoded), replacement, dir, '同名.mp4', signal, LIBRARY_VIDEO_ENCODING);
  };
  await writeFile(path(first), Buffer.concat([original, Buffer.alloc(8)]));
  assert.equal((await store.description(output.id)).sourceMismatch, true);
  assert.equal((await play()).status, 404);
  await assert.rejects(run(), /内容不匹配/);
  await replace();
  const newFrame = await createFrameReader(replacement)([{ frame: 91 }], signal);
  assert.equal(newFrame.details.totolookFrames.frames[0].timeUs, 3033333);
  assert.equal((await play()).status, 404);
  const checkBlocked = async () => {
    const old = await store.description(output.id);
    assert.equal(old.sourceMismatch, true);
    assert.equal(old.videoAvailable, false);
    assert.equal(old.playbackSha256, undefined);
    assert.deepEqual(await store.image(output.id, first, 91), image);
    const count = store.runs().length;
    await assert.rejects(run(), /内容不匹配/);
    assert.equal(store.runs().length, count);
  };
  await checkBlocked();
  store.retry(failed.id, failed.items[0].id, randomUUID(), signal);
  const blocked = await finish(failed);
  assert.match(blocked.items[0].error, /内容不匹配/);
  assert.deepEqual(blocked.items[0].workspaces, failed.items[0].workspaces);
  db.prepare("UPDATE testbench_descriptions SET text = json_remove(text, '$.sourceSha256') WHERE id = ?").run(output.id);
  await checkBlocked();
  await library.remove(first);
  const altered = join(dir, 'altered.mp4');
  const changed = await generate(60, altered, 'red');
  await library.save(first, sha(changed), altered, dir, '同名.mp4', signal);
  await checkBlocked();
  await library.remove(first);
  const restored = join(dir, 'restored.mp4');
  await writeFile(restored, original);
  await library.save(first, digest, restored, dir, '同名.mp4', signal);
  assert.equal((await store.description(output.id)).playbackSha256, digest);
  assert.equal((await play()).status, 206);
  assert.equal((await run()).complete, 1);
});

test('failed recognition pins the actual file before any publication and blocks replacement after restart', async t => {
  const f = await fixture(t);
  const { db, store, path, start, result, restart, finish, dir } = f;
  const sha = bytes => createHash('sha256').update(bytes).digest('hex');
  const original = await readFile(path(first));
  const digest = sha(original);
  const source = join(dir, 'original.mp4');
  await writeFile(source, original);
  await f.library.save(digest, digest, source, dir, '原片.mp4', signal);
  const options = { videoIds: [digest] };
  const runs = [];
  for (const testId of [ELEMENT_TEST, INTERFACE_TEST]) {
    const failed = await start(testId, '{}', options);
    const [item] = failed.items;
    assert.equal(failed.failed, 1);
    assert.equal(item.video.sourceSha256, digest);
    assert.equal(item.workspaces.length, 1);
    assert.equal(await store.description(item.id), undefined);
    if (testId === INTERFACE_TEST) {
      db.prepare("UPDATE testbench_run_items SET video = json_remove(video, '$.sourceSha256') WHERE id = ?").run(item.id);
    }
    runs.push(failed);
  }
  assert.equal(db.prepare('SELECT count(*) AS total FROM testbench_recognitions').get().total, 0);
  await f.library.remove(digest);
  const replacement = join(dir, 'replacement.mp4');
  await promisify(execFile)('ffmpeg', ['-v', 'error', '-nostdin', '-f', 'lavfi', '-i',
    'color=c=blue:s=128x96:r=10', '-t', '1.1', '-c:v', 'libx264', replacement]);
  const updated = await readFile(replacement);
  await f.library.save(digest, sha(updated), replacement, dir, '原片.mp4', signal, LIBRARY_VIDEO_ENCODING);
  const restored = await restart();
  process.env.TOTOLOOK_TEST_TIMES = '["0s","1s"]';
  t.after(() => { delete process.env.TOTOLOOK_TEST_TIMES; });
  const last = serialize({ ...entry, representativeFrame: 10, observations: [{ ...frame, frame: 10 }] });
  for (const failed of runs) {
    const [item] = failed.items;
    process.env.TOTOLOOK_TEST_OBSERVATION = failed.testId === ELEMENT_TEST ? last : serialize(panel);
    restored.retry(failed.id, item.id, randomUUID(), signal);
    const retry = await finish(failed);
    assert.match(retry.items[0].error, /恢复原文件或新建运行/);
    assert.deepEqual(retry.items[0].workspaces, item.workspaces);
    assert.equal(await restored.description(item.id), undefined);
  }
  const fresh = await result(await start(ELEMENT_TEST, last, options));
  assert.equal(fresh.version, 1);
  assert.equal(fresh.video.size, updated.length);
  assert.equal(fresh.video.sourceSha256, sha(updated));
  assert.equal(fresh.recognition.sourceSha256, sha(updated));
  assert.equal(fresh.recognition.durationMs, 1100);
  assert.equal(fresh.recognition.entries[0].observations[0].timeUs, 1000000);
  assert.match(fresh.prompts.systemPrompt, /1100 毫秒/);
  assert.match(fresh.workspaces[0].index, /1\.100 秒/);
  await f.library.remove(digest);
  await f.library.save(digest, digest, source, dir, '原片.mp4', signal);
  for (const failed of runs) {
    process.env.TOTOLOOK_TEST_OBSERVATION = serialize(failed.testId === ELEMENT_TEST ? entry : panel);
    restored.retry(failed.id, failed.items[0].id, randomUUID(), signal);
    const output = await result(await finish(failed));
    assert.equal(output.recognition.sourceSha256, digest);
    assert.equal(output.recognition.durationMs, 1000);
    assert.equal(output.workspaces.length, 2);
  }
});

test('an equal-size change between submission and staging cannot replace the pinned recording', async t => {
  const { path, start, finish, library, store, result, db } = await fixture(t);
  const original = await readFile(path(first));
  db.prepare('UPDATE library_videos SET byte_size = ? WHERE id = ?').run(original.length, first);
  const changed = Buffer.from(original);
  changed[changed.length - 1] ^= 1;
  const stage = library.stage.bind(library);
  library.stage = async (id, directory) => {
    await writeFile(path(id), changed);
    return stage(id, directory);
  };
  const failed = await start(INTERFACE_TEST, serialize(panel));
  const [item] = failed.items;
  assert.match(item.error, /新建运行/);
  assert.equal(item.video.sourceSha256, createHash('sha256').update(original).digest('hex'));
  assert.deepEqual(item.workspaces, []);
  library.stage = stage;
  store.retry(failed.id, item.id, randomUUID(), signal);
  const blocked = await finish(failed);
  assert.match(blocked.items[0].error, /新建运行/);
  assert.deepEqual(blocked.items[0].workspaces, []);
  await writeFile(path(first), original);
  db.prepare('UPDATE library_videos SET duration_ms = 1100 WHERE id = ?').run(first);
  store.retry(failed.id, item.id, randomUUID(), signal);
  assert.match((await finish(failed)).items[0].error, /新建运行/);
  db.prepare('UPDATE library_videos SET duration_ms = 1000 WHERE id = ?').run(first);
  store.retry(failed.id, item.id, randomUUID(), signal);
  assert.equal((await result(await finish(failed))).recognition.sourceSha256, item.video.sourceSha256);
});

test('video-only callers cannot run key event recognition without the selected materials', async () => {
  const flow = testbenchFlows.get(EVENT_TEST);
  for (const materials of [undefined, {}, { segments: {} }, { elements: {} }]) {
    await assert.rejects(flow.run({ video, materials }), /视频分段和游戏元素图鉴/);
  }
});

test('key events require fixed sources, verify adjacent frames across segments and survive catalog replacement and retry', async t => {
  const f = await fixture(t);
  const { store, start, config, finish, result, workspace, path, restart } = f;
  const flow = store.state().tests.find(item => item.id === EVENT_TEST);
  assert.deepEqual(flow.inputs.map(port => [port.type, port.required]),
    [['video', true], ['segments', true], ['elements', true], ['interface', false]]);
  assert.equal(store.shelves().find(item => item.id === flow.config.outputShelf).name, '关键事件记录');
  const segments = await result(await start(SEGMENT_TEST, JSON.stringify({ segments: [
    { startMs: 0, title: '房间', summary: '不采用这个猜测' }, { startMs: 500, title: '菜单', summary: '提示出现' },
  ] })));
  const catalog = await result(await start(ELEMENT_TEST, serialize(element)));
  const ui = await result(await start(INTERFACE_TEST, serialize(panel)));
  const other = await result(await start(ELEMENT_TEST, serialize(element), { videoIds: [second] }));
  const selected = { segments: segments.id, elements: catalog.id, interface: ui.id };
  const options = { materialIds: { [first]: selected } };
  const change = { title: '上方出现亮斑', before: { frame: 4, state: '上方暗' }, during: { frame: 5, state: '上方转亮' },
    after: { frame: 6, state: '亮斑变宽' }, elementIds: ['E01'], interfaceIds: ['UI01'],
    hypotheses: ['可能与画面切换有关'], questions: ['亮度是否会复原？'] };
  const reply = JSON.stringify({ events: [change] });
  for (const [patch, reason] of [[{ elements: other.id }, /图鉴/], [{ elements: ui.id }, /图鉴/],
    [{ segments: undefined }, /视频分段/], [{ elements: undefined }, /图鉴/], [{ interface: catalog.id }, /界面/]]) {
    await assert.rejects(start(EVENT_TEST, reply, { materialIds: { [first]: { ...selected, ...patch } } }), reason);
  }
  process.env.TOTOLOOK_TEST_TIMES = '["0.41s","0.61s"]';
  t.after(() => { delete process.env.TOTOLOOK_TEST_TIMES; });
  const failed = await start(EVENT_TEST, reply, options);
  assert.match(failed.items[0].error, /帧 5/);
  const id = failed.items[0].id;
  assert.equal(await store.description(id), undefined);
  assert.equal(await store.image(id, first, 4), undefined);
  delete process.env.TOTOLOOK_TEST_TIMES;
  const newer = await result(await start(ELEMENT_TEST, serialize(entry)));
  assert.equal(newer.version, 2);
  await start(SEGMENT_TEST, segment('更换分段'));
  process.env.TOTOLOOK_TEST_TIMES = '["0.41s","0.51s","0.61s"]';
  process.env.TOTOLOOK_TEST_OBSERVATION = reply;
  const restored = await restart();
  const session = randomUUID();
  restored.retry(failed.id, id, session, signal);
  const detail = await result(await finish(failed));
  assert.equal(detail.version, 1);
  assert.equal(detail.rawReply, reply);
  assert.deepEqual(detail.events, JSON.parse(detail.text));
  assert.equal(detail.events.videoId, first);
  assert.equal(failed.items[0].video.sourceSha256, catalog.recognition.sourceSha256);
  assert.equal(detail.video.sourceSha256, failed.items[0].video.sourceSha256);
  assert.equal(detail.events.sourceSha256, catalog.recognition.sourceSha256);
  assert.equal(detail.playbackSha256, catalog.playbackSha256);
  assert.deepEqual(detail.events.sources, Object.fromEntries(Object.entries(selected).map(([key, materialId]) =>
    [key, { materialId, version: 1 }])));
  const [event] = detail.events.entries;
  assert.equal(event.id, 'EV001');
  assert.equal(event.timeUs, 500000);
  assert.deepEqual(event.segments, [{ index: 1, title: '房间' }, { index: 2, title: '菜单' }]);
  assert.deepEqual(event.elements, [{ id: 'E01', name: element.name }]);
  assert.deepEqual(event.interface, [{ id: 'UI01', name: panel.name }]);
  assert.deepEqual(event.observations.map(item => [item.phase, item.frame, item.timeUs]),
    [['before', 4, 400000], ['during', 5, 500000], ['after', 6, 600000]]);
  assert.deepEqual(event.hypotheses, change.hypotheses);
  assert.deepEqual(event.questions, change.questions);
  assert.match(detail.prompts.initialPrompt, /跨越粗分段边界/);
  assert.match(detail.prompts.initialPrompt, /连续取帧/);
  assert.match(detail.prompts.systemPrompt, /胜负/);
  assert.ok(!detail.prompts.initialPrompt.includes(segments.text));
  assert.equal(detail.workspaces.length, 2);
  for (const attempt of detail.workspaces) {
    assert.deepEqual(attempt.reads.filter(read => read.success).map(read => read.path).sort(),
      ['INDEX.md', 'materials/elements.json', 'materials/interface.json', 'materials/segments.json']);
    assert.deepEqual(Object.fromEntries(attempt.files.map(file => [file.key, file.materialId])), selected);
  }
  assert.equal(await readFile(join(workspace(session), 'results/events.json'), 'utf8'), detail.text);
  const read = createFrameReader(path(first));
  for (const { frame } of event.observations) {
    const image = await restored.image(id, first, frame);
    assert.deepEqual(image, Buffer.from((await read([{ frame }], signal)).content[1].data, 'base64'));
    assert.equal(await restored.image(id, second, frame), undefined);
  }
  assert.equal(await restored.image(id, first, 3), undefined);
  const again = { materialIds: { [first]: { segments: segments.id, elements: newer.id } } };
  const unresolved = await start(EVENT_TEST, reply, again);
  assert.match(unresolved.items[0].error, /编号/);
  const draft = config(EVENT_TEST);
  draft.scorers = [{ name: '编号', enabled: true, model: draft.model, questions: [{ scope: 'any', required: ['有编号'], optional: [] }] }];
  const next = await result(await start(EVENT_TEST, JSON.stringify({ events: [{ ...change, interfaceIds: [] }] }),
    { ...again, config: draft }));
  assert.equal(next.version, 2);
  assert.equal(next.scores[0].result.reason, 'EV001');
  assert.equal(next.events.entries[0].elements[0].name, entry.name);
  assert.equal(next.events.sources.elements.materialId, newer.id);
  assert.equal(next.events.sources.interface, undefined);
  assert.deepEqual((await restored.description(id)).events, detail.events);
  const empty = await result(await start(EVENT_TEST, '{"events":[]}', again));
  assert.deepEqual(empty.events.entries, []);
  assert.deepEqual(await readdir(join(workspace(empty.id), 'evidence')), []);
  assert.deepEqual(restored.descriptions(detail.shelfId, 1, first, 'events').items.map(row => row.id), [empty.id, next.id, id]);
  const consumer = downstream(t, f, detail);
  const readEvents = await result(await consumer.run());
  assert.equal(readEvents.workspaces[0].reads[1].path, 'materials/events.json');
  assert.equal(readEvents.workspaces[0].reads[1].success, true);
  assert.match(readEvents.workspaces[0].index, /hypotheses/);
  assert.equal(await readFile(join(workspace(readEvents.id), 'materials/events.json'), 'utf8'), detail.text);
  await writeFile(path(first), await readFile(path(second)));
  for (const item of [detail, empty]) {
    const replaced = await restored.description(item.id);
    assert.equal(replaced.videoAvailable, false);
    assert.equal(replaced.playbackSha256, undefined);
    assert.equal(replaced.sourceMismatch, true);
  }
  assert.ok((await restored.image(id, first, 5)).length);
  await assert.rejects(consumer.run(), /内容不匹配/);
  await assert.rejects(start(EVENT_TEST, reply, options), /内容不匹配/);
  restored.retry(unresolved.id, unresolved.items[0].id, randomUUID(), signal);
  const blocked = await finish(unresolved);
  assert.match(blocked.items[0].error, /恢复原文件或新建运行/);
  assert.deepEqual(blocked.items[0].workspaces, unresolved.items[0].workspaces);
  await rm(path(first));
  const last = await restart();
  assert.equal((await last.description(id)).videoAvailable, false);
  assert.ok((await last.image(id, first, 5)).length);
  assert.deepEqual((await last.description(id)).events, detail.events);
});

test('unreviewed event text remains unverified in the archive, detail and downstream workspace including old records', async t => {
  const f = await fixture(t);
  const { start, result, workspace, store, db } = f;
  const segments = await result(await start(SEGMENT_TEST, segment('通道')));
  const elements = await result(await start(ELEMENT_TEST, serialize(element)));
  const options = { materialIds: { [first]: { segments: segments.id, elements: elements.id } } };
  const claim = { title: '玩家必然获胜', elementIds: ['E01'], interfaceIds: [], before: { frame: 4, state: '两个单位' },
    during: { frame: 5, state: '由于按下向上键，已经确认取得胜利' }, after: { frame: 6, state: '出现光点' },
    hypotheses: [], questions: ['触发条件？'] };
  const reply = JSON.stringify({ events: [claim] });
  process.env.TOTOLOOK_TEST_TIMES = '["0.41s","0.51s","0.61s"]';
  t.after(() => { delete process.env.TOTOLOOK_TEST_TIMES; });
  const detail = await result(await start(EVENT_TEST, reply, options));
  const file = join(workspace(detail.id), 'results/events.json');
  assert.equal(await readFile(file, 'utf8'), detail.text);
  const consumer = downstream(t, f, detail);
  const archived = JSON.parse(detail.text);
  const [old] = archived.entries;
  delete old.titleStatus;
  delete old.verification;
  for (const item of old.observations) delete item.stateStatus;
  for (const stored of [detail.text, JSON.stringify(archived)]) {
    db.prepare('UPDATE testbench_descriptions SET text = ? WHERE id = ?').run(stored, detail.id);
    const current = await store.description(detail.id);
    assert.equal(current.rawReply, reply);
    assert.deepEqual(current.events, detail.events);
    assert.deepEqual(JSON.parse(current.text), current.events);
    assert.equal(current.playbackSha256, detail.playbackSha256);
    const read = await result(await consumer.run());
    assert.match(read.workspaces[0].index, /待核实的模型转述/);
    assert.match(read.prompts.initialPrompt, /事件编号、帧号及可见依据/);
    const text = await readFile(join(workspace(read.id), 'materials/events.json'), 'utf8');
    assert.equal(text, current.text);
    const [entry] = JSON.parse(text).entries;
    assert.equal(entry.title, claim.title);
    assert.equal(entry.titleStatus, 'unverified_model_text');
    assert.equal(entry.observations[1].state, claim.during.state);
    assert.equal(entry.observations[1].stateStatus, 'unverified_model_text');
    assert.equal(entry.verification.input, 'unknown');
    assert.equal(entry.verification.causality, 'unknown');
    assert.equal(entry.verification.outcome, 'unknown');
    assert.equal(db.prepare('SELECT text FROM testbench_descriptions WHERE id = ?').get(detail.id).text, stored);
    assert.equal(await readFile(file, 'utf8'), detail.text);
  }
});
