import { BEHAVIOR_TEST, FEEDBACK_TEST, TESTBENCH_MATERIALS, TESTBENCH_PATH, VIDEO_LIBRARY_PATH } from '../contracts.js';
import type { EventEntry, EventMaterial, RecognitionEntry, RecognitionMaterial, RecognitionObservation, TestbenchMaterial, TestbenchMaterialPage, TestbenchMaterialSummary, TestbenchInput, TestbenchShelf, TestbenchState,
  TestbenchVideo, TestbenchWorkspace } from '../contracts.js';
import { element, eventSamplingNote, materialAdjustments, node, option, roleQuote, sampledPhases } from './dom.js';
import { read, shelfPath } from './testbench-api.js';
import { message, setText } from './i18n.js';

type Summary = TestbenchMaterialSummary;
type Picker = { videoId: string; port: TestbenchInput; field: HTMLSelectElement; row: HTMLElement };

export const materialName = (type: Summary['type']) => message(
  type === 'unknown' ? '未知类型' : TESTBENCH_MATERIALS[type].name);
export const shelfName = (shelf: TestbenchShelf) => shelf.fixed || Object.values(TESTBENCH_MATERIALS).some(type => type.name === shelf.name)
  ? message(shelf.name) : shelf.name;
export const date = (time: number) => new Date(time).toLocaleString(document.documentElement.lang);
export const videoLabel = (video: TestbenchVideo) => (video.alias || video.fileName) + ' · ' + video.id.slice(0, 8);

export function modelLabel({ model, effectiveThinkingLevel, parentId }: Summary) {
  if (parentId) return message('人工修订 · 原模型 {model}', { model: model.modelId })();
  const name = model.alias && model.alias !== model.modelId ? model.alias + ' · ' + model.modelId : model.modelId;
  const level = model.thinkingLevel ?? message('未记录')();
  return name + ' · ' + level + (effectiveThinkingLevel && level !== effectiveThinkingLevel ? ' → ' + effectiveThinkingLevel : '');
}

const versionLabel = (item: Summary) => 'v' + item.version + ' · ' + modelLabel(item) + ' · ' + date(item.createdAt);
const purpose = (port: TestbenchInput) => message(port.required ? '{name}（必需）' : '{name}（可选）', { name: message(port.purpose) });

export function materialPage(shelf: string, page: number, videoId: string, type: string, snapshot?: number) {
  const query = new URLSearchParams({ page: String(page) });
  if (videoId) query.set('videoId', videoId);
  if (type) query.set('type', type);
  if (snapshot !== undefined) query.set('snapshot', String(snapshot));
  return read<TestbenchMaterialPage>(shelfPath(shelf) + '/materials?' + query);
}

