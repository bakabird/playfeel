import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as wait } from 'node:timers/promises';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { scoringSystemPrompt } from '../dist/tuning/engine.js';

const exec = promisify(execFile);
const fixture = resolve(import.meta.dirname, 'fixtures/omp-prompt-scorer.mjs');
const videoId = 'a'.repeat(64);
const models = ['first', 'second', 'third', 'fourth'].map(name => 'test-vision/' + name);
const scorers = ['事实', '覆盖'];
const scoreModels = ['test-provider/facts', 'test-provider/coverage'];

async function experiment(t) {
  const directory = await mkdtemp(join(tmpdir(), 'totolook-retry-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const video = { id: videoId, fileName: '录像.mp4' };
  const videoDirectory = join(directory, 'materials', videoId);
  await mkdir(videoDirectory, { recursive: true });
  await exec('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i',
    'color=lime:s=32x32:r=3', '-t', '1', '-pix_fmt', 'yuv420p', join(videoDirectory, 'upload.mp4')]);
  const level = (modelId, thinkingLevel = 'low') => ({ modelId, thinkingLevel });
  const questions = [{ required: ['描述色板'], optional: [] }];
  const config = { version: 4, system: '读取录像后描述关键画面。', baseline: '观察色板。', threshold: 85,
    generators: models.map((modelId, i) => ({ id: 'g' + (i + 1), model: level(modelId, i === 2 ? 'high' : 'low') })),
    scorers: scorers.map((name, i) => ({ name, model: level(scoreModels[i]), system: scoringSystemPrompt })),
    promptScorers: [{ kind: 'model', name: '提示词', model: level('test-provider/prompt'), questions }],
    materials: [{ video, scores: scorers.map(scorer => ({ scorer, questions })) }] };
  const trace = join(directory, 'calls.jsonl');
  const manifest = join(directory, 'experiment.json');
  await writeFile(trace, '');
  await writeFile(manifest, JSON.stringify(config));
  const run = async (args, overrides = {}, code = 0) => {
    const invoke = exec(process.execPath, ['src/tuning/tune.mjs', '--experiment', directory, ...args], {
      env: { ...process.env, TOTOLOOK_OMP: fixture, TOTOLOOK_TEST_OMP_TRACE: trace,
        TOTOLOOK_HISTORY_PATH: join(directory, 'history.sqlite'), ...overrides },
    });
    if (code) {
      let result;
      await assert.rejects(invoke, error => {
        assert.equal(error.code, code, error.stderr);
        result = JSON.parse(error.stdout);
        return true;
      });
      return result;
    }
    return JSON.parse((await invoke).stdout);
  };
  const calls = async () => (await readFile(trace, 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse);
  return { directory, config, manifest, run, calls };
}

const failure = errors => ({ TOTOLOOK_TEST_GENERATION_ERRORS: JSON.stringify(errors) });
const scoreOverride = (modelId, score) => ({ TOTOLOOK_TEST_SCORE_OVERRIDES: JSON.stringify({ [modelId]: score }) });

test('targeted retry preserves the failed round and earns verification by two fresh passes', { timeout: 120_000 }, async t => {
  const { directory, config, manifest, run, calls } = await experiment(t);
  const candidate = join(directory, 'candidate.md');
  const savedPrompt = '保留 {{原样}}，仔细查看色板。\n';
  await writeFile(candidate, savedPrompt);
  await writeFile(join(directory, 'candidate.notes.json'), JSON.stringify({ problem: '观察过少', change: '检查色板', expected: '覆盖颜色' }));
  const original = await run(['run', '--prompt', candidate], failure({ [models[2]]: { httpStatus: 503 } }), 1);
  assert.deepEqual(original.completion.initial, { status: 'incomplete', completed: 3, total: 4 });
  assert.equal(original.verification.eligible, false);
  assert.deepEqual(original.materials[0].generations[2].generationFailure, { kind: 'http', httpStatus: 503 });
  assert.equal(original.promptRatings[0].score, 88);
  const roundDirectory = join(directory, 'rounds', original.id);
  const originalFile = join(roundDirectory, 'round.json');
  const originalBytes = await readFile(originalFile, 'utf8');
  const retry = ['retry', original.id, '--model', 'g3', '--material', videoId];
  await writeFile(candidate, '修改后的草稿');
  await writeFile(manifest, JSON.stringify({ ...config, system: '不同的系统提示词' }));
  assert.match((await run(retry, {}, 1)).error, /固定配置已改变/);
  await writeFile(manifest, JSON.stringify(config));

  const count = (await calls()).length;
  assert.equal(count, 11);
  const gate = join(directory, 'retry-gate');
  const pending = run(retry, { ...scoreOverride(scoreModels[1], 101), TOTOLOOK_TEST_OMP_GATED_MODEL: models[2],
    TOTOLOOK_TEST_OMP_GATE: gate }, 1);
  const settled = pending.catch(error => error);
  try {
    const deadline = Date.now() + 15_000;
    while ((await calls()).length === count && Date.now() < deadline) await wait(30);
    assert.equal((await calls()).length, count + 1);
    assert.match((await run(retry, {}, 1)).error, /正在执行补跑/);
  } finally {
    await writeFile(gate, 'continue');
  }
  const repaired = await settled;
  if (repaired instanceof Error) throw repaired;
  assert.equal(repaired.generationCalls, 1);
  assert.equal(repaired.completion.effective.completed, 3);
  assert.equal(repaired.generations[0].ratings[0].score, 90);
  assert.match(repaired.generations[0].ratings[1].error, /评分回复格式无效/);
  const repairCalls = (await calls()).slice(count);
  assert.equal(repairCalls[0].modelId, models[2]);
  assert.deepEqual(repairCalls.slice(1).map(call => call.modelId).sort(), [...scoreModels].sort());
  assert.equal(repairCalls[0].thinkingLevel, 'high');
  assert.equal(repairCalls[0].message, savedPrompt);
  assert.equal(repairCalls[0].systemPrompt, config.system);
  assert.equal(JSON.parse(repairCalls[1].message).output, repaired.generations[0].output);
  assert.match(repaired.resultUrl, /\/eval\//);
  assert.notEqual(repaired.evalId, original.evalId);
  assert.equal(repaired.sourceEvalId, original.evalId);

  const batchFile = join(roundDirectory, 'retry-' + repaired.id + '.json');
  const importDirectory = join(roundDirectory, '.promptfoo-' + repaired.id);
  await writeFile(batchFile, JSON.stringify({ id: repaired.id, createdAt: repaired.createdAt, operation: 'retry',
    sourceRoundId: original.id, generations: [{ model: 'g3', videoId, ratings: scorers.map(scorer => ({ scorer })) }] }));
  await rm(join(importDirectory, 'result.json'));
  assert.match((await run(retry, {}, 1)).error, new RegExp(`recover ${original.id} ${repaired.id}`));
  const recovered = await run(['recover', original.id, repaired.id], {}, 1);
  assert.equal(recovered.evalId, repaired.evalId);
  assert.equal(recovered.generations[0].output, repaired.generations[0].output);
  assert.equal(recovered.generations[0].generationStarted, true);
  const noRetry = await run(retry);
  assert.equal(noRetry.status, 'skipped');
  assert.equal(noRetry.skipped[0].reason, 'has-output');
  assert.equal((await calls()).length, count + 3);

  const rescore = ['rescore', original.id, '--model', 'g3', '--material', videoId, '--scorer'];
  const filled = await run([...rescore, scorers[1]]);
  assert.equal(filled.ratings[0].sourceRetryId, repaired.id);
  assert.deepEqual(filled.completion.initial, original.completion.initial);
  assert.deepEqual(filled.completion.effective, { status: 'passed', completed: 4, total: 4 });
  assert.equal(filled.verification.eligible, true);
  const replay = await run([...rescore, scorers[0]], scoreOverride(scoreModels[0], 60));
  assert.equal(replay.ratings[0].score, 60);
  assert.deepEqual(replay.completion.combinations[2].ratings.map(rating => [rating.score, rating.sourceBatchId]),
    [[90, repaired.id], [90, filled.id]]);
  assert.equal(await readFile(originalFile, 'utf8'), originalBytes);
  assert.deepEqual((await calls()).slice(count + 3).map(call => [call.modelId, call.video]),
    [[scoreModels[1], undefined], [scoreModels[0], undefined]]);

  const beforeVerify = (await calls()).length;
  const first = await run(['verify', original.id]);
  assert.equal(first.verification.status, 'passed');
  assert.equal(first.verification.cleanPasses, 1);
  assert.equal(first.verification.accepted, false);
  const second = await run(['verify', first.id]);
  assert.equal(second.verification.accepted, true);
  assert.equal(second.verification.cleanPasses, 2);
  const generated = (await calls()).slice(beforeVerify).filter(call => call.video);
  assert.deepEqual(generated.map(call => call.modelId), [...models, ...models]);
  assert.ok(generated.every(call => call.message === savedPrompt));
  assert.equal(new Set(generated.map(call => call.sessionId)).size, 8);
  const summary = await run(['summary']);
  assert.equal(summary.roundCount, 3);
  assert.equal(summary.retryGenerationCalls, 1);
  const artifacts = summary.promptGroups[0].generations.find(row => row.roundId === original.id);
  assert.equal(artifacts.retries[0].evalId, repaired.evalId);
  assert.deepEqual(artifacts.completion.effective, filled.completion.effective);
  const compared = await run(['compare', original.id, first.id]);
  assert.equal(compared.before.completion.combinations[2].generationBatchId, repaired.id);
  assert.equal(compared.after.verification.status, 'passed');
  const db = new DatabaseSync(join(directory, 'promptfoo', 'results', 'promptfoo.db'), { readOnly: true });
  try {
    const results = db.prepare('SELECT response, grading_result FROM eval_results WHERE eval_id = ?');
    assert.equal(results.all(repaired.evalId).length, 1);
    assert.ok(results.all(original.evalId).some(row => JSON.parse(row.response)?.metadata?.generationFailure?.httpStatus === 503));
    assert.ok(results.all(repaired.evalId).some(row => JSON.parse(row.grading_result).componentResults
      .some(component => component.metadata?.graderOutputs?.final?.includes('输出覆盖了测试标准'))));
  } finally {
    db.close();
  }
});

test('retry uses only eligible errors, caps attempts and keeps a complete low score below the gate', { timeout: 120_000 }, async t => {
  const { run, calls } = await experiment(t);
  const errors = failure({ [models[1]]: { code: 'ETIMEDOUT' }, [models[2]]: { httpStatus: 401 }, [models[3]]: { message: 'unknown' } });
  const source = await run(['run'], errors, 1);
  const first = await run(['retry', source.id], errors, 1);
  assert.deepEqual(first.generations.map(item => item.model), ['g2']);
  assert.deepEqual(first.generations[0].generationFailure, { kind: 'timeout' });
  assert.deepEqual(first.skipped.map(item => [item.model, item.reason]),
    [['g1', 'has-output'], ['g3', 'failure-not-retryable'], ['g4', 'failure-not-retryable']]);
  assert.equal(first.skipped[1].failure.httpStatus, 401);
  assert.equal(first.skipped[2].failure.kind, 'unknown');
  const second = await run(['retry', source.id], errors, 1);
  assert.equal(second.completion.retryGenerationCalls, 2);
  const count = (await calls()).length;
  assert.equal((await run(['retry', source.id, '--model', 'g2'])).skipped[0].reason, 'retry-limit');
  assert.equal((await calls()).length, count);

  const missing = await run(['run'], failure({ [models[2]]: { httpStatus: 503 } }), 1);
  const filled = await run(['retry', missing.id], scoreOverride(scoreModels[0], 85));
  assert.deepEqual(filled.completion.effective, { status: 'failed', completed: 4, total: 4 });
  assert.equal(filled.verification.eligible, false);
  const diagnostic = await run(['verify', missing.id]);
  assert.equal(diagnostic.verification.status, 'diagnostic');
  assert.equal(diagnostic.verification.accepted, false);
});
