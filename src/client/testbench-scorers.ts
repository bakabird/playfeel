import { availableThinkingLevels, isModelId, isThinkingLevel, MAX_MODEL_ID_LENGTH, TESTBENCH_BUILTIN_PROMPT_SCORERS, TESTBENCH_MANUAL_MODEL } from '../contracts.js';
import type { ModelAlias, ModelChoice, ModelOption, TestbenchPromptQuestion, TestbenchPromptScorer, TestbenchQuestion, TestbenchScorer,
  TestbenchVideo } from '../contracts.js';
import { node, option, renderThinkingOptions, showLine } from './dom.js';
import { message, setText } from './i18n.js';
import type { LocalizedText } from './i18n.js';

function labeled<T extends HTMLElement>(label: string, control: T, className = '') {
  return node('label', className, [node('span', '', message(label)), control]);
}

function action(label: string, onclick: () => void) {
  return node('button', 'button button-quiet', message(label), { type: 'button', onclick });
}

function scorerHeading(title: string, hint: string, add: HTMLButtonElement) {
  return node('header', 'testbench-scorer-heading', [
    node('div', '', [node('h3', '', message(title)), node('p', 'settings-hint', message(hint))]),
    add,
  ]);
}

function scorerDisclosure(name: string | HTMLInputElement, enabled: HTMLInputElement, fields: HTMLElement[]) {
  const title = node('span', 'testbench-disclosure-title');
  const status = node('span', 'testbench-scorer-status');
  function updateSummary() {
    setText(title, typeof name === 'string' ? name : name.value.trim() || message('未命名打分器'));
    setText(status, message(enabled.checked ? '已启用' : '已停用'));
    status.classList.toggle('is-enabled', enabled.checked);
  }
  if (typeof name !== 'string') name.addEventListener('input', updateSummary);
  enabled.addEventListener('change', updateSummary);
  updateSummary();
  return node('details', 'bench-settings testbench-scorer', [
    node('summary', '', [title, status]),
    node('div', 'testbench-disclosure-body', fields),
  ]);
}

function questionDisclosure(focus: HTMLElement, fields: HTMLElement[], preview: LocalizedText,
  controls: HTMLTextAreaElement[]) {
  const title = node('span', 'testbench-disclosure-title');
  const description = node('span', 'testbench-question-preview', preview);
  const refresh = () => setText(description, preview);
  for (const control of controls) control.addEventListener('input', refresh);
  return {
    focus,
    view: node('details', 'bench-settings testbench-question', [
      node('summary', '', [title, description]),
      node('div', 'testbench-disclosure-body', fields),
    ]),
    refresh,
    setNumber: (number: number) => setText(title, message('题目 {number}', { number })),
  };
}

function questionBank<Q, E extends ReturnType<typeof questionDisclosure>>(initial: Q[], hint: string,
  create: (remove: () => void, question?: Q) => E) {
  const questions = new Set<E>();
  const list = node('div', 'testbench-question-list');
  const addQuestion = action('添加题目', () => {
    const entry = add();
    entry.view.open = true;
    entry.focus.focus();
  });
  function add(question?: Q) {
    const entry = create(() => {
      questions.delete(entry);
      entry.view.remove();
      let number = 0;
      for (const remaining of questions) remaining.setNumber(++number);
      addQuestion.focus();
    }, question);
    questions.add(entry);
    entry.setNumber(questions.size);
    list.append(entry.view);
    return entry;
  }
  for (const question of initial) add(question);
  return {
    questions,
    addQuestion,
    view: node('div', 'testbench-question-bank', [
      node('div', 'testbench-scorer-toolbar', [
        node('div', '', [node('h4', '', message('题库')), node('p', 'settings-hint', message(hint))]),
        addQuestion,
      ]),
      list,
    ]),
  };
}

function presetKey(model: ModelOption) {
  return model.id || 'default';
}

type PreferredModel = ModelChoice & Partial<Pick<ModelOption, 'alias'>>;
type ModelPreset = ModelOption | ModelAlias;

