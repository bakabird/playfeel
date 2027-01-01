import { TESTBENCH_MATERIALS, LIBRARY_SHELF, MAX_MODEL_OPTIONS, MODEL_SETTINGS_PATH, VIDEO_LIBRARY_PATH } from '../contracts.js';
import type { ModelAlias, ModelOption, ModelSettings, TestbenchConfig, TestbenchShelf, TestbenchState, TestbenchVideo } from '../contracts.js';
import { element, node, option, showLine } from './dom.js';
import { ApiError, readJson } from './http.js';
import { initializeLanguage, message, setText } from './i18n.js';
import { errorLine, loadError, read, shelfPath, submitJob, write, writeError } from './testbench-api.js';
import { experimentPanel } from './testbench-experiment.js';
import { hasGameplayDrafts } from './testbench-gameplay.js';
import { date, materialInputs, materialName, materialPage, modelLabel, shelfName, videoLabel } from './testbench-materials.js';
import { planPanel } from './testbench-plans.js';
import { resultDialog } from './testbench-results.js';
import { recentRuns } from './testbench-runs.js';
import { modelEditor, promptScorerForm, scorerForm } from './testbench-scorers.js';

initializeLanguage();

const select = (id: string) => element<HTMLSelectElement>(id);
const button = (id: string) => element<HTMLButtonElement>(id);
const form = (id: string) => element<HTMLFormElement>(id);
const inputShelf = select('testbench-input');
const outputShelf = select('testbench-output');
const shelfPicker = select('testbench-shelf');
const materialVideo = select('testbench-material-video');
const materialType = select('testbench-material-type');
const flowPicker = select('testbench-flow');
const runForm = form('testbench-run-form');
const runFields = element<HTMLFieldSetElement>('testbench-run-fields');
const runModelList = element('testbench-generation-models');
const addRunModelButton = button('testbench-add-generation-model');
const saveButton = button('testbench-save');
const runError = element('testbench-form-error');
const benchTests = element('testbench-tests');
const testViews = { run: '#tests', config: '#tests-config', scorers: '#tests-scorers', export: '#tests-export' } as const;
type TestView = keyof typeof testViews;
const shelfError = element('testbench-shelf-error');
const videosBox = element('testbench-input-videos');
const descriptionPages = element('testbench-description-pages');
const addForm = form('testbench-add-form');
const addVideo = select('testbench-add-video');
const selection = new Set<string>();
const editors = new Map<string, HTMLTextAreaElement>();
let state: TestbenchState;
let plans: ReturnType<typeof planPanel>;
let inputs: ReturnType<typeof materialInputs>;
let resultsDialog: ReturnType<typeof resultDialog>;
let runs: ReturnType<typeof recentRuns>;
let experiment: ReturnType<typeof experimentPanel>;
let modelOptions: (ModelOption | ModelAlias)[] = [];
let scoringModels: (ModelOption | ModelAlias)[];
const runModels: { editor: ReturnType<typeof modelEditor>; remove: HTMLButtonElement }[] = [];
let scorers: ReturnType<typeof scorerForm>;
let promptScorers: ReturnType<typeof promptScorerForm>;
let savedDraft: ReturnType<typeof draft> | undefined;
let rejectedDraft: string | undefined;
let editedTest = '';
let visibleHash = '';
let videos: TestbenchVideo[] = [];
let descriptionPage = 1;
let descriptionSnapshot: number | undefined;
let videoRead = 0;
let shelfRead = 0;
let materialRead = 0;

const videoName = (video: TestbenchVideo) => video.alias || video.fileName;
function videoMeta(video: TestbenchVideo) {
  const seconds = Math.floor(video.durationMs / 1000);
  const duration = Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
  return video.size === undefined ? duration : duration + ' · ' + (video.size / 1048576).toFixed(1) + ' MiB';
}
const currentTest = () => state.tests.find(test => test.id === flowPicker.value)!;

function fillShelves() {
  for (const picker of [inputShelf, outputShelf, shelfPicker]) {
    const previous = picker.value;
    picker.replaceChildren(...state.shelves.filter(shelf => picker !== outputShelf || !shelf.fixed)
      .map(shelf => option(shelfName(shelf), shelf.id)));
    if ([...picker.options].some(item => item.value === previous)) picker.value = previous;
  }
}

