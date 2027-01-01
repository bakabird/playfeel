import { closeSync, existsSync, mkdirSync, openSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DEFAULT_THINKING_LEVEL, isModelId } from '../contracts.js';
import type { ModelSettings, ThinkingLevel } from '../contracts.js';
import { root } from './config.js';
import { ModelCatalog } from './models.js';
import { ompModelCapabilities } from './omp.js';
import { checkModels } from './setup-check.js';

function historyPath() {
  return process.env.TOTOLOOK_HISTORY_PATH || join(root, '.cache', 'history.sqlite');
}

function savedRow(path: string) {
  if (!existsSync(path)) return;
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'model_settings'").get()) {
      return db.prepare('SELECT * FROM model_settings WHERE id = 1').get();
    }
  } finally {
    db.close();
  }
}

function readSettings() {
  const row = savedRow(historyPath());
  const db = new DatabaseSync(':memory:');
  try {
    const catalog = new ModelCatalog(db);
    if (row) db.prepare(
      'UPDATE model_settings SET revision = ?, models = ?, default_model_id = ?, default_thinking_level = ?, tier_defaults = ? WHERE id = 1',
    ).run(row.revision, row.models, row.default_model_id ?? null, row.default_thinking_level ?? DEFAULT_THINKING_LEVEL, row.tier_defaults ?? '{}');
    return catalog.read();
  } finally {
    db.close();
  }
}

export async function wizardModels() {
  return { ...await checkModels(), settings: readSettings() };
}

export async function wizardLevels(modelId: string): Promise<ThinkingLevel[]> {
  if (!isModelId(modelId)) throw new Error('请输入完整的模型 ID，格式为 provider/model-id。');
  const { input, thinkingLevels } = await ompModelCapabilities(modelId);
  if (!input.includes('image') || !input.includes('text')) throw new Error('默认模型须同时支持图像和文本输入。');
  return thinkingLevels.length ? [...thinkingLevels] : ['off'];
}

export async function saveWizardModel(current: ModelSettings, modelId: string, level: ThinkingLevel): Promise<ModelSettings> {
  if (!(await wizardLevels(modelId)).includes(level)) throw new Error('所选模型不支持这个思考档位。');
  const path = historyPath();
  mkdirSync(dirname(path), { mode: 0o700, recursive: true });
  closeSync(openSync(path, 'a', 0o600));
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    const catalog = new ModelCatalog(db);
    const saved = await catalog.save(current.revision, catalog.read().models, level, modelId);
    if (!saved) throw new Error('模型设置已在其他窗口更改。请重新运行向导。');
    return saved;
  } finally {
    db.close();
  }
}
