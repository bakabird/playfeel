import { FULL_ANALYSIS_TIER, QUICK_ANALYSIS_TIER, TESTBENCH_MATERIALS, tierModelChoice, timeLabel } from '../contracts.js';
import type { LibraryVideo, ModelAlias, ModelOption, ModelSettings, TestbenchMaterialType, TierModelRole } from '../contracts.js';
import { missingDependencies } from '../experiments.js';
import type { ExperimentArm, ExperimentConfig, ExperimentKind, ExperimentRoute, ExperimentRun, ExperimentSet } from '../experiments.js';
import { box, button, card, check, choice, copy, dialog, el, icon, letter, line, link, literal, metric, modal, pill, segment, sub, table,
  title, titleRow, view } from './experiments-ui.js';
import type { Bench, Child } from './experiments-ui.js';
import { currentLanguage, message, setText } from './i18n.js';
import type { LocalizedText } from './i18n.js';

const kinds = { model: '模型对比', mask: '信息消融', flow: '流程消融' };
const routes = { linked: '局部 → 整体（联动）', independent: '局部与整体独立写', local: '只做局部评价', overall: '只做整体评价' };
const routeKeys = Object.keys(routes) as ExperimentRoute[];
const roleSteps = { author: '作者撰写', fact: '事实审查', grammar: '文法审查' };
const audit = ['local.fact', 'local.grammar', 'overall.fact', 'overall.grammar'];
const arm = (omitted: TestbenchMaterialType[] = [], route: ExperimentRoute = 'linked'): ExperimentArm =>
  ({ omitted, borrowed: [], route, skip: [] });
const tier = (cfg: ExperimentConfig) => cfg.mode === 'deep' ? FULL_ANALYSIS_TIER : QUICK_ANALYSIS_TIER;
const stepName = (id: TestbenchMaterialType) => TESTBENCH_MATERIALS[id].name;
const researchLabel = (cfg: ExperimentConfig, id: TestbenchMaterialType) => cfg.mode === 'quick' ? '关键画面与玩法' : stepName(id);
const group = (i: number) => i ? message('实验 {group}', { group: letter(i) }) : message('基准 A');
const stepList = (items: TestbenchMaterialType[]) => items.map(key => message(stepName(key))()).join(currentLanguage() === 'en' ? ', ' : '、');
const hasReview = (item: ExperimentArm, role: string) =>
  item.route === 'linked' || item.route === 'independent' || role.startsWith(item.route + '.');

export const videoName = (video: LibraryVideo) => video.alias || video.fileName;
export const groups = (cfg: ExperimentConfig) => cfg.kind === 'model' ? cfg.models.length : cfg.arms.length;
export const modeName = (cfg: ExperimentConfig) => message(cfg.mode === 'quick' ? '速评 · 10 分钟' : '深评 · 60 分钟');
export const runLabel = (run: ExperimentRun) => () =>
  [run.set.name, message(kinds[run.config.kind])(), new Date(run.createdAt).toLocaleString(currentLanguage())].join(' · ');

function targetLabel(cfg: ExperimentConfig, target = cfg.target) {
  const [stage, key] = target.split('.');
  if (!key) return () => message('研究')() + ' · ' + message(researchLabel(cfg, stage as TestbenchMaterialType))();
  const phase = cfg.mode === 'quick' ? '评价' : stage === 'local' ? '局部评价' : '整体评价';
  return () => message(phase)() + ' · ' + message(roleSteps[key as keyof typeof roleSteps])();
}

function modelText(model: ModelOption) {
  return () => (model.id ? model.alias : message('全局默认')()) + ' · ' + model.modelId;
}

