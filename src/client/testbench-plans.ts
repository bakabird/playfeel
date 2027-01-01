import type { PlanAttempt, PlanRunDetail, PlanRunSummary, PlanSnapshot, PlanStageStatus, PlanVersionInfo } from '../analysis-plans.js';
import type { AnalysisTier, ModelAlias, ModelChoice, ModelOption, TestbenchInput, TestbenchMaterialSummary, TestbenchState } from '../contracts.js';
import { ANALYSIS_TIERS, analysisTier, isThinkingLevel, TESTBENCH_MANUAL_MODEL, TESTBENCH_PATH, THINKING_LEVELS, tierStages } from '../contracts.js';
import { element, node, option, showLine } from './dom.js';
import { ApiError, fetchJson, readJson } from './http.js';
import { message, setText } from './i18n.js';
import { materialName, materialPage, modelLabel, videoLabel } from './testbench-materials.js';
import { modelEditor } from './testbench-scorers.js';

type Source = { stageId: string } | { shelfId: string; materialId: string };
interface Draft {
  id: string;
  testId: string;
  sources: Record<string, Source>;
  model?: ModelChoice;
  outputShelf: string;
  values: Record<string, string>;
}

const statuses: Record<PlanStageStatus, string> = {
  running: '运行中', waiting: '等待中', complete: '已完成', blocked: '等待上游', failed: '失败', stale: '待重新生成',
};
const date = (value: number) => new Date(value).toLocaleString(document.documentElement.lang);
const duration = (ms: number) => (Math.max(0, ms) / 1000).toFixed(2) + ' s';
const get = <T>(path: string) => readJson<T>(TESTBENCH_PATH + path, '无法读取分析方案。');
const write = <T>(path: string, data: unknown, method = 'POST') => fetchJson<T>(TESTBENCH_PATH + path, '操作失败，请刷新后重试。', {
  method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data), signal: AbortSignal.timeout(60000),
});
const action = (name: string, onclick: () => void, primary = false) =>
  node('button', primary ? 'button button-primary' : 'button button-quiet', message(name), { type: 'button', onclick });
const field = (name: string, control: HTMLElement) => node('label', 'plan-field', [node('span', '', message(name)), control]);
const status = (state: PlanStageStatus) => node('span', 'bench-state bench-state-' + state, message(statuses[state]));

