import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ANALYSIS_TIERS, COMMENTARY_MODEL_HEADER, DEFAULT_ANALYSIS_TIER, FACT_MODEL_HEADER, FULL_ANALYSIS_TIER, GRAMMAR_MODEL_HEADER, HOME_ANALYSIS_TIERS,
  legacyHomeAnalysisTier, MODEL_SETTINGS_PATH, OBSERVATION_MODEL_HEADER, QUICK_ANALYSIS_TIER } from '../dist/contracts.js';
import { queuedSettings } from '../dist/server/history.js';
import { defaultTierPlan } from '../dist/server/home-plan.js';
import { stageLimits } from '../dist/server/research-runtime.js';
import { inspectRewind, prepareRewind } from '../dist/server/rewind.js';
import { isolated, replay, service, submission, until, upload } from './fixtures/home-plan.mjs';

const core = ['segments', 'elements', 'interface', 'events', 'gameplay'];
const regular = [...core, 'feedback'];
const expected = { Lite: core, 常规: regular, Ultra: [...regular, 'description', 'behavior'] };
const retired = [
  { planId: 'fa859239-c529-41af-94dd-fe453fd40d52', targetMinutes: 30, stages: 4 },
  { planId: '5aec00e1-d5b0-4d3f-ac24-a07788e602f3', targetMinutes: null, stages: 8 },
  { planId: 'f9f7e8fc-69d8-4b2a-824a-eacf8e13136a', targetMinutes: 60, stages: 7 },
];