function groupDescription(cfg: ExperimentConfig, i: number) {
  return () => {
    if (cfg.kind === 'model') return modelText(cfg.models[i])() + ' · ' + cfg.models[i].thinkingLevel;
    const item = cfg.arms[i];
    const list = (items: string[]) => items.join(currentLanguage() === 'en' ? ', ' : '、');
    const off = list(item.omitted.map(id => message(researchLabel(cfg, id))()));
    if (cfg.kind === 'mask') return off ? message('隐藏{items}', { items: off })() : message('提供全部材料')();
    return [
      off ? message('跳过{items}', { items: off })() : message('完整研究')(), message(routes[item.route])(),
      item.borrowed.length && message('研究借用{items}', { items: stepList(item.borrowed) })(),
      item.skip.length && message('关闭{items}', { items: list(item.skip.map(key => targetLabel(cfg, key)())) })(),
    ].filter(Boolean).join(' · ');
  };
}

export function configSummary(cfg: ExperimentConfig) {
  return box('', el('h3', '', cfg.kind === 'model' ? targetLabel(cfg) : kinds[cfg.kind]),
    ...Array.from({ length: groups(cfg) }, (_, i) =>
      box('setrow', el('span', 'letter', letter(i)), box('grow', el('b', '', groupDescription(cfg, i)), sub(i ? '实验组' : '基准组')))));
}

function modelList(settings: ModelSettings): ModelAlias[] {
  const { defaultModelId, defaultThinkingLevel } = settings;
  return [...settings.models, { id: '', alias: '全局默认', modelId: defaultModelId, thinkingLevel: defaultThinkingLevel,
    allowedThinkingLevels: [defaultThinkingLevel] }];
}

function preferred(cfg: ExperimentConfig, settings: ModelSettings) {
  const key = cfg.target.split('.')[1];
  const role: TierModelRole = key === 'grammar' || key === 'fact' ? key : key === 'author' ? 'commentary' : 'observation';
  const plan = tier(cfg).planId;
  const follow = role === 'fact' ? 'observation' : role === 'grammar' ? 'commentary' : undefined;
  const selected = tierModelChoice(settings, plan, role) ?? (follow && tierModelChoice(settings, plan, follow));
  const model = modelList(settings).find(m => m.id === (selected?.id ?? ''))!;
  return option(model, selected?.thinkingLevel);
}

function option(model: ModelAlias, level = model.thinkingLevel): ModelOption {
  return { id: model.id, alias: model.alias, modelId: model.modelId, thinkingLevel: level };
}

function nextChoice(models: ModelOption[], catalog: ModelAlias[]) {
  const possible = [...catalog.map(m => option(m)), ...catalog.flatMap(m => m.allowedThinkingLevels.map(l => option(m, l)))];
  return possible.find(m => !models.some(x => x.modelId === m.modelId && x.thinkingLevel === m.thinkingLevel));
}

function estimate(cfg: ExperimentConfig, set?: ExperimentSet) {
  const count = groups(cfg);
  const size = set?.videos.length ?? 0;
  const total = size * cfg.repeats * count;
  const pairs = size * cfg.repeats * (count - 1) * (cfg.pairing === 'all' ? count / 2 : 1);
  return { count, size, total, pairs };
}

function configError(cfg: ExperimentConfig, set: ExperimentSet | undefined, state: Bench['state']) {
  if (!state.videos.length) return '资料库中暂无录像，请先添加录像。';
  if (!set) return '请先从资料库新建测试集。';
  if (set.videos.some(v => !state.videos.some(x => x.id === v.id))) return '测试集里的录像不在资料库中，请复制测试集并调整选片。';
  if (cfg.kind === 'model') {
    if (cfg.models.length < 2) return '请在设置里增加一种可用模型或思考程度。';
    const catalog = modelList(state.models);
    if (cfg.models.some(m => !catalog.some(x => x.id === m.id && x.modelId === m.modelId && x.allowedThinkingLevels.includes(m.thinkingLevel)))) {
      return '部分模型或思考程度不可用，请重新选择。';
    }
    if (new Set(cfg.models.map(m => m.modelId + ' ' + m.thinkingLevel)).size !== groups(cfg)) return '模型和思考程度有重复，请调整。';
  } else {
    if (cfg.kind === 'flow' && cfg.arms.some(a => missingDependencies(a).length)) return '请先处理研究步骤的依赖。';
    const keys = cfg.arms.map(a => [a.route, ...[a.omitted, a.borrowed, a.skip].map(v => v.toSorted().join(','))].join('/'));
    if (new Set(keys).size !== keys.length) return '部分实验配置相同，请调整。';
  }
  return '';
}

