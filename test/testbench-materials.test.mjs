import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { SEGMENT_TEST, VIDEO_READING_TEST } from '../dist/contracts.js';
import { materialPage } from '../dist/client/testbench-materials.js';

process.env.TOTOLOOK_OMP = join(import.meta.dirname, 'fixtures/omp.mjs');
process.env.TOTOLOOK_TEST_OMP = 'normal';
const { Testbench } = await import('../dist/server/testbench.js');
const { testbenchFlows } = await import('../dist/server/testbench-flows.js');
const { VideoLibrary } = await import('../dist/server/library.js');
const { ModelCatalog } = await import('../dist/server/models.js');

const first = 'a'.repeat(64);
const second = 'b'.repeat(64);
const signal = new AbortController().signal;
const segments = title => JSON.stringify({ segments: [{ startMs: 0, title, summary: '打开地图' }] });

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'totolook-materials-'));
  const path = join(dir, 'history.sqlite');
  let db = new DatabaseSync(path);
  t.after(async () => {
    db.close();
    await rm(dir, { recursive: true, force: true });
  });
  const libraryDir = join(dir, 'video-library');
  await mkdir(libraryDir);
  const open = () => new Testbench(db, new VideoLibrary(db, libraryDir), new ModelCatalog(db), dir);
  let store = open();
  for (const id of [first, second]) {
    db.prepare('INSERT INTO library_videos (id, file_name, alias, byte_size, duration_ms, mime) VALUES (?, ?, ?, 8, 1200, ?)').run(
      id, '同名.mp4', '同名', 'video/mp4');
    await writeFile(join(libraryDir, id + '.mp4'), '0000ftyp');
  }
  async function restart() {
    db.close();
    db = new DatabaseSync(path);
    store = open();
    await store.recover();
    return store;
  }
  const config = id => store.state().tests.find(test => test.id === id).config;
  const start = (testId, config, materialIds, videoIds = [first], id = randomUUID()) =>
    store.start(id, { testId, config, materialIds, videoIds }, signal);
  async function finish(run) {
    for (let attempt = 0; attempt < 300; attempt++) {
      const current = await store.run(run.id);
      if (!current.pending) return current;
      await delay(25);
    }
    assert.fail('等待模拟运行超时');
  }
  async function generate(title, videoIds = [first], configValue = config(SEGMENT_TEST)) {
    process.env.TOTOLOOK_TEST_OBSERVATION = segments(title);
    const run = await finish(await start(SEGMENT_TEST, configValue, undefined, videoIds));
    assert.equal(run.failed, 0, run.items[0].error);
    return Promise.all(run.items.map(item => store.description(item.id)));
  }
  const reading = config(VIDEO_READING_TEST);
  reading.values.initialPrompt = '录像：upload.mp4\n检查录像。';
  reading.inputShelves = { segments: config(SEGMENT_TEST).outputShelf };
  return { db, store, dir, config, reading, restart, start, finish, generate };
}

test('a failed status write stays local to its run and the next queued run can publish', async t => {
  const { db, config, restart, start, finish } = await fixture(t);
  const blocked = randomUUID();
  const log = t.mock.method(console, 'error', () => {});
  db.exec(`CREATE TEMP TRIGGER block_status BEFORE UPDATE OF status ON testbench_run_items
    WHEN NEW.run_id = '${blocked}' BEGIN SELECT RAISE(ABORT, 'blocked status'); END`);
  const settings = config(SEGMENT_TEST);
  process.env.TOTOLOOK_TEST_OBSERVATION = segments('第二次运行');
  await start(SEGMENT_TEST, settings, undefined, [first], blocked);
  const next = await finish(await start(SEGMENT_TEST, settings, undefined, [second]));
  assert.equal(next.complete, 1, next.items[0].error);
  assert.ok(log.mock.calls.some(call => call.arguments.join(' ').includes(blocked)));
  const restored = await restart();
  assert.equal((await restored.run(blocked)).failed, 1);
  assert.equal((await restored.run(next.id)).complete, 1);
});

