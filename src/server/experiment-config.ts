import { FULL_ANALYSIS_TIER, QUICK_ANALYSIS_TIER, tierModelChoice } from '../contracts.js';
import type { ModelOption, ModelSettings, TestbenchMaterialType, TierModelRole } from '../contracts.js';
import { isRatings, ratingDimensions, ratingKeys } from '../experiment-ratings.js';
import { missingDependencies } from '../experiments.js';
import type { ExperimentArm, ExperimentChoice, ExperimentConfig, ExperimentDraft, ExperimentVariant, ExperimentVote,
  IssueAlignment, IssueMatch } from '../experiments.js';
import { modelCatalog, readModelChoice, requireModel } from './model-selection.js';
import { InputError, record } from './process.js';

const roles = ['author', 'fact', 'grammar'];
const routes = ['linked', 'independent', 'local', 'overall'] as const;
const choices: ExperimentChoice[] = ['left', 'right', 'tie', 'unable'];
const dimensions = [...ratingKeys, 'whole'];

export function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new InputError(message);
}

export function strings(items: unknown, max: number, length: number) {
  check(Array.isArray(items) && items.length <= max && new Set(items).size === items.length
    && items.every(item => typeof item === 'string' && item.trim() && item.length <= length), '列表内容无效或重复。');
  return items as string[];
}

export function parseRevision(value: unknown) {
  check(typeof value === 'number' && Number.isSafeInteger(value) && value >= 0, '盲评版本无效。');
  return value;
}

function parseAlignment(data: unknown): IssueAlignment {
  const alignment = record(data);
  check(alignment && Array.isArray(alignment.matches) && Array.isArray(alignment.different), '同题配对无效。');
  const pairs = new Set<string>();
  const lefts = new Set<number>();
  const rights = new Set<number>();
  function read(value: unknown, positive: boolean): IssueMatch {
    const { left, right } = record(value) ?? {};
    check(typeof left === 'number' && Number.isSafeInteger(left) && left >= 0
      && typeof right === 'number' && Number.isSafeInteger(right) && right >= 0, '点评序号无效。');
    const key = left + ':' + right;
    check(!pairs.has(key), '配对重复或同题判断冲突。');
    pairs.add(key);
    if (positive) {
      check(!lefts.has(left) && !rights.has(right), '同题点评只能一对一配对。');
      lefts.add(left);
      rights.add(right);
    }
    return { left, right };
  }
  return { matches: alignment.matches.map(m => read(m, true)), different: alignment.different.map(m => read(m, false)) };
}

export function parseDraft(data: unknown): ExperimentDraft | null {
  if (data === null) return null;
  const draft = record(data);
  check(draft && typeof draft.note === 'string' && draft.note.length <= 2000
    && (draft.choice === undefined || choices.some(v => v === draft.choice))
    && (draft.whole === undefined || choices.some(v => v === draft.whole)), '盲评选择或备注无效。');
  check(isRatings(draft.ratings), '盲评逐项评分无效。');
  return { ratings: draft.ratings, choice: draft.choice as ExperimentChoice | undefined, whole: draft.whole as ExperimentChoice | undefined,
    tags: strings(draft.tags, 12, 40), note: draft.note, alignment: parseAlignment(draft.alignment) };
}

export function parseVote(data: unknown): ExperimentVote {
  const vote = record(data);
  const dims = record(vote?.dimensions);
  check(vote && typeof vote.pairId === 'string' && choices.some(v => v === vote.choice)
    && typeof vote.note === 'string' && vote.note.length <= 2000 && dims
    && Object.entries(dims).every(([key, value]) => dimensions.includes(key) && choices.some(v => v === value)), '盲评选择或备注无效。');
  const result: ExperimentVote = { pairId: vote.pairId, choice: vote.choice as ExperimentChoice, note: vote.note,
    tags: strings(vote.tags, 12, 40), dimensions: dims as ExperimentVote['dimensions'] };
  if (vote.ratings !== undefined) {
    check(isRatings(vote.ratings), '盲评逐项评分无效。');
    result.ratings = vote.ratings;
    result.dimensions = ratingDimensions(vote.ratings, result.dimensions.whole);
  }
  if (vote.alignment !== undefined) result.alignment = parseAlignment(vote.alignment);
  return result;
}

function emptyArm(): ExperimentArm {
  return { route: 'linked', omitted: [], borrowed: [], skip: [] };
}