export function modelEditor(preferred: PreferredModel | undefined, presets: ModelPreset[]) {
  let options = presets;
  let choice = preferred;
  const picker = node('select', '', '', { required: true });
  const input = node('input', '', '', {
    type: 'text', required: true, value: preferred?.modelId ?? '', placeholder: 'provider/model-id',
    spellcheck: false, autocapitalize: 'none', autocomplete: 'off', maxLength: MAX_MODEL_ID_LENGTH,
  });
  const thinking = node('select');
  const thinkingField = labeled('Thinking Level', thinking);
  const note = node('p', 'settings-hint model-editor-note', '', { hidden: true });
  note.setAttribute('role', 'status');
  function staleLevel() {
    return thinking.getAttribute('aria-invalid') === 'true' ? choice?.thinkingLevel : undefined;
  }
  function renderChoice() {
    const selected = options.find(model => model.id === choice?.id && model.modelId === choice?.modelId);
    const manual = choice?.id === TESTBENCH_MANUAL_MODEL;
    picker.value = manual ? TESTBENCH_MANUAL_MODEL : selected ? presetKey(selected) : '';
    thinkingField.hidden = !selected;
    const levels = selected ? availableThinkingLevels(selected) : [];
    if (selected) {
      const { id, alias, modelId, thinkingLevel } = selected;
      choice = { id, alias, modelId, thinkingLevel: choice?.thinkingLevel ?? thinkingLevel };
    }
    renderThinkingOptions(thinking, levels, selected ? choice?.thinkingLevel : undefined);
    thinking.disabled = !selected || (levels.length < 2 && !staleLevel());
    const previous = staleLevel();
    showLine(note, previous ? message('原档位 {level} 已停用，请重新选择。', { level: previous })
      : choice && !manual && !selected ? '模型配置已更改，请刷新页面后重新选择。' : '');
  }
  function refresh(models: ModelPreset[]) {
    options = models;
    picker.replaceChildren(option(message('选择模型'), ''), ...options.map(model => {
      const name = model.id ? model.alias : message('默认模型 · {model}', { model: model.modelId });
      return option(name, presetKey(model));
    }), option(message('手动输入'), TESTBENCH_MANUAL_MODEL));
    renderChoice();
  }
  refresh(presets);
  picker.addEventListener('change', () => {
    const selected = options.find(model => presetKey(model) === picker.value);
    if (selected) {
      const { id, alias, modelId, thinkingLevel } = selected;
      input.value = modelId;
      choice = { id, alias, modelId, thinkingLevel };
    } else if (picker.value === TESTBENCH_MANUAL_MODEL) {
      choice = { id: TESTBENCH_MANUAL_MODEL, modelId: input.value.trim() };
      input.focus();
      input.select();
    } else choice = undefined;
    renderChoice();
  });
  input.addEventListener('input', () => {
    choice = { id: TESTBENCH_MANUAL_MODEL, modelId: input.value.trim() };
    renderChoice();
  });
  thinking.addEventListener('change', () => {
    if (!choice || !isThinkingLevel(thinking.value)) return;
    choice = { ...choice, thinkingLevel: thinking.value };
    renderChoice();
  });
  return {
    view: node('div', 'testbench-pair testbench-model-editor', [labeled('模型 ID', input), labeled('模型预设', picker), thinkingField, note]),
    input,
    picker,
    thinking,
    refresh,
    valid: () => Boolean(picker.value) && isModelId(input.value.trim()) && !staleLevel(),
    validate() {
      input.setCustomValidity(isModelId(input.value.trim())
        ? '' : message('请输入完整的模型 ID，格式为 provider/model-id。')());
      const previous = staleLevel();
      thinking.setCustomValidity(previous ? message('原档位 {level} 已停用，请重新选择。', { level: previous })() : '');
    },
    read: () => choice && choice.id !== TESTBENCH_MANUAL_MODEL ? choice : { id: TESTBENCH_MANUAL_MODEL, modelId: input.value.trim() },
  };
}

function standardsEditor(label: string, lines: string[]) {
  const field = node('textarea', '', '', { rows: 5, value: lines.join('\n') });
  return {
    field,
    view: labeled(label, field, 'prompt-field'),
    read: () => field.value.split(/\r?\n/).map(line => line.trim()).filter(Boolean),
  };
}

