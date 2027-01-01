import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { COMMENTARY_MODEL_HEADER, DEFAULT_ANALYSIS_TIER, FACT_MODEL_HEADER, GRAMMAR_MODEL_HEADER,
  HOME_ANALYSIS_TIERS, MODEL_SETTINGS_PATH, OBSERVATION_MODEL_HEADER } from '../dist/contracts.js';
import { ModelCatalog } from '../dist/server/models.js';
import { isolated, replay, submission } from './fixtures/home-plan.mjs';

const [quick, deep] = HOME_ANALYSIS_TIERS.map(tier => tier.planId);
const retired = 'fa859239-c529-41af-94dd-fe453fd40d52';
const models = [
  { draftId: 'new-1', alias: '研究', modelId: 'mock/luna', thinkingLevel: 'low', allowedThinkingLevels: ['low', 'medium'] },
  { draftId: 'new-2', alias: '作者', modelId: 'mock/astra', thinkingLevel: 'medium' },
  { draftId: 'new-3', alias: '文法', modelId: 'test-provider/text-only', thinkingLevel: 'low' },
];
const put = data => ({ method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) });

test('a pre-tier model database keeps its revision, aliases and global model', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE model_settings (id INTEGER PRIMARY KEY, revision INTEGER, models TEXT, default_model_id TEXT,
      default_thinking_level TEXT);`);
    const alias = { id: 'existing', alias: '研究', modelId: 'mock/luna', thinkingLevel: 'medium', allowedThinkingLevels: ['medium'] };
    db.prepare("INSERT INTO model_settings VALUES (1, 5, ?, 'mock/custom', 'high')").run(JSON.stringify([alias]));
    assert.deepEqual(new ModelCatalog(db).read(), {
      revision: 5, models: [alias], defaultModelId: 'mock/custom', defaultThinkingLevel: 'high', tierDefaults: {},
    });
  } finally {
    db.close();
  }
});

test('a three-tier database keeps 10 and 60 minute assignments by ID and drops the retired tier on the next save', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    const catalog = new ModelCatalog(db);
    const aliases = [
      { id: 'study', alias: '研究', modelId: 'mock/luna', thinkingLevel: 'low', allowedThinkingLevels: ['low', 'medium'] },
      { id: 'writer', alias: '作者', modelId: 'mock/astra', thinkingLevel: 'medium', allowedThinkingLevels: ['medium'] },
    ];
    const assignments = {
      '25c4f947-bc9e-4418-aa57-d74abf0f1535': { observation: { id: 'study' } },
      [retired]: { observation: { id: 'writer' } },
      '370fa4fa-9989-42a6-976e-0a92824c5cef': { observation: { id: 'study', thinkingLevel: 'medium' },
        commentary: { id: 'writer' }, fact: { id: '' } },
    };
    db.prepare('UPDATE model_settings SET revision = 7, models = ?, tier_defaults = ?')
      .run(JSON.stringify(aliases), JSON.stringify(assignments));
    const stored = () => JSON.parse(db.prepare('SELECT tier_defaults FROM model_settings').get().tier_defaults);
    const settings = catalog.read();
    assert.equal(settings.revision, 7);
    assert.deepEqual(settings.tierDefaults, { [quick]: assignments[quick], [deep]: assignments[deep] });
    assert.deepEqual(stored(), assignments);
    const saved = await catalog.save(settings.revision, settings.models);
    assert.deepEqual(saved.tierDefaults, settings.tierDefaults);
    assert.deepEqual(stored(), settings.tierDefaults);
  } finally {
    db.close();
  }
});

test('tier assignments validate draft IDs, role capabilities and enabled levels before committing any changes', async t => {
  const { server, start } = await isolated(t);
  const initial = await server.json(MODEL_SETTINGS_PATH);
  const saved = await server.json(MODEL_SETTINGS_PATH, put({ revision: initial.revision, models, tierDefaults: {
    [quick]: { observation: { id: 'new-1', thinkingLevel: 'medium' }, grammar: { id: 'new-3' } },
  } }));
  const [study, writer, text] = saved.models;
  assert.ok(saved.models.every(model => !model.id.startsWith('new-') && !Object.hasOwn(model, 'draftId')));
  assert.deepEqual(saved.tierDefaults, {
    [quick]: { observation: { id: study.id, thinkingLevel: 'medium' }, grammar: { id: text.id } },
  });
  const reject = async (changes, pattern, status = 400) => {
    const response = await server.request(MODEL_SETTINGS_PATH, put({ ...saved, ...changes }));
    assert.equal(response.status, status, JSON.stringify(changes));
    assert.match((await response.json()).error, pattern);
  };
  await reject({ revision: initial.revision }, /其他窗口/, 409);
  await reject({ models: [{ ...study, draftId: 'new-4' }, writer, text] }, /数据无效/);
  await reject({ models: [models[0], { ...models[1], draftId: 'new-1' }] }, /数据无效/);
  for (const tierDefaults of [null, [], { [DEFAULT_ANALYSIS_TIER.planId]: {} }, { [retired]: { observation: { id: study.id } } },
    { [deep]: { unknown: { id: '' } } },
    { [quick]: { fact: { id: writer.id, modelId: 'mock/unlisted' } } }]) {
    await reject({ tierDefaults }, /数据无效/);
  }
  for (const role of ['observation', 'commentary', 'fact']) {
    await reject({ tierDefaults: { [deep]: { [role]: { id: text.id } } } }, /图像输入/);
  }
  await reject({ models: [{ ...study, modelId: text.modelId, thinkingLevel: 'low', allowedThinkingLevels: ['low', 'high'] }, writer, text],
    tierDefaults: { [quick]: { observation: { id: study.id } } } }, /图像输入/);
  await reject({ tierDefaults: { [deep]: { fact: { id: 'new-99' } } } }, /已更改或删除/);
  await reject({ models: [writer, text], tierDefaults: undefined }, /已更改或删除/);
  await reject({ models: [{ ...study, allowedThinkingLevels: ['low'] }, writer, text] }, /已停用/);
  await reject({ tierDefaults: { [quick]: { grammar: { id: '', thinkingLevel: 'high' } } } }, /已停用/);
  assert.deepEqual(await server.json(MODEL_SETTINGS_PATH), saved);
  const legacySave = await server.json(MODEL_SETTINGS_PATH, put({ revision: saved.revision, models: [text, writer, { ...study, alias: '观察' }] }));
  assert.deepEqual(legacySave.tierDefaults, saved.tierDefaults);
  await server.stop();
  assert.deepEqual(await (await start('normal')).json(MODEL_SETTINGS_PATH), legacySave);
});

test('each tier routes its own models, preserves explicit overrides and snapshots, and leaves other plans alone', async t => {
  const { server, video, plan } = await isolated(t, 'element-position');
  const initial = await server.json(MODEL_SETTINGS_PATH);
  const saved = await server.json(MODEL_SETTINGS_PATH, put({ revision: initial.revision, models, tierDefaults: {
    [quick]: { observation: { id: 'new-1' }, commentary: { id: 'new-2' } },
    [deep]: { observation: { id: 'new-1', thinkingLevel: 'medium' }, commentary: { id: 'new-2' },
      fact: { id: 'new-1', thinkingLevel: 'low' }, grammar: { id: 'new-3' } },
  } }));
  const [study, writer, text] = saved.models.map(({ id, modelId, thinkingLevel }) => ({ id, modelId, thinkingLevel }));
  const global = { id: '', modelId: initial.defaultModelId, thinkingLevel: initial.defaultThinkingLevel };
  const submit = async (planId, overrides = {}) => {
    const request = submission(video, { planId, version: 1 });
    for (const [name, value] of Object.entries(overrides)) request.headers[name] = JSON.stringify(value);
    const { id } = await server.json('/api/jobs', request);
    const path = '/api/history/' + id;
    const params = await server.json(path + '/parameters');
    const { observationModel, commentaryModel, factModel, grammarModel, factFollow, grammarFollow } = params;
    return { id, path, request, choices: [observationModel, commentaryModel, factModel, grammarModel, factFollow, grammarFollow] };
  };
  const run = await submit(deep);
  assert.deepEqual(run.choices, [{ ...study, thinkingLevel: 'medium' }, writer, study, text, false, false]);
  const snapshot = await server.json(run.path + '/snapshot');
  assert.ok(snapshot.research.snapshot.stages.every(stage => stage.model.modelId === study.modelId && stage.model.thinkingLevel === 'medium'));
  assert.deepEqual((await submit(quick)).choices, [study, writer, study, writer, true, true]);
  const custom = await submit(deep, { [OBSERVATION_MODEL_HEADER]: writer, [COMMENTARY_MODEL_HEADER]: study,
    [FACT_MODEL_HEADER]: { ...writer, follow: true }, [GRAMMAR_MODEL_HEADER]: { ...study, follow: true } });
  assert.deepEqual(custom.choices, [writer, study, writer, study, true, true]);
  for (const planId of [DEFAULT_ANALYSIS_TIER.planId, plan.planId]) {
    assert.deepEqual((await submit(planId)).choices, [global, global, global, global, true, true]);
  }
  const changed = await server.json(MODEL_SETTINGS_PATH, put({ ...saved, tierDefaults: {
    [deep]: { observation: { id: writer.id }, fact: { id: '' } },
  } }));
  assert.deepEqual((await submit(deep)).choices, [writer, global, global, global, false, true]);
  await server.json(MODEL_SETTINGS_PATH, put({ ...changed, models: [], tierDefaults: {} }));
  assert.deepEqual((await submit(deep)).choices, [global, global, global, global, true, true]);
  assert.equal((await server.json('/api/jobs', run.request)).id, run.id);
  assert.deepEqual(await server.json(run.path + '/snapshot'), snapshot);
  const { job } = await replay(server, run.id);
  assert.equal(job.phase, 'complete', job.error);
  assert.equal(job.report.commentary.modelId, writer.modelId);
  const { sessions: [session] } = await server.json(run.path);
  const { videoReview } = await server.json(run.path + '/sessions/' + session.id);
  assert.deepEqual(videoReview.rounds.map(row => [row.role, row.model, row.level]),
    [['fact', study.modelId, study.thinkingLevel], ['grammar', text.modelId, text.thinkingLevel]]);
});