function readArm(raw: unknown, types: readonly TestbenchMaterialType[], flow: boolean): ExperimentArm {
  const item = record(raw);
  const route = routes.find(route => item?.route === route);
  check(item && route, '请选择评价流程。');
  function materials(value: unknown) {
    const keys = strings(value, types.length, 32);
    check(keys.every(key => types.some(type => type === key)), '选中了不适用的研究材料。');
    return types.filter(type => keys.includes(type));
  }
  const omitted = materials(item.omitted);
  const borrowed = materials(item.borrowed);
  const skip = strings(item.skip, 4, 32).sort();
  const passes = ['local', 'overall'].filter(pass => route === 'linked' || route === 'independent' || pass === route);
  check(skip.every(key => passes.some(pass => key === pass + '.fact' || key === pass + '.grammar')), '不能关闭该评价步骤。');
  const arm = { route, omitted, borrowed, skip };
  if (!flow) {
    check(!skip.length && route === 'linked' && !borrowed.length, '信息消融只能隐藏研究材料。');
    return arm;
  }
  check(!missingDependencies(arm).length, '缺少前置研究步骤。请补回、一起关闭依赖项或借用固定材料。');
  for (const type of borrowed) {
    check(omitted.includes(type) && missingDependencies({ ...arm, borrowed: borrowed.filter(key => key !== type) })
      .some(dep => dep.missing.includes(type)), '只能借用当前步骤缺少的必要材料。');
  }
  return arm;
}

export function parseExperiment(value: unknown, settings: ModelSettings): ExperimentConfig {
  const data = record(value);
  check(data && typeof data.setId === 'string', '请选择测试集。');
  const { setId, kind, target, mode, repeats, pairing } = data;
  check(mode === 'quick' || mode === 'deep', '请选择速评或深评。');
  check(kind === 'model' || kind === 'mask' || (kind === 'flow' && mode === 'deep'), '不支持该实验类型。');
  check(pairing === 'baseline' || pairing === 'all', '请选择配对方式。');
  check(typeof repeats === 'number' && Number.isInteger(repeats) && repeats >= 1 && repeats <= 3, '重复次数须在 1 至 3 之间。');
  const types = (mode === 'quick' ? QUICK_ANALYSIS_TIER : FULL_ANALYSIS_TIER).types;
  const groups = kind === 'model' ? data.models : data.arms;
  check(Array.isArray(groups) && groups.length >= 2 && groups.length <= 5, '请选择 2 至 5 组配置。');
  const common = { setId, mode, repeats, pairing } as const;
  if (kind === 'model') {
    const passes = mode === 'deep' ? ['local', 'overall'] : ['local'];
    check(typeof target === 'string' && (types.some(x => x === target) ||
      passes.some(pass => roles.some(role => target === pass + '.' + role))), '目标步骤与分析模式不匹配。');
    const catalog = modelCatalog(settings);
    const models = groups.map(raw => {
      const choice = readModelChoice(raw);
      check(choice, '模型配置无效。');
      const selected = requireModel(catalog, choice, '模型配置已更改，请刷新后重试。');
      return { ...selected, id: choice.id, alias: catalog.get(choice.id)!.alias };
    });
    check(new Set(models.map(m => m.modelId + ':' + m.thinkingLevel)).size === models.length, '模型和思考程度有重复。');
    return { ...common, kind, target, models, arms: [] };
  }
  const arms = groups.map(group => readArm(group, types, kind === 'flow'));
  check(JSON.stringify(arms[0]) === JSON.stringify(emptyArm()), '基准组必须保留完整流程。');
  check(new Set(arms.map(arm => JSON.stringify(arm))).size === arms.length, '实验配置重复。');
  return { ...common, kind, target: '', arms, models: [] };
}

export function experimentDefaults(settings: ModelSettings, planId: string) {
  const catalog = modelCatalog(settings);
  const defaultModel = catalog.get('')!;
  function select(role: TierModelRole, fallback: ModelOption = defaultModel): ModelOption {
    if (!settings.tierDefaults?.[planId]?.[role]) return fallback;
    const choice = tierModelChoice(settings, planId, role);
    check(choice, '档位默认模型不可用。请先检查设置。');
    return { id: choice.id, alias: catalog.get(choice.id)!.alias, ...requireModel(catalog, choice, '档位模型不可用。') };
  }
  const observationModel = select('observation');
  const commentaryModel = select('commentary');
  return { defaultModel, observationModel, commentaryModel, factModel: select('fact', observationModel), grammarModel: select('grammar', commentaryModel) };
}

export function variant(config: ExperimentConfig, index: number, baselineId?: string): ExperimentVariant {
  const { kind, target } = config;
  const models = kind === 'model' ? { [target]: config.models[index] } : {};
  return { ...config.arms[index] ?? emptyArm(), kind, target, models, baselineId };
}
