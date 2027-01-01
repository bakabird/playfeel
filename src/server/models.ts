import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { availableThinkingLevels, DEFAULT_THINKING_LEVEL, HOME_ANALYSIS_TIERS, isModelId, isThinkingLevel,
  MAX_MODEL_ALIAS_LENGTH, MAX_MODEL_OPTIONS, TIER_MODEL_ROLES } from '../contracts.js';
import type { ModelAlias, ModelOption, ModelSettings, ThinkingLevel, TierModelDefaults, TierModelRole } from '../contracts.js';
import { config } from './config.js';
import { ompModelCapabilities } from './omp.js';
import { InputError, record } from './process.js';

const tierIds = new Set(HOME_ANALYSIS_TIERS.map(tier => tier.planId));

function modelIdentifier(value: unknown) {
  const id = typeof value === 'string' ? value.trim() : '';
  if (!isModelId(id)) throw new InputError('请输入完整的模型 ID，格式为 provider/model-id。');
  return id;
}

export function selectedThinkingLevel(model: ModelOption | ModelAlias, selection: unknown) {
  if (selection === undefined) return model.thinkingLevel;
  if (isThinkingLevel(selection) && availableThinkingLevels(model).includes(selection)) return selection;
}

function readTierDefaults(value: unknown, drafts: Map<string, string>, models: ModelAlias[], defaultLevel: ThinkingLevel) {
  const invalid = '模型设置数据无效。';
  const entries = record(value);
  if (!entries) throw new InputError(invalid);
  const result: TierModelDefaults = {};
  for (const [planId, entry] of Object.entries(entries)) {
    const choices = record(entry);
    if (!choices || !tierIds.has(planId)) throw new InputError(invalid);
    for (const [name, value] of Object.entries(choices)) {
      const role = TIER_MODEL_ROLES.find(role => role === name);
      const choice = record(value);
      if (!role || !choice || typeof choice.id !== 'string' || Object.keys(choice).some(key => key !== 'id' && key !== 'thinkingLevel')) {
        throw new InputError(invalid);
      }
      const id = drafts.get(choice.id) ?? choice.id;
      const model = models.find(item => item.id === id);
      if (id && !model) throw new InputError('所选模型已更改或删除，请重新选择。');
      const level = choice.thinkingLevel;
      if (level !== undefined && (!isThinkingLevel(level) || !(model?.allowedThinkingLevels ?? [defaultLevel]).includes(level))) {
        throw new InputError('所选 Thinking Level 已停用，请重新选择。');
      }
      result[planId] ??= {};
      result[planId][role] = id && level ? { id, thinkingLevel: level } : { id };
    }
  }
  return result;
}

const imageErrors = {
  observation: '画面观察模型须支持图像输入。', commentary: '评论输出模型须支持图像输入。', fact: '事实审查模型须支持图像输入。',
};

type Assignment = Pick<ModelAlias, 'modelId' | 'allowedThinkingLevels'> & { role?: TierModelRole | 'default' };

async function validateAssignment({ modelId, allowedThinkingLevels, role }: Assignment) {
  const { thinkingLevels, input } = await ompModelCapabilities(modelId);
  if (role === 'default') {
    if (!input.includes('image') || !input.includes('text')) throw new InputError('默认模型须同时支持图像和文本输入。');
  } else if (role === 'grammar') {
    if (!input.includes('text')) throw new InputError('文法审查模型须支持文本输入。');
  } else if (role && !input.includes('image')) {
    throw new InputError(imageErrors[role]);
  }
  const supported = thinkingLevels.length ? thinkingLevels : ['off'];
  if (allowedThinkingLevels.some(level => !supported.includes(level))) throw new InputError('所选模型不支持此 Thinking Level。');
}

function roleAssignment(choices: TierModelDefaults[string] | undefined, role: TierModelRole) {
  if (role === 'fact') return choices?.fact ?? choices?.observation;
  if (role === 'grammar') return choices?.grammar ?? choices?.commentary;
  return choices?.[role];
}