export function materialInputs(preview: (id: string, testId: string) => void) {
  const config = element('testbench-input-shelves');
  const section = element('testbench-material-inputs');
  const guide = node('p', 'settings-hint', message('先预览关键事件，选用其中引用的分段、图鉴和界面版本。事件未引用界面时可选同片任一界面版本。'));
  section.append(guide);
  const shelves = new Map<TestbenchInput, HTMLSelectElement>();
  const pickers = new Map<string, Picker>();
  let selected: TestbenchVideo[] = [];

  function configure(state: TestbenchState, test: TestbenchState['tests'][number]) {
    guide.hidden = test.outputType !== 'gameplay';
    config.replaceChildren();
    shelves.clear();
    section.querySelector('.bench-research-inputs')?.remove();
    if (test.id === BEHAVIOR_TEST || test.id === FEEDBACK_TEST) {
      section.prepend(node('p', 'settings-hint bench-research-inputs',
        message('请预览关键事件，按其上游版本选择分段、图鉴和界面。事件未引用界面时，请留空。')));
    }
    selectVideos([]);
    for (const port of test.inputs) {
      if (port.type === 'video') continue;
      const shelf = node('select', '', [], { required: port.required });
      const saved = test.config.inputShelves;
      const initial = saved ? saved[port.key] : state.tests.find(test => test.outputType === port.type)?.config.outputShelf;
      shelf.append(option(message(port.required ? '请选择输入货架。' : '不使用此输入'), ''),
        ...state.shelves.filter(item => !item.fixed).map(item => option(shelfName(item), item.id, initial === item.id)));
      shelf.addEventListener('change', () => selectVideos(selected));
      shelves.set(port, shelf);
      config.append(node('label', '', [node('span', '', message('{purpose} · {type}', {
        purpose: purpose(port), type: materialName(port.type),
      })), shelf]));
    }
    config.hidden = shelves.size === 0;
  }

  async function populate({ field, row, videoId, port }: Picker, shelf: string, previewButton: HTMLButtonElement) {
    const items: Summary[] = [];
    try {
      let snapshot: number | undefined;
      for (let page = 1; ; page++) {
        const result = await materialPage(shelf, page, videoId, port.type, snapshot);
        if (!row.isConnected) return;
        snapshot = result.snapshot;
        items.push(...result.items);
        if (!result.hasNext) break;
      }
      field.replaceChildren(option(message(!items.length ? '这段录像没有匹配的物料' : port.required ? '请选择版本' : '不使用参考物料'), ''),
        ...items.map(item => option(versionLabel(item), item.id)));
      field.disabled = !items.length;
      field.addEventListener('change', () => { previewButton.hidden = !field.value; });
      previewButton.addEventListener('click', () => {
        const item = items.find(item => item.id === field.value);
        if (item) preview(item.id, item.testId);
      });
    } catch {
      field.replaceChildren(option(message('无法读取物料，请重新勾选录像。'), ''));
    }
  }

  function selectVideos(videos: TestbenchVideo[]) {
    selected = videos;
    const keep = new Set<string>();
    for (const [port, shelf] of shelves) {
      if (!shelf.value) continue;
      for (const video of videos) {
        const key = JSON.stringify([port.key, shelf.value, video.id]);
        keep.add(key);
        if (pickers.has(key)) continue;
        const field = node('select', '', [option(message('正在读取物料…'), '')], { disabled: true });
        const previewButton = node('button', 'button button-quiet', message('预览'), { type: 'button', hidden: true });
        const row = node('div', 'bench-input-version', [
          node('label', '', [node('span', '', purpose(port)), node('small', 'settings-hint',
            videoLabel(video) + ' · ' + shelf.selectedOptions[0].text), field]), previewButton,
        ]);
        const picker = { field, row, videoId: video.id, port };
        pickers.set(key, picker);
        section.append(row);
        void populate(picker, shelf.value, previewButton);
      }
    }
    for (const [key, picker] of pickers) {
      if (!keep.has(key)) {
        picker.row.remove();
        pickers.delete(key);
      }
    }
    section.hidden = !pickers.size;
  }

  return {
    configure, selectVideos,
    addShelf(shelf: TestbenchShelf) {
      for (const picker of shelves.values()) picker.append(option(shelfName(shelf), shelf.id));
    },
    draft() {
      if (!shelves.size) return {};
      return { inputShelves: Object.fromEntries([...shelves].filter(([, picker]) => picker.value)
        .map(([port, picker]) => [port.key, picker.value])) };
    },
    issue() {
      for (const { field, port } of pickers.values()) {
        if (port.required && !field.value) return { field, detail: '请为每段录像选择必需的物料版本。' };
      }
    },
    materialIds() {
      const ids: Record<string, Record<string, string>> = {};
      for (const { videoId, field, port } of pickers.values()) {
        if (field.value) (ids[videoId] ??= {})[port.key] = field.value;
      }
      return ids;
    },
  };
}

function readStatus(reads: TestbenchWorkspace['reads'], path: string) {
  const calls = reads.filter(entry => entry.path === path);
  if (!calls.length) return { state: 'waiting', label: message('未读取') };
  const success = calls.filter(entry => entry.success);
  if (!success.length) return { state: 'failed', label: message('读取失败') };
  const count = new Set(success.map(entry => entry.page ?? 1)).size;
  const pages = success[0].pages ?? 1;
  if (count < pages) return { state: 'running', label: message('已读 {count}/{pages} 页', { count, pages }) };
  return { state: 'complete', label: message('已读取') };
}