test('pins typed inputs for each video and model and retains the exact prompts across regeneration and restart', async t => {
  const { store, dir, reading, restart, start, finish, generate } = await fixture(t);
  const sources = await generate('第一版', [first, second]);
  const one = sources.find(item => item.video.id === first);
  const two = sources.find(item => item.video.id === second);
  assert.equal(one.version, 1);
  assert.equal(two.version, 1);
  assert.deepEqual(one.dependencies, []);
  assert.match(one.prompts.systemPrompt, /1200 毫秒/);
  assert.equal(one.config.values.systemPrompt, '');
  const config = { ...reading, models: [reading.model, { id: 'manual', modelId: 'test-vision/second' }] };
  const saved = await store.saveConfig(VIDEO_READING_TEST, config);
  const selected = { [first]: { segments: one.id } };
  const run = await start(VIDEO_READING_TEST, saved, selected, [first, second]);
  assert.equal(run.total, 4);
  assert.deepEqual(run.io.inputs.map(({ key, type, required, shelfId }) => [key, type, required, shelfId]),
    [['video', 'video', true, 'library'], ['segments', 'segments', false, one.shelfId]]);
  assert.equal(run.io.outputType, 'description');
  const done = await finish(run);
  assert.equal(done.failed, 0, done.items[0].error);
  for (const item of done.items) {
    const result = await store.description(item.id);
    assert.equal(result.version, 1);
    assert.deepEqual(result.dependencies, item.dependencies);
    assert.equal(result.config.values.initialPrompt, reading.values.initialPrompt);
    const session = join(dir, 'testbench-sessions', item.id);
    const workspace = join(session, 'workspace');
    const log = await readFile(join(session, 'native_' + item.id + '.jsonl'), 'utf8');
    const rows = log.trim().split('\n').map(line => JSON.parse(line));
    const message = rows.find(row => row.type === 'message');
    assert.equal(result.prompts.initialPrompt, message.message.content[0].text);
    assert.equal(rows[0].cwd, join(await realpath(dir), 'testbench-workspaces', item.id));
    assert.deepEqual(result.workspaces, item.workspaces);
    const [attempt] = result.workspaces;
    assert.equal(attempt.sessionId, item.id);
    assert.equal(await readFile(join(workspace, 'INDEX.md'), 'utf8'), attempt.index);
    assert.ok(attempt.index.includes(item.video.id));
    assert.equal(await readFile(join(workspace, 'results/description.md'), 'utf8'), result.text);
    assert.ok(!(await readdir(workspace)).includes('upload.mp4'));
    if (item.video.id === second) {
      assert.deepEqual(item.dependencies, []);
      assert.equal(result.prompts.initialPrompt, reading.values.initialPrompt);
      assert.deepEqual(attempt.files, []);
      assert.deepEqual(attempt.reads, []);
      assert.ok(!attempt.index.includes(one.id));
      assert.ok(!(await readdir(workspace)).includes('materials'));
    } else {
      assert.equal(item.dependencies[0].material.id, one.id);
      assert.equal(item.dependencies[0].material.version, 1);
      assert.ok(!result.prompts.initialPrompt.includes(one.text));
      assert.match(result.prompts.initialPrompt, /INDEX\.md/);
      assert.ok(attempt.index.includes(one.id));
      const path = 'materials/segments.json';
      assert.deepEqual(attempt.files, [{ path, key: 'segments', materialId: one.id, version: 1, purpose: '分段参考' }]);
      assert.equal(await readFile(join(workspace, path), 'utf8'), one.text);
      assert.equal((await stat(join(workspace, path))).mode & 0o222, 0);
      const results = rows.filter(row => row.message?.role === 'toolResult');
      assert.deepEqual(results.map(row => row.message.content[0].text), [attempt.index, one.text]);
      assert.deepEqual(attempt.reads.map(read => [read.path, read.success, read.callId]), [
        ['INDEX.md', true, results[0].message.toolCallId], [path, true, results[1].message.toolCallId],
      ]);
    }
  }
  const [newer] = await generate('第二版');
  assert.deepEqual(newer.versions.map(s => [s.id, s.version]), [[newer.id, 2], [one.id, 1]]);
  const restored = await restart();
  assert.deepEqual((await restored.run(run.id)).items, done.items);
  assert.deepEqual((await restored.run(run.id)).io, run.io);
  assert.deepEqual(restored.state().tests[0].config.inputShelves, reading.inputShelves);
  const original = await restored.description(one.id);
  assert.equal(original.text, one.text);
  assert.deepEqual(original.versions, newer.versions);
  const again = await start(VIDEO_READING_TEST, saved, { [first]: { segments: newer.id } }, [first], run.id);
  assert.deepEqual(again.items, done.items);
  assert.deepEqual(restored.descriptions(one.shelfId, 1, first, 'segments').items.map(row => row.id), [newer.id, one.id]);
  const reused = await finish(await start(VIDEO_READING_TEST, reading, selected));
  const pinned = await restored.description(reused.items[0].id);
  assert.equal(pinned.version, 2);
  assert.equal(pinned.dependencies[0].material.id, one.id);
  assert.ok(!pinned.prompts.initialPrompt.includes(one.text));
  assert.equal(await readFile(join(dir, 'testbench-sessions', pinned.id, 'workspace/materials/segments.json'), 'utf8'), one.text);
  assert.equal(restored.materialVideos(one.shelfId).length, 2);
});