test('fresh installations list only quick and deep reviews while saved legacy choices and headerless standard analysis still work', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'totolook-tiers-'));
  const server = await service(dir, 'normal');
  t.after(async () => {
    await server.stop();
    await rm(dir, { recursive: true, force: true });
  });
  const file = join(dir, 'video.mp4');
  execFileSync('ffmpeg', ['-nostdin', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=128x96:r=10:d=3', '-c:v', 'libx264', file]);
  const video = await upload(server, file);
  const choices = await server.json('/api/published-plans');
  const jobs = {};
  assert.deepEqual(HOME_ANALYSIS_TIERS.map(({ name, targetMinutes }) => [name, targetMinutes]),
    [['速评', 10], ['深评', 60]]);
  assert.deepEqual(choices, HOME_ANALYSIS_TIERS.map(({ planId, name }) => ({ planId, name, version: 1 })));
  assert.equal(FULL_ANALYSIS_TIER.planId, '370fa4fa-9989-42a6-976e-0a92824c5cef');
  const plans = [...ANALYSIS_TIERS, ...HOME_ANALYSIS_TIERS, ...retired];
  assert.equal(new Set(plans.map(tier => tier.planId)).size, plans.length);
  for (const { planId } of retired) {
    assert.equal((await server.request('/api/jobs', submission(video, { planId, version: 1 }))).status, 409);
  }
  assert.equal(DEFAULT_ANALYSIS_TIER.name, '常规');
  assert.deepEqual(ANALYSIS_TIERS.map(tier => tier.name), Object.keys(expected));
  const settings = await server.json(MODEL_SETTINGS_PATH);
  const { models: [vision] } = await server.json(MODEL_SETTINGS_PATH, {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ revision: settings.revision, models: [{ alias: '观察', modelId: 'mock/eye', thinkingLevel: 'medium' }] }),
  });

  for (const { planId, name, types } of ANALYSIS_TIERS) {
    await t.test(name, async () => {
      const choice = { planId, name, version: 1 };
      assert.deepEqual(types.toSorted(), expected[name].toSorted());
      const input = submission(video, name === '常规' ? undefined : choice);
      const model = name === 'Ultra' ? vision : { modelId: 'mock/default', thinkingLevel: 'low' };
      if (name === 'Ultra') {
        input.headers[OBSERVATION_MODEL_HEADER] = JSON.stringify({ id: vision.id, modelId: vision.modelId, thinkingLevel: vision.thinkingLevel });
      }
      const { id, plan } = await server.json('/api/jobs', input);
      jobs[name] = id;
      assert.equal(plan.planId, planId);
      assert.equal(plan.stages.length, types.length);
      const path = '/api/history/' + id;
      const saved = await server.json(path + '/snapshot');
      const { snapshot } = saved.research;
      assert.equal(saved.research.targetMinutes, undefined);
      assert.equal(saved.research.commentary.style, 'ste-zh-bullets');
      assert.equal(saved.research.commentary.local, undefined);
      assert.match(saved.research.commentary.author, /必须使用项目符号列表/);
      assert.match(saved.research.commentary.author, /简化技术中文/);
      assert.equal(snapshot.planId, planId);
      assert.equal(snapshot.version, 1);
      assert.equal(saved.research.sourceSha256, video);
      assert.deepEqual(snapshot.stages.map(stage => stage.outputType).sort(), expected[name].toSorted());
      for (const stage of snapshot.stages) {
        assert.equal(stage.model.modelId, model.modelId);
        assert.equal(stage.model.thinkingLevel, model.thinkingLevel);
        assert.ok(stage.values.initialPrompt);
      }
      const { job } = await replay(server, id);
      assert.equal(job.phase, 'complete', JSON.stringify(job.plan) + job.error);
      assert.ok(job.plan.stages.every(stage => stage.status === 'complete'));
      const parameters = await server.json(path + '/parameters');
      assert.deepEqual(parameters.plan, choice);
      assert.deepEqual(parameters.commentaryModel, { id: '', modelId: 'mock/default', thinkingLevel: 'low' });
      assert.deepEqual(await server.json(path + '/snapshot'), saved);
      const materials = Object.fromEntries(Object.values(job.materials).map(item => [item.type, item]));
      assert.deepEqual(Object.keys(materials).sort(), expected[name].toSorted());
      assert.equal(materials.events.prompts.systemPrompt.includes('Lite 只需一组'), name === 'Lite');
      assert.equal(materials.gameplay.prompts.systemPrompt.includes('Lite 先为四类'), name === 'Lite');
      assert.match(materials.gameplay.prompts.initialPrompt, /按实际帧号查可用编号/);
      assert.match(materials.gameplay.prompts.initialPrompt, /^\d+: .*EV001/m);
      for (const item of Object.values(materials)) {
        assert.equal(item.model.modelId, model.modelId);
        assert.equal(item.sourceSha256, video);
        if (item.type !== 'segments') assert.equal(item.dependencies.segments.id, materials.segments.id);
        if (['events', 'gameplay', 'feedback', 'behavior'].includes(item.type)) {
          assert.equal(item.dependencies.elements.id, materials.elements.id);
          assert.equal(item.dependencies.interface.id, materials.interface.id);
          if (item.type !== 'events') assert.equal(item.dependencies.events.id, materials.events.id);
        }
      }
      assert.equal(materials.gameplay.dependencies.description?.id, materials.description?.id);
      assert.equal(job.report.commentary.modelId, 'mock/default');
      const [rule, event] = job.report.commentary.problems[0].citations;
      assert.equal(rule.materialId, materials.gameplay.id);
      assert.equal(event.materialId, materials.events.id);
      const frame = materials.events.evidence.find(item => item.frame === event.frame);
      assert.equal(frame.timeUs, 100000);
      assert.equal((await server.request(path + '/materials/' + event.materialId + '/' + event.frame + '.jpg')).status, 200);
      const { sessions } = await server.json(path);
      assert.equal(sessions.length, 1);
      const author = await server.json(path + '/sessions/' + sessions[0].id);
      assert.equal(author.model, 'mock/default');
      assert.equal(author.thinkingLevel, 'low');
      assert.equal(author.videoReview.rounds[0].model, model.modelId);
      assert.equal(author.videoReview.rounds[0].level, model.thinkingLevel);
      assert.deepEqual(author.videoReview.rounds[0].findings[0].frames, [0, 1]);
      assert.equal(author.videoReview.rounds[1].model, author.model);
      assert.equal(author.videoReview.rounds[1].level, author.thinkingLevel);
      assert.equal((await server.json('/api/jobs', submission(video, choice, id))).id, id);
      const other = choices.find(item => item.planId !== planId);
      assert.equal((await server.request('/api/jobs', submission(video, other, id))).status, 409);
      assert.equal((await server.request('/api/jobs', submission(video, { planId, version: 2 }))).status, 409);
    });
  }
  const comparison = JSON.parse(execFileSync(process.execPath, ['evals/review-comparison.mjs',
    join(dir, 'history.sqlite'), 'mock', jobs.常规, jobs.Lite], { encoding: 'utf8' }));
  assert.equal(comparison.pairs[0].standard.stageAttempts, 6);
  assert.equal(comparison.pairs[0].candidate.stageAttempts, 5);
});

const full = ['segments', 'description', 'elements', 'interface', 'events', 'gameplay', 'feedback', 'behavior'];
const localLabel = '评论输出 · 局部速评';
const overallLabel = '评论输出 · 整体深评';