function section(index: number, label: string, action?: Child) {
  return box('between', box('flex', el('span', 'num', '0' + index), el('h3', '', label)), action);
}

function resolve(item: ExperimentArm, method: 'add' | 'omit' | 'borrow') {
  for (let i = 0; i < FULL_ANALYSIS_TIER.types.length; i++) {
    const gaps = missingDependencies(item);
    if (!gaps.length) break;
    const missing = [...new Set(gaps.flatMap(gap => gap.missing))];
    if (method === 'add') item.omitted = item.omitted.filter(key => !missing.includes(key));
    if (method === 'omit') item.omitted.push(...gaps.map(gap => gap.stage));
    if (method === 'borrow') item.borrowed.push(...missing);
  }
  prune(item);
}

function prune(item: ExperimentArm) {
  item.borrowed = item.borrowed.filter(key => item.omitted.includes(key) &&
    missingDependencies({ ...item, borrowed: item.borrowed.filter(v => v !== key) }).some(gap => gap.missing.includes(key)));
  item.skip = item.skip.filter(key => hasReview(item, key));
}

function constraints(item: ExperimentArm, i: number, render: () => void) {
  const gaps = missingDependencies(item);
  if (gaps.length) {
    const resolveButton = (text: string, key: Parameters<typeof resolve>[1]) =>
      button(text, () => { resolve(item, key); render(); });
    return box('notice warn mt', el('b', '', message('{group} 缺少必要材料', { group: group(i) })),
      ...gaps.map(gap => el('p', '', message('{step} 需要 {items}', { step: message(stepName(gap.stage)), items: () => stepList(gap.missing) }))),
      box('flex', resolveButton('补回前置步骤', 'add'), resolveButton('一起关闭依赖项', 'omit'), resolveButton('借用基准材料', 'borrow')));
  }
  if (item.borrowed.length) {
    return box('notice warn mt', message('{group} 借用同一录像的基准材料「{items}」。只供研究使用，终稿可能间接读到这些信息。', {
      group: group(i), items: () => stepList(item.borrowed),
    }), link('取消借用', () => { item.borrowed = []; render(); }));
  }
}

function videoRow(video: LibraryVideo) {
  return box('setrow', box('film', icon('film')), box('grow', el('b', '', literal(videoName(video))),
    sub(literal((video.alias ? video.fileName + ' · ' : '') + video.id.slice(0, 8)))), el('span', 'mono', timeLabel(video.durationMs)));
}

export class ExperimentForm {
  private drafts = new Map<string, ExperimentConfig>();
  private manualModels = new WeakSet<ModelOption[]>();
  private config: ExperimentConfig;
  private showReview = false;
  private resumedSubset = false;

  constructor(private bench: Bench) {
    this.config = this.defaults('deep', 'model');
  }

  private defaults(mode: ExperimentConfig['mode'], kind: ExperimentKind): ExperimentConfig {
    const cfg: ExperimentConfig = {
      mode, kind, setId: this.bench.state.sets[0]?.id ?? '', pairing: 'baseline', repeats: 1, target: '', models: [], arms: [],
    };
    if (kind === 'model') {
      cfg.target = mode === 'deep' ? 'events' : 'description';
      this.defaultModels(cfg);
    } else {
      cfg.arms = [arm(), kind === 'flow' ? arm([], 'independent') : arm([mode === 'deep' ? 'behavior' : 'description'])];
    }
    return cfg;
  }

  private defaultModels(cfg: ExperimentConfig) {
    const baseline = preferred(cfg, this.bench.state.models);
    const second = nextChoice([baseline], modelList(this.bench.state.models));
    cfg.models = second ? [baseline, second] : [baseline];
  }