function updateShelfSummary() {
  for (const [picker, id] of [[inputShelf, 'testbench-input-name'], [outputShelf, 'testbench-output-name']] as const) {
    const shelf = state.shelves.find(shelf => shelf.id === picker.value);
    setText(element(id), shelf ? shelfName(shelf) : '');
  }
}

function updateSelectionSummary() {
  const models = runModels.filter(({ editor }) => editor.valid()).length;
  showLine(element('testbench-selection-count'), models > 1
    ? message('已选 {videos} 段录像 · {models} 个模型 · {total} 个组合', { videos: selection.size, models, total: selection.size * models })
    : message('已选 {count} 段录像', { count: selection.size }));
  const all = videos.length > 0 && selection.size === videos.length;
  showLine(button('testbench-select-all'), all ? '清空' : '全选');
  button('testbench-select-all').disabled = !videos.length;
  button('testbench-start').disabled = !selection.size;
}

function updateSelection() {
  updateSelectionSummary();
  inputs.selectVideos(videos.filter(video => selection.has(video.id)));
}

function renderVideos() {
  videosBox.replaceChildren(...videos.map(video => {
    const control = node('input', '', '', { type: 'checkbox', checked: selection.has(video.id) });
    control.addEventListener('change', () => {
      if (control.checked) selection.add(video.id);
      else selection.delete(video.id);
      updateSelection();
    });
    const name = node('span', 'bench-video-name', videoLabel(video), { title: video.fileName });
    return node('label', 'bench-video', [control, name, node('small', 'bench-video-meta', videoMeta(video), { ariaHidden: 'true' })]);
  }));
  if (!videos.length) videosBox.append(node('p', 'settings-status', message('这个货架没有视频。')));
  updateSelection();
}

async function loadVideos() {
  const request = ++videoRead;
  selection.clear();
  videos = [];
  experiment.setVideos(undefined, true);
  videosBox.replaceChildren(node('p', 'settings-status', message('正在读取视频…')));
  updateSelection();
  try {
    const result = await read<TestbenchVideo[]>(shelfPath(inputShelf.value) + '/videos');
    if (request !== videoRead) return;
    videos = result;
    renderVideos();
    experiment.setVideos(videos);
  } catch (error) {
    if (request === videoRead) {
      experiment.setVideos(undefined);
      videosBox.replaceChildren();
      errorLine(runError, error);
    }
  }
}

function updateRunModelControls() {
  addRunModelButton.disabled = runModels.length >= MAX_MODEL_OPTIONS + 1;
  for (const { remove } of runModels) remove.hidden = runModels.length === 1;
}

function addRunModel(preferred?: Parameters<typeof modelEditor>[0]) {
  const editor = modelEditor(preferred, modelOptions);
  const remove = node('button', 'button button-quiet', message('移除模型'), { type: 'button' });
  const row = node('div', 'testbench-generation-model', [editor.view, remove]);
  const entry = { editor, remove };
  remove.addEventListener('click', () => {
    const index = runModels.indexOf(entry);
    runModels.splice(index, 1);
    row.remove();
    updateRunModelControls();
    updateSaveIndicator();
    const next = runModels[index] ?? runModels.at(-1);
    (next?.remove.hidden ? next.editor.picker : next?.remove ?? addRunModelButton).focus();
  });
  runModels.push(entry);
  runModelList.append(row);
  return editor;
}

function renderConfig() {
  const test = currentTest();
  const changedTest = editedTest !== test.id;
  editedTest = test.id;
  selection.clear();
  inputs.configure(state, test);
  inputShelf.value = test.config.inputShelf;
  outputShelf.value = test.config.outputShelf;
  runModels.length = 0;
  runModelList.replaceChildren();
  for (const model of test.config.models ?? [test.config.model]) addRunModel(model);
  updateRunModelControls();
  editors.clear();
  element('testbench-config').replaceChildren(...test.fields.filter(field => field.kind === 'text').map(field => {
    const label = node('label', 'prompt-field');
    label.append(node('span', '', message(field.label)));
    const editor = node('textarea', '', '', { rows: 3, spellcheck: false, required: !field.optional, maxLength: 20_000,
      value: test.config.values[field.key] ?? field.defaultValue ?? '' });
    editors.set(field.key, editor);
    label.append(editor);
    return label;
  }));
  scorers = scorerForm(test.config.scorers ?? [], scoringModels[0], scoringModels, state.scoringObjects, state.scoringSystemPrompt);
  promptScorers = promptScorerForm(test.config.promptScorers ?? [], scoringModels[0], scoringModels, state.promptScoringSystemPrompt);
  element('testbench-scorers').replaceChildren(scorers.view, promptScorers.view);
  savedDraft = draft();
  rejectedDraft = undefined;
  updateSaveIndicator();
  showLine(runError);
  showLine(element('testbench-form-status'));
  updateShelfSummary();
  if (changedTest) experiment.select(test);
  void loadVideos();
}

