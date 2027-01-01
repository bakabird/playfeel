import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, readFile, readdir, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { isolated, replay, submission } from './fixtures/home-plan.mjs';

test('original CLI waits for explicit confirmation, uses the original message and cleans up after success, refusal and errors', async t => {
  const { server, video, plan, db, dir } = await isolated(t);
  const { id } = await server.json('/api/jobs', submission(video, plan));
  const { job } = await replay(server, id);
  assert.equal(job.phase, 'complete', job.error);
  await server.stop();
  const original = db.prepare('SELECT message FROM omp_sessions WHERE job_id=?').get(id).message;
  const cwd = join(dir, "unrelated user's directory");
  await mkdir(cwd);
  const prompts = join(dir, 'prompts.jsonl');
  const version = () => db.prepare('PRAGMA data_version').get().data_version;
  const before = version();
  async function run(input, exe) {
    const result = spawnSync(process.execPath, [resolve('dist/server/rewind-cli.js'), '--history', join(dir, 'history.sqlite'),
      '--job', id, '--mode', 'original'], {
      cwd, input, encoding: 'utf8', timeout: 30000,
      env: { ...process.env, TMPDIR: cwd, TOTOLOOK_REWIND_PROMPTS: prompts,
        TOTOLOOK_OMP: exe ?? join(import.meta.dirname, 'fixtures', 'omp.mjs'),
        TOTOLOOK_TEST_OMP: 'normal', TOTOLOOK_PLAN_MOCK: 'repair-edited' },
    });
    assert.ifError(result.error);
    assert.ok(result.stdout.includes(original), result.stderr);
    assert.deepEqual(await readdir(join(cwd, 'totolook-rewind-' + process.getuid())), []);
    assert.equal(version(), before);
    return result;
  }
  for (const answer of ['', 'n\n', '\n']) {
    const result = await run(answer, '/nonexistent/omp');
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /已取消/);
  }
  const unavailable = await run('yes\n', '/nonexistent/omp');
  assert.equal(unavailable.status, 1);
  assert.match(unavailable.stderr, /原模型或档位不可用/);
  await assert.rejects(stat(prompts), { code: 'ENOENT' });
  const result = await run('y\n');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /事实审查开始/);
  assert.match(result.stdout, /文法审查开始/);
  assert.match(result.stdout, /原会话修正一次/);
  assert.match(result.stdout, /"problems":/);
  const calls = (await readFile(prompts, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(calls.map(call => call.id), ['prompt', 'repair-prompt']);
  assert.equal(calls[0].message, original);
  assert.equal(calls[0].sessionId, calls[1].sessionId);
});
