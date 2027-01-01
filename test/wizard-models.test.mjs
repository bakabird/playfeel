import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

process.env.TOTOLOOK_OMP = join(import.meta.dirname, 'fixtures', 'omp.mjs');
process.env.TOTOLOOK_MODEL = 'mock/initial';
process.env.TOTOLOOK_TEST_OMP = 'normal';
delete process.env.TOTOLOOK_PLAN_MOCK;
const { QUICK_ANALYSIS_TIER } = await import('../dist/contracts.js');
const { ModelCatalog } = await import('../dist/server/models.js');
const { saveWizardModel, wizardLevels, wizardModels } = await import('../dist/server/wizard-models.js');

async function sandbox(t) {
  const dir = await mkdtemp(join(tmpdir(), 'playfeel wizard '));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const path = join(dir, 'history.sqlite');
  process.env.TOTOLOOK_HISTORY_PATH = path;
  return path;
}

test('discovery and validation leave no database behind until the wizard saves a valid model', async t => {
  const path = await sandbox(t);
  const { status, models, settings } = await wizardModels();
  assert.equal(status, 'ok');
  assert.deepEqual(models, ['mock/default', 'mock/no-thinking']);
  assert.equal(settings.defaultModelId, 'mock/initial');
  assert.equal(settings.defaultThinkingLevel, 'low');
  assert.ok((await wizardLevels('mock/default')).includes('low'));
  assert.deepEqual(await wizardLevels('mock/no-thinking'), ['off']);
  await assert.rejects(wizardLevels('incomplete'), /完整的模型 ID/);
  await assert.rejects(wizardLevels('mock/missing'), /无法读取/);
  await assert.rejects(saveWizardModel(settings, 'test-provider/text', 'low'), /图像和文本/);
  await assert.rejects(saveWizardModel(settings, 'mock/no-thinking', 'high'), /不支持/);
  assert.equal(existsSync(path), false);
  const saved = await saveWizardModel(settings, 'mock/no-thinking', 'off');
  assert.equal(saved.defaultModelId, 'mock/no-thinking');
  assert.equal(saved.defaultThinkingLevel, 'off');
  const before = await readFile(path);
  assert.deepEqual((await wizardModels()).settings, saved);
  assert.deepEqual(await readFile(path), before);
});

test('a wizard changes only the default, retaining role overrides and rejecting concurrent changes', async t => {
  const path = await sandbox(t);
  const db = new DatabaseSync(path);
  try {
    const catalog = new ModelCatalog(db);
    const preset = await catalog.save(catalog.read().revision, [
      { alias: '研究模型', draftId: 'new-1', modelId: 'mock/vision', thinkingLevel: 'high' },
    ], 'low', 'mock/default', {
      [QUICK_ANALYSIS_TIER.planId]: { observation: { id: 'new-1', thinkingLevel: 'high' } },
    });
    const { settings } = await wizardModels();
    assert.deepEqual(settings, preset);
    const saved = await saveWizardModel(settings, 'mock/other', 'medium');
    assert.deepEqual(catalog.read(), saved);
    assert.deepEqual(saved.models, preset.models);
    assert.deepEqual(saved.tierDefaults, preset.tierDefaults);
    const latest = await catalog.save(saved.revision, saved.models, 'low', 'mock/last');
    await assert.rejects(saveWizardModel(saved, 'mock/default', 'medium'), /其他窗口/);
    assert.deepEqual(catalog.read(), latest);
  } finally {
    db.close();
  }
});