function checkCombined(report, local, overall) {
  assert.equal(local.label, localLabel);
  assert.equal(overall.label, overallLabel);
  assert.ok(local.finishedAt <= overall.startedAt);
  assert.notEqual(local.workspace.sessionId, overall.workspace.sessionId);
  assert.deepEqual(local.workspace.files, overall.workspace.files);
  assert.equal(local.workspace.files.length, full.length);
  assert.equal(local.status, 'complete', local.error);
  assert.equal(overall.status, 'complete', overall.error);
  assert.doesNotMatch(local.nativeSession.resumeCommand, /TOTOLOOK_WHOLE_GAME=1/);
  assert.match(overall.nativeSession.resumeCommand, /TOTOLOOK_WHOLE_GAME=1/);
  assert.deepEqual(local.videoReview.authorReads[0].frames, [{ frame: 8, timeUs: 800000 }]);
  assert.equal(overall.videoReview.authorReads.some(read => read.frames.some(row => row.frame === 8)), false);
  assert.deepEqual(local.videoReview.rounds.map(row => row.role), ['fact', 'grammar']);
  assert.deepEqual(local.videoReview.rounds[0].findings[0].frames, [8]);
  const first = local.videoReview.published;
  const second = overall.videoReview.published;
  assert.equal(first.problems.length, 1);
  assert.equal(second.problems.length, 11);
  assert.deepEqual(first.problems, JSON.parse(local.reply).problems);
  assert.deepEqual(second.problems, JSON.parse(overall.reply).problems);
  assert.equal(first.problems[0].id, 'p1');
  assert.equal(second.problems[0].id, 'p1');
  assert.ok(overall.message.startsWith(local.message + '\n'));
  assert.doesNotMatch(overall.message, /右下角的图标不易分辨/);
  const { id, ...lead } = first.problems[0];
  assert.deepEqual(JSON.parse(overall.message.split('\n').at(-1)), [lead]);
  assert.notEqual(first.overview, second.overview);
  assert.equal(report.commentary.overview, second.overview);
  assert.deepEqual(report.commentary.problems, [
    { ...first.problems[0], scope: 'local' },
    ...second.problems.map((item, index) => ({ ...item, id: 'p' + (index + 2), scope: 'overall' })),
  ]);
  assert.equal(report.reviewFrameTimesUs[8], 800000);
  assert.equal(report.reviewFrameTimesUs[0], 0);
}

test('a follow-up with an unchecked addition after repair cannot replace a valid whole-game report', async t => {
  const { server, video } = await isolated(t, 'whole-game-unchecked-addition');
  const { planId } = FULL_ANALYSIS_TIER;
  const { id } = await server.json('/api/jobs', submission(video, { planId, version: 1 }));
  const { job } = await replay(server, id);
  assert.equal(job.phase, 'complete', job.error);
  const [, problem] = job.report.commentary.problems;
  assert.equal(problem.evidenceKind, 'visual');
  assert.equal(problem.citations[0].materialId, job.materials.elements.id);
  const path = '/api/history/' + id;
  const { sessions } = await server.json(path);
  assert.equal(sessions.length, 3);
  const [local, overall, followup] = await Promise.all(sessions.map(session => server.json(path + '/sessions/' + session.id)));
  checkCombined(job.report, local, overall);
  assert.match(followup.systemPrompt, /补充核验阶段/);
  assert.equal(followup.status, 'failed');
  assert.match(followup.error, /未经双审的问题 p12/);
  assert.equal(JSON.parse(followup.reply).problems.length, 12);
});

test('stopping the live local review does not start the overall pass', async t => {
  const { server, video } = await isolated(t, 'whole-game-stop-local');
  const { id } = await server.json('/api/jobs', submission(video, { planId: FULL_ANALYSIS_TIER.planId, version: 1 }));
  const path = '/api/jobs/' + id;
  await until(() => server.json(path), job => job.reviewScope === 'local', 1800);
  assert.equal((await server.json('/api/jobs/queue')).active.reviewScope, 'local');
  await server.json(path + '/stop', { method: 'POST' });
  const { job } = await replay(server, id);
  assert.equal(job.phase, 'interrupted');
  assert.equal((await server.json(path)).reviewScope, undefined);
  const { sessions } = await server.json('/api/history/' + id);
  assert.deepEqual(sessions.map(session => session.label), [localLabel]);
});