  private change(mode: ExperimentConfig['mode'], kind: ExperimentKind) {
    const { setId, repeats, pairing } = this.config;
    this.drafts.set(this.config.mode + this.config.kind, this.config);
    const next = this.drafts.get(mode + kind) ?? this.defaults(mode, kind);
    this.config = { ...next, setId, repeats, pairing };
    this.create();
  }

  clone = (run: ExperimentRun) => {
    this.config = structuredClone(run.config);
    const set = this.bench.state.sets.find(item => item.id === run.config.setId);
    this.resumedSubset = !!run.resumeOf && !!set && set.videos.length > run.set.videos.length;
    this.manualModels.add(this.config.models);
    modal.close();
    this.bench.go('create');
  };

  private use = (id: string) => {
    this.config.setId = id;
    this.resumedSubset = false;
    this.bench.go('create');
  };

  private picker(existing?: ExperimentSet) {
    const videos = this.bench.state.videos;
    if (!videos.length) {
      dialog('从资料库新建测试集', [el('p', '', '资料库中暂无录像。'), nodeLink('前往资料库', '/library')]);
      return;
    }
    const ids = new Set(existing?.videos.map(v => v.id).filter(id => videos.some(v => v.id === id)) ?? []);
    const name = el('input', 'field');
    name.maxLength = 60;
    setText(name, message('例如，首次操作与教学'), 'placeholder');
    name.value = existing ? existing.name.slice(0, 53) + ' · ' + message('副本')() : '';
    const query = el('input', 'field mt');
    query.type = 'search';
    setText(query, message('按别名或文件名筛选'), 'placeholder');
    setText(query, message('筛选录像'), 'aria-label');
    const list = box('file-picker');
    const selected = sub('');
    const save = button('保存并用于实验', async () => {
      const label = name.value.trim();
      if (!label || ids.size < 1 || ids.size > 100) throw new Error('请填写名称，并选择 1 至 100 段录像。');
      const previous = new Set(this.bench.state.sets.map(s => s.id));
      await this.bench.save('/sets', { name: label, videoIds: [...ids] });
      const set = this.bench.state.sets.find(s => !previous.has(s.id) && s.name === label);
      modal.close();
      this.use(set?.id ?? this.bench.state.sets[0].id);
    }, 'primary');
    const count = () => {
      setText(selected, message('选择 {n} / 100 段，共 {all} 段可选', { n: ids.size, all: videos.length }));
      save.disabled = !name.value.trim() || !ids.size || ids.size > 100;
    };
    const render = () => {
      const terms = query.value.toLowerCase().trim();
      const matches = videos.filter(v => [v.fileName, v.alias, v.id].join(' ').toLowerCase().includes(terms));
      list.replaceChildren(...matches.map(v => {
        const row = videoRow(v);
        row.firstChild?.remove();
        return el('label', 'setrow', check(literal(videoName(v)), ids.has(v.id), checked => {
          if (checked) ids.add(v.id); else ids.delete(v.id);
          count();
        }), ...row.childNodes);
      }));
      if (!matches.length) list.append(sub('没有匹配的录像。'));
      count();
    };
    name.oninput = count;
    query.oninput = render;
    render();
    dialog(existing ? '复制并调整测试集' : '从资料库新建测试集', [
      el('label', '', el('span', 'label', '测试集名称'), name), query, selected, list,
    ], [save]);
  }

