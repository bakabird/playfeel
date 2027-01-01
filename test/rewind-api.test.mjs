import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, symlink, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { isolated, replay, service, submission } from './fixtures/home-plan.mjs';

test('rewind API issues shell-quoted instance commands only for completed problem reports with intact archives', async t => {
  const { server, video, plan, dir, db } = await isolated(t);
  const { id } = await server.json('/api/jobs', submission(video, plan));
  const path = '/api/history/' + id + '/rewind';
  assert.equal((await server.json(path)).available, false);
  const { job } = await replay(server, id);
  assert.equal(job.phase, 'complete', job.error);
  await server.stop();
  const outer = await mkdtemp(join(tmpdir(), 'rewind-shell-'));
  const alias = join(outer, "archive user's $HOME (1)");
  await symlink(dir, alias);
  const other = await service(alias, 'normal');
  try {
    assert.equal((await other.request('/api/history/' + randomUUID() + '/rewind')).status, 404);
    assert.equal((await other.request(path, { method: 'POST' })).status, 404);
    const data = await other.json(path);
    assert.equal(data.available, true, data.reason);
    assert.equal(data.materialCount, plan.stages.length);
    assert.ok(data.plan.endsWith(' v1'));
    assert.ok(data.model.modelId);
    assert.ok(data.commands.ask.includes('TOTOLOOK_OMP=' + join(import.meta.dirname, 'fixtures', 'omp.mjs')));
    assert.ok(data.commands.ask.endsWith(' ask'));
    assert.ok(data.commands.original.endsWith(' original'));
    const preview = spawnSync('/bin/sh', ['-c', data.commands.original], {
      cwd: outer, encoding: 'utf8', input: 'n\n', timeout: 30000, env: { ...process.env, TOTOLOOK_OMP: '/nonexistent/omp' },
    });
    assert.equal(preview.status, 0, preview.stderr);
    assert.match(preview.stdout, /已取消/);
    assert.ok(preview.stdout.includes(db.prepare('SELECT message FROM omp_sessions WHERE job_id=?').get(id).message));
    const file = join(dir, 'omp-sessions', id, 'upload.mp4');
    await rename(file, file + '.saved');
    assert.deepEqual(await other.json(path), { available: false, reason: '原始录像缺失或校验失败。' });
    db.prepare("UPDATE analysis_results SET report=json_remove(report, '$.commentary.version') WHERE job_id=?").run(id);
    assert.equal((await other.json('/api/history/' + id)).canRewind, undefined);
    assert.deepEqual(await other.json(path), { available: false, reason: '仅支持已完成的新版体验问题报告。' });
  } finally {
    await other.stop();
    await rm(outer, { recursive: true, force: true });
  }
});