function draft() {
  const models = runModels.map(({ editor }) => editor.read());
  return { inputShelf: inputShelf.value, ...inputs.draft(), outputShelf: outputShelf.value, model: models[0],
    ...(models.length > 1 ? { models } : {}),
    scorers: scorers.read(), promptScorers: promptScorers.read(),
    values: Object.fromEntries([...editors].map(([key, editor]) => [key, editor.value])) };
}

function hasDraftChanges() {
  return savedDraft !== undefined && JSON.stringify(savedDraft) !== JSON.stringify(draft());
}

function confirmDiscardDraft() {
  return window.confirm(message('测试项有未保存的修改。继续切换将放弃这些修改。确定继续吗？')());
}

async function loadShelfVideos() {
  const request = ++shelfRead;
  const id = shelfPicker.value;
  const fixed = id === LIBRARY_SHELF;
  const videoList = element('testbench-shelf-videos');
  addForm.hidden = fixed;
  button('testbench-add').disabled = true;
  element('testbench-library-link').hidden = !fixed;
  showLine(shelfError);
  videoList.replaceChildren(node('li', 'settings-status', message('正在读取视频…')));
  try {
    const [content, library] = await Promise.all([
      read<TestbenchVideo[]>(shelfPath(id) + '/videos'),
      fixed ? [] : read<TestbenchVideo[]>(shelfPath(LIBRARY_SHELF) + '/videos'),
    ]);
    if (request !== shelfRead) return;
    const present = new Set(content.map(video => video.id));
    addVideo.replaceChildren(option(message('选择视频'), ''), ...library.filter(video => !present.has(video.id))
      .map(video => option(videoName(video), video.id)));
    button('testbench-add').disabled = addVideo.options.length < 2;
    videoList.replaceChildren(...content.map(video => {
      const title = node('a', '', videoName(video), {
        href: VIDEO_LIBRARY_PATH + '/' + video.id + '/video', target: '_blank', rel: 'noopener', title: video.fileName,
      });
      const info = node('div', '', [title, node('p', 'bench-video-meta', videoMeta(video))]);
      if (fixed) return node('li', 'testbench-row', [info]);
      const remove = node('button', 'button button-quiet', message('移出货架'), { type: 'button' });
      remove.addEventListener('click', () => void changeShelfVideo(id, video.id, false, remove));
      return node('li', 'testbench-row', [info, remove]);
    }));
    if (!content.length) videoList.append(node('li', 'settings-status', message('这个货架没有视频。')));
  } catch (error) {
    if (request === shelfRead) {
      videoList.replaceChildren();
      errorLine(shelfError, error);
    }
  }
}

async function loadMaterials(page = 1, snapshot?: number) {
  const request = ++materialRead;
  const id = shelfPicker.value;
  const descriptionList = element('testbench-descriptions');
  element('testbench-descriptions-card').hidden = id === LIBRARY_SHELF;
  descriptionPages.hidden = true;
  descriptionList.replaceChildren();
  if (id === LIBRARY_SHELF) return;
  try {
    const [sources, results] = await Promise.all([
      read<TestbenchVideo[]>(shelfPath(id) + '/material-videos'),
      materialPage(id, page, materialVideo.value, materialType.value, snapshot),
    ]);
    if (request !== materialRead) return;
    descriptionPage = page;
    descriptionSnapshot = results.snapshot;
    materialVideo.replaceChildren(option(message('全部录像'), ''),
      ...sources.map(video => option(videoLabel(video), video.id, video.id === materialVideo.value)));
    descriptionList.replaceChildren(...results.items.map(result => node('li', 'testbench-row', [
      node('div', 'bench-run-info', [
        node('div', 'bench-run-heading', [node('strong', '', videoLabel(result.video)),
          node('span', 'bench-state', message('{name} · v{version}', { name: materialName(result.type), version: result.version }))]),
        node('p', '', modelLabel(result)), node('small', 'settings-hint', date(result.createdAt)),
      ]),
      resultsDialog.button(result.id, result.testId),
    ])));
    if (!results.items.length) descriptionList.append(node('li', 'settings-status', message('暂无测试结果。')));
    descriptionPages.hidden = descriptionPage === 1 && !results.hasNext;
    button('testbench-previous').disabled = descriptionPage === 1;
    button('testbench-next').disabled = !results.hasNext;
  } catch (error) {
    if (request !== materialRead) return;
    const line = node('li', 'settings-status error', '', { role: 'alert' });
    errorLine(line, error);
    descriptionList.replaceChildren(line);
  }
}