  library() {
    const { sets, videos } = this.bench.state;
    const add = button('新建测试集', () => this.picker(), 'primary', 'plus');
    const cards = sets.map(s => el('section', 'panel pad setcard',
      box('between', box('film', icon('film')), pill(message('{count} 段', { count: s.videos.length }))),
      el('h3', '', literal(s.name)),
      box('grow aliases', ...s.videos.map(v => box('setrow between', box('grow', literal(videoName(v))),
        videos.some(x => x.id === v.id) ? el('span', 'mono tiny', timeLabel(v.durationMs)) : pill('录像缺失', 'warn')))),
      box('between', link('复制并调整', () => this.picker(s)), button('用此集建实验 →', () => this.use(s.id)))));
    view.replaceChildren(title('测试集', '从资料库选取录像。每次实验保留创建时的选片。', add),
      cards.length ? box('cards', ...cards) : box('panel blank', '暂无测试集。请从资料库选择录像。'),
      card(box('between', el('h3', '', message('资料库 · {count} 段', { count: videos.length })), box('flex', link('刷新', this.bench.refresh), nodeLink('管理录像 ↗', '/library'))),
        box('aliases mt', ...videos.map(videoRow))));
    view.lastElementChild?.classList.add('mt');
  }


  private remove(index: number) {
    const cfg = this.config;
    const entries = cfg.kind === 'model' ? cfg.models : cfg.arms;
    if (!index) return;
    const remove = button('', () => {
      entries.splice(index, 1);
      this.manualModels.add(cfg.models);
      this.create();
    }, 'iconbtn', 'close');
    setText(remove, message('删除{group}', { group: group(index) }), 'aria-label');
    remove.disabled = entries.length <= 2;
    return remove;
  }

  private modelPane() {
    const cfg = this.config;
    const settings = this.bench.state.models;
    const catalog = modelList(settings);
    const next = nextChoice(cfg.models, catalog);
    const baseline = preferred(cfg, settings);
    const add = button('添加配置', () => {
      this.manualModels.add(cfg.models);
      if (next) cfg.models.push(next);
      this.create();
    }, 'link', 'plus');
    add.disabled = !next || cfg.models.length >= 5;
    const stages = cfg.mode === 'quick' ? ['研究', '评价'] : ['研究', '局部评价', '整体评价'];
    const stage = cfg.target.startsWith('local.') ? 1 : cfg.target.startsWith('overall.') ? 2 : 0;
    const research = tier(cfg).types;
    const change = (target: string) => {
      cfg.target = target;
      if (!this.manualModels.has(cfg.models)) this.defaultModels(cfg);
      this.create();
    };
    const stagePicker = choice('目标阶段', stages, stage, i => change([research[0], 'local.author', 'overall.author'][i]));
    const steps = stage ? Object.keys(roleSteps).map(key => (stage === 1 ? 'local.' : 'overall.') + key) : [...research];
    const names = stage ? Object.values(roleSteps) : research.map(id => researchLabel(cfg, id));
    return box('', box('cols', label('目标阶段', stagePicker), label('目标步骤', choice('目标步骤', names, steps.indexOf(cfg.target), i => change(steps[i])))),
      titleRow('模型与思考程度', add),
      ...cfg.models.map((entry, i) => {
        const current = catalog.findIndex(m => m.id === entry.id && m.modelId === entry.modelId);
        const model = choice(message('模型 {group}', { group: letter(i) }), catalog.map(modelText), current, value => {
          this.manualModels.add(cfg.models);
          cfg.models[i] = option(catalog[value]);
          this.create();
        });
        const levels = catalog[current]?.allowedThinkingLevels ?? [];
        const level = choice(message('思考程度 {group}', { group: letter(i) }), levels, levels.indexOf(entry.thinkingLevel), index => {
          this.manualModels.add(cfg.models);
          entry.thinkingLevel = levels[index];
          this.create();
        });
        model.title = entry.modelId;
        level.disabled = levels.length <= 1 && levels.includes(entry.thinkingLevel);
        return box('modelrow', el('span', i ? 'pill' : 'badge', group(i)), model, level, this.remove(i));
      }),
      box('between mt', sub(message('此步骤的默认模型为 {model}', { model: baseline.modelId + ' · ' + baseline.thinkingLevel })),
        link('重置模型配置', () => { this.defaultModels(cfg); this.create(); })),
      box('quiet mt', el('b', '', message('只替换「{step}」的模型配置', { step: targetLabel(cfg) })),
        box('flow', el('span', '', '固定输入'), el('i', '', '→'), el('span', 'hot', names[steps.indexOf(cfg.target)]),
          el('i', '', '→'), el('span', '', '重跑受影响的步骤'), el('i', '', '→'), el('span', '', '对比终稿')),
        /\.(fact|grammar)$/.test(cfg.target) && el('p', 'mt', '作者和审查员在同一轮内交互，各组会重新撰写。建议重复测试以观察波动。'),
        el('p', 'mt', '其他步骤采用同一套模型设置。', nodeLink('管理模型与思考档位 ↗', '/settings'))));
  }

