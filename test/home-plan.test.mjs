import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { access, chmod, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { LIBRARY_VIDEO_HEADER, PLAN_HEADER } from '../dist/contracts.js';
import { isolated, replay, submission, until, upload } from './fixtures/home-plan.mjs';
import { usePreTierQueue } from './fixtures/legacy-queue.mjs';

test('published plans grant a single author video access and preserve separate material and reviewer evidence', async t => {
  const { server, plan, video, dir, start } = await isolated(t, 'slow');
  const { request, json } = server;
  for (const url of ['/testbench', '/testbench-plans.js', '/testbench-research.js', '/research.js', '/testbench-gameplay.js', '/api/testbench/plans']) assert.equal((await request(url)).status, 404);
  const [choice] = await json('/api/published-plans');
  assert.equal(choice.planId, plan.planId);
  assert.equal(choice.stages, undefined);
  const invalid = submission(video, plan);
  invalid.headers[PLAN_HEADER] = JSON.stringify({ planId: plan.planId, version: 1, stages: [] });
  assert.equal((await request('/api/jobs', invalid)).status, 400);
  assert.equal((await request('/api/jobs', submission(video, { ...plan, version: 2 }))).status, 409);
  const id = randomUUID();
  const job = await json('/api/jobs', submission(video, plan, id));
  assert.equal(job.plan.version, 1);
  const poll = '/api/jobs/' + id;
  const first = await until(() => json(poll), j => j.phase === 'research' && j.plan.revision === 1);
  const changed = await json(poll + '?' + new URLSearchParams({ phase: first.phase, progress: first.progress, revision: 0 }));
  assert.equal(changed.plan.revision, first.plan.revision);
  const second = await json(poll + '?' + new URLSearchParams({ phase: first.phase, progress: first.progress, revision: 1 }));
  assert.ok(second.plan.revision > first.plan.revision);
  const path = '/api/history/' + id;
  const { job: result, videoUrl } = await replay(server, id);
  assert.equal(result.phase, 'complete', JSON.stringify(result.plan) + result.error);
  assert.equal(result.plan.stages.length, 5);
  assert.ok(result.plan.stages.every(stage => stage.status === 'complete'));
  assert.ok(Object.values(result.materials).every(item => item.origin === 'model' && item.sourceSha256 === video));
  assert.equal(result.materials.gameplay.dependencies.events.id, result.materials.events.id);
  const [rule, event] = result.report.commentary.problems[0].citations;
  assert.equal(rule.materialId, result.materials.gameplay.id);
  assert.equal(event.materialId, result.materials.events.id);
  assert.equal(result.report.comparison, undefined);
  assert.equal(result.report.commentary.readVideo, true);
  assert.equal((await request(videoUrl, { headers: { range: 'bytes=0-99' } })).status, 206);
  const history = await json(path);
  assert.equal(history.sessions.length, 1);
  assert.equal(history.commentaryAB, undefined);
  const author = await json(path + '/sessions/' + history.sessions[0].id);
  assert.equal(author.label, '评论输出');
  assert.equal(author.variant, undefined);
  assert.match(author.systemPrompt, /按需用 OMP 的 read 查看本次录像 upload\.mp4/);
  assert.doesNotMatch(author.systemPrompt, /本作者只能读授权物料/);
  assert.equal(author.readVideo, true);
  assert.deepEqual(author.videoReview.authorReads.map(read => read.frames), [[{ frame: 2, timeUs: 200000 }]]);
  assert.equal(author.workspace.reads.filter(row => row.success).length, 6);
  const [round, grammar] = author.videoReview.rounds;
  assert.equal(result.report.commentary.version, 3);
  assert.equal((await json(path + '/snapshot')).reviewVersion, 3);
  assert.match(author.systemPrompt, /Markdown 正文/);
  assert.match(author.systemPrompt, /压力累积与释放/);
  assert.match(author.systemPrompt, /不能默认是第一次玩/);
  assert.doesNotMatch(author.systemPrompt, /"importance"|重点问题|一般问题/);
  assert.equal(result.report.commentary.recommendations, undefined);
  assert.deepEqual(author.videoReview.rounds.map(r => r.role), ['fact', 'grammar']);
  assert.notEqual(round.child, grammar.child);
  assert.deepEqual(grammar.frames, []);
  assert.deepEqual(grammar.grammarFindings, [{ id: 'p1', issues: [] }]);
  assert.deepEqual(grammar.dispatch, { problems: [{ id: 'p1', title: '上方提示不易辨认', type: '信息辨识', description: '- 模拟提示切换。' }] });
  assert.match(author.nativeSession.resumeCommand, /TOTOLOOK_REVIEW_PROTOCOL=problems/);
  assert.deepEqual(round.frames, [{ frame: 0, timeUs: 0 }, { frame: 1, timeUs: 100000 }]);
  assert.equal(round.findings[0].basis, 'sequence');
  assert.deepEqual(round.findings[0].frames, [0, 1]);
  assert.deepEqual(author.videoReview.published.problems[0].citations, round.draft.problems[0].citations);
  assert.match(author.nativeSession.resumeCommand, /TOTOLOOK_OMP_MATERIAL_PATHS/);
  assert.match(author.nativeSession.resumeCommand, /TOTOLOOK_OMP_VIDEO=/);
  await assert.rejects(access(join(dir, 'omp-sessions', id, 'sessions', author.id, 'workspace', 'upload.mp4')), { code: 'ENOENT' });
  assert.equal((await json(path + '/parameters')).plan.version, 1);
  const url = path + '/materials/' + rule.materialId + '/0.jpg';
  assert.equal((await request(url)).headers.get('content-type'), 'image/jpeg');
  assert.equal((await request(url.replace(id, randomUUID()))).status, 404);
  assert.equal((await request(url.replace('0.jpg', '99.jpg'))).status, 404);
  await server.stop();
  const resumed = await start('normal');
  assert.deepEqual((await resumed.json(path + '/result')).job.report, result.report);
  assert.equal((await resumed.request(url)).status, 200);
  const image = join(dir, 'omp-sessions', id, 'research', rule.materialId, 'workspace', 'evidence', '0.jpg');
  await chmod(image, 0o600);
  await writeFile(image, 'invalid');
  assert.equal((await resumed.request(url)).status, 404);
  const recording = join(dir, 'analysis-videos', id + '.video');
  await rename(recording, recording + '.original');
  await writeFile(recording, 'different file');
  assert.equal((await resumed.request(videoUrl)).status, 404);
});

test('eight research inputs preserve all evidence in one commentary even with a legacy A/B header', async t => {
  const { server, plan, video, db } = await isolated(t, 'full');
  const request = submission(video, plan);
  request.headers['x-totolook-commentary-ab'] = '1';
  const { id } = await server.json('/api/jobs', request);
  const { job } = await replay(server, id);
  assert.equal(job.phase, 'complete', JSON.stringify(job.plan) + job.error);
  assert.equal(job.plan.sourceSha256, video);
  const path = '/api/history/' + id;
  assert.equal(job.report.comparison, undefined);
  assert.equal(job.report.commentary.readVideo, true);
  assert.ok(job.report.commentary.problems.every(row => !('importance' in row)));
  assert.equal(job.report.commentary.overview, '- 上方提示难以辨认。\n- 提示和背景颜色相近。');
  assert.deepEqual(job.report.commentary.problems.map(row => [row.id, row.title, row.type, row.description]), [
    ['p1', '上方提示不易辨认', '信息辨识', '- **上方提示**与背景颜色相近。\n- 同时观察场地时，字形可能难以分辨。'],
    ['p2', '标记与背景相近', '画面层次', '- 模拟视听反馈。'],
  ]);
  const history = await server.json(path);
  assert.equal(history.sessions.length, 1);
  assert.equal(history.commentaryAB, undefined);
  assert.equal((await server.json(path + '/parameters')).commentaryAB, undefined);
  assert.equal(Object.keys(job.materials).length, 8);
  const { events, gameplay, behavior, feedback, description } = job.materials;
  assert.equal(gameplay.dependencies.description.id, description.id);
  assert.equal(JSON.parse(events.text).entries[0].titleStatus, 'unverified_model_text');
  assert.equal(JSON.parse(gameplay.text).entries[0].origin.independentlyVerified, false);
  for (const material of Object.values(job.materials)) {
    const { id, type, version, createdAt, text } = material;
    assert.deepEqual(await server.json(path + '/research/' + id + '/final'), { id, type, version, createdAt, text });
    assert.equal(material.sourceSha256, video);
    assert.equal(material.video.sourceSha256, video);
    assert.equal(material.independentlyVerified, false);
    if (['description', 'segments'].includes(material.type)) continue;
    assert.ok(material.evidence.length);
    for (const { frame, timeUs, sha256 } of material.evidence) {
      assert.equal(timeUs, frame * 100000);
      assert.equal(sha256, material.hashes[frame]);
      assert.equal((await server.request(path + '/materials/' + material.id + '/' + frame + '.jpg')).status, 200);
    }
  }
  for (const [material, index, entryId] of [[behavior, 0, 'B001'], [feedback, 1, 'F001']]) {
    const data = JSON.parse(material.text);
    assert.equal(data.schemaVersion, 2);
    assert.equal(data.modelAssessment, 'unverified');
    assert.equal(data.entries[0].observations[3].phase, 'supplemental');
    assert.deepEqual(data.sources.events, { materialId: events.id, version: events.version });
    assert.equal(job.report.commentary.problems[index].citations[2].entryId, entryId);
    assert.match(material.prompts.initialPrompt, /待核实的模型转述/);
  }
  const { workspace, videoReview } = await server.json(path + '/sessions/' + history.sessions[0].id);
  assert.deepEqual(workspace.reads.filter(item => item.path.endsWith('description.md')).map(row => row.page), [1, 2]);
  assert.deepEqual(videoReview.published.problems.map(item => item.citations),
    videoReview.rounds[0].draft.problems.map(item => item.citations));
  const image = path + '/materials/' + events.id + '/0.jpg';
  for (const tamper of [item => item.evidence[0].timeUs++, item => item.evidence[0].sha256 = '0'.repeat(64),
    item => item.video.sourceSha256 = 'f'.repeat(64), item => item.independentlyVerified = true]) {
    const item = structuredClone(events);
    tamper(item);
    db.prepare('UPDATE analysis_materials SET data = ? WHERE material_id = ?').run(JSON.stringify(item), events.id);
    assert.equal((await server.request(image)).status, 404);
  }
});

test('text material citations keep the verified video timestamp apart from the approved draft', async t => {
  const { server, plan, video } = await isolated(t, 'segments');
  const { id } = await server.json('/api/jobs', submission(video, plan));
  const { job } = await replay(server, id);
  assert.equal(job.phase, 'complete', job.error);
  const [item] = job.report.commentary.problems;
  assert.deepEqual(item.citations, [{ materialId: job.materials.segments.id, version: 1, entryId: 'S1', frame: 0, quote: '模拟观察' }]);
  assert.deepEqual(job.report.reviewFrameTimesUs, { 0: 0 });
});

test('a converted library video is pinned by bytes and a same-id replacement cannot be prefilled or attached', async t => {
  const { server, plan, video, dir } = await isolated(t, 'segments');
  const file = join(dir, 'video.mp4');
  const originalId = 'b'.repeat(64);
  await upload(server, file, originalId);
  const { id } = await server.json('/api/jobs', submission(originalId, plan));
  const { job, videoUrl } = await replay(server, id);
  const path = '/api/history/' + id;
  assert.equal(job.phase, 'complete', job.error);
  assert.equal(job.plan.sourceSha256, video);
  assert.equal(job.materials.segments.video.id, originalId);
  assert.equal(job.materials.segments.video.sourceSha256, video);
  assert.equal((await server.json(path + '/parameters')).video.id, originalId);
  await server.json('/api/library/' + originalId, { method: 'DELETE' });
  const changed = join(dir, 'changed.mp4');
  execFileSync('ffmpeg', ['-nostdin', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=red:s=128x96:r=10:d=3', '-c:v', 'libx264', changed]);
  await upload(server, changed, originalId);
  assert.equal((await server.json(path + '/parameters')).video, undefined);
  assert.equal((await server.request(videoUrl)).status, 200);
  const archived = join(dir, 'analysis-videos', id + '.video');
  await rename(archived, archived + '.original');
  const attach = source => server.request(videoUrl, { method: 'PUT', headers: { [LIBRARY_VIDEO_HEADER]: source } });
  assert.equal((await attach(originalId)).status, 409);
  assert.equal((await attach(video)).status, 200);
  assert.equal((await server.request(videoUrl)).status, 200);
});

test('queued research survives removal of the publication, source and models, then resumes with its exact inputs', async t => {
  const { server, plan, video, db, start } = await isolated(t, 'wait');
  const blocker = await server.json('/api/jobs', submission(video, plan));
  await until(() => server.json('/api/jobs/' + blocker.id), job => job.plan.stages[0].status === 'running');
  const id = randomUUID();
  const request = submission(video, plan, id);
  assert.equal((await server.json('/api/jobs', request)).phase, 'queued');
  db.prepare("UPDATE analysis_history SET parameters = json_remove(parameters, '$.commentaryModel') WHERE id = ?").run(id);
  db.prepare("UPDATE analysis_queue SET settings = json_remove(settings, '$.commentaryModel') WHERE job_id = ?").run(id);
  db.prepare("UPDATE analysis_inputs SET settings = json_remove(settings, '$.commentaryModel') WHERE job_id = ?").run(id);
  const path = '/api/history/' + id;
  const snapshot = await server.json(path + '/snapshot');
  assert.equal(snapshot.research.snapshot.planId, plan.planId);
  assert.equal(snapshot.research.sourceSha256, video);
  assert.equal(snapshot.research.video.sourceSha256, video);
  db.exec(`UPDATE model_settings SET default_model_id = 'mock/new-model', default_thinking_level = 'medium';
    UPDATE prompt_templates SET revision = 2, overrides = '{"commentary":"new template"}';
    DELETE FROM analysis_plan_publications`);
  await server.json('/api/library/' + video, { method: 'DELETE' });
  assert.equal((await server.json('/api/jobs', request)).id, id);
  assert.equal((await server.request('/api/jobs', submission(video, undefined, id))).status, 409);
  assert.equal((await server.request('/api/jobs', submission(video, plan))).status, 409);
  assert.equal((await server.json('/api/jobs/queue')).waiting[0].plan.version, 1);
  await server.stop('SIGKILL');
  const restarted = await start('skip-author-read');
  const previous = await restarted.json('/api/jobs/' + blocker.id);
  assert.equal(previous.phase, 'interrupted');
  assert.equal(previous.plan.sourceSha256, video);
  const interrupted = await replay(restarted, blocker.id);
  assert.equal((await restarted.request(interrupted.videoUrl)).status, 200);
  assert.ok(previous.plan.stages.every(stage => stage.status === 'interrupted'));
  const { job, videoUrl } = await replay(restarted, id);
  assert.equal(job.phase, 'complete', job.error);
  assert.equal(job.report.commentary.modelId, 'mock/default');
  assert.equal(job.report.commentary.readVideo, false);
  assert.equal(job.materials.gameplay.model.modelId, 'mock/stage');
  assert.deepEqual(await restarted.json(path + '/snapshot'), snapshot);
  assert.equal(db.prepare('SELECT COUNT(*) AS cnt FROM analysis_queue').get().cnt, 0);
  const prefill = await restarted.json(path + '/parameters');
  assert.equal(prefill.plan.version, 1);
  assert.deepEqual(prefill.commentaryModel, snapshot.defaultModel);
  assert.equal(prefill.video, undefined);
  assert.equal((await restarted.request(videoUrl)).status, 200);
});

test('stopping a plan leaves its progress and releases the next legacy job', async t => {
  const { server, plan, video, db } = await isolated(t, 'wait');
  const { id } = await server.json('/api/jobs', submission(video, plan));
  await until(() => server.json('/api/jobs/' + id), j => j.phase === 'research');
  usePreTierQueue(db);
  const legacy = await server.json('/api/jobs', submission(video));
  await server.json('/api/jobs/' + id + '/stop', { method: 'POST' });
  const { job } = await replay(server, id);
  assert.equal(job.phase, 'interrupted');
  assert.ok(job.plan.stages.every(stage => stage.status === 'interrupted'));
  assert.equal((await replay(server, legacy.id)).job.phase, 'complete');
});

async function researchPrompts(dir) {
  const lines = await readFile(join(dir, 'research-prompts.jsonl'), 'utf8');
  return lines.trim().split('\n').map(line => JSON.parse(line));
}

test('research fixes a representative, skipped video, frame gap and missing file in the original sessions', async t => {
  const { server, plan, video, dir } = await isolated(t, 'repair');
  const { id } = await server.json('/api/jobs', submission(video, plan));
  const { job } = await replay(server, id);
  assert.equal(job.phase, 'complete', JSON.stringify(job.plan) + job.error);
  const prompts = await researchPrompts(dir);
  assert.equal(prompts.length, 9);
  const expected = { elements: /代表图.*7/, interface: /录像画面/, events: /缺帧 2/, gameplay: /materials\/events\.json/ };
  for (const stage of job.plan.stages) {
    const calls = prompts.filter(row => row.sessionId === stage.materialId);
    assert.equal(stage.status, 'complete');
    assert.equal(stage.reason, undefined);
    assert.deepEqual(job.materials[stage.id].workspace.repair, stage.repair);
    if (!expected[stage.id]) {
      assert.deepEqual(calls.map(row => row.id), ['prompt']);
      assert.equal(stage.repair, undefined);
      continue;
    }
    assert.deepEqual(calls.map(row => row.id), ['prompt', 'repair-prompt']);
    assert.equal(calls[0].pid, calls[1].pid);
    assert.match(stage.repair.reason, expected[stage.id]);
    assert.ok(calls[1].message.includes(stage.repair.reason));
    assert.ok(stage.startedAt <= stage.repair.startedAt && stage.repair.startedAt <= stage.finishedAt);
  }
  const { elements, events, gameplay } = job.materials;
  assert.match(events.workspace.repair.reason, /materials\/elements\.json/);
  assert.equal(JSON.parse(elements.text).entries[0].representativeFrame, 0);
  assert.deepEqual(events.evidence.map(row => row.frame), [0, 1, 3]);
  assert.deepEqual(gameplay.workspace.reads.map(row => row.path), ['INDEX.md', 'materials/segments.json',
    'materials/elements.json', 'materials/interface.json', 'materials/events.json']);
  assert.equal(gameplay.dependencies.events.id, events.id);
  assert.equal((await server.json('/api/history/' + id)).sessions.length, 1);
});

test('a second validation failure blocks dependents and keeps earlier materials without dispatching a review', async t => {
  const { server, plan, video, dir } = await isolated(t, 'fail');
  const { id } = await server.json('/api/jobs', submission(video, plan));
  const { job } = await replay(server, id);
  assert.equal(job.phase, 'failed');
  assert.match(job.error, /关键事件/);
  assert.deepEqual(job.plan.stages.map(row => row.status), ['complete', 'complete', 'complete', 'failed', 'blocked']);
  const failed = job.plan.stages[3];
  assert.match(failed.repair.reason, /关键事件/);
  assert.notEqual(failed.reason, failed.repair.reason);
  const prompts = await researchPrompts(dir);
  assert.equal(prompts.length, 5);
  const [first, second] = prompts.slice(-2);
  assert.equal(first.sessionId, second.sessionId);
  assert.equal(first.pid, second.pid);
  assert.equal(second.id, 'repair-prompt');
  assert.ok(second.message.includes(failed.repair.reason));
  assert.equal(Object.keys(job.materials).length, 3);
  assert.equal((await server.json('/api/history/' + id)).sessions.length, 0);
});

test('material reads, independent review and unchanged citations are required even when the reply looks valid', async t => {
  const { server, plan, video, start } = await isolated(t, 'reject');
  for (const mode of ['reject', 'tamper', 'no-child', 'unread', 'empty', 'skip-author-read', 'failed-author-read']) {
    const app = mode === 'reject' ? server : await start(mode);
    const { id } = await app.json('/api/jobs', submission(video, plan));
    const { job } = await replay(app, id);
    const noAuthorImage = mode === 'skip-author-read' || mode === 'failed-author-read';
    assert.equal(job.phase, mode === 'empty' || noAuthorImage ? 'complete' : 'failed', mode);
    if (mode === 'empty') assert.deepEqual(job.report.commentary.problems, []);
    else if (noAuthorImage) {
      assert.equal(job.report.commentary.readVideo, false);
      assert.equal(job.report.commentary.status, 'complete');
      const path = '/api/history/' + id;
      const { sessions } = await app.json(path);
      assert.equal(sessions.length, 1);
      const author = await app.json(path + '/sessions/' + sessions[0].id);
      assert.equal(author.readVideo, false);
      assert.deepEqual(author.videoReview.authorReads, []);
      assert.deepEqual(author.videoReview.rounds[0].frames.map(item => item.frame), [0, 1]);
    } else {
      assert.equal(job.report.commentary.status, 'failed');
      assert.equal(job.report.commentary.readVideo, true);
      assert.equal(job.report.commentary.problems, undefined);
      assert.equal(job.plan.stages.at(-1).status, 'complete');
    }
    await app.stop();
  }
});

test('a reviewer must confirm the exact material, original quote and returned frame of the submitted version', async () => {
  const { CommentaryMaterials } = await import('../dist/server/commentary-materials.js');
  const { CommentaryReview } = await import('../dist/server/commentary-review.js');
  const video = { id: 'fixture', durationMs: 3000, sourceSha256: digest };
  const citation = { materialId: 'current', version: 2, entryId: 'R001', frame: 1, quote: '模拟规则' };
  const entry = { id: 'R001', status: 'confirmed', basis: 'text', claim: '模拟规则', ...ruleStatus,
    observations: [{ frame: 1, timeUs: 100000, kind: 'support', stateOrigin: 'model', events: [] }] };
  function build(rule = entry, version = 2, hashes = { 1: digest }, runId = 'attempt', sourceSha256 = digest) {
    const material = { origin: 'model', independentlyVerified: false, sourceSha256, id: 'current', version: 2, runId: 'attempt',
      video, type: 'gameplay', hashes, evidence: [{ frame: 1, timeUs: 100000, sha256: digest }], dependencies: {},
      text: JSON.stringify({ schemaVersion: 1, videoId: video.id, durationMs: video.durationMs, sourceSha256,
        type: 'gameplay', sources: {}, entries: [rule] }) };
    return new CommentaryMaterials({ video, sourceSha256: digest, snapshot: { stages: [{ id: 'rules', outputType: 'gameplay', sources: {} }] },
      stages: [{ stageId: 'rules', status: 'complete', attempts: [{ id: 'current', sourceSha256: digest, runId, inputs: {},
        output: { ...material, version } }] }], materials: { rules: material } }, [0, 100000]);
  }
  assert.throws(() => build(entry, 1), /不一致/);
  assert.throws(() => build(entry, 2, undefined, 'different'), /不一致/);
  assert.throws(() => build(entry, 2, undefined, 'attempt', 'other-recording'), /不一致/);
  const research = build();
  const item = { tier: 'explore', title: '标记', current: '模拟文字', target: '识别', solution: '突出显示', tradeoff: '空间',
    citations: [citation], evidenceIds: [] };
  const model = { modelId: 'mock/vision', thinkingLevel: 'low' };
  function publish({ source = research, draft = item, final = draft, verdict = {}, frames = [{ frame: 1, timeUs: 100000 }] } = {}) {
    const review = new CommentaryReview(model, [], () => {}, source);
    review.event({ kind: 'draft', call: 'task', draft: { recommendations: [{ ...draft, id: 'r1' }] } });
    review.event({ kind: 'frames', child: 'child', frames });
    review.event({ kind: 'verdict', call: 'task', child: 'child', model: model.modelId, level: model.thinkingLevel,
      findings: [{ id: 'r1', verdict: 'supported', reason: '模拟', basis: 'frame', frames: [1], evidenceIds: [], issues: [] }], ...verdict });
    return review.publish(JSON.stringify({ overview: '模拟', recommendations: [final] }), 'mock/author').status;
  }
  assert.equal(publish(), 'complete');
  for (const invalid of [{ materialId: 'unrelated' }, { version: 1 }, { entryId: 'R002' }, { frame: 0 }, { quote: '无依据' }, { path: '/file' }]) {
    assert.equal(publish({ draft: { ...item, citations: [{ ...citation, ...invalid }] } }), 'failed');
  }
  for (const extra of [{ evidenceIds: ['unknown'] }, { hidden: 1 }, { current: '模拟文字 ' },
    { citations: [citation, citation] }, { citations: [{ ...citation, quote: '规则' }] }]) {
    assert.equal(publish({ final: { ...item, ...extra } }), 'failed');
  }
  for (const verdict of [{ child: 'other' }, { model: 'mock/other' }, { level: 'high' }, { call: 'other' }, { findings: [] }]) {
    assert.equal(publish({ verdict }), 'failed');
  }
  assert.equal(publish({ frames: [{ frame: 1, timeUs: 90000 }] }), 'failed');
  assert.equal(publish({ source: build({ ...entry, status: 'hypothesis' }) }), 'failed');
  assert.equal(publish({ source: build({ ...entry, basis: 'inference' }) }), 'failed');
  assert.equal(publish({ source: build({ ...entry, evidenceCheck: 'references' }) }), 'failed');
  assert.throws(() => build(entry, 2, {}), /不一致/);
  assert.throws(() => build({ ...entry, origin: { kind: 'model', independentlyVerified: true } }), /不一致/);
});

test('explicit stage thinking level drift blocks the prompt and dependents while auto keeps the resolved level', async t => {
  const first = await isolated(t, 'wrong-level');
  const { id } = await first.server.json('/api/jobs', submission(first.video, first.plan));
  const { job } = await replay(first.server, id);
  assert.equal(job.phase, 'failed');
  assert.match(job.plan.stages[0].reason, /档位/);
  assert.deepEqual(job.plan.stages.map(row => row.status), ['failed', 'blocked', 'blocked', 'blocked', 'blocked']);
  assert.deepEqual(job.materials, {});
  assert.equal((await first.server.json('/api/history/' + id)).sessions.length, 0);
  await assert.rejects(access(join(first.dir, 'unexpected-prompt')), { code: 'ENOENT' });
  await first.server.stop();
  const later = await isolated(t, 'wrong-event-level');
  const failed = await later.server.json('/api/jobs', submission(later.video, later.plan));
  const { job: partial } = await replay(later.server, failed.id);
  assert.deepEqual(partial.plan.stages.map(row => row.status), ['complete', 'complete', 'complete', 'failed', 'blocked']);
  assert.equal(Object.keys(partial.materials).length, 3);
  assert.match(partial.plan.stages[3].reason, /档位/);
  await assert.rejects(access(join(later.dir, 'unexpected-prompt')), { code: 'ENOENT' });
  await later.server.stop();
  const automatic = await isolated(t, 'auto-level');
  const next = await automatic.server.json('/api/jobs', submission(automatic.video, automatic.plan));
  const { job: success } = await replay(automatic.server, next.id);
  assert.equal(success.phase, 'complete', success.error);
  assert.equal(Object.keys(success.materials).length, 5);
  for (const item of Object.values(success.materials)) {
    assert.equal(item.model.thinkingLevel, 'auto');
    assert.equal(item.effectiveThinkingLevel, 'medium');
  }
});

const digest = 'a'.repeat(64);
const ruleStatus = { origin: { kind: 'model', independentlyVerified: false }, evidenceCheck: 'same-frame-quotes' };
const titleStatus = 'unverified_model_text';
const verification = { frameTimes: 'checked', referenceIds: 'checked', input: 'unknown', causality: 'unknown', outcome: 'unknown' };
const timeline = [0, 17001, 95123, 150312, 440030];
const stageModel = { modelId: 'mock/vision', thinkingLevel: 'low' };
const eventRef = { materialId: 'events', version: 3, entryId: 'EV001', frame: 0, quote: '提示切换' };
const ruleRef = { materialId: 'rules', version: 4, entryId: 'R001', frame: 0, quote: '画面中有提示' };

function evidencePlan({ during = 1, stride = 1, evidenceMode, manual = true, eventId = 'EV001', support = 0,
  wrongTime = false, stale = false, sample, ui = false } = {}) {
  const sourceSha256 = digest;
  const video = { id: 'fixture', durationMs: 500, sourceSha256 };
  const materials = {};
  const stages = [];
  const snapshot = { stages: [] };
  function add(id, type, entries, parents = {}, metadata = {}) {
    const version = id === 'rules' ? 4 : id === 'alternate' ? 5 : 3;
    const sources = Object.fromEntries(Object.entries(parents).map(([key, value]) => [key, { materialId: value.id, version: value.version }]));
    if (stale && type === 'gameplay') sources.events.version++;
    const data = { type, schemaVersion: 1, entries, sources, videoId: video.id, durationMs: video.durationMs, sourceSha256, ...metadata };
    const output = { id, type, version, video, runId: 'run-' + id };
    const frames = new Set(entries.flatMap(entry => entry.observations.map(obs => obs.frame)));
    materials[id] = { ...output, origin: 'model', independentlyVerified: false, sourceSha256, text: JSON.stringify(data), dependencies: parents,
      evidence: Array.from(frames, frame => ({ frame, timeUs: timeline[frame], sha256: digest })),
      hashes: Object.fromEntries(Array.from(frames, frame => [frame, digest])) };
    stages.push({ stageId: id, status: 'complete', attempts: [{ id, runId: output.runId, sourceSha256, output, inputs: parents }] });
    snapshot.stages.push({ id, outputType: type,
      sources: Object.fromEntries(Object.entries(parents).map(([key, value]) => [key, { stageId: value.id }])) });
    return output;
  }
  const observations = ['before', 'during', 'after'].flatMap((phase, i) => {
    const frame = during + (i - 1) * stride;
    const timeUs = timeline[frame];
    return timeUs === undefined ? [] : [{ phase, frame, timeUs: wrongTime && i === 1 ? timeUs + 1 : timeUs, state: '状态' + frame, stateStatus: titleStatus }];
  });
  const events = ['EV001', 'EV002'].map(id => ({ id, evidenceMode, observations, titleStatus, verification, title: eventRef.quote, timeUs: timeline[during] }));
  const source = add('events', 'events', events);
  if (ui) add('ui', 'interface', [{ id: 'UI01', observations: [
    { frame: 0, timeUs: 0, state: '准星旁提示拾取', text: 'F 拾取' },
    { frame: 2, timeUs: timeline[2], state: '右侧标出进度', text: '8/10' },
  ] }]);
  add('alternate', 'events', events);
  if (manual) add('rules', 'gameplay', [{ ...ruleStatus, id: 'R001', status: 'confirmed', basis: 'text', claim: ruleRef.quote,
    observations: [{ kind: 'support', frame: support, timeUs: timeline[support], stateOrigin: 'model',
      events: [{ id: eventId, name: eventRef.quote, titleStatus }] }] }], { events: source });
  if (sample) add('behavior', 'behavior', [{ id: 'B001', observations: [{ frame: 0, eventId: 'EV001', timeUs: 0,
    phase: 'before', ...sample }] }], { events: source }, { schemaVersion: 2, evidenceScope: 'sampledFrames', modelAssessment: 'unverified' });
  return { snapshot, stages, materials, sourceSha256, video };
}

async function verdictFor({ plan = evidencePlan(), refs = [ruleRef, eventRef], basis = 'sequence', frames = [0, 1],
  evidenceKind, videoFrames = [], authorFrames = videoFrames, evidence = [], evidenceIds = [], corrections,
  current = eventRef.quote, returned = frames.map(frame => ({ frame, timeUs: timeline[frame] })) } = {}) {
  const { CommentaryMaterials } = await import('../dist/server/commentary-materials.js');
  const { CommentaryReview } = await import('../dist/server/commentary-review.js');
  const research = new CommentaryMaterials(plan, timeline, evidenceKind ? 2 : 1);
  const review = new CommentaryReview(stageModel, evidence, () => {}, research);
  const item = { tier: 'explore', title: '标记', current, target: '识别', solution: '突出显示', tradeoff: '空间',
    citations: refs, evidenceIds, ...(evidenceKind ? { evidenceKind, videoFrames } : {}) };
  if (authorFrames.length) review.event({ kind: 'authorImage', call: 'read', frames: authorFrames.map(frame => ({ frame, timeUs: timeline[frame] })) });
  review.event({ kind: 'draft', call: 'task', draft: { recommendations: [{ ...item, id: 'r1' }] } });
  review.event({ kind: 'frames', child: 'reviewer', frames: returned });
  review.event({ kind: 'verdict', child: 'reviewer', call: 'task', model: stageModel.modelId, level: stageModel.thinkingLevel,
    corrections, findings: [{ id: 'r1', verdict: 'supported', reason: '模拟', basis, frames, evidenceIds, issues: [] }] });
  return review.publish(JSON.stringify({ overview: '模拟', recommendations: [item] }), 'mock/author').status;
}

test('visual advice can use verified UI without a rule or event but cannot borrow a corrected or unrelated entry', async () => {
  const ref = { materialId: 'ui', version: 3, entryId: 'UI01', frame: 0, quote: '准星旁提示拾取' };
  const args = { plan: evidencePlan({ ui: true }), evidenceKind: 'visual', refs: [ref], frames: [0], basis: 'frame', current: '准星旁有提示' };
  assert.equal(await verdictFor(args), 'complete');
  for (const change of [{ version: 2 }, { entryId: 'UI02' }, { frame: 1 }, { quote: '键位为 F' }]) {
    assert.equal(await verdictFor({ ...args, refs: [{ ...ref, ...change }] }), 'failed');
  }
  for (const current of ['按下后没有反馈', '计数从 0/3 变为 1/3', '碰撞后立即消失']) {
    assert.equal(await verdictFor({ ...args, current }), 'failed');
  }
  const correction = { materialId: 'ui', version: 3, entryId: 'UI01', frame: 0, reason: '物料文字与录像矛盾' };
  for (const change of [{}, { frame: 1 }, { entryId: 'UI02' }, { version: 2 }]) {
    assert.equal(await verdictFor({ ...args, corrections: [{ ...correction, ...change }] }), 'failed');
  }
  const { CommentaryMaterials } = await import('../dist/server/commentary-materials.js');
  const locations = new CommentaryMaterials(args.plan, timeline, 2).reviewLocations();
  assert.match(locations, /"entryId":"UI01","frame":0,"text":"F 拾取"/);
  const progress = { ...ref, frame: 2, quote: '右侧标出进度' };
  assert.equal(await verdictFor({ ...args, frames: [2], current: progress.quote, refs: [progress], corrections: [correction],
    returned: [0, 2].map(frame => ({ frame, timeUs: timeline[frame] })) }), 'complete');
});

test('sequence, timing and pattern require progressively different direct evidence', async () => {
  const direct = (evidenceKind, videoFrames, extra = {}) => verdictFor({ evidenceKind, videoFrames, frames: videoFrames, refs: [], ...extra });
  assert.equal(await direct('sequence', [0, 3], { current: '计数从 0/3 变为 1/3' }), 'complete');
  assert.equal(await direct('sequence', [0], { frames: [0, 3] }), 'failed');
  assert.equal(await direct('sequence', [0, 3], { current: '按下后没有反馈' }), 'failed');
  assert.equal(await direct('timing', [1, 2, 3]), 'complete');
  assert.equal(await direct('timing', [0, 1]), 'complete');
  assert.equal(await direct('timing', [3, 4]), 'complete');
  for (const frames of [[1, 2], [0, 1, 3], [0, 2, 3], [0, 1, 1], [2, 1, 0]]) {
    assert.equal(await direct('timing', frames), 'failed');
  }
  assert.equal(await direct('timing', [1, 2, 3], { frames: [1, 3] }), 'failed');
  assert.equal(await direct('pattern', [1, 2]), 'failed');
  assert.equal(await direct('pattern', [0, 4]), 'failed');
  assert.equal(await direct('pattern', [0, 1, 2, 3]), 'failed');
  assert.equal(await direct('pattern', [0, 1, 3, 4]), 'complete');
});

test('mechanics keep strict pairs or require a confirmed rule and a separately reviewed instance', async () => {
  const args = { evidenceKind: 'mechanic', plan: evidencePlan({ eventId: 'EV007' }) };
  assert.equal(await verdictFor({ evidenceKind: 'mechanic' }), 'complete');
  assert.equal(await verdictFor(args), 'failed');
  assert.equal(await verdictFor({ ...args, refs: [], videoFrames: [0, 1] }), 'failed');
  assert.equal(await verdictFor({ ...args, refs: [ruleRef], videoFrames: [0] }), 'failed');
  assert.equal(await verdictFor({ ...args, refs: [ruleRef], videoFrames: [1] }), 'complete');
  assert.equal(await verdictFor({ ...args, refs: [ruleRef], videoFrames: [1], frames: [1, 2] }), 'failed');
});

test('sound-only advice requires real nonvisual evidence and a matching reviewer verdict', async () => {
  const audio = { id: 'A1', kind: 'sound', startMs: 0, endMs: 12, observation: '短促声音' };
  const args = { evidenceKind: 'audio', evidence: [audio], evidenceIds: ['A1'], basis: 'audio', frames: [], refs: [] };
  assert.equal(await verdictFor(args), 'complete');
  assert.equal(await verdictFor({ ...args, evidenceIds: [] }), 'failed');
  assert.equal(await verdictFor({ ...args, evidence: [{ ...audio, kind: 'frame' }] }), 'failed');
  assert.equal(await verdictFor({ ...args, basis: 'frame', frames: [0] }), 'failed');
});

test('an invalid audio id and missing rule trigger one new review within the author session', async t => {
  const { server, plan, video } = await isolated(t, 'repair-citations');
  const { id } = await server.json('/api/jobs', submission(video, plan));
  const { job } = await replay(server, id);
  assert.equal(job.phase, 'complete', job.error);
  const path = '/api/history/' + id;
  const history = await server.json(path);
  const session = await server.json(path + '/sessions/' + history.sessions[0].id);
  const [first, second] = session.videoReview.rounds;
  assert.deepEqual(session.videoReview.rounds.map(r => r.role), ['fact', 'fact', 'grammar']);
  assert.match(first.blocked?.p1 ?? first.error, /声音编号/);
  assert.notEqual(first.child, second.child);
  assert.equal(second.error, undefined);
  assert.deepEqual(job.report.commentary.problems[0].citations.map(ref => ref.entryId), ['R001', 'EV001']);
});

test('the citation guide includes only verified same-version rule and event pairs', async () => {
  const { CommentaryMaterials } = await import('../dist/server/commentary-materials.js');
  const guide = options => new CommentaryMaterials(evidencePlan(options), timeline).citationGuide();
  assert.ok(guide().includes(JSON.stringify([ruleRef, { ...eventRef, frame: 1 }])));
  assert.doesNotMatch(guide(), /alternate/);
  assert.match(guide({ eventId: 'EV009' }), /没有可关联/);
  assert.equal(guide({ manual: false }), '');
});

test('dynamic event titles require the actual occurrence and a same-event contrast in the child finding', async () => {
  assert.equal(await verdictFor(), 'complete');
  for (const config of [
    { basis: 'frame', frames: [0] }, { basis: 'frame' }, { frames: [0, 2] }, { frames: [0, 4] },
    { frames: [0, 2], returned: [0, 1, 2].map(frame => ({ frame, timeUs: timeline[frame] })) },
    { returned: [{ frame: 0, timeUs: 0 }, { frame: 1, timeUs: 17000 }] },

    { plan: evidencePlan({ manual: false }), refs: [{ ...eventRef, frame: 1 }], frames: [1, 4] },
    { plan: evidencePlan({ manual: false }), refs: [{ ...eventRef, quote: '状态0' }], frames: [0], basis: 'frame' },
  ]) assert.equal(await verdictFor(config), 'failed');
  await assert.rejects(verdictFor({ plan: evidencePlan({ wrongTime: true }) }), /不一致/);
  const simple = evidencePlan({ manual: false });
  assert.equal(await verdictFor({ plan: simple, refs: [{ ...eventRef, frame: 1 }], frames: [1, 2] }), 'complete');
  assert.equal(await verdictFor({ plan: simple, refs: [{ ...eventRef, quote: '状态0' }], current: '状态0', frames: [0], basis: 'frame' }), 'complete');
});

test('continuous event reviews require an adjacent frame as well as the recorded comparison, leaving legacy events unchanged', async () => {
  const { CommentaryMaterials } = await import('../dist/server/commentary-materials.js');
  const wide = { during: 2, stride: 2 };
  const plan = evidencePlan({ ...wide, evidenceMode: 'continuous' });
  const locations = new CommentaryMaterials(plan, timeline).reviewLocations();
  assert.match(locations, /"evidenceMode":"continuous"/);
  assert.match(locations, /先汇总全部条目的必读帧.*紧邻帧/);
  assert.equal(await verdictFor({ plan, frames: [0, 2, 4] }), 'failed');
  assert.equal(await verdictFor({ plan, frames: [0, 2], returned: [0, 1, 2].map(frame => ({ frame, timeUs: timeline[frame] })) }), 'failed');
  assert.equal(await verdictFor({ plan, frames: [0, 1, 2], returned: [0, 2].map(frame => ({ frame, timeUs: timeline[frame] })) }), 'failed');
  assert.equal(await verdictFor({ plan, frames: [0, 1, 2] }), 'complete');
  assert.equal(await verdictFor({ plan, frames: [0, 2, 3] }), 'complete');
  const onlyEvent = evidencePlan({ ...wide, evidenceMode: 'continuous', manual: false });
  assert.equal(await verdictFor({ plan: onlyEvent, refs: [{ ...eventRef, frame: 2 }], frames: [1, 2, 3] }), 'failed');
  assert.equal(await verdictFor({ plan: onlyEvent, refs: [{ ...eventRef, quote: '状态0' }], current: '状态0', frames: [0], basis: 'frame' }), 'complete');
  assert.equal(await verdictFor({ plan: evidencePlan({ evidenceMode: 'continuous' }) }), 'complete');
  const legacy = evidencePlan(wide);
  assert.doesNotMatch(new CommentaryMaterials(legacy, timeline).reviewLocations(), /evidenceMode/);
  assert.equal(await verdictFor({ plan: legacy, frames: [0, 2] }), 'complete');
  assert.equal(await verdictFor({ plan: evidencePlan({ ...wide, evidenceMode: 'other' }), frames: [0, 2] }), 'failed');
});

test('sampled events support state comparisons and quoted UI but cannot verify transient or causal claims', async () => {
  const { CommentaryMaterials } = await import('../dist/server/commentary-materials.js');
  const plan = evidencePlan({ during: 2, stride: 2, evidenceMode: 'sampled' });
  assert.match(new CommentaryMaterials(plan, timeline).reviewLocations(), /"evidenceMode":"sampled"/);
  for (const current of ['左侧有两个圆点，下一采样点只见一个。', '画面显示“触发机关”']) {
    assert.equal(await verdictFor({ plan, frames: [0, 2], current }), 'complete');
  }
  assert.equal(await verdictFor({ plan, frames: [0, 1] }), 'failed');
  for (const current of ['圆点碰撞后消失。', '画面一直闪烁。', '按下后触发机关。']) {
    assert.equal(await verdictFor({ plan, frames: [0, 1, 2, 3, 4], current }), 'failed');
  }
});

test('reviewer read exposes exact frame batches and respects legacy author access restrictions', async t => {
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier !== '@oh-my-pi/pi-coding-agent') return next(specifier, context);
      return { shortCircuit: true, url: 'data:text/javascript,export const createReadTool = () => ({})' };
    },
  });
  t.after(() => hooks.deregister());
  const { default: extension } = await import('../scripts/omp-commentary-review.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'totolook-review-frames-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const video = join(dir, 'upload.mp4');
  execFileSync('ffmpeg', ['-nostdin', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=red:s=128x96:r=10:d=1', '-c:v', 'libx264', video]);
  const { env } = process;
  t.after(() => { process.env = env; });
  process.env = { ...env, TOTOLOOK_REVIEW_SESSION: 'parent', TOTOLOOK_REVIEW_VIDEO: video,
    TOTOLOOK_REVIEW_WORKSPACE: dir, TOTOLOOK_OMP_MATERIAL_PATHS: '["INDEX.md"]' };
  delete process.env.TOTOLOOK_OMP_VIDEO;
  let read;
  extension({ registerTool(tool) { read = tool; }, on() {} });
  const spec = read.parameters.properties.frames;
  assert.deepEqual([spec.minItems, spec.maxItems, spec.items.type, spec.items.minimum], [1, 12, 'integer', 0]);
  const run = (input, id = 'reviewer') => read.execute('call', input, new AbortController().signal, undefined,
    { sessionManager: { getSessionId: () => id } });
  const input = { path: 'upload.mp4', frames: [3, 99, 1, 2] };
  await assert.rejects(run(input, 'parent'), /无权/);
  await assert.rejects(run({ ...input, path: 'INDEX.md' }, 'parent'), /物料不支持/);
  await assert.rejects(run({ ...input, path: 'other.mp4' }), /只能读取/);
  await assert.rejects(run({ ...input, path: 'upload.mp4:1' }), /一种/);
  await assert.rejects(run({ ...input, times: ['0.1s'] }), /一种/);
  const result = await run(input);
  assert.deepEqual(result.details.totolookFrames.frames.map(item => item.frame), [3, undefined, 1, 2]);
  assert.equal(result.content.filter(item => item.type === 'image').length, 3);
  assert.match(result.content.at(-1).text, /还可取 32 \/ 36 帧。已读帧号：3、1、2。/);
  const repeat = { path: 'upload.mp4', times: Array(12).fill('0.1s') };
  const first = run(repeat);
  const second = run(repeat);
  await assert.rejects(run(repeat), /未取帧。.*还可取 8 /);
  await Promise.all([first, second]);
  const last = await run({ path: 'upload.mp4', frames: Array(8).fill(99) });
  assert.equal(last.isError, true);
  assert.match(last.content.at(-1).text, /还可取 0 .*已读帧号：3、1、2。.*yield/);
  await assert.rejects(run({ path: 'upload.mp4:3' }), /未取帧。.*yield/);
  const next = await run({ path: 'upload.mp4:2' }, 'next-reviewer');
  assert.match(next.content.at(-1).text, /还可取 35 .*已读帧号：2。/);
  process.env.TOTOLOOK_OMP_VIDEO = video;
  extension({ registerTool(tool) { read = tool; }, on() {} });
  const author = await run(input, 'parent');
  assert.deepEqual(author.details.totolookFrames.frames.map(item => item.frame), [3, undefined, 1, 2]);
  assert.equal(author.content.filter(item => item.type === 'image').length, 3);
  assert.doesNotMatch(author.content.at(-1).text ?? '', /本轮审查/);
  for (let i = 0; i < 3; i++) assert.equal((await run(repeat, 'parent')).details.totolookFrames.frames.length, 12);
});

test('zero and last-frame events preserve real presentation times and require the available contrast', async () => {
  const opening = evidencePlan({ during: 0 });
  assert.equal(await verdictFor({ plan: opening }), 'complete');
  assert.equal(await verdictFor({ plan: opening, frames: [0, 2] }), 'failed');
  const ending = evidencePlan({ during: 4, support: 4 });
  const refs = [{ ...ruleRef, frame: 4 }, { ...eventRef, frame: 4 }];
  assert.equal(await verdictFor({ plan: ending, refs, frames: [3, 4] }), 'complete');
  assert.equal(await verdictFor({ plan: ending, refs, frames: [2, 4] }), 'failed');
  assert.equal(await verdictFor({ plan: ending, refs, frames: [3, 4],
    returned: [{ frame: 3, timeUs: 150312 }, { frame: 4, timeUs: 440000 }] }), 'failed');
});

test('complete plans bind every cited rule support to its own event id and material version', async () => {
  const different = { ...eventRef, entryId: 'EV002' };
  const alternate = { ...eventRef, materialId: 'alternate', version: 5 };
  for (const refs of [[eventRef], [ruleRef], [ruleRef, different], [ruleRef, alternate], [ruleRef, eventRef, different],
    [ruleRef, eventRef, alternate], [ruleRef, { ...eventRef, version: 4 }], [ruleRef, { ...eventRef, quote: '提' }]]) {
    assert.equal(await verdictFor({ refs }), 'failed');
  }
  assert.equal(await verdictFor({ plan: evidencePlan({ eventId: 'EV002' }), refs: [ruleRef, different] }), 'complete');
  assert.equal(await verdictFor({ plan: evidencePlan({ support: 4 }), frames: [0, 1, 4],
    refs: [{ ...ruleRef, frame: 4 }, eventRef] }), 'failed');
  await assert.rejects(verdictFor({ plan: evidencePlan({ stale: true }) }), /上游版本/);
});

test('research references must match the exact event version, phase and sampled state without promoting model assessments', async () => {
  const ref = { ...eventRef, entryId: 'B001', materialId: 'behavior', quote: '状态0' };
  const refs = [ruleRef, eventRef, ref];
  assert.equal(await verdictFor({ plan: evidencePlan({ sample: {} }), refs }), 'complete');
  for (const sample of [{ phase: 'supplemental' }, { phase: 'after' }, { eventId: 'EV002' }]) {
    assert.equal(await verdictFor({ plan: evidencePlan({ sample }), refs }), 'failed');
  }
  for (const [id, alter] of [
    ['events', data => data.entries[0].titleStatus = 'verified'],
    ['events', data => data.entries[0].verification.input = 'verified'],
    ['events', data => data.entries[0].observations[0].stateStatus = 'confirmed'],
    ['rules', data => data.entries[0].observations[0].stateOrigin = 'human'],
    ['behavior', data => data.modelAssessment = 'verified'],
    ['behavior', data => data.sourceSha256 = 'b'.repeat(64)],
    ['behavior', data => data.sources.events.version++],
  ]) {
    const plan = evidencePlan({ sample: {} });
    const data = JSON.parse(plan.materials[id].text);
    alter(data);
    plan.materials[id].text = JSON.stringify(data);
    await assert.rejects(verdictFor({ plan, refs }), /不一致|上游版本/);
  }
});