function criteriaPreview(required: HTMLTextAreaElement, optional: HTMLTextAreaElement) {
  return required.value.trim().split(/\r?\n/, 1)[0] || optional.value.trim().split(/\r?\n/, 1)[0];
}

function questionEditor(objects: TestbenchVideo[], onRemove: () => void, question?: TestbenchQuestion) {
  const object = node('select', '', '', { required: true });
  const labels = new Map<string, LocalizedText>([['', message('选择对象')], ['any', message('任何输入项')]]);
  const matches = new Map<string, number>();
  for (const video of objects) {
    const label = video.alias || video.fileName;
    matches.set(label, (matches.get(label) ?? 0) + 1);
  }
  for (const video of objects) {
    const label = video.alias || video.fileName;
    const display = (matches.get(label) ?? 0) > 1 ? label + ' · ' + video.id.slice(0, 8) : label;
    labels.set(video.id, display);
  }
  if (question && question.scope !== 'any' && !labels.has(question.objectId)) {
    labels.set(question.objectId, message('{name}（资源已不可用）', { name: question.objectName }));
  }
  object.append(...Array.from(labels, ([value, label]) => option(label, value)));
  object.value = question?.scope === 'any' ? 'any' : question?.objectId ?? '';
  const required = standardsEditor('必须项', question?.required ?? []);
  const optional = standardsEditor('可选项', question?.optional ?? []);
  const preview = () => {
    const label = labels.get(object.value);
    const target = typeof label === 'function' ? label() : label;
    const criterion = criteriaPreview(required.field, optional.field);
    return [target, criterion].filter(Boolean).join(' · ');
  };
  const disclosure = questionDisclosure(object, [
    node('div', 'testbench-scorer-fields', [labeled('对象', object, 'prompt-field'), action('移除题目', onRemove)]),
    node('div', 'testbench-pair', [required.view, optional.view]),
  ], preview, [required.field, optional.field]);
  object.addEventListener('change', disclosure.refresh);
  return {
    ...disclosure,
    validate() {
      const hasStandards = required.read().length || optional.read().length;
      required.field.setCustomValidity(hasStandards ? '' : message('每道题至少填写一条评分标准。')());
    },
    read() {
      const video = objects.find(video => video.id === object.value);
      return {
        scope: object.value === 'any' ? 'any' as const : 'resource' as const,
        objectId: object.value === 'any' ? '' : object.value,
        objectName: object.value === 'any' ? '' : video?.alias || video?.fileName || question?.objectName || '',
        required: required.read(), optional: optional.read(),
      };
    },
  };
}

function scorerEditor(defaultModel: ModelOption, models: ModelOption[], objects: TestbenchVideo[],
  onRemove: () => void, scorer?: TestbenchScorer) {
  const name = node('input', '', '', { required: true, maxLength: 60, value: scorer?.name ?? '' });
  const enabled = node('input', '', '', { type: 'checkbox', checked: scorer?.enabled ?? true });
  const model = modelEditor(scorer?.model ?? defaultModel, models);
  const { questions, view: bank } = questionBank(scorer?.questions ?? [], '每行一条标准，每道题至少填写一条。',
    (remove, question) => questionEditor(objects, remove, question));
  return {
    name,
    view: scorerDisclosure(name, enabled, [
      node('div', 'testbench-scorer-fields', [
        labeled('打分器名称', name, 'prompt-field'),
        node('div', 'testbench-scorer-actions', [
          node('label', 'testbench-scorer-toggle', [enabled, node('span', '', message('启用'))]),
          action('移除打分器', onRemove),
        ]),
      ]),
      model.view,
      bank,
    ]),
    validate(names: Set<string>) {
      const normalized = name.value.trim().normalize('NFC');
      let error = '';
      if (!normalized || [...normalized].length > 60 || /[\p{Cc}]/u.test(normalized)) error = '请输入 1 到 60 个字符的打分器名称。';
      else if (names.has(normalized)) error = '打分器名称不能重复。';
      names.add(normalized);
      name.setCustomValidity(error ? message(error)() : '');
      model.validate();
      for (const question of questions) question.validate();
    },
    read: () => ({ name: name.value, enabled: enabled.checked, model: model.read(),
      questions: [...questions].map(question => question.read()) }),
  };
}