  private matrix(keys: readonly string[], names: LocalizedText[], audits = false) {
    const cfg = this.config;
    const headers = cfg.arms.map((_, i) => el('span', '', group(i), !audits && i > 1 && this.remove(i)));
    const rows = keys.map((key, k) => [names[k], el('span', 'tick', icon('check')), ...cfg.arms.slice(1).map((item, i) => {
      if (audits && !hasReview(item, key)) return '—';
      const list: string[] = audits ? item.skip : item.omitted;
      return check(() => group(i + 1)() + ' ' + copy(names[k])(), !list.includes(key), value => {
        if (value) list.splice(list.indexOf(key), 1); else list.push(key);
        if (audits) this.showReview = true;
        prune(item);
        this.create();
      });
    })]);
    const result = table([audits ? '审查步骤' : cfg.kind === 'mask' ? '研究材料' : '研究步骤', ...headers], rows, true);
    for (const row of result.querySelectorAll('tbody tr')) row.classList.toggle('diff', !!row.querySelector('input:not(:checked)'));
    return result;
  }

  private routeEditor() {
    const cfg = this.config;
    const review = el('details', 'pair', el('summary', '', '调整各轮审查步骤', el('span', 'muted tiny', '　默认全部保留')),
      sub('只在测试台内对比。跳过审查的报告仅供实验。'),
      this.matrix(audit, audit.map(key => targetLabel(cfg, key)), true));
    review.open = this.showReview || cfg.arms.some(item => item.skip.length);
    review.ontoggle = () => { if (review.isConnected) this.showReview = review.open; };
    return box('', titleRow('评价流程'), ...cfg.arms.map((item, i) => box('flex mt',
      el('span', i ? 'pill' : 'badge', group(i)), box('grow', i ? choice(message('评价流程 {group}', { group: letter(i) }),
        Object.values(routes), routeKeys.indexOf(item.route), j => {
          item.route = routeKeys[j];
          prune(item);
          this.create();
        }) : el('b', '', routes.linked)))),
      sub('联动时，整体评价可以读取局部终稿。独立写时，两轮只共享研究材料。', 'mt'), review);
  }

  private preset() {
    const cfg = this.config;
    const setB = (item: ExperimentArm) => {
      cfg.arms[1] = item;
      this.create();
    };
    return box('flex mt', sub('实验 B 预设'),
      link('移除关键事件', () => setB(arm(['events']))),
      link('只留三项研究', () => setB(arm(['description', 'interface', 'gameplay', 'feedback', 'behavior']))),
      link('两轮独立写', () => setB(arm([], 'independent'))),
      link('对比四种评价流程', () => dialog('对比四种评价流程', [
        el('p', '', '保留相同的八项研究和各轮审查，只调整评价流程。'),
        ...routeKeys.map((key, i) => box('setrow', el('span', 'letter', letter(i)), el('b', '', routes[key]))),
        box('quiet mt', '将替换当前所有实验组。测试集与重复次数保持不变。'),
      ], [button('应用四组对照', () => {
        cfg.arms = routeKeys.map(route => arm([], route));
        modal.close();
        this.create();
      }, 'primary')])));
  }