test('deep review continues with independent whole-game evidence after a verified empty local pass', async t => {
  const { server, video } = await isolated(t, 'whole-game-local-empty');
  const { id } = await server.json('/api/jobs', submission(video, { planId: FULL_ANALYSIS_TIER.planId, version: 1 }));
  const { job } = await replay(server, id);
  assert.equal(job.phase, 'complete', job.error);
  const path = '/api/history/' + id;
  const { sessions, warnings } = await server.json(path);
  assert.doesNotMatch(warnings.join('\n'), /局部速评|整体深评/);
  const [local, overall] = await Promise.all(sessions.slice(0, 2).map(session => server.json(path + '/sessions/' + session.id)));
  assert.equal(local.status, 'complete', local.error);
  assert.deepEqual(local.videoReview.rounds.map(row => row.role), ['fact']);
  assert.deepEqual(local.videoReview.published.problems, []);
  assert.deepEqual(JSON.parse(overall.message.split('\n').at(-1)), []);
  assert.equal(overall.status, 'complete', overall.error);
  assert.equal(job.report.commentary.problems.length, 11);
  assert.ok(job.report.commentary.problems.every(item => item.scope === 'overall'));
  assert.equal(job.report.reviewFrameTimesUs[8], undefined);
});

for (const failed of ['local', 'overall']) {
  test('deep review keeps only the independently verified pass when ' + failed + ' review fails', async t => {
    const { server, video, dir } = await isolated(t, 'whole-game-' + failed + '-failed');
    const { id } = await server.json('/api/jobs', submission(video, { planId: FULL_ANALYSIS_TIER.planId, version: 1 }));
    const { job } = await replay(server, id);
    assert.equal(job.phase, 'complete', job.error);
    const path = '/api/history/' + id;
    const { sessions, warnings } = await server.json(path);
    const [local, overall] = await Promise.all(sessions.slice(0, 2).map(session => server.json(path + '/sessions/' + session.id)));
    const [invalid, valid] = failed === 'local' ? [local, overall] : [overall, local];
    assert.match(warnings.join('\n'), failed === 'local' ? /局部速评/ : /整体深评/);
    assert.equal(invalid.status, 'failed');
    assert.match(invalid.reply, /未经核验的内容/);
    assert.equal(valid.status, 'complete', valid.error);
    assert.doesNotMatch(valid.message, /未经核验的内容/);
    assert.equal(job.report.commentary.status, 'complete');
    assert.equal(job.report.commentary.overview, valid.videoReview.published.overview);
    const scope = failed === 'local' ? 'overall' : 'local';
    assert.deepEqual(job.report.commentary.problems, valid.videoReview.published.problems.map(item => ({ ...item, scope })));
    assert.equal(job.report.commentary.problems.length, failed === 'local' ? 11 : 1);
    assert.doesNotMatch(JSON.stringify(job.report.commentary), /未经核验/);
    await inspectRewind(join(dir, 'history.sqlite'), id, t.signal);
  });
}

