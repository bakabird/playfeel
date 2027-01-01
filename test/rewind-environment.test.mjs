import assert from 'node:assert/strict';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { withRewindDirectory } from '../dist/server/rewind-directory.js';
import { inspectRewind, prepareRewind } from '../dist/server/rewind.js';
import { isolated, replay, submission } from './fixtures/home-plan.mjs';

test('rewind restores only verified inputs, even when two environments use the same archive', async t => {
  const { server, plan, video, db, dir } = await isolated(t, 'direct-grammar');
  const { id } = await server.json('/api/jobs', submission(video, plan));
  const { job } = await replay(server, id);
  assert.equal(job.phase, 'complete', job.error);
  assert.equal((await server.json('/api/history/' + id)).canRewind, true);
  await server.stop();
  const database = join(dir, 'history.sqlite');
  const archive = join(dir, 'omp-sessions', id);
  const session = db.prepare('SELECT id, message, system_prompt, workspace FROM omp_sessions WHERE job_id=?').get(id);
  const original = join(archive, 'sessions', session.id);
  const signal = new AbortController().signal;
  const version = () => db.prepare('PRAGMA data_version').get().data_version;
  const before = version();
  const prepare = directory => prepareRewind(database, id, directory, signal);
  const check = () => inspectRewind(database, id, signal);
  const summary = await check();
  assert.equal(summary.materialCount, plan.stages.length);
  await withRewindDirectory(async first => {
    const a = await prepare(first);
    assert.equal(a.style, 'ste-zh-bullets');
    assert.notEqual(a.sessionId, session.id);
    assert.equal(a.message, session.message);
    assert.equal(a.systemPrompt, session.system_prompt);
    assert.deepEqual(await readdir(join(first, 'sessions')), []);
    assert.deepEqual(await readdir(first), ['commentary-config.json', 'sessions', 'system-prompt.txt', 'upload.mp4', 'workspace']);
    assert.deepEqual(await readdir(a.workspace), ['.omp', 'INDEX.md', 'materials']);
    assert.deepEqual(a.paths, ['INDEX.md', ...JSON.parse(session.workspace).files.map(file => file.path)]);
    for (const name of a.paths) assert.deepEqual(await readFile(join(a.workspace, name)), await readFile(join(original, 'workspace', name)));
    for (const name of ['system-prompt.txt', 'commentary-config.json', ...['fact','grammar'].map(role =>
      'workspace/.omp/agents/totolook-' + role + '-review.md')]) {
      assert.deepEqual(await readFile(join(first, name)), await readFile(join(original, name)));
    }
    await writeFile(join(first, 'sessions', 'message'), 'prior question');
    await writeFile(a.video, 'test');
    await withRewindDirectory(async second => {
      const b = await prepare(second);
      assert.notEqual(first, second);
      assert.notEqual(a.sessionId, b.sessionId);
      assert.deepEqual(await readdir(join(second, 'sessions')), []);
      assert.deepEqual(await readFile(b.video), await readFile(join(archive, 'upload.mp4')));
      assert.equal(await readFile(join(first, 'sessions', 'message'), 'utf8'), 'prior question');
    }, dir);
  }, dir);
  assert.equal(version(), before);
  for (const [path, error] of [
    [join(archive, 'upload.mp4'), /录像/],
    [join(original, 'workspace', 'materials', 'segments.json'), /研究物料/],
    [join(original, 'workspace', 'INDEX.md'), /研究物料/],
    [join(original, 'commentary-config.json'), /归档/],
    [join(original, 'system-prompt.txt'), /归档/],
  ]) {
    const backup = path + '.saved';
    await rename(path, backup);
    await assert.rejects(check, error);
    await writeFile(path, 'damaged');
    await assert.rejects(check, error);
    await rm(path);
    await symlink(backup, path);
    await assert.rejects(check, error);
    await rename(backup, path);
  }
  db.prepare("UPDATE analysis_results SET report=json_set(report, '$.commentary.problems',json('[]')) WHERE job_id=?").run(id);
  assert.deepEqual(await check(), summary);
  db.prepare("UPDATE analysis_inputs SET settings=json_set(settings, '$.grammarModel.thinkingLevel','not-available') WHERE job_id=?").run(id);
  await assert.rejects(check, /快照/);
  db.prepare("UPDATE analysis_results SET report=json_remove(report, '$.commentary.problems') WHERE job_id=?").run(id);
  await assert.rejects(check, /新版/);
});

test('rewind cleans abandoned directories without following links or deleting active and unmarked folders', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'rewind test '));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, 'totolook-rewind-' + process.getuid());
  await mkdir(root, { mode: 0o700 });
  const old = join(root, 'session-99999999-aaaaaa');
  const untouched = join(root, 'session-99999999-bbbbbb');
  const link = join(root, 'session-99999999-cccccc');
  for (const name of [old, untouched]) await mkdir(name, { mode: 0o700 });
  await writeFile(join(old, '.rewind'), basename(old));
  await symlink(untouched, link);
  await assert.rejects(withRewindDirectory(async path => {
    assert.equal((await lstat(dirname(path))).mode & 0o077, 0);
    throw new Error('cancel');
  }, dir), /cancel/);
  assert.deepEqual(await readdir(root), [basename(untouched), basename(link)]);
  await chmod(root, 0o755);
  await assert.rejects(withRewindDirectory(async () => {}, dir), /私有/);
});