export function workspaceHistory(itemId: string, workspaces: TestbenchWorkspace[] = [], status?: string) {
  const latest = workspaces.at(-1);
  const pending = status === 'waiting' || status === 'running';
  if (!latest) return node('p', 'settings-hint', message(pending ? '正在准备工作区…' : '工作区 · 未记录'));
  const prefix = status ? 'run-workspace-' : 'material-workspace-';
  const states = latest.files.map(file => readStatus(latest.reads, file.path));
  const summary = latest.files.length
    ? message('工作区 · 完整读取 {read}/{total} 份物料', {
      read: states.filter(file => file.state === 'complete').length, total: latest.files.length,
    })
    : message('工作区 · 未选上游物料');
  const heading = node('summary', '', [node('span', '', summary)]);
  for (const { state, label } of new Map(states.map(file => [file.state, file])).values()) {
    if (state !== 'complete') heading.append(node('span', 'bench-state bench-state-' + state,
      state === 'running' ? message('部分读取') : label));
  }
  const panel = node('details', 'bench-material-details bench-workspace', [heading],
    { id: prefix + itemId });
  for (const { sessionId, index, files, reads, repair } of workspaces.toReversed()) {
    const attempt = node('section', 'bench-workspace-attempt', [
      node('strong', '', message(sessionId === itemId ? '首次运行' : '重跑')),
      node('small', 'settings-hint', sessionId),
    ]);
    if (repair) attempt.append(node('details', 'plan-repair', [
      node('summary', '', message('首次校验未通过 · 查看原因')), node('small', '', repair.reason),
    ]));
    const paths = [{ path: 'INDEX.md', name: message('物料目录') },
      ...files.map(file => ({ path: file.path, name: message('{name} · v{version}', {
        name: message(file.purpose), version: file.version,
      }) }))];
    const list = node('ul', 'testbench-score-status');
    for (const { name, path } of paths) {
      const { state, label } = readStatus(reads, path);
      list.append(node('li', '', [
        node('span', 'bench-state bench-state-' + state, label),
        node('span', '', name), node('code', 'settings-hint', path),
      ]));
    }
    attempt.append(list, node('details', '', [
      node('summary', '', message('查看 INDEX.md')), node('div', 'testbench-result-text', index),
    ], { id: prefix + 'index-' + sessionId }));
    if (reads.length) attempt.append(node('details', '', [
      node('summary', '', message('文件读取记录（{count}）', { count: reads.length })),
      node('ol', 'testbench-score-status', reads.map(entry => node('li', '', [
        node('small', '', date(entry.at)), node('code', '', entry.path),
        ...(entry.pages && entry.pages > 1 && entry.page
          ? [node('span', '', message('第 {page}/{pages} 页', { page: entry.page, pages: entry.pages }))] : []),
        node('span', entry.success ? '' : 'error', message(entry.success ? '已读取' : '读取失败')),
        node('small', 'settings-hint', message('调用 ID · {id}', { id: entry.callId })),
      ]))),
    ], { id: prefix + 'reads-' + sessionId }));
    panel.append(attempt);
  }
  return panel;
}

function playbackPath(result: TestbenchMaterial) {
  const digest = result.playbackSha256;
  return VIDEO_LIBRARY_PATH + '/' + result.video.id + '/video' + (digest ? '?sha256=' + digest : '');
}