test('deep review pins scope, timing and models through batched whole-game review, six follow-ups and rewind', async t => {
  const { planId, name, targetMinutes } = FULL_ANALYSIS_TIER;
  const { server, video, dir } = await isolated(t, 'whole-game-repair');
  const choice = { planId, name, version: 1 };
  const input = submission(video, choice);
  const { revision } = await server.json(MODEL_SETTINGS_PATH);
  const { models: [model] } = await server.json(MODEL_SETTINGS_PATH, {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ revision, models: [{ alias: '观察', modelId: 'mock/eye', thinkingLevel: 'medium' }] }),
  });
  input.headers[OBSERVATION_MODEL_HEADER] = JSON.stringify({ id: model.id, modelId: model.modelId, thinkingLevel: model.thinkingLevel });
  const { id } = await server.json('/api/jobs', input);
  const path = '/api/history/' + id;
  const saved = await server.json(path + '/snapshot');
  const { snapshot, limits, commentary } = saved.research;
  assert.equal(saved.research.targetMinutes, targetMinutes);
  assert.equal(queuedSettings(JSON.stringify(saved)).research.targetMinutes, targetMinutes);
  const changed = structuredClone(saved);
  changed.research.targetMinutes = null;
  assert.equal(queuedSettings(JSON.stringify(changed)), undefined);
  delete changed.research.targetMinutes;
  assert.equal(queuedSettings(JSON.stringify(changed)), undefined);
  changed.research.targetMinutes = targetMinutes;
  changed.research.limits.segments.hardMs = null;
  assert.equal(queuedSettings(JSON.stringify(changed)), undefined);
  delete changed.research.limits.segments;
  assert.equal(queuedSettings(JSON.stringify(changed)), undefined);
  assert.equal(commentary.style, 'ste-zh-bullets');
  assert.equal(commentary.wholeGame, true);
  assert.match(commentary.local.definition, /速评审查/);
  assert.match(commentary.local.grammarDefinition, /项目符号列表/);
  assert.match(commentary.local.author, /最多九条/);
  assert.doesNotMatch(commentary.local.author, /整份报告的目标用时为 10 分钟/);
  const old = structuredClone(saved);
  delete old.research.commentary.local;
  assert.deepEqual(queuedSettings(JSON.stringify(old)).research, old.research);
  const broken = structuredClone(saved);
  delete broken.research.commentary.local.definition;
  assert.equal(queuedSettings(JSON.stringify(broken)), undefined);
  assert.equal(commentary.hardMs, null);
  assert.ok(commentary.author.includes('目标用时为 ' + targetMinutes + ' 分钟'));
  assert.doesNotMatch(commentary.author, /本次为 Max/);
  assert.deepEqual(snapshot.stages.map(stage => stage.id).sort(), full.toSorted());
  for (const stage of snapshot.stages) {
    assert.equal(stage.model.modelId, model.modelId);
    assert.equal(stage.model.thinkingLevel, model.thinkingLevel);
    const { softMs, hardMs, idleMs } = limits[stage.id];
    assert.ok(idleMs > 0);
    assert.ok(softMs > 0 && softMs < 25 * 60_000 && softMs < hardMs);
  }
  const { job } = await replay(server, id);
  assert.equal(job.phase, 'complete', JSON.stringify(job.plan) + job.error);
  assert.deepEqual(Object.keys(job.materials).sort(), full.toSorted());
  assert.deepEqual((await server.json(path + '/parameters')).plan, choice);
  assert.deepEqual(await server.json(path + '/snapshot'), saved);
  const { description, elements, gameplay, events } = job.materials;
  assert.ok(elements.prompts.initialPrompt.includes('目标用时为 ' + targetMinutes + ' 分钟'));
  assert.match(elements.prompts.initialPrompt, /分钟内交稿/);
  assert.equal(description.dependencies.segments.id, job.materials.segments.id);
  const prompts = await readFile(join(dir, 'research-prompts.jsonl'), 'utf8');
  assert.match(prompts, /repair-prompt/);
  assert.match(prompts, /原硬时限.*距强制停止/);
  for (const legacy of retired) {
    const tier = legacyHomeAnalysisTier(legacy.planId);
    const previous = structuredClone(old);
    delete previous.research.commentary.wholeGame;
    previous.research.snapshot = defaultTierPlan(tier, model);
    previous.research.targetMinutes = legacy.targetMinutes;
    previous.research.limits = stageLimits(previous.research.snapshot, '{}', legacy.targetMinutes);
    if (legacy.targetMinutes === 30) {
      previous.research.commentary.wholeGame = true;
      assert.deepEqual(queuedSettings(JSON.stringify(previous)).research, previous.research);
      delete previous.research.commentary.wholeGame;
    }
    const restored = queuedSettings(JSON.stringify(previous)).research;
    assert.equal(restored.snapshot.stages.length, legacy.stages);
    assert.equal(restored.targetMinutes, legacy.targetMinutes);
    assert.deepEqual(restored.limits, previous.research.limits);
  }
  const [, problem] = job.report.commentary.problems;
  assert.match(problem.description, /^- /);
  assert.match(job.report.commentary.overview, /^- /);
  assert.equal(problem.evidenceKind, 'mechanic');
  assert.deepEqual(problem.citations.map(item => item.materialId), [gameplay.id, events.id]);
  assert.equal(gameplay.dependencies.description.id, description.id);
  const { sessions } = await server.json(path);
  assert.equal(sessions.length, 8);
  const [local, overall, ...extra] = await Promise.all(sessions.map(session => server.json(path + '/sessions/' + session.id)));
  checkCombined(job.report, local, overall);
  assert.equal(local.systemPrompt, commentary.local.author);
  assert.equal(overall.systemPrompt, commentary.author);
  assert.equal(local.model, overall.model);
  assert.equal(local.thinkingLevel, overall.thinkingLevel);
  assert.deepEqual(local.videoReview.rounds.map(row => [row.model, row.level]), [
    [model.modelId, model.thinkingLevel], ['mock/default', 'low'],
  ]);
  const { problems } = overall.videoReview.published;
  const ids = Array.from({ length: 11 }, (_, i) => 'p' + (i + 1));
  assert.deepEqual(problems.map(item => item.id), ids);
  const followups = new Set();
  for (const detail of [overall, ...extra]) {
    assert.equal(detail.status, 'complete', detail.error);
    assert.match(detail.nativeSession.resumeCommand, /TOTOLOOK_WHOLE_GAME=1/);
    assert.deepEqual(JSON.parse(detail.reply).problems, problems);
    const { rounds, published } = detail.videoReview;
    assert.deepEqual(published.problems, problems);
    assert.deepEqual(rounds.map(row => [row.role, row.model, row.level, row.dispatch.problems.map(item => item.id)]), [
      ['fact', model.modelId, model.thinkingLevel, ids.slice(0, 9)],
      ['fact', model.modelId, model.thinkingLevel, ids.slice(9)],
      ['grammar', 'mock/default', 'low', ids.slice(0, 9)],
      ['grammar', 'mock/default', 'low', ids.slice(9)],
    ]);
    for (const round of rounds) assert.deepEqual(round.draft.problems, problems);
    if (detail.systemPrompt !== commentary.author) followups.add(detail.systemPrompt);
  }
  assert.equal(followups.size, 6);
  const restored = await prepareRewind(join(dir, 'history.sqlite'), id, await mkdtemp(join(dir, 'review-')), t.signal);
  assert.equal(restored.local.systemPrompt, commentary.local.author);
  assert.equal(restored.local.retainFrameBatches, true);
  assert.notEqual(restored.workspace, restored.local.workspace);
  assert.doesNotMatch(restored.message, /右下角的图标和按钮底色相近/);
  assert.equal(restored.wholeGame, true);
  assert.equal(restored.retainFrameBatches, true);
  assert.match(await readFile(join(restored.workspace, 'INDEX.md'), 'utf8'), /跨段回看线索/);
});

