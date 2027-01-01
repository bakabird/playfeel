import { matchingQuestions, TESTBENCH_MANUAL_MODEL, TESTBENCH_PATH } from '../contracts.js';
import type { ModelChoice, ModelOption, TestbenchScorer, TestbenchState, TestbenchVideo } from '../contracts.js';
import { element, node, showLine } from './dom.js';
import { message, setText } from './i18n.js';
import { writeError } from './testbench-api.js';
import { promptfooEditor } from './testbench-promptfoo.js';
import { modelEditor } from './testbench-scorers.js';

type OutputScorer = Pick<TestbenchScorer, 'name' | 'questions'>;
type PromptScorer = Pick<TestbenchScorer, 'name' | 'enabled'>;
type Draft = { values: Record<string, string>; scorers: OutputScorer[]; promptScorers: PromptScorer[] };

const videoName = (video: TestbenchVideo) => video.alias ? video.alias + ' · ' + video.fileName : video.fileName;

function namedScorers<T extends { name: string }>(rows: T[]) {
  const names = new Set<string>();
  return rows.flatMap(scorer => {
    const name = scorer.name.trim().normalize('NFC');
    if (!name || names.has(name)) return [];
    names.add(name);
    return [{ ...scorer, name }];
  });
}

export function experimentPanel(modelOptions: ModelOption[], selection: ReadonlySet<string>, draft: () => Draft,
  initialModel: () => ModelChoice) {
  const button = (id: string) => element<HTMLButtonElement>(id);
  const exportForm = element<HTMLFormElement>('tuning-export-form');
  let test: TestbenchState['tests'][number];
  let videos: TestbenchVideo[] = [];
  let videosLoading = false;
  let available: OutputScorer[] = [];
  let promptAvailable: PromptScorer[] = [];
  const nameCounts = new Map<string, number>();
  const videoIds = new Set<string>();
  const scorers = new Set<string>();
  const promptScorers = new Set<string>();
  const generators = new Set<ReturnType<typeof modelEditor>>();
  let videosInitialized = false;
  let modelsInitialized = false;
  let promptScorersTouched = false;
  let promptCaseEnabled: boolean | undefined;
  let downloading = false;
  const threshold = element<HTMLInputElement>('tuning-threshold');

  function selectedVideos() {
    return videos.filter(video => videoIds.has(video.id));
  }

  function selectedScorers(materials: TestbenchVideo[]) {
    return available.filter(scorer => scorers.has(scorer.name)
      && materials.some(video => matchingQuestions(scorer.questions, video.id).length));
  }

  function hasValidModels() {
    return generators.size > 0 && [...generators].every(editor => editor.valid());
  }

  function refreshPreview() {
    const materials = selectedVideos();
    renderMatrix(materials, selectedScorers(materials), promptCaseEnabled ? promptScorers.size : 0);
    promptfoo.refresh();
  }

  function addModel(preferred?: Parameters<typeof modelEditor>[0]) {
    const model = modelEditor(preferred, modelOptions);
    const remove = node('button', 'button button-quiet', message('移除模型'), { type: 'button', onclick: () => {
      generators.delete(model);
      row.remove();
      button('tuning-add-model').focus();
      refreshPreview();
    } });
    const row = node('div', 'tuning-model-row', [model.view, remove]);
    model.input.addEventListener('input', refreshPreview);
    model.picker.addEventListener('change', refreshPreview);
    model.thinking.addEventListener('change', refreshPreview);
    generators.add(model);
    element('tuning-models').append(row);
    return model;
  }

  button('tuning-add-model').addEventListener('click', () => {
    addModel().picker.focus();
    refreshPreview();
  });

  function videoLabel(video: TestbenchVideo) {
    const name = videoName(video);
    return (nameCounts.get(name) ?? 0) > 1 ? name + ' · ' + video.id.slice(0, 8) : name;
  }

  function renderMatrix(materials: TestbenchVideo[], selected: OutputScorer[],
    promptScoreCalls: number) {
    const matrix = element('tuning-matrix');
    matrix.replaceChildren();
    const uncovered: TestbenchVideo[] = [];
    let calls = 0;
    if (materials.length && selected.length) {
      const header = node('tr', '', [node('th', '', message('输入材料'), { scope: 'col' }),
        ...selected.map(scorer => node('th', '', scorer.name, { scope: 'col' }))]);
      const rows = materials.map(video => {
        const matches = selected.map(scorer => matchingQuestions(scorer.questions, video.id));
        if (!matches.some(questions => questions.length)) uncovered.push(video);
        const cells = matches.map(questions => {
          if (!questions.length) return node('td', '', '—');
          calls++;
          const any = questions.filter(question => question.scope === 'any').length;
          return node('td', '', message('通用 {any} · 专属 {specific}', { any, specific: questions.length - any }));
        });
        return node('tr', '', [node('th', '', videoLabel(video), { scope: 'row' }), ...cells]);
      });
      matrix.append(node('table', '', [node('thead', '', [header]), node('tbody', '', rows)]));
    }
    const size = (materials.reduce((sum, video) => sum + (video.size ?? 0), 0) / 1048576).toFixed(1);
    const choices = [...generators].map(editor => editor.read());
    const validModels = hasValidModels();
    const unique = new Set(choices.map(model => JSON.stringify([model.modelId, 'thinkingLevel' in model ? model.thinkingLevel : null])));
    const possibleOverlap = choices.some(model => model.id === TESTBENCH_MANUAL_MODEL
      && choices.some(preset => preset.id !== TESTBENCH_MANUAL_MODEL && preset.modelId === model.modelId));
    const canExport = validModels && materials.length > 0 && selected.length > 0 && uncovered.length === 0 && threshold.validity.valid;
    button('tuning-download').disabled = downloading || !canExport;
    const totals = (possibleOverlap ? message('{size} MiB · 每轮最多生成 {materials} 次 · 最多评分 {calls} 次', {
      size, materials: materials.length * unique.size, calls: calls * unique.size,
    })() : message('{size} MiB · 每轮生成 {materials} 次 · 评分 {calls} 次', {
      size, materials: materials.length * unique.size, calls: calls * unique.size,
    })()) + ' · ' + message('提示词评分 {count} 次', { count: promptScoreCalls })();
    showLine(element('tuning-hint'), downloading ? '正在下载实验包…' : uncovered.length
      ? message('以下录像没有命中题目：{names}', { names: uncovered.map(videoLabel).join('、') })
      : videosLoading ? '正在读取视频…' : !materials.length ? (promptScoreCalls ? message('提示词评分 {count} 次', { count: promptScoreCalls }) : '')
        : !validModels ? '请至少选择一个有效的生成模型。'
          : !selected.length ? '请选择命中题目的打分器。' : totals);
  }

  function checkbox(label: string, key: string, checked: boolean, change: (value: boolean) => void, disabled = false) {
    const input = node('input', '', '', { type: 'checkbox', value: key, checked, disabled,
      onchange: () => change(input.checked) });
    return node('label', '', [input, node('span', '', label)]);
  }

  function refreshScorers() {
    const materials = selectedVideos();
    const picker = element('tuning-scorers');
    picker.replaceChildren(...available.map(scorer => {
      const disabled = !materials.some(video => matchingQuestions(scorer.questions, video.id).length);
      return checkbox(scorer.name, scorer.name, scorers.has(scorer.name), checked => {
        if (checked) scorers.add(scorer.name);
        else scorers.delete(scorer.name);
        refreshPreview();
      }, disabled);
    }));
    const promptNames = new Set(promptAvailable.map(scorer => scorer.name));
    if (!promptScorersTouched) {
      promptScorers.clear();
      for (const scorer of promptAvailable) if (scorer.enabled) promptScorers.add(scorer.name);
    } else {
      for (const name of promptScorers) if (!promptNames.has(name)) promptScorers.delete(name);
    }
    const promptPicker = element('tuning-prompt-scorers');
    promptPicker.replaceChildren(...promptAvailable.map(scorer => checkbox(
      scorer.name, scorer.name,
      promptScorers.has(scorer.name), checked => {
        promptScorersTouched = true;
        if (checked) promptScorers.add(scorer.name);
        else promptScorers.delete(scorer.name);
        refreshPreview();
      },
    )));
    if (!promptAvailable.length) promptPicker.append(node('p', 'settings-hint', message('没有提示词打分器。')));
    refreshPreview();
  }

  function refresh() {
    if (exportForm.hidden) return;
    const config = draft();
    available = namedScorers(config.scorers);
    promptAvailable = namedScorers(config.promptScorers);
    promptCaseEnabled ??= promptAvailable.some(scorer => scorer.enabled);
    if (!modelsInitialized) {
      addModel(initialModel());
      modelsInitialized = true;
    }
    if (!videosInitialized && videos.length) {
      for (const id of selection) videoIds.add(id);
      videosInitialized = true;
    }
    const promptCase = checkbox(message('起始提示词')(), 'prompt', promptCaseEnabled, checked => {
      promptCaseEnabled = checked;
      updateCases();
    });
    element('tuning-videos').replaceChildren(promptCase, ...videos.map(video =>
      checkbox(videoLabel(video), video.id,
        videoIds.has(video.id), checked => {
          if (checked) videoIds.add(video.id);
          else videoIds.delete(video.id);
          updateCases();
        })));
    updateCases();
  }

  function updateCases() {
    const caseCount = videos.length + 1;
    const enabledCount = selectedVideos().length + Number(promptCaseEnabled);
    setText(element('tuning-case-count'), message('已启用 {count} / {total} 个用例', { count: enabledCount, total: caseCount }));
    button('tuning-select-all').disabled = enabledCount === caseCount || videosLoading;
    button('tuning-clear-cases').disabled = !enabledCount || videosLoading;
    refreshScorers();
  }

  button('tuning-select-all').addEventListener('click', () => {
    for (const video of videos) videoIds.add(video.id);
    promptCaseEnabled = true;
    refresh();
  });
  button('tuning-clear-cases').addEventListener('click', () => {
    videoIds.clear();
    promptCaseEnabled = false;
    refresh();
  });
  threshold.addEventListener('input', refreshPreview);

  const promptfoo = promptfooEditor(() => {
    if (exportForm.hidden || videosLoading || !threshold.validity.valid) return;
    const materials = selectedVideos();
    const activeScorers = selectedScorers(materials).map(scorer => scorer.name);
    if (!materials.length && !promptCaseEnabled || materials.length && !hasValidModels()) return;
    const selectedModels = [...generators].filter(editor => editor.valid())
      .map(model => model.read());
    return { config: draft(), activeScorers, selection: { generators: selectedModels, videoIds: materials.map(video => video.id),
      scorers: [...scorers], promptScorers: [...promptScorers], promptCase: Boolean(promptCaseEnabled),
      threshold: threshold.valueAsNumber } };
  }, saved => {
    generators.clear();
    element('tuning-models').replaceChildren();
    for (const model of saved.generators) addModel(model);
    if (!generators.size) addModel(test.config.model);
    modelsInitialized = true;
    videoIds.clear();
    for (const id of saved.videoIds) videoIds.add(id);
    scorers.clear();
    for (const name of saved.scorers) scorers.add(name);
    promptScorers.clear();
    for (const name of saved.promptScorers) promptScorers.add(name);
    promptScorersTouched = true;
    videosInitialized = true;
    promptCaseEnabled = saved.promptCase;
    threshold.value = String(saved.threshold);
    refresh();
  }, () => draft().values[test.promptField] ?? '');

  exportForm.addEventListener('submit', event => { event.preventDefault(); });
  button('tuning-download').addEventListener('click', async () => {
    if (button('tuning-download').disabled) return;
    downloading = true;
    refresh();
    showLine(element('tuning-error'));
    try {
      const materials = selectedVideos();
      const response = await fetch(TESTBENCH_PATH + '/experiment', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ testId: test.id, config: draft(), generators: [...generators].map(model => model.read()),
          videoIds: materials.map(video => video.id),
          scorers: selectedScorers(materials).map(scorer => scorer.name),
          promptScorers: promptCaseEnabled ? [...promptScorers] : [],
          threshold: threshold.valueAsNumber }) });
      if (!response.ok) throw Error((await response.json()).error);
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement('a');
      link.href = url;
      link.download = 'prompt-tuning.zip';
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    } catch (error) {
      showLine(element('tuning-error'), error instanceof Error ? error.message : writeError);
    } finally {
      downloading = false;
      refresh();
    }
  });

  function select(next: TestbenchState['tests'][number]) {
    test = next;
    videoIds.clear();
    scorers.clear();
    promptScorers.clear();
    generators.clear();
    element('tuning-models').replaceChildren();
    element('tuning-prompt-scorers').replaceChildren();
    modelsInitialized = false;
    promptScorersTouched = false;
    videosInitialized = false;
    promptCaseEnabled = undefined;
    threshold.value = threshold.defaultValue;
    promptfoo.select(test.id, message(test.label)());
    const link = element<HTMLAnchorElement>('tuning-open');
    const url = new URL(link.href);
    url.searchParams.set('test', test.id);
    link.href = url.href;
    element('tuning-command').textContent = 'npm run eval:video -- --test ' + test.id;
  }

  function setVideos(list: TestbenchVideo[] | undefined, loading = false) {
    videos = list ?? [];
    videosLoading = loading;
    nameCounts.clear();
    if (list) {
      const availableIds = new Set<string>();
      for (const video of list) {
        const name = videoName(video);
        nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
        availableIds.add(video.id);
      }
      for (const id of videoIds) {
        if (!availableIds.has(id)) videoIds.delete(id);
      }
    }
    refresh();
  }

  function refreshModels() {
    for (const model of generators) model.refresh(modelOptions);
    if (!exportForm.hidden) refreshScorers();
  }

  function open() {
    refresh();
    void promptfoo.open();
  }

  return { select, open, setVideos, refreshModels };
}
