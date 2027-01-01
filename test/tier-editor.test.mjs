import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { ANALYSIS_TIERS, HOME_ANALYSIS_TIERS, legacyHomeAnalysisTier, TESTBENCH_MATERIALS, tierSources, tierStages } from '../dist/contracts.js';
import { testbenchFlows } from '../dist/server/testbench-flows.js';
import { TestbenchPlans } from '../dist/server/testbench-plans.js';

function fixture(t, defaultShelves) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const plans = new TestbenchPlans(db, {
    defaultShelves,
    configure: async (_, { model, values, outputShelf }) => ({ model, values, outputShelf }),
  });
  const verify = snapshot => db.prepare('UPDATE analysis_plan_versions SET snapshot = ?, verified = 1 WHERE plan_id = ? AND version = ?')
    .run(JSON.stringify(snapshot), snapshot.planId, snapshot.version);
  return { plans, verify };
}

test('built-in stages use the existing shelf when an older database has a matching shelf name', async t => {
  const tier = ANALYSIS_TIERS[0];
  const existing = { id: randomUUID(), name: TESTBENCH_MATERIALS.gameplay.name };
  const { plans, verify } = fixture(t, new Map([[TESTBENCH_MATERIALS.gameplay.test, existing.id]]));
  const template = draft(tier);
  template.stages = tierStages(tier, template.stages[0].model, id => testbenchFlows.get(id), [existing]);
  const saved = await plans.save(template);
  assert.equal(saved.stages.find(stage => stage.id === 'gameplay').outputShelf, existing.id);
  verify(saved);
  plans.publish(saved);
});

function draft(tier) {
  const stages = tier.types.map(id => {
    const { test: testId, shelf: outputShelf } = TESTBENCH_MATERIALS[id];
    const { inputs, fields } = testbenchFlows.get(testId);
    const values = Object.fromEntries(fields.filter(field => field.kind === 'text').map(field => [field.key, field.defaultValue]));
    const model = { id: '', alias: '默认模型', modelId: 'mock/default', thinkingLevel: 'low' };
    return { id, testId, model, values, outputShelf, sources: tierSources(tier, inputs) };
  });
  return { planId: tier.planId, name: tier.name, stages, baseVersion: 0 };
}

test('time tiers are reserved for the home page and cannot be shadowed by a publication', async t => {
  const { plans } = fixture(t);
  const archived = ['5aec00e1-d5b0-4d3f-ac24-a07788e602f3', 'f9f7e8fc-69d8-4b2a-824a-eacf8e13136a',
    'fa859239-c529-41af-94dd-fe453fd40d52'].map(legacyHomeAnalysisTier);
  for (const tier of [...HOME_ANALYSIS_TIERS, ...archived]) await assert.rejects(plans.save(draft(tier)), /首页内置方案/);
  assert.deepEqual(plans.versions(), []);
});

test('built-in templates reserve v1 and publish verified edits independently of same-name custom plans', async t => {
  const { plans, verify } = fixture(t);
  assert.deepEqual(plans.versions(), []);
  for (const tier of ANALYSIS_TIERS) {
    const template = draft(tier);
    const custom = await plans.save({ ...template, planId: randomUUID(), stages: template.stages.slice(0, 1) });
    assert.equal(custom.version, 1);
    const v2 = await plans.save(template);
    assert.equal(v2.version, 2);
    assert.throws(() => plans.snapshot(tier.planId, 1), /找不到/);
    assert.throws(() => plans.publish(v2), /完整运行/);
    verify(v2);
    plans.publish(v2);
    await assert.rejects(plans.save(template), /新版本/);
    template.stages[0].values.initialPrompt = '新版分段';
    template.stages[0].model.thinkingLevel = 'medium';
    const v3 = await plans.save({ ...template, baseVersion: 2 });
    assert.equal(v3.version, 3);
    assert.equal(v3.stages[0].values.initialPrompt, '新版分段');
    assert.equal(v3.stages[0].model.thinkingLevel, 'medium');
    assert.equal(plans.versions().find(item => item.planId === tier.planId && item.published).version, 2);
    assert.notEqual(plans.snapshot(tier.planId, 2).stages[0].values.initialPrompt, '新版分段');
  }
});

test('tier names, stages, optional links and output shelves stay fixed on save and publication', async t => {
  const { plans, verify } = fixture(t);
  const template = draft(ANALYSIS_TIERS[0]);
  await assert.rejects(plans.save({ ...template, name: '不同名称' }), /内置档位/);
  await assert.rejects(plans.save({ ...template, stages: template.stages.slice(0, 1) }), /内置档位/);
  const wrongShelf = structuredClone(template);
  wrongShelf.stages[0].outputShelf = 'other';
  await assert.rejects(plans.save(wrongShelf), /内置档位/);
  const missing = structuredClone(template);
  delete missing.stages.find(stage => stage.id === 'elements').sources.segments;
  await assert.rejects(plans.save(missing), /内置档位/);
  const saved = await plans.save(template);
  verify({ ...saved, stages: saved.stages.slice(0, 1) });
  assert.throws(() => plans.publish(saved), /内置档位/);
  assert.equal(plans.versions()[0].published, false);
});