test('the selected author and level survive queueing, restart and recovery independently of research and video review', async t => {
  const { server, start, plan, video } = await isolated(t, 'wait');
  const save = (revision, models) => server.json(MODEL_SETTINGS_PATH, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ revision, models }),
  });
  const initial = await server.json(MODEL_SETTINGS_PATH);
  const { revision, models: [writer, reviewer, text] } = await save(initial.revision, [
    { alias: '作者', modelId: 'mock/author', thinkingLevel: 'low', allowedThinkingLevels: ['low', 'medium'] },
    { alias: '审查', modelId: 'mock/reviewer', thinkingLevel: 'low' },
    { alias: '纯文本', modelId: 'test-provider/text-only', thinkingLevel: 'low' },
  ]);
  const choice = { id: writer.id, modelId: writer.modelId, thinkingLevel: 'medium' };
  const submit = model => {
    const request = submission(video, plan);
    request.headers[OBSERVATION_MODEL_HEADER] = JSON.stringify({ id: reviewer.id, modelId: reviewer.modelId });
    request.headers[FACT_MODEL_HEADER] = request.headers[OBSERVATION_MODEL_HEADER];
    request.headers[GRAMMAR_MODEL_HEADER] = JSON.stringify({ id: text.id, modelId: text.modelId, thinkingLevel: text.thinkingLevel });
    request.headers[COMMENTARY_MODEL_HEADER] = JSON.stringify(model);
    return request;
  };
  const reject = async (model, status, reason) => {
    const response = await server.request('/api/jobs', submit(model));
    assert.equal(response.status, status);
    assert.match((await response.json()).error, reason);
  };
  await reject({ id: writer.id }, 400, /评论输出模型选择无效/);
  await reject({ ...choice, modelId: reviewer.modelId }, 409, /评论输出模型已更改或删除/);
  await reject({ id: text.id, modelId: text.modelId }, 400, /评论输出模型须支持图像输入/);
  const blocker = await server.json('/api/jobs', submit({ id: writer.id, modelId: writer.modelId }));
  await until(() => server.json('/api/jobs/' + blocker.id), job => job.plan.stages[0].status === 'running');
  const fallback = await server.json('/api/history/' + blocker.id + '/parameters');
  assert.deepEqual(fallback.commentaryModel, { ...choice, thinkingLevel: 'low' });
  const { id } = await server.json('/api/jobs', submit(choice));
  const path = '/api/history/' + id;
  const snapshot = await server.json(path + '/snapshot');
  assert.deepEqual(snapshot.commentaryModel, choice);
  assert.equal(snapshot.defaultModel.modelId, initial.defaultModelId);
  await save(revision, [{ ...writer, allowedThinkingLevels: ['low'] }, reviewer]);
  await reject(choice, 409, /Thinking Level 已停用/);
  assert.deepEqual((await server.json('/api/jobs/queue')).waiting.map(row => row.id), [id]);
  await server.stop();
  const restarted = await start('tamper');
  const failed = await replay(restarted, id);
  assert.equal(failed.job.phase, 'failed');
  assert.ok(failed.job.plan.stages.every(stage => stage.status === 'complete'));
  assert.deepEqual((await restarted.json(path + '/parameters')).commentaryModel, choice);
  await restarted.stop();
  const app = await start('normal');
  const resumed = await app.json(path + '/resume', { method: 'POST' });
  const { job } = await replay(app, resumed.id);
  assert.equal(job.phase, 'complete', job.error);
  assert.ok(job.plan.stages.every(stage => stage.reusedFrom === id && stage.model.modelId === 'mock/stage'));
  assert.equal(job.report.commentary.modelId, writer.modelId);
  const restored = '/api/history/' + resumed.id;
  assert.deepEqual(await app.json(restored + '/snapshot'), snapshot);
  assert.deepEqual((await app.json(restored + '/parameters')).commentaryModel, choice);
  for (const run of [path, restored]) {
    const { sessions: [session] } = await app.json(run);
    const author = await app.json(run + '/sessions/' + session.id);
    assert.equal(author.model, writer.modelId);
    assert.equal(author.thinkingLevel, choice.thinkingLevel);
    assert.equal(author.effectiveThinkingLevel, choice.thinkingLevel);
    assert.equal(author.videoReview.rounds[0].model, reviewer.modelId);
    assert.equal(author.videoReview.rounds[0].level, reviewer.thinkingLevel);
    assert.equal(author.videoReview.rounds[1].model, text.modelId);
    assert.equal(author.videoReview.rounds[1].level, text.thinkingLevel);
  }
});

