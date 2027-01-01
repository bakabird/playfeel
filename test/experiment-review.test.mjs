import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { FULL_ANALYSIS_TIER, QUICK_ANALYSIS_TIER } from '../dist/contracts.js';

process.env.TOTOLOOK_OMP = join(import.meta.dirname, 'fixtures', 'omp.mjs');
process.env.TOTOLOOK_PLAN_MOCK = 'experiment';
const { analyze, commentarySnapshot } = await import('../dist/server/analysis.js');
const { recordingDigest } = await import('../dist/server/archive.js');
const { evaluationPass, experimentalAuthor, fixedAudio } = await import('../dist/server/experiment-review.js');
const { History } = await import('../dist/server/history.js');
const { defaultTierPlan } = await import('../dist/server/home-plan.js');
const { stageLimits } = await import('../dist/server/research-runtime.js');

const model = { id: 'manual', alias: 'simulation', modelId: 'mock/stage', thinkingLevel: 'low' };
const candidate = { ...model, modelId: 'mock/alternative', thinkingLevel: 'medium' };
const arm = { kind: 'flow', route: 'linked', target: '', omitted: [], borrowed: [], models: {}, skip: [] };

async function setup(t, tier) {
  const dir = await mkdtemp(join(tmpdir(), 'playfeel-experiment-review-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const sample = join(dir, 'sample.mp4');
  execFileSync('ffmpeg', ['-nostdin', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=128x96:r=10:d=3', '-c:v', 'libx264', sample]);
  const sourceSha256 = await recordingDigest(sample);
  const video = { id: sourceSha256, sourceSha256, fileName: 'sample.mp4', alias: 'sample', durationMs: 3000 };
  const history = new History(join(dir, 'history.sqlite'));
  const prompts = history.prompts.read();
  const { targetMinutes } = tier;
  const commentary = await commentarySnapshot(prompts, targetMinutes);
  const snapshot = defaultTierPlan(tier, model);
  return async experiment => {
    const id = randomUUID();
    const folder = history.ompWorkspace(id);
    await mkdir(folder, { recursive: true });
    const path = join(folder, 'upload.mp4');
    await copyFile(sample, path);
    const research = { snapshot, video, sourceSha256, targetMinutes, commentary, limits: stageLimits(snapshot, '{}', targetMinutes), experiment };
    const settings = { research, prompts, defaultModel: model, commentaryModel: model, observationModel: model, factModel: model, grammarModel: model, reviewVersion: 3 };
    history.enqueueJob(id, video.fileName, { videoId: video.id }, settings);
    const job = { id, phase: 'video', progress: 0, warnings: [] };
    const { report } = await analyze(path, folder, job, AbortSignal.timeout(90_000), history, settings, () => {});
    assert.equal(report.commentary.status, 'complete');
    const sessions = history.getJob(id).sessions.map(session => history.getSession(id, session.id));
    return { id, sessions, report };
  };
}

test('evaluation targets use the same time allowances with and without skipped research', () => {
  const start = Date.now();
  for (const [scope, local, minutes] of [['local', true, 5], ['overall', false, 15], ['local', false, 8]]) {
    assert.equal(evaluationPass(undefined, scope, local, 123).targetAt, 123);
    for (const omitted of [[], FULL_ANALYSIS_TIER.types]) {
      const { targetAt } = evaluationPass({ ...arm, omitted }, scope, local, 123);
      assert.ok(targetAt >= start + minutes * 60000 && targetAt <= Date.now() + minutes * 60000);
    }
  }
});

test('audio evidence comes from the same frozen recording as the comparison', () => {
  const evidence = [{ id: 'a1', kind: 'dialogue', text: '向左移动' }];
  const history = {
    sourceDigest: () => 'same',
    savedReport: () => ({ kind: 'commentary', commentary: { status: 'complete' }, evidence }),
  };
  assert.deepEqual(fixedAudio(history, 'same', 'baseline'), evidence);
  assert.throws(() => fixedAudio(history, 'different', 'baseline'), /同一录像/);
});

test('deep experiments isolate the passes, omit all materials, and disable only the selected reviewers', async t => {
  const run = await setup(t, FULL_ANALYSIS_TIER);
  const base = await run(arm);
  assert.match(base.sessions[1].message, /标记和底色相近/);
  assert.deepEqual(base.report.commentary.problems.map(item => item.scope), ['local', 'overall']);
  const other = await run({ ...arm, baselineId: base.id, omitted: FULL_ANALYSIS_TIER.types, route: 'independent',
    skip: ['local.fact', 'overall.grammar'] });
  const [local, overall] = other.sessions;
  assert.deepEqual(local.videoReview.rounds.map(r => r.role), ['grammar']);
  assert.deepEqual(overall.videoReview.rounds.map(r => r.role), ['fact']);
  assert.doesNotMatch(overall.message, /局部速评|标记和底色相近/);
  assert.doesNotMatch(overall.systemPrompt, /totolook-grammar-review|这是第二轮/);
  assert.doesNotMatch(local.systemPrompt, /totolook-fact-review/);
  for (const session of other.sessions) {
    assert.deepEqual(session.workspace.files, []);
    assert.doesNotMatch(session.workspace.index, /跨段回看线索|materials\//);
  }
  const alone = await run({ ...arm, baselineId: base.id, route: 'local', skip: ['local.fact', 'local.grammar'] });
  assert.equal(alone.sessions.length, 1);
  assert.deepEqual(alone.sessions[0].videoReview.rounds, []);
  assert.equal(alone.report.commentary.problems.length, 1);
  const deepOnly = await run({ ...arm, baselineId: base.id, route: 'overall' });
  assert.ok(deepOnly.sessions.every(session => session.label !== '评论输出 · 局部速评'));
  assert.equal(deepOnly.report.commentary.problems.length, 1);
});

test('changing the overall fact reviewer reuses the exact local result and replaces only the targeted model', async t => {
  const run = await setup(t, FULL_ANALYSIS_TIER);
  const target = 'overall.fact';
  const base = await run({ ...arm, kind: 'model', target, models: { [target]: model } });
  const changed = await run({ ...arm, kind: 'model', target, models: { [target]: candidate }, baselineId: base.id });
  const author = changed.sessions[0];
  assert.equal(author.label, '评论输出 · 整体深评');
  assert.equal(author.message, base.sessions[1].message);
  assert.equal(author.model, model.modelId);
  assert.deepEqual(author.videoReview.rounds.map(r => [r.role, r.model, r.level]),
    [['fact', candidate.modelId, candidate.thinkingLevel], ['grammar', model.modelId, model.thinkingLevel]]);
  assert.deepEqual(changed.report.commentary.problems[0], base.report.commentary.problems[0]);
});

test('quick experiments hide the brief from the author in every pass and keep the original input snapshot intact', async t => {
  const run = await setup(t, QUICK_ANALYSIS_TIER);
  const base = await run({ ...arm, kind: 'mask' });
  const changed = await run({ ...arm, kind: 'mask', baselineId: base.id, omitted: ['description'] });
  assert.ok(base.sessions[0].workspace.files.length);
  for (const session of changed.sessions) {
    assert.deepEqual(session.workspace.files, []);
    assert.doesNotMatch(session.systemPrompt, /materials\/description\.md/);
  }
  assert.equal(experimentalAuthor('prompt', [], undefined, false), 'prompt');
});