  private ablation() {
    const cfg = this.config;
    const flow = cfg.kind === 'flow';
    const types = tier(cfg).types;
    const next = [...types].reverse().find(key => !cfg.arms.some(a => a.omitted.length === 1 && a.omitted.includes(key)));
    const add = button('添加实验组', () => {
      if (next) cfg.arms.push(arm([next]));
      this.create();
    }, 'link', 'plus');
    add.disabled = !next || cfg.arms.length >= 5;
    const multiple = cfg.arms.some(a => a.omitted.length + a.skip.length + Number(a.route !== 'linked') > 1);
    return box('', titleRow(flow ? '执行哪些步骤' : '评价阶段能读哪些材料', add),
      box('quiet', flow ? '取消勾选会跳过该步骤。可单独设置每组的局部与整体评价流程。'
        : '研究材料保持一致。取消勾选后，作者和审查员无法直接读取该材料。其他材料可能间接保留这些信息。'),
      flow && this.preset(), this.matrix(types, types.map(id => researchLabel(cfg, id))),
      ...cfg.arms.map((item, i) => flow && constraints(item, i, this.create)), flow && this.routeEditor(),
      box('quiet mt', el('b', '', '与基准相比'),
        ...cfg.arms.slice(1).map((_, i) => el('p', 'mt', group(i + 1), '　', groupDescription(cfg, i + 1))),
        multiple && el('p', 'mt', '多项同时变化时，只能判断整个组合的效果。')));
  }

  private sidebar(set?: ExperimentSet) {
    const cfg = this.config;
    const { count, size, total, pairs } = estimate(cfg, set);
    const error = configError(cfg, set, this.bench.state);
    const run = button('开始实验', () => {
      if (!set || error) return;
      dialog('确认运行实验', [
        el('p', '', literal(set.name), ' · ', modeName(cfg), ' · ', kinds[cfg.kind]), configSummary(cfg),
        box('quiet mt', message('将生成 {total} 份终稿，预计需要盲评 {pairs} 对。此次实验会调用模型并产生费用。', { total, pairs })),
      ], [button('确认运行', async () => {
        await this.bench.save('/runs', cfg);
        modal.close();
        this.bench.go('runs');
      }, 'primary')]);
    }, 'primary wide mt', 'play');
    run.disabled = !!error;
    const change = () => this.create();
    const guide = (mark: 'lock' | 'box' | 'eye', name: string, text: string) =>
      box('guide', icon(mark), box('', el('strong', '', name), sub(text)));
    return el('aside', 'stack aside', box('panel summary',
      box('sumtop', box('between', el('h3', '', '实验预览'), pill(tier(cfg).name)),
        box('three', metric(count, '组配置'), metric(total, '份终稿'), metric(pairs, '对盲评'))),
      box('sum', box('selectrow', '每段重复', choice('重复次数', ['1 次', '2 次', '3 次'], cfg.repeats - 1, i => { cfg.repeats = i + 1; change(); })),
        box('selectrow', '盲评配对', choice('盲评配对', ['各组对基准', '全部两两对比'], cfg.pairing === 'all' ? 1 : 0, i => {
          cfg.pairing = i ? 'all' : 'baseline';
          change();
        })),
        sub(message('{size} 段录像 × {count} 组 × {repeats} 次。同一轮的基准报告只生成一次。', { size, count, repeats: cfg.repeats }), 'mt'),
        line(), box('between', el('h3', '', '公平性设置'), link('查看详情', isolation)),
        guide('lock', '固定输入', '各组使用同一版录像与相同的非目标配置。'),
        guide('box', '分组独立运行', cfg.kind === 'mask' ? '按组限制评价阶段能读取的材料，重新生成终稿。' : '会话和工作区相互隔离。重新执行受影响的步骤。'),
        guide('eye', '只盲评最终报告', '隐藏模型、耗时和流程。整批定稿后再看中间产物。'),
        !!error && box('notice warn mt', error, !this.bench.state.videos.length && nodeLink('前往资料库 ↗', '/library'),
          !!set && cfg.kind === 'model' && count < 2 && nodeLink('前往设置 ↗', '/settings')), run)),
      box('panel guidebox', el('b', '', '高级工具'),
        el('p', 'mt', '查看旧版运行记录、配置分析方案或导出 Promptfoo。'),
        box('flex mt', nodeLink('旧版记录 ↗', '/testbench/advanced#recent-runs'), nodeLink('Promptfoo ↗', '/testbench/advanced#tests-export'))));
  }