test('home plans retain verified rules only after the original gameplay session attempts repair', async t => {
  const { server, video, plan } = await isolated(t, 'partial-gameplay');
  const { id } = await server.json('/api/jobs', submission(video, plan));
  const { job } = await replay(server, id);
  assert.equal(job.phase, 'complete', job.error);
  const stage = job.plan.stages.find(stage => stage.id === 'gameplay');
  assert.match(stage.repair.reason, /时间不重叠/);
  const manual = JSON.parse(job.materials.gameplay.text);
  assert.deepEqual(manual.adjustments, { droppedRules: 0, unknownRules: 1, droppedReferences: 0 });
  assert.equal(manual.entries[0].status, 'confirmed');
  assert.equal(manual.entries.at(-1).status, 'unknown');
  assert.equal(manual.entries.at(-1).observations.length, 1);
});

test('a stale publication cannot make the retired half-hour plan selectable or submittable', async t => {
  const { server, video, plan, db } = await isolated(t);
  const { planId, name } = legacyHomeAnalysisTier(retired.find(item => item.targetMinutes === 30).planId);
  const snapshot = JSON.stringify({ ...plan, planId, name });
  db.prepare('INSERT INTO analysis_plan_versions (plan_id, version, name, created_at, snapshot, verified) VALUES (?, 1, ?, ?, ?, 1)')
    .run(planId, name, plan.createdAt, snapshot);
  db.prepare('INSERT INTO analysis_plan_publications (plan_id, version, name, published_at, snapshot) VALUES (?, 1, ?, ?, ?)')
    .run(planId, name, plan.createdAt, snapshot);
  const choices = await server.json('/api/published-plans');
  assert.ok(!choices.some(choice => choice.planId === planId));
  assert.equal((await server.request('/api/jobs', submission(video, { planId, version: 1 }))).status, 409);
});