export function scorerForm(config: TestbenchScorer[], defaultModel: ModelOption, models: ModelOption[],
  objects: TestbenchVideo[], systemPrompt: string) {
  const list = node('div', 'testbench-scorer-list');
  const scorers = new Set<ReturnType<typeof scorerEditor>>();
  const addScorer = action('添加打分器', () => {
    const entry = add();
    entry.view.open = true;
    entry.name.focus();
  });
  function add(scorer?: TestbenchScorer) {
    const entry = scorerEditor(defaultModel, models, objects, () => {
      scorers.delete(entry);
      entry.view.remove();
      addScorer.focus();
    }, scorer);
    scorers.add(entry);
    list.append(entry.view);
    return entry;
  }
  for (const scorer of config) add(scorer);
  return {
    view: node('section', 'testbench-scorer-section', [
      scorerHeading('输出打分器', '每份输出按命中的录像题目评分。', addScorer),
      list,
      node('details', 'bench-settings testbench-scorer-system', [node('summary', '', message('固定评分系统提示词')),
        node('div', 'testbench-result-text', systemPrompt)]),
    ]),
    validate() {
      const names = new Set<string>();
      for (const scorer of scorers) scorer.validate(names);
    },
    read: () => [...scorers].map(scorer => scorer.read()),
  };
}

function promptQuestionEditor(onRemove: () => void, question?: TestbenchPromptQuestion) {
  const required = standardsEditor('必须项', question?.required ?? []);
  const optional = standardsEditor('可选项', question?.optional ?? []);
  const preview = () => criteriaPreview(required.field, optional.field);
  const disclosure = questionDisclosure(required.field, [
    node('div', 'testbench-scorer-actions', [action('移除题目', onRemove)]),
    node('div', 'testbench-pair', [required.view, optional.view]),
  ], preview, [required.field, optional.field]);
  return {
    ...disclosure,
    validate() {
      const hasStandards = required.read().length || optional.read().length;
      required.field.setCustomValidity(hasStandards ? '' : message('每道题至少填写一条评分标准。')());
    },
    read: () => ({ required: required.read(), optional: optional.read() }),
  };
}

function promptModelScorerEditor(defaultModel: ModelOption, models: ModelOption[],
  onRemove: () => void, scorer?: Extract<TestbenchPromptScorer, { kind: 'model' }>) {
  const name = node('input', '', '', { required: true, maxLength: 60, value: scorer?.name ?? '' });
  const enabled = node('input', '', '', { type: 'checkbox', checked: scorer?.enabled ?? true });
  const model = modelEditor(scorer?.model ?? defaultModel, models);
  const { questions, addQuestion, view: bank } = questionBank(scorer?.questions ?? [],
    '所有题目会合并为一次会话，评价本次运行的起始提示词。', promptQuestionEditor);
  return {
    name,
    view: scorerDisclosure(name, enabled, [
      node('div', 'testbench-scorer-fields', [
        labeled('提示词打分器名称', name, 'prompt-field'),
        node('div', 'testbench-scorer-actions', [
          node('label', 'testbench-scorer-toggle', [enabled, node('span', '', message('启用'))]),
          action('移除提示词打分器', onRemove),
        ]),
      ]),
      model.view,
      bank,
    ]),
    validate(names: Set<string>) {
      const normalized = name.value.trim().normalize('NFC');
      let error = '';
      if (!normalized || [...normalized].length > 60 || /[\p{Cc}]/u.test(normalized)) error = '请输入 1 到 60 个字符的提示词打分器名称。';
      else if (names.has(normalized)) error = '提示词打分器名称不能重复。';
      names.add(normalized);
      name.setCustomValidity(error ? message(error)() : '');
      model.validate();
      for (const question of questions) question.validate();
      return questions.size ? undefined : addQuestion;
    },
    read: () => ({ kind: 'model' as const, name: name.value, enabled: enabled.checked, model: model.read(),
      questions: [...questions].map(question => question.read()) }),
  };
}