export function provenance(result: TestbenchMaterial, state: TestbenchState, open: (item: Summary) => void) {
  const { video, model, config, versions, dependencies, prompts } = result;
  const test = state.tests.find(test => test.id === result.testId);
  const shelf = (id: string) => state.shelves.find(shelf => shelf.id === id)?.name ?? id;
  const run = node('a', '', result.runId, {
    href: '/testbench?run=' + encodeURIComponent(result.runId) + '#recent-runs', target: '_blank', rel: 'noopener',
  });
  const header = node('div', 'bench-material-info', [
    node('strong', '', videoLabel(video)),
    node('p', 'settings-hint', modelLabel(result) + ' · ' + date(result.createdAt)),
  ]);
  const history = node('select', '', versions.map(item => option(
    'v' + item.version + (item.parentId ? ' · ' + message('人工修订')() : '') + ' · ' + date(item.createdAt) + ' · ' + item.id.slice(0, 8), item.id, item.id === result.id)));
  history.addEventListener('change', () => {
    const item = versions.find(item => item.id === history.value);
    if (item) open(item);
  });
  header.append(node('label', 'bench-version-history', [node('span', '', message('历史版本')), history]));
  header.append(...materialAdjustments(result.gameplay?.adjustments));
  if (result.legacy) header.append(node('p', 'settings-hint', message('旧记录按生成顺序补编版本号，未记录完整发送提示词和上游依赖。')));
  const original = result.videoAvailable
    ? node('a', '', video.fileName, { href: playbackPath(result), target: '_blank', rel: 'noopener' })
    : node('span', '', message('{file}（原片不可用）', { file: video.fileName }));
  const metadata = node('dl', 'testbench-prompt-metrics', [
    node('dt', '', message('原始录像')), node('dd', '', [original, node('span', '', ' · ' + video.id)]),
    node('dt', '', message('录像货架')), node('dd', '', shelf(config.inputShelf)),
    node('dt', '', message('来源测试项')), node('dd', '', test ? message(test.label) : result.testId),
    node('dt', '', message('来源运行')), node('dd', '', [run]),
    node('dt', '', message('输出货架')), node('dd', '', shelf(result.shelfId)),
    node('dt', '', message('物料 ID')), node('dd', '', result.id),
    node('dt', '', message(result.parentId ? '原生成模型' : '生成模型')), node('dd', '', model.modelId),
    node('dt', '', message('Thinking Level（请求）')), node('dd', '', model.thinkingLevel ?? message('未记录')),
    node('dt', '', message('Thinking Level（实际）')), node('dd', '', result.effectiveThinkingLevel ?? message('未记录')),
  ]);
  if (result.gameplay?.sourceSha256) {
    metadata.append(node('dt', '', message('录像内容 SHA-256')), node('dd', '', result.gameplay.sourceSha256));
  }
  const source = node('details', 'bench-material-details', [node('summary', '', message(result.parentId ? '修订来源与原配置' : '来源与提示词')), metadata]);
  for (const [key, value] of Object.entries(config.values)) {
    const label = test?.fields.find(field => field.key === key)?.label ?? key;
    source.append(node('h3', '', message(key === 'systemPrompt' ? '系统提示词' : label)),
      node('div', 'testbench-result-text', value || message('（空）')));
  }
  if (prompts) source.append(node('details', '', [
    node('summary', '', message('实际发送的提示词')),
    node('h3', '', message('系统提示词')), node('div', 'testbench-result-text', prompts.systemPrompt || message('（空）')),
    node('h3', '', message('起始提示词')), node('div', 'testbench-result-text', prompts.initialPrompt),
  ]));
  const upstream = node('div', 'bench-material-deps', [node('strong', '', message('上游物料'))]);
  if (!dependencies?.length) upstream.append(node('span', 'settings-hint', message(dependencies ? '未使用' : '未记录')));
  for (const dependency of dependencies ?? []) {
    const link = node('button', 'button button-quiet', message('{name} · {version}', {
      name: message(dependency.purpose), version: versionLabel(dependency.material),
    }), { type: 'button' });
    link.addEventListener('click', () => open(dependency.material));
    upstream.append(link);
  }
  return [header, upstream, ...(result.parentId ? [] : [workspaceHistory(result.id, result.workspaces)]), source];
}

export function evidenceTime(timeUs: number) {
  return Math.floor(timeUs / 60_000_000) + ':' + (timeUs % 60_000_000 / 1_000_000).toFixed(6).padStart(9, '0').replace(/0{1,3}$/, '');
}