test('a custom publication sharing a time tier name retains its own stages, limits and models', async t => {
  const { server, video, plan, db } = await isolated(t);
  const tier = FULL_ANALYSIS_TIER;
  plan.name = tier.name;
  db.prepare('UPDATE analysis_plan_publications SET name = ?, snapshot = ? WHERE plan_id = ?')
    .run(plan.name, JSON.stringify(plan), plan.planId);
  const choices = await server.json('/api/published-plans');
  assert.deepEqual(choices.filter(item => item.name === plan.name).map(item => item.planId).sort(),
    [plan.planId, tier.planId].sort());
  const { id } = await server.json('/api/jobs', submission(video, plan));
  const { research } = await server.json('/api/history/' + id + '/snapshot');
  assert.equal(research.targetMinutes, undefined);
  assert.equal(research.limits.segments.softMs, 25 * 60_000);
  assert.equal((await server.request('/api/jobs', submission(video, undefined, id))).status, 409);
  const { job } = await replay(server, id);
  assert.equal(job.phase, 'complete', job.error);
  assert.equal(job.plan.planId, plan.planId);
  assert.equal(job.plan.stages.length, plan.stages.length);
  assert.equal(job.materials.gameplay.model.modelId, 'mock/stage');
  assert.equal(job.materials.feedback, undefined);
});

for (const mode of ['quick-ready', 'quick-missing', 'quick-invalid']) {
  test(mode + ' validates distributed samples before the author and independent reviewers check direct evidence', async t => {
    const { server, video, dir } = await isolated(t, mode);
    const choice = { planId: QUICK_ANALYSIS_TIER.planId, version: 1 };
    const { id, plan } = await server.json('/api/jobs', submission(video, choice));
    assert.deepEqual(plan.stages.map(item => item.id), ['description']);
    const { job } = await replay(server, id);
    const [stage] = job.plan.stages;
    if (mode === 'quick-invalid') {
      assert.equal(job.phase, 'failed');
      assert.match(stage.repair.reason, /只可引用实读帧/);
      assert.equal(job.report.commentary.status, 'failed');
      assert.deepEqual((await server.json('/api/history/' + id)).sessions, []);
      return;
    }
    assert.equal(job.phase, 'complete', JSON.stringify(stage) + job.error);
    if (mode === 'quick-missing') assert.match(stage.repair.reason, /缺少 0/);
    else assert.equal(stage.repair, undefined);
    assert.deepEqual(Object.keys(job.materials), ['description']);
    assert.match(job.materials.description.text, /#0 与 #29/);
    assert.doesNotMatch(job.materials.description.prompts.initialPrompt, /保存阶段草稿|形成初步结论/);
    const [problem] = job.report.commentary.problems;
    assert.deepEqual(problem.videoFrames, [8]);
    assert.deepEqual(problem.citations, []);
    const path = '/api/history/' + id;
    const stored = await server.json(path + '/snapshot');
    const { research } = stored;
    assert.equal(research.targetMinutes, 10);
    assert.equal(research.commentary.wholeGame, undefined);
    assert.equal(research.commentary.local, undefined);
    assert.equal(problem.scope, undefined);
    delete research.targetMinutes;
    assert.equal(queuedSettings(JSON.stringify(stored)).research.snapshot.planId, choice.planId);
    assert.equal(research.commentary.style, 'ste-zh-bullets');
    assert.equal(job.report.commentary.overview, '- 模拟评测，仅供流程验证。');
    assert.equal(problem.description, '- 上方有一处模拟标记。');
    assert.deepEqual((await server.json(path + '/parameters')).plan, { ...choice, name: '速评' });
    const { sessions: [session] } = await server.json(path);
    const { videoReview } = await server.json(path + '/sessions/' + session.id);
    assert.deepEqual(videoReview.authorReads[0].frames, [{ frame: 8, timeUs: 800000 }]);
    assert.deepEqual(videoReview.rounds.map(r => r.role), ['fact', 'grammar']);
    assert.deepEqual(videoReview.rounds[0].findings[0].frames, [8]);
    if (mode === 'quick-ready') {
      const db = join(dir, 'history.sqlite');
      const archive = join(dir, 'omp-sessions', id, 'sessions', session.id, 'commentary-config.json');
      const config = JSON.parse(await readFile(archive, 'utf8'));
      assert.deepEqual(config.compaction, { supersedeReads: false });
      const prepare = async () => prepareRewind(db, id, await mkdtemp(join(dir, 'review-')), t.signal);
      assert.equal((await prepare()).retainFrameBatches, true);
      config.compaction.supersedeReads = true;
      await writeFile(archive, JSON.stringify(config));
      await assert.rejects(inspectRewind(db, id, t.signal), /归档/);
      delete config.compaction;
      await writeFile(archive, JSON.stringify(config));
      assert.equal((await prepare()).retainFrameBatches, false);
    }
  });
}