function builtinPromptScorerEditor(definition: (typeof TESTBENCH_BUILTIN_PROMPT_SCORERS)[number], initial?: TestbenchPromptScorer) {
  const entry = initial ?? definition;
  const enabled = node('input', '', '', { type: 'checkbox', checked: entry.enabled });
  if (entry.kind === 'length') {
    const config = entry as Extract<TestbenchPromptScorer, { kind: 'length' }>;
    const min = node('input', '', '', { type: 'number', min: '0', max: '20000', value: String(config.minLength), required: true });
    const max = node('input', '', '', { type: 'number', min: '0', max: '20000', value: String(config.maxLength), required: true });
    return {
      name: entry.name,
      enabled,
      view: scorerDisclosure(entry.name, enabled, [
        node('div', 'testbench-scorer-toolbar', [
          node('p', 'settings-hint', message('按 Unicode 非空白字符计数；区间内 100 分，每超出 1 字扣 1 分。')),
          node('label', 'testbench-scorer-toggle', [enabled, node('span', '', message('启用'))]),
        ]),
        node('div', 'testbench-pair', [labeled('最小字数', min), labeled('最大字数', max)]),
      ]),
      validate() {
        const valid = min.value !== '' && max.value !== '' && Number.isInteger(min.valueAsNumber) && Number.isInteger(max.valueAsNumber)
          && min.valueAsNumber >= 0 && max.valueAsNumber <= 20_000 && min.valueAsNumber <= max.valueAsNumber;
        max.setCustomValidity(valid ? '' : message('请输入 0 到 20,000 之间且最小不超过最大的整数。')());
      },
      read: () => ({ kind: 'length' as const, name: entry.name, enabled: enabled.checked,
        minLength: min.valueAsNumber, maxLength: max.valueAsNumber }),
    };
  }
  return {
    name: entry.name,
    enabled,
    view: scorerDisclosure(entry.name, enabled, [
      node('div', 'testbench-scorer-toolbar', [
        node('p', 'settings-hint', message('检查句长、段落、指令密度和负面约束密度。')),
        node('label', 'testbench-scorer-toggle', [enabled, node('span', '', message('启用'))]),
      ]),
    ]),
    validate() {},
    read: () => ({ kind: 'readability' as const, name: entry.name, enabled: enabled.checked }),
  };
}

export function promptScorerForm(config: TestbenchPromptScorer[], defaultModel: ModelOption,
  models: ModelOption[], systemPrompt: string) {
  const builtins = TESTBENCH_BUILTIN_PROMPT_SCORERS.map(definition =>
    builtinPromptScorerEditor(definition, config.find(scorer => scorer.kind === definition.kind)));
  const modelsList = node('div', 'testbench-scorer-list');
  const scorers = new Set<ReturnType<typeof promptModelScorerEditor>>();
  const addScorer = action('添加模型提示词打分器', () => {
    const entry = add();
    entry.view.open = true;
    entry.name.focus();
  });
  function add(scorer?: Extract<TestbenchPromptScorer, { kind: 'model' }>) {
    const editor = promptModelScorerEditor(defaultModel, models, () => {
      scorers.delete(editor);
      editor.view.remove();
      addScorer.focus();
    }, scorer);
    scorers.add(editor);
    modelsList.append(editor.view);
    return editor;
  }
  for (const scorer of config) {
    if (scorer.kind === 'model') add(scorer);
  }
  return {
    view: node('section', 'testbench-scorer-section', [
      scorerHeading('提示词打分器', '每轮只评价起始提示词一次。', addScorer),
      node('div', 'testbench-scorer-builtins', builtins.map(scorer => scorer.view)),
      modelsList,
      node('details', 'bench-settings testbench-scorer-system', [node('summary', '', message('固定提示词评分系统提示词')),
        node('div', 'testbench-result-text', systemPrompt)]),
    ]),
    validate() {
      const names = new Set<string>();
      for (const scorer of builtins) {
        names.add(scorer.name);
        scorer.validate();
      }
      let missingQuestion: HTMLButtonElement | undefined;
      for (const scorer of scorers) {
        const addQuestion = scorer.validate(names);
        missingQuestion ??= addQuestion;
      }
      return missingQuestion;
    },
    read: () => [...builtins.map(scorer => scorer.read()), ...[...scorers].map(scorer => scorer.read())],
  };
}
