import assert from 'node:assert/strict';
import { appendFile, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { isolated, replay, submission } from './fixtures/home-plan.mjs';
import { useLegacyResearchQueue } from './fixtures/legacy-queue.mjs';

const rejection = 'recommendations[0].citations 须引用本次物料的有效版本、条目、原文和证据帧。';

async function archiveDispatch(file, review, reply, image, finishedAt) {
  const agent = 'totolook-video-review';
  const round = review.rounds.at(-1);
  const result = {
    agent, agentSource: 'project', id: round.child, exitCode: 0,
    resolvedModelIdentity: round.model, resolvedThinkingLevel: round.level,
    structuredOutput: { status: 'valid', data: { findings: round.findings, corrections: round.corrections } },
  };
  const messages = [
    ...review.authorReads.map(({ call, frames }) => ({
      role: 'toolResult', toolName: 'read', toolCallId: call, isError: false,
      content: frames.map(() => ({ type: 'image', mimeType: 'image/jpeg', data: image })),
      details: { totolookFrames: { frames: frames.map(row => ({ ...row, status: 'complete' })) } },
    })),
    { role: 'assistant', content: [{ type: 'toolCall', name: 'task', id: round.call,
      arguments: { agent, task: JSON.stringify(round.draft) } }] },
    { role: 'toolResult', toolName: 'task', toolCallId: round.call, isError: false, details: { results: [result] } },
    { role: 'assistant', stopReason: 'stop', content: [
      { type: 'thinking', thinking: '不属于终稿' },
      { type: 'text', text: '\n' + reply.slice(0, 10) }, { type: 'text', text: reply.slice(10) + '\n' },
    ] },
  ];
  const timestamp = new Date(finishedAt).toISOString();
  await appendFile(file, messages.map(message => JSON.stringify({ type: 'message', timestamp, message })).join('\n') + '\n');
}

async function splitFinal(file) {
  const lines = (await readFile(file, 'utf8')).trimEnd().split('\n');
  const final = JSON.parse(lines.pop());
  return { final, truncated: lines.join('\n') + '\n' };
}

async function archivedFailure(t, partial) {
  const { server, plan, video, db, dir, start } = await isolated(t, 'element-position');
  useLegacyResearchQueue(db);
  const { id } = await server.json('/api/jobs', submission(video, plan));
  const { job } = await replay(server, id);
  assert.equal(job.phase, 'complete', job.error);
  const path = '/api/history/' + id;
  const result = path + '/result';
  const recheck = result + '?recheck=1';
  const [author] = (await server.json(path)).sessions;
  const sessionPath = path + '/sessions/' + author.id;
  const session = await server.json(sessionPath);
  const { videoReview } = session;
  let reply = session.reply;
  if (partial) {
    const round = videoReview.rounds.at(-1);
    const original = JSON.parse(reply);
    const excluded = { ...original.recommendations[0], title: '未收录的问题', current: '地图支持拖动',
      citations: [{ materialId: job.materials.gameplay.id, version: job.materials.gameplay.version,
        entryId: 'R001', frame: 0, quote: '模拟界面提示操作' }] };
    round.draft.recommendations.unshift({ ...excluded, id: 'r4' });
    round.findings.unshift({ ...round.findings[0], id: 'r4' });
    reply = JSON.stringify({ overview: excluded.current, recommendations: [excluded, ...original.recommendations] });
  }
  const frame = await server.request(path + '/materials/' + job.materials.elements.id + '/0.jpg');
  assert.equal(frame.status, 200);
  const image = Buffer.from(await frame.arrayBuffer()).toString('base64');
  await server.stop();

  const { native_file } = db.prepare('SELECT native_file FROM omp_sessions WHERE id = ?').get(author.id);
  const file = join(dir, 'omp-sessions', id, 'sessions', author.id, native_file);
  await archiveDispatch(file, videoReview, reply, image, session.finishedAt);
  videoReview.rounds.at(-1).error = rejection;
  videoReview.published = { status: 'failed' };
  videoReview.outcome = '审查未完成，建议尚未达到收录条件。';
  const failed = { ...job.report, commentary: { status: 'failed', readVideo: true }, reviewFrameTimesUs: {} };
  db.prepare("UPDATE analysis_history SET status = 'failed', error = ? WHERE id = ?").run(rejection, id);
  db.prepare("UPDATE omp_sessions SET status = 'failed', error = ?, video_review = ?, reply = ? WHERE id = ?")
    .run(rejection, JSON.stringify(videoReview), reply, author.id);
  db.prepare('UPDATE analysis_results SET report = ? WHERE job_id = ?').run(JSON.stringify(failed), id);

  const app = await start('element-position');
  return { app, path, result, recheck, job, sessionPath, failed, file, start, reply, author, db };
}

test('read-only recheck isolates an invalid rule citation and suppresses the original overview', async t => {
  const { app, path, result, recheck, job, sessionPath, reply } = await archivedFailure(t, true);
  const { job: preview } = await app.json(recheck);
  assert.equal(preview.phase, 'complete');
  assert.deepEqual(preview.report.commentary.recommendations, job.report.commentary.recommendations);
  assert.equal(preview.report.commentary.overview, job.report.commentary.recommendations[0].current);
  assert.equal(preview.report.commentary.omitted[0].id, 'r4');
  assert.match(preview.report.commentary.omitted[0].reason, /visual.*R001/);
  assert.doesNotMatch(JSON.stringify(preview.report), /地图支持拖动/);
  assert.equal((await app.json(sessionPath)).reply, reply);
  assert.equal((await app.json(path)).status, 'failed');
  assert.equal((await app.json(result)).job.phase, 'failed');
});

test('recheck requires the original public final answer before session end, even after a manual resume', async t => {
  const { app, file, recheck, author } = await archivedFailure(t, false);
  const { final, truncated } = await splitFinal(file);
  await writeFile(file, truncated);
  assert.equal((await app.request(recheck)).status, 409);
  const incomplete = { ...final, message: { ...final.message, stopReason: 'length' } };
  await appendFile(file, JSON.stringify(incomplete) + '\n');
  assert.equal((await app.request(recheck)).status, 409);
  const resumed = { ...final, timestamp: new Date(author.finishedAt + 1).toISOString() };
  await appendFile(file, JSON.stringify(resumed) + '\n');
  assert.equal((await app.request(recheck)).status, 409);
  resumed.message = { ...resumed.message, content: [{ type: 'text', text: '后来另写的回复' }] };
  await writeFile(file, truncated + JSON.stringify(final) + '\n' + JSON.stringify(resumed) + '\n');
  assert.equal((await app.request(recheck)).status, 200);
});

test('recheck rejects an altered overview even when every recommendation is unchanged', async t => {
  const { app, db, reply, author, recheck, start } = await archivedFailure(t, false);
  await app.stop();
  const changed = { ...JSON.parse(reply), overview: '未经审查的新概述' };
  db.prepare('UPDATE omp_sessions SET reply = ? WHERE id = ?').run(JSON.stringify(changed), author.id);
  const modified = await start('element-position');
  assert.equal((await modified.request(recheck)).status, 409);
});

test('rechecking an archived position quote recovers the original report without changing the failed request', async t => {
  const { app, path, result, recheck, job, sessionPath, failed, file, start, reply, author, db } = await archivedFailure(t, false);
  const record = await app.json(path);
  assert.equal(record.canRecheck, true);
  assert.equal(record.status, 'failed');
  const original = await app.json(result);
  assert.equal(original.job.phase, 'failed');
  assert.deepEqual(original.job.report, failed);
  const session = await app.json(sessionPath);
  assert.equal(session.status, 'failed');
  assert.equal(session.error, rejection);
  const { job: recovered } = await app.json(recheck);
  assert.equal(recovered.phase, 'complete');
  assert.equal(recovered.progress, 100);
  assert.equal(recovered.error, undefined);
  assert.match(recovered.warnings.at(-1), /重新校验原稿.*未调用模型/);
  assert.deepEqual(recovered.report.commentary, job.report.commentary);
  assert.deepEqual(recovered.report.reviewFrameTimesUs, { 0: 0 });
  assert.deepEqual(await app.json(result), original);
  assert.deepEqual(await app.json(sessionPath), session);
  assert.deepEqual(await app.json(path), record);
  await app.stop();

  await rename(file, file + '.saved');
  const missing = await start('element-position');
  assert.equal((await missing.request(recheck)).status, 409);
  await missing.stop();
  await rename(file + '.saved', file);
  const changed = JSON.parse(reply);
  changed.recommendations[0].solution = '未经审查的新方案';
  const { final, truncated } = await splitFinal(file);
  final.message.content = [{ type: 'text', text: JSON.stringify(changed) }];
  await writeFile(file, truncated + JSON.stringify(final) + '\n');
  db.prepare('UPDATE omp_sessions SET reply = ? WHERE id = ?').run(JSON.stringify(changed), author.id);
  const modified = await start('element-position');
  assert.equal((await modified.request(recheck)).status, 409);
  assert.deepEqual(await modified.json(result), original);
});