  create = () => {
    const scroll = Array.from(view.querySelectorAll('.matrix'), table => table.scrollLeft);
    const focus = document.activeElement;
    const labelToRestore = view.contains(focus) && focus?.getAttribute('aria-label');
    const cfg = this.config;
    const sets = this.bench.state.sets;
    const index = sets.findIndex(item => item.id === cfg.setId);
    const set = sets[index];
    const selector = choice('测试集', sets.map(s => () => s.name + ' · ' + message('{count} 段', { count: s.videos.length })()), index, i => this.use(sets[i].id));
    selector.disabled = !sets.length;
    if (!sets.length) selector.add(el('option', '', '暂无测试集'));
    const modes = segment(['速评 · 10 分钟', '深评 · 60 分钟'], cfg.mode === 'deep' ? 1 : 0,
      i => this.change(i ? 'deep' : 'quick', !i && cfg.kind === 'flow' ? 'model' : cfg.kind));
    const picker = card(section(1, '测试集与模式', button('从资料库新建', () => this.picker(), 'link', 'plus')),
      box('cols', label('测试集', selector), box('', el('span', 'label', '分析模式'), modes)),
      this.resumedSubset && set && box('notice warn mt', message('复制配置将使用原测试集的全部 {n} 段录像。新实验不会复用本次终稿。', { n: set.videos.length })),
      set && box('chips aliases', ...set.videos.map(v => pill(literal(videoName(v) + ' ' + timeLabel(v.durationMs))))));
    const tabs = (Object.keys(kinds) as ExperimentKind[]).map((key, i) => {
      const active = cfg.kind === key;
      const tab = button('', () => this.change(cfg.mode, key), active ? 'on' : '');
      tab.disabled = cfg.mode === 'quick' && key === 'flow';
      tab.setAttribute('aria-pressed', String(active));
      tab.append(box('flex', icon((['split', 'hide', 'flow'] as const)[i]), kinds[key]),
        sub(['替换某一步的模型配置', '隐藏指定的研究材料', tab.disabled ? '仅深评可选' : '跳过步骤或组合评价流程'][i]));
      return tab;
    });
    const editor = card(section(2, '实验设计'), box('three kind', ...tabs), cfg.kind === 'model' ? this.modelPane() : this.ablation());
    view.replaceChildren(title('新建实验', '用同一组录像，比较不同配置交出的最终报告。',
      button('配置流程消融', () => this.change('deep', 'flow'), 'btn', 'flow')),
      box('layout', box('stack', picker, editor), this.sidebar(set)));
    view.querySelectorAll('.matrix').forEach((table, i) => { table.scrollLeft = scroll[i] ?? 0; });
    if (labelToRestore) view.querySelector<HTMLElement>('[aria-label="' + CSS.escape(labelToRestore) + '"]')?.focus({ preventScroll: true });
  };
}

function label(text: string, control: Child) {
  return el('label', '', el('span', 'label', text), control);
}

function nodeLink(text: string, href: string) {
  const anchor = el('a', 'link', text);
  anchor.href = href;
  return anchor;
}

function isolation() {
  dialog('如何比较不同配置？', [
    el('h3', '', '模型对比'), el('p', '', '固定所选步骤之前的输入。只替换该步的模型与思考程度，后续步骤根据新材料重跑。'),
    el('h3', '', '信息消融'), el('p', '', '研究不变。隐藏材料后，其他研究结果中仍可能含有相关信息。这个实验只测直接提供材料的价值。'),
    el('h3', '', '流程消融'), el('p', '', '勾选矩阵决定参与实验的步骤。借用基准材料时，该步骤仍然可以间接影响报告。'),
    el('h3', '', '人工盲评'), el('p', '', '只配对同一段录像、同一轮生成的终稿。顺序随机且固定。整批定稿后才能查看每份终稿对应的配置。'),
  ]);
}