function loadShelf() {
  return Promise.all([loadShelfVideos(), loadMaterials()]);
}

async function changeShelfVideo(id: string, videoId: string, add: boolean, control: HTMLButtonElement) {
  control.disabled = true;
  try {
    await write(shelfPath(id) + '/videos/' + videoId, add ? 'PUT' : 'DELETE');
    if (shelfPicker.value === id) void loadShelfVideos();
    if (inputShelf.value === id) void loadVideos();
  } catch (error) {
    if (shelfPicker.value === id) errorLine(shelfError, error);
    control.disabled = false;
  }
}

function panel() {
  if (!state) return;
  visibleHash = location.hash;
  const planning = location.hash === '#plans';
  plans(planning);
  const editing = !outsideTestEditor(location.hash);
  const warehouse = location.hash === '#warehouse';
  const recent = location.hash === '#recent-runs';
  element('testbench-warehouse').hidden = !warehouse;
  const view = (Object.keys(testViews) as TestView[]).find(key => testViews[key] === location.hash) ?? 'run';
  saveButton.hidden = view === 'export';
  benchTests.hidden = warehouse || planning;
  benchTests.classList.toggle('bench-show-recent', recent);
  benchTests.classList.toggle('bench-edit-only', editing && view !== 'run');
  element('recent-runs').hidden = editing && view !== 'run';
  for (const section of benchTests.querySelectorAll<HTMLElement>('[data-bench-view]')) {
    section.hidden = !editing || section.dataset.benchView !== view;
  }
  for (const key of Object.keys(testViews) as TestView[]) {
    const link = element('testbench-sub-' + key);
    if (editing && view === key) link.setAttribute('aria-current', 'location');
    else link.removeAttribute('aria-current');
  }
  if (editing && view === 'export') experiment.open();
  for (const tab of ['warehouse', 'tests', 'plans', 'recent']) {
    const active = tab === (planning ? 'plans' : warehouse ? 'warehouse' : recent ? 'recent' : 'tests');
    const link = element('testbench-' + tab + '-tab');
    if (active) link.setAttribute('aria-current', 'location');
    else link.removeAttribute('aria-current');
  }
  if (editing && view === 'run') updateSelection();
  if (warehouse) void loadShelf();
}

function outsideTestEditor(hash: string) {
  return hash === '#plans' || hash === '#warehouse' || hash === '#recent-runs';
}

function leavingDirtyEditor() {
  return !outsideTestEditor(visibleHash) && hasDraftChanges();
}

function onPanelNavigation(event: HashChangeEvent) {
  if (outsideTestEditor(location.hash) && leavingDirtyEditor()) {
    if (!confirmDiscardDraft()) {
      history.pushState(history.state, '', event.oldURL);
      return;
    }
    panel();
    renderConfig();
    return;
  }
  panel();
}

function focusDraftField(field: HTMLElement) {
  const section = field.closest<HTMLElement>('[data-bench-view]')!;
  if (section.hidden || benchTests.hidden) {
    location.hash = testViews[section.dataset.benchView as TestView];
    panel();
  }
  for (let parent = field.parentElement; parent && parent !== section; parent = parent.parentElement) {
    if (parent instanceof HTMLDetailsElement) parent.open = true;
  }
  field.focus();
}

function draftIssue() {
  for (const { editor } of runModels) editor.validate();
  for (const editor of editors.values()) {
    const invalidText = editor.value.length > editor.maxLength || editor.value.includes('\0');
    editor.setCustomValidity(invalidText ? message('提示词最多 20,000 字，且不能含有空字符。')()
      : editor.required && !editor.value.trim() ? message('请填写起始提示词。')() : '');
  }
  scorers.validate();
  const missingQuestion = promptScorers.validate();
  const fields = runForm.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>('input, select, textarea');
  const invalid = [...fields].find(input => input.willValidate && !input.validity.valid);
  if (invalid) return { field: invalid, detail: invalid.validationMessage };
  if (missingQuestion) return { field: missingQuestion, detail: '模型提示词打分器至少需要一道题。' };
}