test('shows skipped and failed reads separately and keeps attempt logs on a successful retry', async t => {
  const { dir, reading, start, finish, restart, generate } = await fixture(t);
  const [source] = await generate('固定的分段');
  const selected = { [first]: { segments: source.id } };
  const run = () => start(VIDEO_READING_TEST, reading, selected).then(finish);
  const original = process.env.TOTOLOOK_TEST_OMP;
  t.after(() => { process.env.TOTOLOOK_TEST_OMP = original; });
  process.env.TOTOLOOK_TEST_OMP = 'skip-materials';
  const skipped = await run();
  assert.equal(skipped.complete, 1);
  const [workspace] = skipped.items[0].workspaces;
  assert.equal(workspace.files[0].materialId, source.id);
  assert.deepEqual(workspace.reads, []);
  process.env.TOTOLOOK_TEST_OMP = 'fail-material';
  const failedRead = await run();
  assert.deepEqual(failedRead.items[0].workspaces[0].reads.map(entry => entry.success), [true, false]);
  process.env.TOTOLOOK_TEST_OMP = 'native-unavailable';
  const failed = await run();
  const item = failed.items[0];
  assert.equal(failed.failed, 1);
  assert.match(item.error, /没有读取到可用的录像画面/);
  assert.equal(item.workspaces[0].repair.reason, item.error);
  assert.equal(item.workspaces[0].reads.length, 2);
  process.env.TOTOLOOK_TEST_OMP = 'normal';
  await generate('不要改用新版本');
  const restored = await restart();
  const retryId = randomUUID();
  restored.retry(failed.id, item.id, retryId, signal);
  const done = await finish(failed);
  assert.equal(done.complete, 1);
  const result = await restored.description(item.id);
  assert.deepEqual(result.workspaces, done.items[0].workspaces);
  assert.deepEqual(result.workspaces.map(workspace => workspace.sessionId), [item.id, retryId]);
  assert.deepEqual(result.workspaces[0], item.workspaces[0]);
  assert.equal(result.workspaces[1].files[0].materialId, source.id);
  assert.equal(await readFile(join(dir, 'testbench-sessions', retryId, 'workspace/materials/segments.json'), 'utf8'), source.text);
});

test('rejects wrong videos, shelves, types, unknown ports and missing required inputs before creating a run', async t => {
  const { store, reading, start, generate } = await fixture(t);
  const [source] = await generate('目录');
  const choice = { [first]: { segments: source.id } };
  const trial = { ...testbenchFlows.get(VIDEO_READING_TEST), id: 'fixture-combination',
    inputs: [...testbenchFlows.get(VIDEO_READING_TEST).inputs,
      { key: 'facts', purpose: '画面事实', type: 'description', required: true }] };
  testbenchFlows.set(trial.id, trial);
  t.after(() => testbenchFlows.delete(trial.id));
  const count = store.runs().length;
  const config = { ...reading, inputShelves: { ...reading.inputShelves, facts: source.shelfId } };
  await assert.rejects(start(trial.id, reading, choice), /物料货架/);
  await assert.rejects(start(trial.id, config, choice), /画面事实/);
  await assert.rejects(start(trial.id, config, { [first]: { facts: source.id } }), /画面事实/);
  await assert.rejects(start(VIDEO_READING_TEST, reading, choice, [second]), /所选录像/);
  await assert.rejects(start(VIDEO_READING_TEST, reading, { [second]: { segments: source.id } }, [second]), /分段参考/);
  await assert.rejects(start(VIDEO_READING_TEST, reading, { [first]: { segments: randomUUID() } }), /分段参考/);
  await assert.rejects(start(VIDEO_READING_TEST, reading, { [first]: { other: source.id } }), /用途/);
  await assert.rejects(start(VIDEO_READING_TEST, { ...reading, inputShelves: { segments: reading.outputShelf } }, choice), /分段参考/);
  await assert.rejects(start(VIDEO_READING_TEST, { ...reading, inputShelves: { segments: 'library' } }, choice), /物料货架/);
  await assert.rejects(start(VIDEO_READING_TEST, { ...reading, inputShelves: { other: source.shelfId } }), /不匹配/);
  await assert.rejects(start(VIDEO_READING_TEST, { ...reading, inputShelf: undefined }), /输入货架/);
  assert.equal(store.runs().length, count);
});