export function evidencePreview(result: TestbenchMaterial, title: string, { frame, timeUs }: { frame: number; timeUs: number }) {
  const time = evidenceTime(timeUs);
  const src = TESTBENCH_PATH + '/materials/' + result.id + '/images/' + result.video.id + '/' + frame + '.jpg';
  const image = node('img', '', [], { loading: 'lazy', alt: title + ' · ' + time });
  const preview = node('a', 'bench-evidence-preview', [image], { href: src, target: '_blank', rel: 'noopener' });
  image.addEventListener('error', () => preview.replaceWith(node('span', 'settings-hint', message('归档截图不可用'))));
  image.src = src;
  const clock = result.videoAvailable ? node('a', '', time, {
    href: playbackPath(result) + '#t=' + (timeUs / 1_000_000).toFixed(6), target: '_blank', rel: 'noopener',
  }) : node('span', '', time);
  const heading = node('div', 'bench-evidence-time', [clock, node('span', '', message('帧 {frame}', { frame }))]);
  return { preview, heading };
}

function evidenceRow(result: TestbenchMaterial, entry: RecognitionEntry, item: RecognitionObservation) {
  const { preview, heading } = evidencePreview(result, entry.name, item);
  const { frame, scene, position, state, text, teaching } = item;
  if (entry.representativeFrame === frame) heading.append(node('strong', '', message('代表图')));
  const details = node('div', '', [heading, node('p', 'settings-hint', scene + ' · ' + position), node('p', '', state)]);
  if (text !== undefined) details.append(node('blockquote', '', text ?? message('无文字')));
  if (teaching !== undefined) {
    details.append(node('p', 'settings-hint', message('教学信息 · {text}', { text: teaching === '未知' ? message('未知') : teaching })));
  }
  if (entry.role !== '未知' && entry.role.frame === frame) {
    details.append(node('p', 'bench-role-quote', roleQuote(entry.role)));
  }
  return node('li', 'bench-evidence', [preview, details]);
}

export function searchableEntries(result: TestbenchMaterial, entries: HTMLElement[]) {
  const search = node('input', '', [], { type: 'search' });
  const count = node('span', 'settings-hint');
  count.setAttribute('aria-live', 'polite');
  const list = node('div', 'bench-recognition');
  const view = node('section', '', [
    node('label', 'bench-entry-search', [node('span', '', message('搜索编号、名称或原文')), search, count]),
    node('p', 'settings-hint', message(result.events || result.behavior || result.feedback
      ? '系统核对帧号、时码和引用编号。模型标题与描述待核实，请对照原片判断。' : '文字由模型转录，请对照同帧截图核实。')),
    ...(result.unsupportedQuotes ? [node('p', 'settings-hint', message('原记录中缺少同帧文字依据的引文已标为未知。原文保留，不能交给下游。'))] : []),
    ...materialAdjustments(result.recognition?.adjustments),
    node('p', 'settings-hint', message(result.sourceMismatch
      ? '当前录像与归档证据不匹配或无法核验，已停用原片回看。点击查看归档截图。'
      : result.videoAvailable ? '点击截图放大，点击时间回看原片。仅列出取证时刻。'
        : '原片不可用。点击查看归档截图，时间为原片取证时刻。')),
    list,
  ]);
  const cards = entries.map(card => {
    list.append(card);
    return { card, text: card.textContent!.toLowerCase() };
  });
  function filter() {
    const query = search.value.trim().toLowerCase();
    let shown = 0;
    for (const { card, text } of cards) {
      card.hidden = !text.includes(query);
      if (!card.hidden) shown++;
      else card.querySelector('video')?.pause();
    }
    setText(count, message('{shown}/{total} 条', { shown, total: cards.length }));
  }
  search.addEventListener('input', filter);
  filter();
  return view;
}

export function recognitionView(result: TestbenchMaterial, material: RecognitionMaterial | EventMaterial, open: (item: Summary) => void) {
  if (material.type === 'events') return eventView(result, material, open);
  return searchableEntries(result, material.entries.map(entry => {
    const heading = node('h3', '', [node('code', '', entry.id), node('span', '', entry.name)]);
    const card = node('article', 'bench-recognition-entry', [heading, node('p', '', entry.appearance)]);
    if (entry.role === '未知') card.append(node('p', 'settings-hint', message('功能或角色关系 · 未知')));
    card.append(node('ol', '', entry.observations.map(item => evidenceRow(result, entry, item))));
    return card;
  }));
}

function modelText(label: string, text: string) {
  return node('p', 'bench-event-model', [node('strong', '', message(label)), node('span', '', text)]);
}

