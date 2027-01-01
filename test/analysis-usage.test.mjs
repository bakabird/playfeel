import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { History } from '../dist/server/history.js';
import { AnalysisUsageStore } from '../dist/server/analysis-usage.js';
import { isolated, replay, submission } from './fixtures/home-plan.mjs';

async function session(directory, name, tokens, frame) {
  await mkdir(directory, { recursive: true });
  const lines = [
    { type: 'session', id: name },
    { type: 'message', message: { role: 'assistant', usage: { totalTokens: tokens, cost: { total: tokens / 1000 } } } },
    { type: 'message', message: { role: 'toolResult', toolName: 'read', content: [{ type: 'image' }],
      details: { totolookFrames: { version: 1, frames: [{ frame, status: 'complete', timeUs: frame * 10000 }] } } } },
  ];
  await writeFile(join(directory, name + '.jsonl'), lines.map(line => JSON.stringify(line)).join('\n') + '\n');
}

test('recovery usage counts each stage once, attributes author and review separately and survives log removal', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'totolook-usage-'));
  const file = join(dir, 'history.sqlite');
  const history = new History(file);
  const db = new DatabaseSync(file);
  t.after(async () => {
    db.close();
    await rm(dir, { recursive: true, force: true });
  });
  const first = randomUUID();
  const next = randomUUID();
  const stageId = randomUUID();
  const root = join(dir, 'omp-sessions');
  const stage = { sessionId: stageId, id: 'segments', label: '视频分段', startedAt: 1600, finishedAt: 2000 };
  const insert = db.prepare(`INSERT INTO analysis_history (id,file_name,status,started_at,finished_at) VALUES (?,'test',?,?,?)`);
  insert.run(first, 'failed', 1000, 3500);
  insert.run(next, 'complete', 10000, 12300);
  db.prepare('INSERT INTO analysis_resumptions VALUES (?,?)').run(next, first);
  const progress = db.prepare("INSERT INTO analysis_inputs VALUES (?,'{}',?)");
  progress.run(first, JSON.stringify({ stages: [stage] }));
  progress.run(next, JSON.stringify({ stages: [{ ...stage, reusedFrom: first }] }));
  const start = db.prepare('INSERT INTO analysis_usage(job_id,processing_at) VALUES (?,?)');
  start.run(first, 1500);
  start.run(next, 10300);
  await session(join(root, first, 'research', stageId), 'segmenter', 100, 1);
  const author = history.startSession(next, { stage: 'synthesizing', label: '评论输出', model: 'mock/default', thinkingLevel: 'low' }, '', '');
  history.saveVideoReview(author, { rounds: [{ call: 'first', child: 'reviewer' }] });
  history.finishSession(author, 'done');
  const sessions = join(root, next, 'sessions', author);
  await session(sessions, 'writer', 50, 1);
  await session(join(sessions, 'writer'), 'reviewer', 30, 2);
  const result = await history.usage.summary(next);
  assert.equal(result.totalRunMs, 4000);
  assert.equal(result.totalElapsedMs, 4800);
  assert.deepEqual(result.attempts.map(a => [a.queueMs, a.runMs, a.stats.tokens]), [[500, 2000, 100], [300, 2000, 80]]);
  assert.equal(result.attempts[0].units[0].durationMs, 400);
  assert.deepEqual(result.attempts[1].units.map(u => [u.role, u.stats.tokens]), [['author', 50], ['review', 30]]);
  assert.equal(result.cumulative.frames, 3);
  assert.equal(result.cumulative.repeats, 1);
  assert.equal(result.cumulative.distinctFrames, 2);
  assert.equal(result.cumulative.tokens, 180);
  assert.ok(Math.abs(result.cumulative.costUSD - 0.18) < 1e-8);
  assert.equal(result.cumulative.availability, 'complete');
  await rm(root, { recursive: true });
  const reopened = new AnalysisUsageStore(db, root);
  assert.deepEqual(JSON.parse(JSON.stringify(await reopened.summary(next))), JSON.parse(JSON.stringify(result)));
  assert.equal((await reopened.stage(first, stageId)).tokens, 100);
  db.prepare('UPDATE analysis_usage SET processing_at=NULL WHERE job_id=?').run(first);
  assert.equal((await reopened.summary(next)).totalRunMs, undefined);
  assert.equal((await reopened.summary(next)).totalElapsedMs, 4800);
  reopened.markInterrupted(first);
  assert.equal((await reopened.summary(next)).totalElapsedMs, undefined);
});

test('usage API returns distinct pending and terminal timing with unavailable logs', async t => {
  const { server, plan, video, db } = await isolated(t, 'segments');
  const { id } = await server.json('/api/jobs', submission(video, plan));
  const url = '/api/history/' + id + '/usage';
  const current = await server.json(url);
  assert.equal(current.attempts[0].runMs, undefined);
  await replay(server, id);
  const { attempts, cumulative } = await server.json(url);
  assert.equal(attempts.length, 1);
  assert.ok(attempts[0].runMs > 0);
  assert.equal(attempts[0].elapsedMs, attempts[0].runMs + attempts[0].queueMs);
  assert.equal(cumulative.availability, 'missing');
  assert.equal(cumulative.costUSD, null);
  assert.deepEqual(attempts[0].units.map(u => u.role), ['research', 'author', 'review', 'review']);
  assert.deepEqual(attempts[0].units.slice(2).map(u => u.reviewRole), ['fact', 'grammar']);
  assert.ok(db.prepare('SELECT snapshot FROM analysis_usage WHERE job_id=?').get(id).snapshot);
  assert.equal((await server.request('/api/history/' + randomUUID() + '/usage')).status, 404);
});
