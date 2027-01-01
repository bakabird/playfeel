import assert from 'node:assert/strict';
import test from 'node:test';
import { COMMENTARY_MODEL_HEADER, FACT_MODEL_HEADER, GRAMMAR_MODEL_HEADER, MODEL_SETTINGS_PATH,
  OBSERVATION_MODEL_HEADER } from '../dist/contracts.js';
import { isolated, submission, until } from './fixtures/home-plan.mjs';

test('reviewer selectors follow the active plan or pin an independent model and thinking level', async t => {
  const { server, start, video, plan } = await isolated(t, 'wait');
  const save = (revision, models) => server.json(MODEL_SETTINGS_PATH, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ revision, models }),
  });
  const initial = await server.json(MODEL_SETTINGS_PATH);
  const { revision, models } = await save(initial.revision, [
    { alias: '研究', modelId: 'mock/study', thinkingLevel: 'medium' },
    { alias: '作者', modelId: 'mock/writer', thinkingLevel: 'low' },
    { alias: '事实', modelId: 'mock/facts', thinkingLevel: 'medium', allowedThinkingLevels: ['low', 'medium'] },
    { alias: '文法', modelId: 'test-provider/text-only', thinkingLevel: 'low', allowedThinkingLevels: ['low', 'high'] },
  ]);
  const [research, author, fact, grammar] = models.map(({ id, modelId, thinkingLevel }) => ({ id, modelId, thinkingLevel }));
  const selectedFact = { ...fact, thinkingLevel: 'low' };
  const selectedGrammar = { ...grammar, thinkingLevel: 'high' };
  const request = (fixed, reviewers = {}) => {
    const req = submission(video, fixed ? plan : undefined);
    req.headers[OBSERVATION_MODEL_HEADER] = JSON.stringify(research);
    req.headers[COMMENTARY_MODEL_HEADER] = JSON.stringify(author);
    for (const [name, value] of Object.entries(reviewers)) req.headers[name] = JSON.stringify(value);
    return req;
  };
  const published = (await server.json('/api/published-plans')).find(item => item.planId === plan.planId);
  assert.deepEqual(published.stageModels, [{ modelId: 'mock/stage', thinkingLevel: plan.stages[0].model.thinkingLevel }]);
  assert.equal(published.stages, undefined);
  const { id } = await server.json('/api/jobs', request(false));
  await until(() => server.json('/api/jobs/' + id), job => job.plan.stages[0].status === 'running');
  const free = await server.json('/api/history/' + id + '/parameters');
  assert.deepEqual(free.factModel, research);
  assert.deepEqual(free.grammarModel, author);
  assert.ok(free.factFollow && free.grammarFollow);
  const fixed = await server.json('/api/jobs', request(true, { [GRAMMAR_MODEL_HEADER]: { ...author, follow: true } }));
  const defaults = await server.json('/api/history/' + fixed.id + '/parameters');
  assert.deepEqual(defaults.factModel, { id: '', modelId: initial.defaultModelId, thinkingLevel: initial.defaultThinkingLevel });
  assert.deepEqual(defaults.grammarModel, author);
  assert.ok(defaults.factFollow && defaults.grammarFollow);

  async function reject(header, value, status, reason) {
    const response = await server.request('/api/jobs', request(false, { [header]: value }));
    assert.equal(response.status, status);
    assert.match((await response.json()).error, reason);
  }
  await reject(FACT_MODEL_HEADER, grammar, 400, /图像输入/);
  await reject(GRAMMAR_MODEL_HEADER, { id: grammar.id }, 400, /文法审查模型选择无效/);
  await reject(FACT_MODEL_HEADER, { ...fact, modelId: author.modelId }, 409, /事实审查模型已更改/);
  await reject(GRAMMAR_MODEL_HEADER, { ...grammar, follow: true }, 409, /文法审查模型已更改/);
  const custom = await server.json('/api/jobs', request(true, {
    [FACT_MODEL_HEADER]: selectedFact, [GRAMMAR_MODEL_HEADER]: selectedGrammar,
  }));
  const path = '/api/history/' + custom.id;
  const snapshot = await server.json(path + '/snapshot');
  assert.deepEqual(snapshot.factModel, selectedFact);
  assert.deepEqual(snapshot.grammarModel, selectedGrammar);
  assert.deepEqual(snapshot.commentaryModel, author);
  assert.ok(snapshot.research.snapshot.stages.every(stage => stage.model.modelId === 'mock/stage'));
  await save(revision, models.map(model => ({ ...model, allowedThinkingLevels: [model.thinkingLevel] })));
  await reject(FACT_MODEL_HEADER, selectedFact, 409, /档位已停用|Thinking Level 已停用/);
  await reject(GRAMMAR_MODEL_HEADER, selectedGrammar, 409, /档位已停用|Thinking Level 已停用/);
  await server.stop();
  const restarted = await start('wait');
  const restored = await restarted.json(path + '/parameters');
  assert.deepEqual(restored.factModel, selectedFact);
  assert.deepEqual(restored.grammarModel, selectedGrammar);
  assert.equal(restored.factFollow, false);
  assert.equal(restored.grammarFollow, false);
  assert.deepEqual(await restarted.json(path + '/snapshot'), snapshot);
});