export function planPanel(state: TestbenchState, models: (ModelOption | ModelAlias)[], preview: (id: string, testId: string) => void) {
  const shelves = state.shelves;
  const root = element('testbench-plans');
  const versions = node('select', '', [], { id: 'plan-version' });
  const name = node('input', '', '', { type: 'text', maxLength: 60, id: 'plan-name' });
  const video = node('select', '', [option(message('选择录像'), ''), ...state.scoringObjects.map(item =>
    option(videoLabel(item), item.id))], { id: 'plan-video' });
  const flow = node('select', '', state.tests.map(test => option(message(test.label), test.id)), { id: 'plan-flow' });
  const runs = node('select', '', [], { id: 'plan-runs' });
  const stages = node('div', 'testbench-fields');
  const outline = node('div', 'plan-outline');
  const report = node('div', 'testbench-fields');
  const comparison = node('div', 'testbench-fields', [], { hidden: true });
  let reference: PlanRunDetail | undefined;
  const notice = node('p', 'settings-status', '', { role: 'status', hidden: true });
  const note = node('p', 'settings-hint');
  const add = action('添加阶段', () => {
    const test = definition(flow.value);
    const sources: Draft['sources'] = {};
    for (const port of test.inputs) {
      const candidates = draft.filter(stage => definition(stage.testId).outputType === port.type);
      if (candidates.length === 1) sources[port.key] = { stageId: candidates[0].id };
    }
    const { model, outputShelf, values } = test.config;
    const id = crypto.randomUUID();
    draft.push({ id, testId: test.id, sources, model, outputShelf, values: { ...values } });
    change();
    renderStages(id);
  });
  const save = action('保存新版本', () => void locked(async () => {
    if (!modelsValid()) return;
    const baseVersion = catalog.find(item => item.planId === planId)?.version ?? 0;
    const snapshot = await write<PlanSnapshot>('/plans', {
      planId, baseVersion, name: analysisTier(planId)?.name ?? name.value, videoId: video.value, stages: draft,
    });
    await refreshCatalog();
    await selectVersion(snapshot);
    showLine(notice, message('已保存 v{version}。', { version: snapshot.version }));
  }), true);
  const publish = action('发布给首页', () => {
    if (!selected || !confirm(message('将「{name}」v{version} 设为首页可用版本？', selectedValues())())) return;
    void locked(async () => {
      await write('/plans/publish', selectedValues());
      await refreshCatalog();
      showLine(notice, '已发布，已排队的任务继续使用原快照。');
    });
  });
  const start = action('运行方案', () => void locked(async () => {
    const run = await write<PlanRunSummary>('/plan-runs/' + crypto.randomUUID(), { ...selectedValues(), videoId: video.value }, 'PUT');
    await loadRuns(run.id);
  }), true);
  const refresh = action('刷新', () => void locked(async () => { await refreshCatalog(); await loadRuns(runs.value); }));
  const tierButtons = ANALYSIS_TIERS.map(tier => action(tier.name, () => {
    if (!discard()) return;
    void locked(async () => {
      await refreshCatalog();
      const latest = catalog.find(item => item.planId === tier.planId);
      await selectVersion(latest ? await get<PlanSnapshot>('/plans/' + versionKey(latest)) : undefined, tier);
    });
  }));
  const addStage = node('div', 'testbench-inline-form', [field('研究阶段', flow), add]);
  const tierHint = node('p', 'settings-hint', message('阶段和依赖固定，可调整各阶段的模型、档位和提示词。'), { hidden: true });
  const editor = node('fieldset', 'testbench-fields plan-editor', [
    node('div', 'testbench-row', [node('strong', '', message('内置档位')), node('div', 'settings-actions', tierButtons)]),
    node('div', 'testbench-pair', [field('方案与历史版本', versions), field('方案名称', name)]),
    addStage, tierHint, outline, stages,
  ]);
  const controls = node('fieldset', 'testbench-fields', [
    field('原始录像', video), note,
    node('div', 'settings-actions', [start, publish]),
    node('p', 'settings-hint', message('在这里对比同一录像的研究物料和耗时。需要生成评测时，在首页选择已发布的方案。')),
    field('运行记录', runs), comparison, report,
  ]);
  const card = (title: string, buttons: HTMLElement[], body: HTMLElement) => node('section', 'card', [
    node('header', 'card-header', [node('h2', '', message(title)), node('div', 'settings-actions', buttons)]),
    node('div', 'settings-content', [body]),
  ]);
  root.replaceChildren(notice, node('div', 'plan-grid', [
    card('分析方案', [action('新建方案', () => { if (discard()) void locked(() => selectVersion()); }), save], editor),
    card('方案运行', [refresh], controls),
  ]));
  let catalog: PlanVersionInfo[] = [];
  let planId: string = crypto.randomUUID();
  let selected: PlanSnapshot | undefined;
  let draft: Draft[] = [];
  const editors = new Map<string, ReturnType<typeof modelEditor>>();
  const modelsValid = () => draft.every(stage => editors.get(stage.id)?.valid() && stage.model);
  let dirty = false;
  let loaded = false;
  let busy = false;
  let poll: ReturnType<typeof setTimeout> | undefined;
  let request = 0;
  const definition = (id: string) => state.tests.find(test => test.id === id)!;
  const discard = () => !dirty || confirm(message('放弃未保存的方案修改？')());
  const selectedValues = () => ({ planId, version: selected!.version, name: selected!.name });
  const shelfOptions = (current: string) => state.shelves.filter(shelf => !shelf.fixed)
    .map(shelf => option(shelf.name, shelf.id, current === shelf.id));
  const versionKey = (item: PlanVersionInfo | PlanSnapshot) => item.planId + '/' + item.version;
  const active = () => catalog.find(item => selected && versionKey(item) === versionKey(selected));
  function error(reason: unknown) {
    notice.classList.add('error');
    showLine(notice, reason instanceof ApiError ? reason.message : '操作失败，请刷新后重试。');
  }
  async function locked(task: () => Promise<void>) {
    if (busy) return;
    busy = true;
    editor.disabled = controls.disabled = refresh.disabled = true;
    showLine(notice);
    notice.classList.remove('error');
    update();
    try {
      await task();
    } catch (reason) {
      error(reason);
    } finally {
      busy = false;
      editor.disabled = controls.disabled = refresh.disabled = false;
      update();
    }
  }
  function update() {
    const current = active();
    const tier = analysisTier(planId);
    start.disabled = busy || dirty || !current || !video.value || !!current.videoId && current.videoId !== video.value;
    publish.disabled = busy || dirty || !current?.verified || current.published || !!current.videoId;
    save.disabled = busy || !draft.length || !name.value.trim() || !(dirty || tier && !selected) || !modelsValid();
    add.disabled = !!tier || draft.length >= 32;
    setText(note, message(dirty && !modelsValid() ? '请为每个阶段选择有效的模型和档位。'
      : dirty || !current ? '保存新版本后即可运行。'
      : current.videoId ? '使用固定物料，仅可在对应录像上运行，不能发布。'
      : current.published ? '此版本已发布给首页。'
      : current.verified ? '此版本已完整运行，可发布给首页。' : '完整运行一次即可验证并发布此版本。'));
  }
  function change() {
    dirty = true;
    for (const button of report.querySelectorAll<HTMLButtonElement>('.plan-result .button')) button.disabled = true;
    update();
    previewOrder();
  }
  function previewOrder() {
    const pending = new Set(draft);
    const layers: string[] = [];
    const missing = draft.find(stage => definition(stage.testId).inputs.some(port =>
      port.type !== 'video' && port.required && !stage.sources[port.key]));
    while (pending.size) {
      const ready = [...pending].filter(stage => Object.values(stage.sources).every(source =>
        !('stageId' in source) || ![...pending].some(item => item.id === source.stageId)));
      if (!ready.length) break;
      layers.push(ready.map(stage => String(draft.indexOf(stage) + 1)).join(' + '));
      ready.forEach(stage => pending.delete(stage));
    }
    setText(outline, message(!draft.length ? '添加研究阶段，再选择输入来源与输出货架。'
      : missing ? '阶段 {index} 缺少必需输入。' : pending.size ? '存在循环依赖，请调整输入。'
      : '依赖顺序 {order}。同组可并行，最多同时运行两个阶段。', {
      index: missing ? draft.indexOf(missing) + 1 : 0, order: layers.join(' → '),
    }));
  }
  function materialButton(item: TestbenchMaterialSummary) {
    const button = action('', () => preview(item.id, item.testId));
    button.className = 'plan-link';
    button.title = modelLabel(item) + ' · ' + item.id;
    setText(button, message('{name} v{version}', { name: materialName(item.type), version: item.version }));
    return button;
  }
  function inputControl(stage: Draft, port: TestbenchInput) {
    const current = stage.sources[port.key];
    const select = node('select', '', [
      option(message(port.required ? '请选择来源' : '不使用此输入'), ''),
      ...draft.flatMap((item, index) => {
        const test = definition(item.testId);
        return item !== stage && test.outputType === port.type
          ? [option((index + 1) + ' · ' + message(test.label)(), 'stage:' + item.id)] : [];
      }),
      option(message('固定已有物料版本'), 'fixed'),
    ]);
    select.value = !current ? '' : 'stageId' in current ? 'stage:' + current.stageId : 'fixed';
    select.disabled = !!analysisTier(planId);
    const fixed = node('div', 'testbench-fields');
    const row = node('div', 'testbench-fields', [
      field(port.purpose + (port.required ? '（必需）' : '（可选）'), select), fixed,
    ]);
    function renderFixed() {
      fixed.replaceChildren();
      fixed.hidden = select.value !== 'fixed';
      if (fixed.hidden) return;
      const source = stage.sources[port.key];
      const saved = source && 'shelfId' in source ? source : undefined;
      const shelf = node('select', '', shelfOptions(saved?.shelfId || state.tests.find(test => test.outputType === port.type)?.config.outputShelf || ''));
      const material = node('select');
      const inspect = node('div');
      fixed.append(field('物料货架', shelf), field('固定版本', material), inspect);
      async function load() {
        const shelfId = shelf.value;
        const videoId = video.value;
        const items: TestbenchMaterialSummary[] = [];
        material.replaceChildren(option(message(videoId ? '正在读取物料…' : '请先选择原始录像'), ''));
        inspect.replaceChildren();
        material.disabled = true;
        if (!videoId) return;
        try {
          let snapshot: number | undefined;
          for (let page = 1; ; page++) {
            const result = await materialPage(shelfId, page, videoId, port.type, snapshot);
            if (!material.isConnected || shelfId !== shelf.value || videoId !== video.value) return;
            items.push(...result.items);
            snapshot = result.snapshot;
            if (!result.hasNext) break;
          }
          const choice = stage.sources[port.key];
          material.replaceChildren(option(message(items.length ? '请选择版本' : '这段录像没有匹配的物料'), ''),
            ...items.map(item => option('v' + item.version + ' · ' + modelLabel(item) + ' · ' + date(item.createdAt), item.id,
              !!choice && 'materialId' in choice && choice.materialId === item.id)));
          material.disabled = !items.length;
          const show = () => {
            const selected = items.find(item => item.id === material.value);
            inspect.replaceChildren(...selected ? [materialButton(selected)] : []);
          };
          show();
          material.onchange = () => {
            stage.sources[port.key] = { shelfId, materialId: material.value };
            change();
            show();
          };
        } catch (reason) {
          if (material.isConnected) error(reason);
        }
      }
      shelf.onchange = () => {
        stage.sources[port.key] = { shelfId: shelf.value, materialId: '' };
        change();
        void load();
      };
      void load();
    }
    select.onchange = () => {
      if (select.value === 'fixed') stage.sources[port.key] = { shelfId: '', materialId: '' };
      else if (select.value) stage.sources[port.key] = { stageId: select.value.slice(6) };
      else delete stage.sources[port.key];
      renderFixed();
      change();
    };
    renderFixed();
    return row;
  }
  function renderStages(openId?: string) {
    const tier = analysisTier(planId);
    const expanded = new Set(Array.from(stages.querySelectorAll('details[open]'), item => item.id));
    editors.clear();
    stages.replaceChildren(...draft.map((stage, index) => {
      const test = definition(stage.testId);
      const id = 'plan-' + stage.id;
      const shelf = node('select', '', shelfOptions(stage.outputShelf));
      shelf.disabled = !!tier;
      shelf.onchange = () => { stage.outputShelf = shelf.value; change(); };
      const editor = modelEditor(stage.model, models);
      editors.set(stage.id, editor);
      const level = node('select', '', [option(message('使用模型默认档位'), ''),
        ...THINKING_LEVELS.map(value => option(value, value, value === stage.model?.thinkingLevel))]);
      const manual = field('Thinking Level', level);
      manual.hidden = stage.model?.id !== TESTBENCH_MANUAL_MODEL;
      function readModel() {
        if (!editor.picker.value) {
          stage.model = undefined;
          level.value = '';
          manual.hidden = true;
          change();
          return;
        }
        const model = editor.read();
        manual.hidden = model.id !== TESTBENCH_MANUAL_MODEL;
        if (model.id !== stage.model?.id || model.modelId !== stage.model.modelId) level.value = '';
        stage.model = !manual.hidden && isThinkingLevel(level.value) ? { ...model, thinkingLevel: level.value } : model;
        change();
      }
      level.onchange = readModel;
      for (const event of ['change', 'input']) editor.view.addEventListener(event, readModel);
      const fields = test.fields.filter(item => item.kind === 'text').map(item => {
        const text = node('textarea', '', '', { rows: 3, maxLength: 20000, value: stage.values[item.key] ?? '', spellcheck: false });
        text.oninput = () => { stage.values[item.key] = text.value; change(); };
        return node('label', 'prompt-field', [node('span', '', message(item.label)), text]);
      });
      function move(offset: number) {
        draft.splice(index, 1);
        draft.splice(index + offset, 0, stage);
        change();
        renderStages(stage.id);
      }
      const up = action('上移', () => move(-1));
      const down = action('下移', () => move(1));
      up.disabled = index === 0;
      down.disabled = index === draft.length - 1;
      const remove = action('删除阶段', () => {
        draft.splice(index, 1);
        for (const item of draft) {
          for (const [key, source] of Object.entries(item.sources)) {
            if ('stageId' in source && source.stageId === stage.id) delete item.sources[key];
          }
        }
        change();
        renderStages();
      });
      return node('details', 'bench-settings plan-step', [
        node('summary', '', [node('span', 'plan-number', String(index + 1)), node('span', '', message(test.label)),
          node('small', 'bench-video-meta', materialName(test.outputType))]),
        node('div', 'testbench-fields plan-fields', [
          ...(tier ? [] : [node('div', 'settings-actions', [up, down, remove])]),
          node('div', 'testbench-pair', [...test.inputs.filter(port => port.type !== 'video').map(port => inputControl(stage, port)),
            field('输出货架', shelf)]),
          editor.view, manual, ...fields,
        ]),
      ], { id, open: stage.id === openId || expanded.has(id) });
    }));
    update();
    previewOrder();
  }
  function versionOptions() {
    versions.replaceChildren(option(message('新方案'), ''), ...catalog.map(item => {
      const tier = analysisTier(item.planId);
      const title = tier ? message('内置 · {name}', { name: message(tier.name) }) : () => item.name;
      const state = message(item.published ? '已发布' : item.verified ? '已验证' : '待验证');
      return option(() => title() + ' · v' + item.version + ' · ' + state(), versionKey(item));
    }));
    versions.value = selected ? versionKey(selected) : '';
    update();
  }
  async function refreshCatalog() {
    catalog = await get<PlanVersionInfo[]>('/plans');
    versionOptions();
  }
  async function selectVersion(item?: PlanSnapshot, template?: AnalysisTier) {
    clearTimeout(poll);
    request++;
    selected = item;
    dirty = false;
    planId = item?.planId ?? template?.planId ?? crypto.randomUUID();
    const tier = analysisTier(planId);
    tierButtons.forEach((button, index) => {
      const active = ANALYSIS_TIERS[index].planId === planId;
      button.setAttribute('aria-pressed', String(active));
      button.classList.toggle('button-primary', active);
      button.classList.toggle('button-quiet', !active);
    });
    name.readOnly = !!tier;
    name.value = tier ? message(tier.name)() : item?.name ?? '';
    addStage.hidden = !!tier;
    tierHint.hidden = !tier;
    draft = !item && tier ? tierStages(tier, models[0], definition, shelves) : (item?.stages ?? []).map(stage => ({
      id: stage.id, testId: stage.testId, model: stage.model, values: { ...stage.values }, outputShelf: stage.outputShelf,
      sources: Object.fromEntries(Object.entries(stage.sources).map(([key, source]) => [key,
        'stageId' in source ? source : { shelfId: source.material.shelfId, materialId: source.material.id }])),
    }));
    video.value = active()?.videoId ?? video.value;
    stages.replaceChildren();
    versionOptions();
    renderStages();
    report.replaceChildren();
    compare();
    runs.replaceChildren();
    await loadRuns();
  }
  async function loadRuns(preferred?: string) {
    clearTimeout(poll);
    const key = ++request;
    const history = selected ? await get<PlanRunSummary[]>('/plans/' + versionKey(selected) + '/runs') : [];
    if (key !== request) return;
    runs.replaceChildren(...(history.length ? history.map(run => option(date(run.startedAt) + ' · ' + videoLabel(run.video)
      + ' · ' + message(statuses[run.status])(), run.id, preferred === run.id)) : [option(message('暂无运行记录。'), '')]));
    runs.disabled = !history.length;
    if (runs.value) await loadReport();
  }
  function elapsed(run: PlanRunDetail) {
    const intervals = run.stages.flatMap(state => state.attempts).filter(item => !item.recoveredAt).sort((a, b) => a.startedAt - b.startedAt);
    let end = run.startedAt;
    let elapsed = 0;
    for (const attempt of intervals) {
      const finish = attempt.finishedAt ?? Date.now();
      elapsed += Math.max(0, finish - Math.max(end, attempt.startedAt));
      end = Math.max(end, finish);
    }
    return elapsed;
  }
  function recoveryNote(run: PlanRunDetail) {
    return run.stages.some(stage => stage.attempts.some(attempt => attempt.recoveredAt))
      ? [node('small', 'bench-video-meta', message('中断尝试耗时未知，未计入总耗时。'))] : [];
  }
  function compare(run?: PlanRunDetail) {
    comparison.hidden = !reference && run?.status !== 'complete';
    comparison.replaceChildren();
    if (!reference) {
      if (run?.status === 'complete' && run.sourceSha256) comparison.append(action('选为对比基准', () => {
        reference = run;
        compare(run);
      }));
      return;
    }
    const baseline = reference;
    const clear = action('清除对比', () => {
      reference = undefined;
      compare(run);
    });
    const column = (item: PlanRunDetail) => node('div', 'plan-compare', [
      node('strong', '', item.snapshot.name + ' · v' + item.version),
      node('small', 'bench-video-meta', date(item.startedAt)),
      node('strong', '', duration(elapsed(item))),
      ...recoveryNote(item),
      ...item.stages.flatMap(stage => {
        const output = stage.attempts.at(-1)?.output;
        return output ? [materialButton(output)] : [];
      }),
    ]);
    const match = run && run.id !== baseline.id && run.status === 'complete' && run.video.id === baseline.video.id
      && run.sourceSha256 === baseline.sourceSha256;
    comparison.append(node('div', 'testbench-row', [node('strong', '', message('同录像对比')), clear]),
      node('small', 'bench-video-meta', videoLabel(baseline.video)),
      node('div', 'testbench-pair', [column(baseline), match ? column(run) : node('p', 'settings-hint',
        message(run && run.video.id === baseline.video.id && run.sourceSha256 !== baseline.sourceSha256
          ? '录像摘要不同或未知，无法对比。' : '切换到同一录像的另一条已完成记录。基准保留选择时的物料版本。'))]));
  }
  async function loadReport() {
    const key = ++request;
    clearTimeout(poll);
    const id = runs.value;
    const run = await get<PlanRunDetail>('/plan-runs/' + id);
    if (request !== key) return;
    const label = (id: string) => {
      const index = run.snapshot.stages.findIndex(stage => stage.id === id);
      return (index + 1) + ' · ' + message(run.snapshot.stages[index].label)();
    };
    const open = new Set(Array.from(report.querySelectorAll('details[open]'), item => item.id));
    function attemptView(attempt: PlanAttempt) {
      const inputs = Object.values(attempt.inputs);
      return node('div', 'plan-attempt', [
        node('small', 'bench-video-meta', attempt.recoveredAt
          ? message('开始于 {start}，服务恢复于 {recovered}，耗时未知。', {
            start: date(attempt.startedAt), recovered: date(attempt.recoveredAt),
          }) : message('开始 +{offset} · 耗时 {duration}', {
          offset: duration(attempt.startedAt - run.startedAt), duration: duration((attempt.finishedAt ?? Date.now()) - attempt.startedAt),
        })),
        node('div', 'plan-refs', [node('span', '', message('输入')), node('span', '', message('原始录像')), ...inputs.map(materialButton)]),
        ...attempt.output ? [node('div', 'plan-refs', [node('span', '', message('产出')), materialButton(attempt.output)]),
          node('small', 'bench-video-meta', modelLabel(attempt.output))] : [],
        ...attempt.error ? [node('p', 'settings-status error', message(attempt.error))] : [],
      ]);
    }
    const byId = new Map(run.lineage.map(entry => [entry.material.id, entry]));
    function reference(id: string) {
      const item = byId.get(id);
      return item ? materialButton(item.material) : node('span', '', message('来源未知'));
    }
    const lineage = node('details', 'plan-outline', [
      node('summary', '', message('上游物料来源')),
      ...run.lineage.map(({ material, inputs, plan, sourceSha256 }) => node('div', 'plan-attempt', [
        node('div', 'plan-refs', [materialButton(material), node('small', '', modelLabel(material) + ' · ' + material.id)]),
        node('small', 'bench-video-meta', plan ? plan.name + ' · v' + plan.version + ' · ' + plan.runId
          : message('独立测试或历史记录')),
        node('small', 'bench-video-meta', sourceSha256 ? 'SHA-256 · ' + sourceSha256 : message('录像摘要未知')),
        ...inputs ? Object.entries(inputs).map(([key, id]) => node('div', 'plan-refs', [
          node('span', '', key + ' ←'), reference(id), node('small', '', id),
        ])) : [node('small', 'bench-video-meta', message('历史输入来源未知'))],
      ])),
    ], { id: 'plan-lineage', open: open.has('plan-lineage') });
    compare(run);
    report.replaceChildren(node('div', 'testbench-row', [
      status(run.status), node('strong', '', message('运行耗时 {time}', { time: duration(elapsed(run)) })),
    ]), node('small', 'bench-video-meta', run.snapshot.name + ' · v' + run.version + ' · ' + videoLabel(run.video)),
    ...recoveryNote(run),
    node('small', 'bench-video-meta', run.sourceSha256 ? 'SHA-256 · ' + run.sourceSha256 : message('录像摘要未知')),
    node('small', 'bench-video-meta', message('物料中的模型描述未经独立确认。请对照录像区分直接观察与推论。')),
    ...run.lineage.length ? [lineage] : [],
    ...run.stages.map(state => {
      const attempt = state.attempts.at(-1);
      const stage = run.snapshot.stages.find(stage => stage.id === state.stageId)!;
      const current = run.nextInputs[state.stageId];
      const failed = state.status === 'failed' && !!attempt?.error;
      const changed = current && attempt && Object.entries(current).some(([key, item]) => item.id !== attempt.inputs[key]?.id);
      const retry = (title: string, mode: 'original' | 'current') => {
        const inputs = mode === 'original' ? attempt?.inputs : current;
        const button = action(title, () => {
          if (dirty || !inputs) return;
          const inputIds = Object.fromEntries(Object.entries(inputs).map(([key, item]) => [key, item.id]));
          if (changed && mode === 'current') {
            const versions = Object.entries(inputs).map(([key, item]) =>
              key + ' · v' + item.version + ' · ' + item.id).join('\n');
            if (!confirm(message('确认采用以下输入重新生成？')() + '\n' + versions)) return;
          }
          void locked(async () => {
            await write('/plan-runs/' + id + '/retry', { stageId: state.stageId, attempt: state.attempts.length, mode, inputIds });
            await loadRuns(id);
          });
        });
        button.disabled = dirty || !run.sourceSha256 || !current;
        return button;
      };
      const historyId = 'attempts-' + state.stageId;
      return node('section', 'plan-result', [
        node('div', 'testbench-row', [node('strong', '', label(state.stageId)), status(state.status)]),
        node('small', 'bench-video-meta', stage.model.modelId + ' · ' + stage.model.thinkingLevel + ' → '
          + (shelves.find(shelf => shelf.id === stage.outputShelf)?.name ?? stage.outputShelf)),
        ...attempt ? [attemptView(attempt)] : [],
        ...state.reason && state.reason !== attempt?.error ? [node('p', 'settings-hint', message(state.reason))] : [],
        ...state.attempts.length > 1 ? [node('details', '', [
          node('summary', '', message('此前尝试')), ...state.attempts.slice(0, -1).map(attemptView),
        ], { id: historyId, open: open.has(historyId) })] : [],
        ...changed ? [node('div', 'plan-refs', [node('span', '', message('重新生成将使用')), ...Object.values(current).map(materialButton)])] : [],
        ...run.status === 'running' ? [] : [node('div', 'settings-actions', [
          ...failed ? [retry(changed ? '沿用原输入重跑' : '重跑失败阶段', 'original')] : [],
          ...!failed || changed ? [retry(failed ? '改用新输入生成' : '重新生成', 'current')] : [],
        ])],
      ]);
    }),
    ...run.updates.map(change => node('div', 'plan-outline', [
      node('div', 'plan-refs', [materialButton(change.input), node('span', '', message('已有新版')), materialButton(change.latest)]),
      ...change.through.length ? [node('div', 'plan-refs', [
        node('span', '', message('需先重新生成上游物料')), ...change.through.map(reference),
      ])] : [],
      node('span', '', message('仍沿用原版。如采用新版，需重新生成 {stages}。', { stages: change.affected.map(label).join('、') })),
    ])));
    if (run.status === 'running' && !root.hidden) {
      poll = setTimeout(() => void loadReport().catch(error), 1000);
    } else if (run.status !== 'running') {
      const entry = runs.selectedOptions[0];
      if (entry) setText(entry, date(run.startedAt) + ' · ' + videoLabel(run.video) + ' · ' + message(statuses[run.status])());
      if (run.status === 'complete' && !active()?.verified) await refreshCatalog();
    }
  }
  versions.onchange = () => {
    const key = versions.value;
    if (!discard()) return versionOptions();
    void locked(async () => {
      try {
        await selectVersion(key ? await get<PlanSnapshot>('/plans/' + key) : undefined);
      } finally {
        versionOptions();
      }
    });
  };
  video.onchange = () => {
    let reset = false;
    for (const item of draft) {
      for (const source of Object.values(item.sources)) {
        if ('materialId' in source) {
          source.materialId = '';
          reset = true;
        }
      }
    }
    if (reset) {
      change();
      renderStages();
    } else update();
  };
  name.oninput = change;
  runs.onchange = () => void locked(loadReport);
  window.addEventListener('beforeunload', event => {
    if (dirty) {
      event.preventDefault();
      event.returnValue = '';
    }
  });
  return (visible: boolean) => {
    root.hidden = !visible;
    if (!visible) return clearTimeout(poll);
    void locked(async () => {
      if (!loaded) {
        await refreshCatalog();
        await selectVersion(catalog.length ? await get<PlanSnapshot>('/plans/' + versionKey(catalog[0])) : undefined);
        loaded = true;
      } else {
        renderStages();
        await loadRuns(runs.value);
      }
    });
  };
}