function updateSaveIndicator() {
  updateSelectionSummary();
  const current = savedDraft && !saveButton.disabled ? JSON.stringify(draft()) : undefined;
  if (current !== undefined && rejectedDraft !== undefined && current !== rejectedDraft) {
    rejectedDraft = undefined;
    showLine(runError);
  }
  saveButton.classList.toggle('is-ready-to-save', current !== undefined && current !== JSON.stringify(savedDraft)
    && current !== rejectedDraft && !draftIssue());
}

async function saveOrRun(start: boolean) {
  if (runFields.disabled || (start && (!selection.size || element('testbench-edit-run').hidden))) return;
  showLine(runError);
  showLine(element('testbench-form-status'));
  const config = draft();
  const issue = draftIssue() ?? (start ? inputs.issue() : undefined);
  if (issue) {
    rejectedDraft = JSON.stringify(config);
    updateSaveIndicator();
    showLine(runError, issue.detail);
    focusDraftField(issue.field);
    issue.field.reportValidity();
    return;
  }
  rejectedDraft = undefined;
  const test = currentTest();
  const status = element('testbench-form-status');
  runFields.disabled = true;
  flowPicker.disabled = true;
  saveButton.disabled = true;
  updateSaveIndicator();
  showLine(status, start ? '正在提交测试…' : '正在保存共享默认配置…');
  let unsupportedModel = false;
  try {
    if (start) {
      const id = crypto.randomUUID();
      const payload = { testId: test.id, config, videoIds: [...selection], materialIds: inputs.materialIds() };
      await submitJob('/runs/' + id, payload);
      inputs.selectVideos([]);
      runs.select(id);
      if (!benchTests.hidden) {
        location.hash = 'recent-runs';
        panel();
        element('testbench-runs-title').focus();
      }
      void runs.refresh();
      showLine(status, '测试已提交。');
    } else {
      const previousDraft = savedDraft;
      test.config = await write<TestbenchConfig>('/tests/' + test.id + '/config', 'PUT', config);
      if (savedDraft === previousDraft) savedDraft = draft();
      else renderConfig();
      showLine(status, '共享默认配置已保存。');
    }
  } catch (error) {
    showLine(status);
    if (error instanceof ApiError) {
      unsupportedModel = error.message === '生成模型须支持图像输入。';
      errorLine(runError, error);
    } else showLine(runError, writeError);
    if (!start || unsupportedModel) rejectedDraft = JSON.stringify(config);
  } finally {
    runFields.disabled = false;
    flowPicker.disabled = false;
    saveButton.disabled = false;
    updateSaveIndicator();
  }
  if (unsupportedModel) focusDraftField(runModels[0].editor.input);
}