export class ModelCatalog {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS model_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1), revision INTEGER NOT NULL, models TEXT NOT NULL,
        default_thinking_level TEXT NOT NULL DEFAULT 'low', default_model_id TEXT, tier_defaults TEXT NOT NULL DEFAULT '{}'
      );
      INSERT OR IGNORE INTO model_settings (id, revision, models) VALUES (1, 1, '[]');
    `);
    const hasColumn = db.prepare("SELECT 1 FROM pragma_table_info('model_settings') WHERE name = ?");
    for (const [name, type] of [['default_thinking_level', "TEXT NOT NULL DEFAULT 'low'"], ['default_model_id', 'TEXT'],
      ['tier_defaults', "TEXT NOT NULL DEFAULT '{}'"]]) {
      if (!hasColumn.get(name)) db.exec(`ALTER TABLE model_settings ADD COLUMN ${name} ${type}`);
    }
  }

  read(): ModelSettings {
    const row = this.db.prepare(
      'SELECT revision, models, default_model_id AS defaultModelId, default_thinking_level AS defaultThinkingLevel,' +
      ' tier_defaults AS tierDefaults FROM model_settings WHERE id = 1',
    ).get() as {
      revision: number; models: string; defaultModelId: string | null; defaultThinkingLevel: ThinkingLevel; tierDefaults: string;
    };
    const models = (JSON.parse(row.models) as ModelAlias[]).map(model => {
      const thinkingLevel = model.thinkingLevel ?? DEFAULT_THINKING_LEVEL;
      return { ...model, thinkingLevel, allowedThinkingLevels: model.allowedThinkingLevels ?? [thinkingLevel] };
    });
    const stored = JSON.parse(row.tierDefaults) as TierModelDefaults;
    const tierDefaults = Object.fromEntries(Object.entries(stored).filter(([id]) => tierIds.has(id)));
    return { defaultModelId: row.defaultModelId ?? config.model, defaultThinkingLevel: row.defaultThinkingLevel,
      revision: row.revision, models, tierDefaults };
  }

  async save(revision: number, models: unknown, defaultThinking?: unknown, defaultModel?: unknown, tiers?: unknown) {
    const current = this.read();
    if (current.revision !== revision) return;
    if (!Array.isArray(models) || models.length > MAX_MODEL_OPTIONS) throw new InputError('最多可添加 30 个模型。');
    const defaultThinkingLevel = defaultThinking === undefined ? current.defaultThinkingLevel : defaultThinking;
    if (!isThinkingLevel(defaultThinkingLevel)) throw new InputError('请选择有效的 Thinking Level。');
    const defaultModelId = defaultModel === undefined ? current.defaultModelId : modelIdentifier(defaultModel);
    const aliases = new Set<string>();
    const configured = new Map(current.models.map(model => [model.id, model]));
    const ids = new Set(configured.keys());
    const drafts = new Map<string, string>();
    const options: ModelAlias[] = models.map(entry => {
      const item = record(entry);
      const alias = typeof item?.alias === 'string' ? item.alias.trim().normalize('NFC') : '';
      if (!alias || [...alias].length > MAX_MODEL_ALIAS_LENGTH || /[\p{Cc}]/u.test(alias)) {
        throw new InputError('请输入 1 到 48 个字符的模型别名。');
      }
      const modelId = modelIdentifier(item?.modelId);
      const key = alias.toLowerCase();
      if (aliases.has(key)) throw new InputError('模型别名不能重复。');
      aliases.add(key);
      const id = item?.id === undefined ? randomUUID() : item.id;
      if (typeof id !== 'string' || (item?.id !== undefined && !ids.delete(id))) throw new InputError('模型设置数据无效。');
      const draftId = item?.draftId;
      if (draftId !== undefined) {
        if (item?.id !== undefined || typeof draftId !== 'string' || !/^new-\d+$/.test(draftId) || drafts.has(draftId)) {
          throw new InputError('模型设置数据无效。');
        }
        drafts.set(draftId, id);
      }
      const previous = configured.get(id);
      const thinkingLevel = item?.thinkingLevel === undefined
        ? previous?.thinkingLevel ?? DEFAULT_THINKING_LEVEL : item.thinkingLevel;
      if (!isThinkingLevel(thinkingLevel)) throw new InputError('请选择有效的 Thinking Level。');
      const levels = item?.allowedThinkingLevels;
      if (levels !== undefined && (!Array.isArray(levels) || !levels.length ||
        !levels.every(isThinkingLevel) || new Set(levels).size !== levels.length)) {
        throw new InputError('请至少开放一个有效的 Thinking Level。');
      }
      const allowedThinkingLevels = levels ?? (previous?.modelId === modelId && previous.thinkingLevel === thinkingLevel
        ? previous.allowedThinkingLevels : [thinkingLevel]);
      if (!allowedThinkingLevels.includes(thinkingLevel)) throw new InputError('默认档位须从开放档位中选择。');
      return { id, alias, modelId, thinkingLevel, allowedThinkingLevels };
    });
    const tierDefaults = readTierDefaults(tiers === undefined ? current.tierDefaults : tiers, drafts, options, defaultThinkingLevel);
    const changed = options.filter(model => {
      const previous = configured.get(model.id);
      return !previous || previous.modelId !== model.modelId || previous.thinkingLevel !== model.thinkingLevel
        || model.allowedThinkingLevels.length !== previous.allowedThinkingLevels.length
        || model.allowedThinkingLevels.some(level => !previous.allowedThinkingLevels.includes(level));
    });
    const assignments: Assignment[] = [...changed];
    if (defaultModelId !== current.defaultModelId || defaultThinkingLevel !== current.defaultThinkingLevel) {
      assignments.push({ modelId: defaultModelId, allowedThinkingLevels: [defaultThinkingLevel], role: 'default' });
    }
    for (const [planId, choices] of Object.entries(tierDefaults)) {
      for (const role of TIER_MODEL_ROLES) {
        const choice = roleAssignment(choices, role);
        if (!choice?.id) continue;
        const model = options.find(item => item.id === choice.id)!;
        const previous = roleAssignment(current.tierDefaults?.[planId], role);
        if (previous?.id !== choice.id || previous.thinkingLevel !== choice.thinkingLevel || changed.includes(model)) {
          assignments.push({ ...model, role });
        }
      }
    }
    await Promise.all(assignments.map(validateAssignment));
    const updated = this.db.prepare(
      'UPDATE model_settings SET revision = revision + 1, models = ?, default_thinking_level = ?,' +
      ' default_model_id = COALESCE(?, default_model_id), tier_defaults = ? WHERE id = 1 AND revision = ?',
    ).run(JSON.stringify(options), defaultThinkingLevel, defaultModel === undefined ? null : defaultModelId, JSON.stringify(tierDefaults), revision);
    if (updated.changes) return { defaultModelId, defaultThinkingLevel, revision: revision + 1, models: options, tierDefaults };
  }
}