test('retries a failed item with both original inputs even after replacing their defaults and publishing a new version', async t => {
  const { store, reading, start, finish, restart, generate } = await fixture(t);
  const [source] = await generate('旧目录');
  process.env.TOTOLOOK_TEST_OBSERVATION = '旧描述';
  const description = (await finish(await start(VIDEO_READING_TEST, reading))).items[0];
  const trial = { ...testbenchFlows.get(VIDEO_READING_TEST), id: 'fixture-retry',
    inputs: [...testbenchFlows.get(VIDEO_READING_TEST).inputs,
      { key: 'facts', type: 'description', purpose: '事实', required: true }],
    async run({ materials }) {
      const text = materials.facts.text + materials.segments.text;
      return { text, prompts: { systemPrompt: '', initialPrompt: text } };
    } };
  testbenchFlows.set(trial.id, trial);
  t.after(() => testbenchFlows.delete(trial.id));
  const config = { ...reading, inputShelves: { ...reading.inputShelves, facts: reading.outputShelf } };
  const savedRun = trial.run;
  trial.run = async () => { throw new Error('模拟失败'); };
  const run = await finish(await start(trial.id, config, { [first]: { segments: source.id, facts: description.id } }));
  assert.equal(run.failed, 1);
  assert.equal(run.items[0].dependencies.length, 2);
  await generate('新版目录');
  await store.saveConfig(trial.id, { ...config, inputShelves: { facts: config.outputShelf } });
  const restored = await restart();
  trial.run = savedRun;
  restored.retry(run.id, run.items[0].id, randomUUID(), signal);
  const done = await finish(run);
  assert.equal(done.complete, 1);
  const detail = await restored.description(done.items[0].id);
  assert.equal(detail.text, '旧描述' + source.text);
  assert.deepEqual(detail.dependencies, run.items[0].dependencies);
});

test('indexes old outputs without rewriting history, guessing effective levels or inventing dependencies', async t => {
  const { db, config, restart, start, finish } = await fixture(t);
  const legacy = config(VIDEO_READING_TEST);
  legacy.values.initialPrompt = '录像：upload.mp4\n旧提示词';
  const original = JSON.stringify(legacy);
  db.prepare('INSERT INTO testbench_configs VALUES (?, ?)').run(VIDEO_READING_TEST, original);
  const video = JSON.stringify({ id: first, fileName: '旧.mp4', alias: '', durationMs: 1200 });
  for (const id of ['old', 'new']) {
    db.prepare('INSERT INTO testbench_runs VALUES (?, ?, ?, ?, ?)').run(id, VIDEO_READING_TEST, legacy.outputShelf, original, 1);
    db.prepare("INSERT INTO testbench_run_items (id, run_id, video, status) VALUES (?, ?, ?, 'complete')").run(id, id, video);
    db.prepare('INSERT INTO testbench_descriptions VALUES (?, ?, ?, ?, NULL)').run(id, legacy.outputShelf, 1, id);
  }
  const restored = await restart();
  const old = await restored.description('old');
  assert.equal(old.legacy, true);
  assert.equal(old.prompts, null);
  assert.equal(old.dependencies, null);
  assert.deepEqual(old.workspaces, []);
  assert.equal(old.effectiveThinkingLevel, null);
  assert.deepEqual(old.config, legacy);
  assert.deepEqual(old.model, legacy.model);
  assert.deepEqual(old.versions.map(s => [s.id, s.version]), [['new', 2], ['old', 1]]);
  assert.equal((await restored.run('old')).items[0].dependencies, null);
  assert.equal((await restored.run('old')).io, null);
  const done = await finish(await start(VIDEO_READING_TEST, legacy));
  assert.equal((await restored.description(done.items[0].id)).version, 3);
  assert.equal((await (await restart()).description('old')).version, 1);
});