inputShelf.addEventListener('change', () => {
  updateShelfSummary();
  void loadVideos();
});
outputShelf.addEventListener('change', updateShelfSummary);
flowPicker.addEventListener('change', () => {
  if (hasDraftChanges() && !confirmDiscardDraft()) {
    flowPicker.value = editedTest;
    return;
  }
  renderConfig();
  panel();
});
button('testbench-select-all').addEventListener('click', () => {
  if (selection.size === videos.length) selection.clear();
  else for (const video of videos) selection.add(video.id);
  renderVideos();
  button('testbench-select-all').focus();
});
runForm.addEventListener('submit', event => { event.preventDefault(); void saveOrRun(true); });
addRunModelButton.addEventListener('click', () => {
  const editor = addRunModel();
  updateRunModelControls();
  updateSaveIndicator();
  editor.picker.focus();
});
runForm.addEventListener('input', updateSaveIndicator);
runForm.addEventListener('change', updateSaveIndicator);
element('testbench-scorers').addEventListener('click', event => {
  if (event.target instanceof Element && event.target.closest('button')) updateSaveIndicator();
});
saveButton.addEventListener('click', () => void saveOrRun(false));
for (const id of ['testbench-recent-tab', 'testbench-warehouse-tab', 'testbench-plans-tab']) {
  element(id).addEventListener('click', event => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || !leavingDirtyEditor()) return;
    if (confirmDiscardDraft()) renderConfig();
    else event.preventDefault();
  });
}
function switchShelf() {
  materialVideo.replaceChildren();
  materialType.value = '';
  return loadShelf();
}
shelfPicker.addEventListener('change', switchShelf);
for (const filter of [materialVideo, materialType]) {
  filter.addEventListener('change', () => void loadMaterials());
}
button('testbench-material-refresh').addEventListener('click', () => void loadMaterials());
button('testbench-previous').addEventListener('click', () => void loadMaterials(descriptionPage - 1, descriptionSnapshot));
button('testbench-next').addEventListener('click', () => void loadMaterials(descriptionPage + 1, descriptionSnapshot));
addForm.addEventListener('submit', event => {
  event.preventDefault();
  void changeShelfVideo(shelfPicker.value, addVideo.value, true, button('testbench-add'));
});
form('testbench-shelf-form').addEventListener('submit', async event => {
  event.preventDefault();
  const name = element<HTMLInputElement>('testbench-shelf-name');
  const submit = form('testbench-shelf-form').querySelector('button')!;
  submit.disabled = true;
  showLine(shelfError);
  try {
    const shelf = await write<TestbenchShelf>('/shelves', 'POST', { name: name.value });
    state.shelves.push(shelf);
    fillShelves();
    inputs.addShelf(shelf);
    shelfPicker.value = shelf.id;
    name.value = '';
    element<HTMLDetailsElement>('testbench-create-shelf').open = false;
    shelfPicker.focus();
    showLine(element('testbench-shelf-status'), '货架已创建。');
    await switchShelf();
  } catch (error) {
    errorLine(shelfError, error);
  } finally {
    submit.disabled = false;
  }
});
window.addEventListener('hashchange', onPanelNavigation);
window.addEventListener('beforeunload', event => {
  if (!hasDraftChanges() && !hasGameplayDrafts()) return;
  event.preventDefault();
  event.returnValue = '';
});

async function initialize() {
  try {
    const settings = readJson<ModelSettings>(MODEL_SETTINGS_PATH, loadError);
    const capabilities = readJson<{ models: string[]; incomplete: boolean }>('/api/model-image-inputs', loadError)
      .catch(() => ({ models: [] as string[], incomplete: true }));
    const [initial, models] = await Promise.all([read<TestbenchState>(''), settings]);
    state = initial;
    modelOptions = [{ id: '', alias: '默认模型', modelId: models.defaultModelId, thinkingLevel: models.defaultThinkingLevel }];
    scoringModels = [...modelOptions, ...models.models];
    resultsDialog = resultDialog(state, scoringModels, shelfId => {
      void runs.refresh();
      if (shelfId && shelfPicker.value === shelfId) void loadMaterials();
    });
    runs = recentRuns(state, resultsDialog);
    inputs = materialInputs(resultsDialog.open);
    plans = planPanel(state, scoringModels, resultsDialog.open);
    experiment = experimentPanel(modelOptions, selection, draft, () => {
      const model = runModels[0].editor.read();
      return JSON.stringify(model) === JSON.stringify(savedDraft?.model) ? currentTest().config.model : model;
    });
    for (const [key, type] of Object.entries(TESTBENCH_MATERIALS)) materialType.append(option(message(type.name), key));
    flowPicker.replaceChildren(...state.tests.map(test => option(message(test.label), test.id)));
    fillShelves();
    renderConfig();
    panel();
    showLine(element('testbench-status'));
    void runs.refresh();
    const supported = await capabilities;
    modelOptions.push(...models.models.filter(model => supported.models.includes(model.modelId)));
    const unchangedModels = savedDraft && JSON.stringify(savedDraft.models ?? [savedDraft.model])
      === JSON.stringify(runModels.map(({ editor }) => editor.read()));
    for (const { editor } of runModels) editor.refresh(modelOptions);
    experiment.refreshModels();
    if (unchangedModels && savedDraft) {
      const { model, models } = draft();
      savedDraft.model = model;
      if (models) savedDraft.models = models;
    }
    updateSaveIndicator();
    if (supported.incomplete) showLine(element('testbench-form-status'), '部分模型的图像输入能力无法读取。');
  } catch (error) {
    showLine(element('testbench-status'));
    errorLine(element('testbench-error'), error);
  }
}

void initialize();
