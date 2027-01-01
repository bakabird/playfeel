import { isModelId, isThinkingLevel } from '../contracts.js';
import type { ModelAlias, ModelChoice, ModelOption, ModelSettings } from '../contracts.js';
import { HttpError, reject } from './http.js';
import { selectedThinkingLevel } from './models.js';
import { ompModelCapabilities, OmpError } from './omp.js';
import { record } from './process.js';

export function readModelChoice(value: unknown): ModelChoice | undefined {
  const choice = record(value);
  if (typeof choice?.id === 'string' && typeof choice.modelId === 'string' && isModelId(choice.modelId)
    && (choice.thinkingLevel === undefined || isThinkingLevel(choice.thinkingLevel))) {
    const { id, modelId, thinkingLevel } = choice;
    return { id, modelId, ...(thinkingLevel === undefined ? {} : { thinkingLevel }) };
  }
}

export function modelCatalog({ defaultModelId, defaultThinkingLevel, models }: ModelSettings) {
  const catalog = new Map<string, ModelOption | ModelAlias>(models.map(model => [model.id, model]));
  return catalog.set('', { id: '', alias: '默认模型', modelId: defaultModelId, thinkingLevel: defaultThinkingLevel });
}

export function requireModel(catalog: ReadonlyMap<string, ModelOption | ModelAlias>, { id, modelId, thinkingLevel }: ModelChoice,
  message: string, close = false) {
  const model = catalog.get(id);
  if (model?.modelId !== modelId) throw new HttpError(409, message, close);
  const level = selectedThinkingLevel(model, thinkingLevel);
  if (!level) throw new HttpError(409, '所选 Thinking Level 已停用，请重新选择。', close);
  return { modelId, thinkingLevel: level };
}

export function requireImageInput(modelId: string, close = false, message = '画面观察模型须支持图像输入。') {
  return requireModelInput(modelId, 'image', message, close);
}

export async function requireModelInput(modelId: string, input: 'text' | 'image', message: string, close = false) {
  try {
    if (!(await ompModelCapabilities(modelId)).input.includes(input)) {
      throw new HttpError(400, message, close);
    }
  } catch (error) {
    if (close && error instanceof OmpError) reject(502, error.message);
    throw error;
  }
}
