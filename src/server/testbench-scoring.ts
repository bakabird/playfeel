import { DEFAULT_THINKING_LEVEL, LIBRARY_VIDEO_ID, TESTBENCH_BUILTIN_PROMPT_SCORERS,
  TESTBENCH_MANUAL_MODEL } from '../contracts.js';
import type { ModelOption, TestbenchPromptQuestion, TestbenchPromptScorer, TestbenchQuestion, TestbenchScorer,
  TestbenchVideo } from '../contracts.js';
import { ompModelCapabilities } from './omp.js';
import { InputError, record } from './process.js';

const videoId = new RegExp('^' + LIBRARY_VIDEO_ID + '$');

function standards(value: unknown): string[] {
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string' || !item.trim() || item.includes('\0'))) {
    throw new InputError('评分标准必须填写有效文字。');
  }
  return value.map(item => item.trim());
}

export function defaultPromptScorers() {
  return TESTBENCH_BUILTIN_PROMPT_SCORERS.map(scorer => ({ ...scorer })) as TestbenchPromptScorer[];
}

export function readScorers(value: unknown, objects: TestbenchVideo[], resolveModel: (value: unknown) => ModelOption) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new InputError('打分器配置无效。');
  const videos = new Map(objects.map(video => [video.id, video]));
  const names = new Set<string>();
  return value.map((raw): TestbenchScorer => {
    const scorer = record(raw);
    const name = typeof scorer?.name === 'string' ? scorer.name.trim().normalize('NFC') : '';
    if (!name || [...name].length > 60 || /[\p{Cc}]/u.test(name)) throw new InputError('请输入 1 到 60 个字符的打分器名称。');
    if (names.has(name)) throw new InputError('打分器名称不能重复。');
    names.add(name);
    if (typeof scorer?.enabled !== 'boolean' || !Array.isArray(scorer.questions)) throw new InputError('打分器配置无效。');
    const questions = scorer.questions.map((rawQuestion): TestbenchQuestion => {
      const question = record(rawQuestion);
      if (!question || (question.scope !== undefined && question.scope !== 'any' && question.scope !== 'resource')) throw new InputError('请选择题目的对象。');
      const required = standards(question.required);
      const optional = standards(question.optional);
      if (!required.length && !optional.length) throw new InputError('每道题至少填写一条评分标准。');
      if (question.scope === 'any') return { scope: 'any', objectId: '', objectName: '', required, optional };
      const resourceId = question.objectId;
      if (typeof resourceId !== 'string' || !videoId.test(resourceId)) throw new InputError('请选择题目的对象。');
      const video = videos.get(resourceId);
      const oldName = typeof question.objectName === 'string' ? question.objectName.trim().slice(0, 512) : '';
      return { scope: 'resource', objectId: resourceId, objectName: video?.alias || video?.fileName || oldName || resourceId, required, optional };
    });
    return { name, enabled: scorer.enabled, model: resolveModel(scorer.model), questions };
  });
}

function promptQuestions(value: unknown): TestbenchPromptQuestion[] {
  if (!Array.isArray(value)) throw new InputError('提示词打分器题库配置无效。');
  return value.map(raw => {
    const question = record(raw);
    const required = standards(question?.required);
    const optional = standards(question?.optional);
    if (!required.length && !optional.length) throw new InputError('每道提示词题目至少填写一条评分标准。');
    return { required, optional };
  });
}

export function readPromptScorers(value: unknown, resolveModel: (value: unknown) => ModelOption): TestbenchPromptScorer[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new InputError('提示词打分器配置无效。');
  const names = new Set<string>();
  const builtins = new Set<string>();
  return value.map((raw): TestbenchPromptScorer => {
    const scorer = record(raw);
    const name = typeof scorer?.name === 'string' ? scorer.name.trim().normalize('NFC') : '';
    if (!name || [...name].length > 60 || /[\p{Cc}]/u.test(name)) throw new InputError('请输入 1 到 60 个字符的提示词打分器名称。');
    if (names.has(name)) throw new InputError('提示词打分器名称不能重复。');
    names.add(name);
    if (typeof scorer?.enabled !== 'boolean') throw new InputError('提示词打分器配置无效。');
    if (scorer.kind === 'model') {
      const questions = promptQuestions(scorer.questions);
      if (!questions.length) throw new InputError('模型提示词打分器至少需要一道题。');
      return { kind: 'model', name, enabled: scorer.enabled, model: resolveModel(scorer.model),
        questions };
    }
    const definition = TESTBENCH_BUILTIN_PROMPT_SCORERS.find(item => item.kind === scorer.kind);
    if (!definition) throw new InputError('提示词打分器配置无效。');
    const kind = definition.kind;
    if (name !== definition.name) throw new InputError(`内置提示词打分器名称必须为「${definition.name}」。`);
    if (builtins.has(kind)) throw new InputError('同一种内置提示词打分器只能配置一次。');
    builtins.add(kind);
    if (kind === 'length') {
      const minLength = scorer.minLength;
      const maxLength = scorer.maxLength;
      if (typeof minLength !== 'number' || typeof maxLength !== 'number' || !Number.isInteger(minLength)
        || !Number.isInteger(maxLength) || minLength < 0 || maxLength > 20_000 || minLength > maxLength) {
        throw new InputError('提示词字数范围必须满足 0 ≤ 最小值 ≤ 最大值 ≤ 20,000。');
      }
      return { kind: 'length', name, enabled: scorer.enabled, minLength, maxLength };
    }
    return { kind, name, enabled: scorer.enabled } as TestbenchPromptScorer;
  });
}

export function manualThinkingLevel(levels: ModelOption['thinkingLevel'][]): ModelOption['thinkingLevel'] {
  return levels.includes(DEFAULT_THINKING_LEVEL) ? DEFAULT_THINKING_LEVEL : levels[0] ?? 'off';
}

export function manualModel(modelId: string, thinkingLevel = DEFAULT_THINKING_LEVEL): ModelOption {
  return { id: TESTBENCH_MANUAL_MODEL, alias: modelId, modelId, thinkingLevel };
}

export async function scoringModel(model: ModelOption) {
  if (model.id !== TESTBENCH_MANUAL_MODEL) return model;
  const { thinkingLevels } = await ompModelCapabilities(model.modelId);
  return manualModel(model.modelId, manualThinkingLevel(thinkingLevels));
}