function eventEvidence(result: TestbenchMaterial, entry: EventEntry) {
  const phases = entry.evidenceMode === 'sampled' ? sampledPhases : { before: '发生前', during: '发生时', after: '发生后' };
  return node('ol', 'bench-event-images', Object.entries(phases).map(([phase, label]) => {
    const item = entry.observations.find(observation => observation.phase === phase);
    const caption = node('strong', '', message(label));
    if (!item) return node('li', 'settings-hint', [caption, node('p', '', message(phase === 'before'
      ? '已到片头，无更早画面。' : '已到片尾，无更晚画面。'))]);
    const { preview, heading } = evidencePreview(result, entry.id, item);
    return node('li', '', [caption, preview, heading, modelText('模型描述 · 待核实', item.state)]);
  }));
}

export function eventClip(result: TestbenchMaterial, entry: Pick<EventEntry, 'clip'>) {
  const { startUs, endUs } = entry.clip;
  const start = startUs / 1_000_000;
  const end = endUs / 1_000_000;
  const button = node('button', 'button button-quiet', message('回看 {start} – {end}', {
    start: evidenceTime(startUs), end: evidenceTime(endUs),
  }), { type: 'button' });
  const container = node('div', 'bench-event-clip', [button]);
  button.addEventListener('click', () => {
    const previous = container.closest('.bench-recognition')?.querySelector('video');
    previous?.pause();
    previous?.remove();
    const player = node('video', '', [], { controls: true, playsInline: true });
    container.append(player);
    player.scrollIntoView({ block: 'nearest' });
    let timer: number;
    function checkEnd() {
      if (player.currentTime >= end) player.pause();
      if (!player.paused) timer = requestAnimationFrame(checkEnd);
    }
    player.onpause = () => cancelAnimationFrame(timer);
    player.onplay = () => {
      if (player.currentTime < start || player.currentTime >= end) player.currentTime = start;
      timer = requestAnimationFrame(checkEnd);
    };
    player.src = playbackPath(result) + '#t=' + start.toFixed(6) + ',' + end.toFixed(6);
    player.onerror = () => {
      player.remove();
      button.disabled = true;
      setText(button, message('原片暂时无法播放'));
    };
    void player.play().catch(() => {});
  });
  return container;
}

function eventView(result: TestbenchMaterial, material: EventMaterial, open: (item: Summary) => void) {
  if (!material.entries.length) return node('p', 'settings-hint', message('本次取帧未确认关键事件。'));
  return searchableEntries(result, material.entries.map(entry => {
    const heading = node('h3', '', [node('code', '', entry.id), node('span', '', evidenceTime(entry.timeUs))]);
    const refs = node('div', 'bench-material-deps');
    for (const key of ['elements', 'interface'] as const) {
      const source = material.sources[key];
      if (!source) continue;
      const input = result.dependencies?.find(item => item.key === key && item.material.id === source.materialId);
      for (const ref of entry[key]) {
        const label = ref.id + ' · ' + ref.name + ' · v' + source.version;
        if (input) {
          const link = node('button', 'button button-quiet', label, { type: 'button' });
          link.addEventListener('click', () => open(input.material));
          refs.append(link);
        } else refs.append(node('span', '', label));
      }
    }
    const segments = entry.segments.map(segment => '#' + segment.index + ' ' + segment.title).join(' → ');
    const card = node('article', 'bench-recognition-entry bench-event', [
      heading, modelText('模型标题 · 待核实', entry.title),
      node('p', 'settings-hint', message('分段参考 · {segments}', { segments })), refs,
      node('strong', '', message('原片取帧')), eventSamplingNote(entry), eventEvidence(result, entry),
    ]);
    if (result.videoAvailable) card.append(eventClip(result, entry));
    card.append(node('p', 'settings-hint', message('实际输入、因果与胜负均未核实，需另行举证。')));
    for (const [label, values] of [['因果推测', entry.hypotheses], ['未决问题', entry.questions]] as const) {
      if (values.length) card.append(node('div', 'bench-event-note', [node('strong', '', message(label)),
        ...values.map(value => node('p', '', value))]));
    }
    return card;
  }));
}
