import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { DEFAULT_ANALYSIS_TIER } from '../dist/contracts.js';
import { History } from '../dist/server/history.js';

const recording = 'same recording';

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'totolook-comparison-'));
  const file = join(dir, 'history.sqlite');
  const history = new History(file);
  const db = new DatabaseSync(file);
  t.after(async () => {
    db.close();
    await rm(dir, { recursive: true, force: true });
  });
  const model = { modelId: 'mock/writer', thinkingLevel: 'low' };
  const prompts = { templates: { commentary: '相同模板' }, requests: { commentary: '相同请求' } };
  const legacy = { reviewVersion: 1, defaultModel: model, observationModel: model, prompts };
  const latest = { ...legacy, reviewVersion: 2, commentaryModel: model, factModel: model, grammarModel: model };
  const problem = { id: 'p1', description: '结算文字和背景色接近，读起来费力。', importance: 'minor' };
  async function add(planId, settings, commentary) {
    const id = randomUUID();
    await mkdir(join(dir, 'omp-sessions', id), { recursive: true });
    await writeFile(join(dir, 'omp-sessions', id, 'upload.mp4'), recording);
    db.prepare("INSERT INTO analysis_history (id,file_name,status,started_at,finished_at,parameters) VALUES (?,'video',?,1,10,?)")
      .run(id, commentary.status, JSON.stringify({ videoId: 'video', plan: { planId } }));
    db.prepare('INSERT INTO analysis_inputs VALUES (?, ?, NULL)').run(id, JSON.stringify(settings));
    db.prepare('INSERT INTO analysis_results (job_id, report) VALUES (?, ?)').run(id, JSON.stringify({ commentary }));
    const session = history.startSession(id, { stage: 'synthesizing', label: '评论输出', model: model.modelId, thinkingLevel: 'low' }, '', '');
    const roles = commentary.version ? ['fact', 'grammar'] : [undefined];
    history.saveVideoReview(session, { rounds: roles.map(role => ({ role, child: randomUUID(), frames: [] })) });
    return id;
  }
  function compare(mode, ...ids) {
    return JSON.parse(execFileSync(process.execPath, ['evals/review-comparison.mjs', file, mode, ...ids],
      { encoding: 'utf8', stdio: 'pipe' })).pairs;
  }
  const prior = { status: 'complete', overview: '旧短评', recommendations: [{ current: '旧现状' }] };
  const report = { version: 2, status: 'complete', overview: '短评', problems: [problem] };
  const standard = DEFAULT_ANALYSIS_TIER.planId;
  return { dir, history, db, add, compare, prior, report, standard, legacy, latest };
}

test('comparison preserves each report format, distinguishes an empty report from failure and checks reviewer choices', async t => {
  const { add, compare, prior, report, standard, legacy, latest } = await fixture(t);
  const first = await add(standard, legacy, prior);
  const second = await add(randomUUID(), legacy, prior);
  const current = await add(standard, latest, report);
  const empty = await add(randomUUID(), latest, { ...report, problems: [] });
  const failed = await add(randomUUID(), latest, { version: 2, status: 'failed' });
  const [old, next] = compare('human', first, second, current, empty);
  assert.deepEqual(old.standard.quality.recommendations[0].item, prior.recommendations[0]);
  assert.deepEqual(old.standard.reviewRoles, ['review']);
  assert.equal(old.standard.queueMs, null);
  assert.equal(old.standard.runMs, null);
  assert.equal(old.standard.researchMs, null);
  assert.equal(old.standard.commentaryMs, null);
  assert.equal(old.standard.withinTenMinutes, null);
  assert.equal(old.standard.targetMinutes, null);
  assert.equal(old.standard.withinTarget, null);
  assert.equal(old.standard.researchFrames, null);
  assert.deepEqual(next.standard.quality.problems[0].item, report.problems[0]);
  assert.deepEqual(next.standard.reviewRoles, ['fact', 'grammar']);
  assert.equal(next.standard.publishedCount, 1);
  assert.equal(next.candidate.publishedCount, 0);
  assert.deepEqual(next.candidate.quality.problems, []);
  const markdown = { id: 'p1', title: '结算文字不易辨认', type: '信息辨识', description: '**结算文字**与背景接近。\n\n读起来费力。' };
  const settings = { ...latest, reviewVersion: 3 };
  const updated = await add(standard, settings, { ...report, version: 3, problems: [markdown] });
  const baseline = await add(randomUUID(), settings, { ...report, version: 3, problems: [] });
  assert.deepEqual(compare('human', updated, baseline)[0].standard.quality.problems[0].item, markdown);
  const [mock] = compare('mock', current, failed);
  assert.equal(mock.standard.publishedCount, 1);
  assert.equal(mock.standard.quality, null);
  assert.equal(mock.candidate.publishedCount, null);
  assert.equal(mock.candidate.withinTenMinutes, false);
  for (const role of ['commentaryModel', 'factModel', 'grammarModel']) {
    const other = await add(randomUUID(), { ...latest, [role]: { ...latest[role], thinkingLevel: 'high' } }, report);
    assert.throws(() => compare('human', current, other), /评论设置不一致/);
  }
});