test('separates requested levels on mixed shelves, including after a video leaves the library', async t => {
  const { db, dir, store, config, generate, reading, start, finish, restart } = await fixture(t);
  const shelf = store.createShelf('混合货架');
  const base = config(SEGMENT_TEST);
  db.prepare('UPDATE model_settings SET models = ?').run(JSON.stringify([
    { id: 'vision', alias: 'Vision', modelId: 'test-vision/first', thinkingLevel: 'low', allowedThinkingLevels: ['auto', 'medium'] },
  ]));
  const models = ['auto', 'medium'].map(thinkingLevel => ({ id: 'vision', modelId: 'test-vision/first', thinkingLevel }));
  const [auto, medium] = await generate('地图', [first], { ...base, models, outputShelf: shelf.id });
  assert.equal(auto.effectiveThinkingLevel, 'medium');
  assert.equal(medium.effectiveThinkingLevel, 'medium');
  assert.equal(auto.version, 1);
  assert.equal(medium.version, 1);
  assert.deepEqual(auto.versions.map(item => item.id), [auto.id]);
  const draft = { ...reading, inputShelf: undefined, inputShelves: { video: 'library', segments: shelf.id }, outputShelf: shelf.id };
  const run = await finish(await start(VIDEO_READING_TEST, draft, { [first]: { segments: auto.id } }));
  assert.equal(run.complete, 1);
  assert.equal(store.descriptions(shelf.id, 1).items.length, 3);
  assert.equal(store.descriptions(shelf.id, 1, first, 'description').items.length, 1);
  await assert.rejects(start(VIDEO_READING_TEST, draft, { [first]: { segments: run.items[0].id } }), /分段参考/);
  const original = await store.description(run.items[0].id);
  assert.equal(original.videoAvailable, true);
  const file = join(dir, 'video-library', first + '.mp4');
  await rm(file);
  assert.equal((await store.description(original.id)).videoAvailable, false);
  await writeFile(file, '0000ftyp');
  assert.equal((await store.description(original.id)).videoAvailable, true);
  db.prepare('DELETE FROM library_videos WHERE id = ?').run(first);
  assert.deepEqual(await store.description(original.id), { ...original, videoAvailable: false });
  assert.equal((await store.description(auto.id)).videoAvailable, false);
  const restored = await restart();
  assert.equal(restored.materialVideos(shelf.id)[0].id, first);
  const result = await restored.description(run.items[0].id);
  assert.equal(result.dependencies[0].material.id, auto.id);
  assert.equal((await restored.description(auto.id)).text, auto.text);
  await assert.rejects(start(VIDEO_READING_TEST, draft, { [first]: { segments: auto.id } }), /移出/);
});

test('material pages keep their original versions across a concurrent publish and include it after refresh', async t => {
  const { db, config, restart, generate } = await fixture(t);
  const base = config(SEGMENT_TEST);
  const shelf = base.outputShelf;
  const video = JSON.stringify({ id: first, fileName: '同名.mp4', alias: '同名', durationMs: 1200 });
  const run = randomUUID();
  db.prepare('INSERT INTO testbench_runs VALUES (?, ?, ?, ?, ?)').run(run, SEGMENT_TEST, shelf, JSON.stringify(base), 1);
  for (let version = 1; version <= 28; version++) {
    const id = randomUUID();
    db.prepare("INSERT INTO testbench_run_items (id, run_id, video, status) VALUES (?, ?, ?, 'complete')").run(id, run, video);
    db.prepare('INSERT INTO testbench_descriptions VALUES (?, ?, ?, ?, NULL)').run(id, shelf, 1, segments(String(version)));
  }
  const store = await restart();
  t.mock.method(globalThis, 'fetch', async path => {
    const { searchParams: query, pathname } = new URL(path, 'http://localhost');
    assert.equal(pathname, '/api/testbench/shelves/' + shelf + '/materials');
    assert.equal(query.get('videoId'), first);
    assert.equal(query.get('type'), 'segments');
    return Response.json(store.descriptions(shelf, Number(query.get('page')), query.get('videoId'), query.get('type'),
      query.has('snapshot') ? Number(query.get('snapshot')) : undefined));
  });
  const page = await materialPage(shelf, 1, first, 'segments');
  assert.equal(page.hasNext, true);
  assert.equal(page.items.length, 25);
  const [latest] = await generate('翻页期间发布');
  assert.equal(latest.version, 29);
  const next = await materialPage(shelf, 2, first, 'segments', page.snapshot);
  assert.equal(next.hasNext, false);
  const all = [...page.items, ...next.items];
  assert.deepEqual(all.map(item => item.version), Array.from({ length: 28 }, (_, index) => 28 - index));
  assert.equal(new Set(all.map(item => item.id)).size, 28);
  assert.deepEqual(await materialPage(shelf, 1, first, 'segments', next.snapshot), page);
  assert.equal((await materialPage(shelf, 1, first, 'segments')).items[0].id, latest.id);
  assert.equal(store.descriptions(shelf, 2).items.length, 4);
});