test('comparison pairs matching commentary styles and keeps unstyled snapshots compatible', async t => {
  const { add, compare, standard, latest, report } = await fixture(t);
  const sourceSha256 = createHash('sha256').update(recording).digest('hex');
  const settings = { ...latest, reviewVersion: 3 };
  const result = { ...report, version: 3, problems: [] };
  const withStyle = style => ({ ...settings, research: { sourceSha256, commentary: { style } } });
  const old = await add(standard, settings, result);
  const unstyled = await add(randomUUID(), withStyle(undefined), result);
  const baseline = await add(standard, withStyle('ste-zh'), result);
  const candidate = await add(randomUUID(), withStyle('ste-zh'), result);
  const other = await add(randomUUID(), withStyle('other'), result);
  const [prior, current] = compare('human', old, unstyled, baseline, candidate);
  assert.equal(prior.standard.settingsKey, prior.candidate.settingsKey);
  assert.equal(current.standard.settingsKey, current.candidate.settingsKey);
  assert.notEqual(prior.standard.settingsKey, current.standard.settingsKey);
  assert.throws(() => compare('human', old, candidate), /评论设置不一致/);
  assert.throws(() => compare('mock', baseline, other), /评论设置不一致/);
});

test('comparison separates queueing from runtime and deduplicates research frames across parallel stages', async t => {
  const { dir, db, history, add, compare, standard, latest, report } = await fixture(t);
  const baseline = await add(standard, latest, report);
  const candidate = await add(randomUUID(), latest, report);
  const stages = [
    { id: 'ui', sessionId: randomUUID(), startedAt: 100_000, finishedAt: 220_000 },
    { id: 'objects', sessionId: randomUUID(), startedAt: 70_000, finishedAt: 180_000 },
  ];
  for (const id of [baseline, candidate]) {
    db.prepare('UPDATE analysis_history SET finished_at = ? WHERE id = ?').run(id === candidate ? 660_000 : 660_001, id);
    db.prepare('INSERT INTO analysis_usage (job_id,processing_at) VALUES (?,60000)').run(id);
    db.prepare('UPDATE analysis_inputs SET progress = ? WHERE job_id = ?').run(JSON.stringify({ stages }), id);
    db.prepare("UPDATE omp_sessions SET started_at = 230000, finished_at = 659000, status = 'complete' WHERE job_id = ?").run(id);
    for (const [i, stage] of stages.entries()) {
      const root = join(dir, 'omp-sessions', id, 'research', stage.sessionId);
      await mkdir(root, { recursive: true });
      const lines = [
        { type: 'session', id: stage.sessionId },
        { type: 'message', message: { role: 'assistant', usage: { totalTokens: 10, cost: { total: 1 } } } },
        { type: 'message', message: { role: 'toolResult', toolName: 'read', content: [{ type: 'image' }, { type: 'image' }],
          details: { totolookFrames: { version: 1, frames: [0, i + 1].map(frame => ({ frame, timeUs: frame * 1000, status: 'complete' })) } } } },
      ];
      await writeFile(join(root, 'session.jsonl'), lines.map(item => JSON.stringify(item)).join('\n') + '\n');
    }
  }
  await history.usage.capture(candidate);
  await rm(join(dir, 'omp-sessions', candidate, 'research'), { recursive: true });
  const pair = () => compare('human', baseline, candidate)[0];
  const timing = (targetMinutes, runMs) => {
    const research = { targetMinutes, sourceSha256: createHash('sha256').update(recording).digest('hex') };
    db.prepare('UPDATE analysis_inputs SET settings = ? WHERE job_id = ?').run(JSON.stringify({ ...latest, research }), candidate);
    db.prepare('UPDATE analysis_history SET finished_at = ? WHERE id = ?').run(60_000 + runMs, candidate);
    return pair().candidate;
  };
  for (const minutes of [30, 60, 10]) {
    const onTime = timing(minutes, minutes * 60_000);
    assert.equal(onTime.targetMinutes, minutes);
    assert.equal(onTime.withinTarget, true);
    assert.equal(onTime.withinTenMinutes, minutes === 10);
    assert.equal(timing(minutes, minutes * 60_000 + 1).withinTarget, false);
  }
  const max = timing(null, 120 * 60_000);
  assert.equal(max.targetMinutes, null);
  assert.equal(max.withinTarget, null);
  assert.equal(max.withinTenMinutes, false);
  timing(30, 600_000);
  const result = pair();
  assert.equal(result.standard.withinTenMinutes, false);
  assert.equal(result.candidate.withinTenMinutes, true);
  assert.equal(result.candidate.submittedToEndMs, 659_999);
  assert.equal(result.candidate.queueMs, 59_999);
  assert.equal(result.candidate.runMs, 600_000);
  for (const row of [result.standard, result.candidate]) {
    assert.equal(row.researchMs, 150_000);
    assert.equal(row.commentaryMs, 429_000);
    assert.equal(row.researchUsage, 'complete');
    assert.equal(row.researchFrames, 4);
    assert.equal(row.researchDistinctFrames, 3);
  }
  db.prepare('UPDATE analysis_inputs SET progress = ? WHERE job_id = ?')
    .run(JSON.stringify({ stages: [{ ...stages[0], reusedFrom: baseline }, stages[1]] }), candidate);
  const restored = pair().candidate;
  assert.equal(restored.stageAttempts, 1);
  assert.equal(restored.researchMs, 110_000);
  assert.equal(restored.researchFrames, 2);
  assert.equal(restored.withinTenMinutes, null);
  assert.equal(restored.withinTarget, null);
  db.prepare('UPDATE analysis_inputs SET progress = ? WHERE job_id = ?').run(JSON.stringify({ stages }), candidate);
  db.prepare("UPDATE analysis_history SET status = 'failed' WHERE id = ?").run(candidate);
  assert.equal(pair().candidate.withinTenMinutes, false);
  db.prepare("UPDATE analysis_history SET status = 'interrupted' WHERE id = ?").run(candidate);
  db.prepare('UPDATE analysis_usage SET end_unknown = 1 WHERE job_id = ?').run(candidate);
  const interrupted = pair().candidate;
  assert.equal(interrupted.submittedToEndMs, null);
  assert.equal(interrupted.runMs, null);
  assert.equal(interrupted.withinTenMinutes, false);
  assert.equal(interrupted.withinTarget, false);
  db.prepare("UPDATE analysis_history SET status = 'complete' WHERE id = ?").run(candidate);
  db.prepare('UPDATE analysis_usage SET end_unknown = 0, snapshot = NULL WHERE job_id = ?').run(candidate);
  const missing = pair().candidate;
  assert.equal(missing.researchUsage, 'missing');
  assert.equal(missing.researchFrames, null);
  assert.equal(missing.researchDistinctFrames, null);
  assert.equal(missing.withinTenMinutes, null);
  assert.equal(missing.withinTarget, null);
});
