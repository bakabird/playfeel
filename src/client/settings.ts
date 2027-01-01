import { element, node, option, showLine } from './dom.js';
import {
  DEFAULT_THINKING_LEVEL, isModelId, MAX_MODEL_ALIAS_LENGTH, MAX_MODEL_ID_LENGTH, MAX_MODEL_OPTIONS, MODEL_SETTINGS_PATH,
} from '../contracts.js';
import type { ModelAlias, ModelSettings, ThinkingLevel } from '../contracts.js';
import { modelCapabilities } from './http.js';
import { bindSettings } from './settings-form.js';
import { tierModelFields } from './tier-models.js';
import { initializeLanguage, message } from './i18n.js';

initializeLanguage();

const form = element<HTMLFormElement>('model-form');
const fields = element<HTMLFieldSetElement>('model-fields');
const rows = element('model-rows');
const empty = element<HTMLElement>('model-empty');
const add = element<HTMLButtonElement>('add-model');
const save = element<HTMLButtonElement>('save-models');
const status = element<HTMLElement>('settings-status');
const errorLine = element<HTMLElement>('settings-error');
const defaultModel = element<HTMLElement>('default-model');
const defaultId = element<HTMLInputElement>('default-model-id');
type ThinkingField = {
  select: HTMLSelectElement;
  note: HTMLElement;
  allowed?: { group: HTMLFieldSetElement; selected: ThinkingLevel[]; saved: ThinkingLevel[] };
  savedModelId?: string;
  savedLevel?: ThinkingLevel;
  choice?: ThinkingLevel;
  input?: string[];
  verified: boolean;
  canSave: boolean;
  timer?: number;
  request?: AbortController;
};
const defaultThinking = thinkingField(element<HTMLSelectElement>('default-thinking'),
  element<HTMLElement>('default-thinking-note'));
const drafts = new Map<HTMLElement, { id: string; alias: HTMLInputElement; modelId: HTMLInputElement; thinking: ThinkingField }>();
const tiers = tierModelFields(updateControls);
let modelsLoaded = false;
let saving = false;
let noteIndex = 0;

function updateControls() {
  fields.disabled = !modelsLoaded || saving;
  defaultId.disabled = fields.disabled;
  defaultThinking.select.disabled = fields.disabled || !defaultThinking.verified;
  add.disabled = fields.disabled || drafts.size >= MAX_MODEL_OPTIONS;
  if (!modelsLoaded) return;
  const modelId = defaultId.value.trim();
  const valid = tiers.render({
    id: '', modelId, alias: modelId.split('/').at(-1) || '—', thinkingLevel: defaultThinking.choice, levels: [],
  }, Array.from(drafts.values(), row => ({
    id: row.id, alias: row.alias.value.trim(), modelId: row.modelId.value.trim(),
    thinkingLevel: row.thinking.choice, levels: row.thinking.allowed!.selected, input: row.thinking.input,
  })), fields.disabled);
  save.disabled = !valid || fields.disabled || !defaultThinking.canSave || !defaultThinking.select.value
    || [...drafts.values()].some(row => !row.thinking.canSave || !row.thinking.select.value);
  empty.hidden = !modelsLoaded || drafts.size > 0;
}

function thinkingField(select: HTMLSelectElement, note: HTMLElement, model?: ModelAlias, group?: HTMLFieldSetElement): ThinkingField {
  const field: ThinkingField = {
    select, note, savedModelId: model?.modelId, savedLevel: model?.thinkingLevel,
    choice: model?.thinkingLevel, verified: false, canSave: false,
    allowed: group ? { group, selected: model?.allowedThinkingLevels ?? [], saved: model?.allowedThinkingLevels ?? [] } : undefined,
  };
  select.addEventListener('change', () => {
    field.choice = select.value as ThinkingLevel;
    showLine(note);
    updateControls();
  });
  return field;
}

function stopThinkingLookup(field: ThinkingField) {
  window.clearTimeout(field.timer);
  field.request?.abort();
}

function preferredLevel(levels: readonly ThinkingLevel[]): ThinkingLevel | undefined {
  return levels.includes(DEFAULT_THINKING_LEVEL) ? DEFAULT_THINKING_LEVEL : levels[0];
}

function renderAllowedLevels(field: ThinkingField, allowed: NonNullable<ThinkingField['allowed']>, levels: ThinkingLevel[]) {
  const choices = levels.map(level => ({ level, box: node('input', '', '', { type: 'checkbox', value: level }) }));
  const retained = choices.filter(({ level }) => allowed.selected.includes(level));
  if (!retained.length) choices.find(({ level }) => level === preferredLevel(levels))!.box.checked = true;
  for (const { box } of retained) box.checked = true;

  function sync() {
    allowed.selected = choices.filter(({ box }) => box.checked).map(({ level }) => level);
    const selected = allowed.selected;
    const current = field.choice;
    field.choice = current && selected.includes(current) ? current : preferredLevel(selected);
    field.select.replaceChildren(...selected.map(level => new Option(level, level)));
    field.select.value = field.choice ?? '';
    field.select.disabled = selected.length < 2;
    field.canSave = selected.length > 0;
    showLine(field.note, field.canSave ? '' : '请至少开放一个 Thinking Level。');
    updateControls();
  }
  for (const { box } of choices) box.addEventListener('change', sync);
  allowed.group.replaceChildren(node('legend', '', message('开放档位')), ...choices.map(({ level, box }) =>
    node('label', '', [box, node('span', '', level)])));
  allowed.group.hidden = false;
  sync();
}

function loadThinkingLevels(field: ThinkingField, modelId: string, debounce = false) {
  stopThinkingLookup(field);
  const request = new AbortController();
  field.request = request;
  field.input = undefined;
  field.verified = field.canSave = false;
  field.select.disabled = true;
  field.select.replaceChildren();
  if (field.allowed) field.allowed.group.hidden = true;
  if (!isModelId(modelId)) {
    showLine(field.note, modelId ? '请输入完整的模型 ID，格式为 provider/model-id。' : '');
    updateControls();
    return;
  }
  showLine(field.note, '正在从 OMP 读取可用档位…');
  updateControls();
  field.timer = window.setTimeout(async () => {
    try {
      const { thinkingLevels: levels, input } = await modelCapabilities(modelId, request.signal);
      if (request.signal.aborted) return;
      field.input = input;
      if (field === defaultThinking && (!input.includes('image') || !input.includes('text'))) {
        showLine(field.note, '默认模型须同时支持图像和文本输入。');
        return;
      }
      if (!levels.length) {
        field.select.replaceChildren(option(message('无可选档位'), 'off', true));
        field.choice = 'off';
        if (field.allowed) {
          field.allowed.selected = ['off'];
        }
        showLine(field.note, 'OMP 报告此模型没有可选档位。');
        field.canSave = true;
        updateControls();
        return;
      }
      if (field.allowed) {
        renderAllowedLevels(field, field.allowed, levels);
        return;
      }
      const wanted = field.choice ?? preferredLevel(levels) ?? DEFAULT_THINKING_LEVEL;
      field.select.replaceChildren(...levels.map(level => new Option(level, level)));
      if (levels.includes(wanted)) {
        field.select.value = field.choice = wanted;
        showLine(field.note);
      } else {
        const placeholder = option(message('请选择档位'), '', true);
        placeholder.disabled = true;
        field.select.prepend(placeholder);
        field.select.value = '';
        showLine(field.note, message('原档位 {level} 不可用，请重新选择。', { level: wanted }));
      }
      field.verified = field.canSave = true;
      field.select.disabled = false;
    } catch {
      if (request.signal.aborted) return;
      if (field.savedModelId === modelId && field.savedLevel) {
        field.select.replaceChildren(new Option(field.savedLevel, field.savedLevel, true, true));
        field.choice = field.savedLevel;
        if (field.allowed) field.allowed.selected = field.allowed.saved;
        field.canSave = true;
      }
      showLine(field.note, 'OMP 无法读取此模型的能力。请检查模型 ID 和 OMP 配置。');
    }
    updateControls();
  }, debounce ? 350 : 0);
}

function field(copy: string, value: string, limit: number) {
  const input = node('input', '', '', { type: 'text', required: true, autocomplete: 'off', maxLength: limit, value });
  return { label: node('label', '', [node('span', '', message(copy)), input]), input };
}

function addRow(model?: ModelAlias) {
  const row = node('div', 'model-row');
  const alias = field('模型别名', model?.alias ?? '', MAX_MODEL_ALIAS_LENGTH);
  const modelId = field('模型 ID', model?.modelId ?? '', MAX_MODEL_ID_LENGTH);
  modelId.input.spellcheck = false;
  modelId.input.autocapitalize = 'none';
  modelId.input.className = 'model-id-input';
  const note = node('p', 'model-thinking-note', '', { id: 'model-thinking-note-' + ++noteIndex });
  note.setAttribute('role', 'status');
  const thinkingLevel = node('select');
  thinkingLevel.setAttribute('aria-describedby', note.id);
  const thinkingLabel = node('label', '', [node('span', '', message('默认档位')), thinkingLevel]);
  const allowed = node('fieldset', 'model-allowed-levels', [], { hidden: true });
  const thinking = thinkingField(thinkingLevel, note, model, allowed);
  alias.input.addEventListener('input', updateControls);
  modelId.input.addEventListener('input', () => loadThinkingLevels(thinking, modelId.input.value.trim(), true));
  const remove = node('button', 'button button-quiet', message('移除'), {
    type: 'button',
    onclick() {
      stopThinkingLookup(thinking);
      drafts.delete(row);
      row.remove();
      updateControls();
      add.focus();
    },
  });
  row.append(alias.label, modelId.label, node('div', '', [allowed, thinkingLabel, note]), remove);
  drafts.set(row, { id: model?.id ?? 'new-' + noteIndex, alias: alias.input, modelId: modelId.input, thinking });
  rows.append(row);
  loadThinkingLevels(thinking, modelId.input.value.trim());
  return alias.input;
}

function render(data: ModelSettings) {
  modelsLoaded = false;
  tiers.load(data.tierDefaults);
  defaultId.value = data.defaultModelId;
  defaultThinking.savedModelId = data.defaultModelId;
  defaultThinking.savedLevel = defaultThinking.choice = data.defaultThinkingLevel;
  loadThinkingLevels(defaultThinking, data.defaultModelId);
  defaultModel.hidden = false;
  for (const row of drafts.values()) stopThinkingLookup(row.thinking);
  drafts.clear();
  rows.replaceChildren();
  for (const model of data.models) addRow(model);
  modelsLoaded = true;
  updateControls();
}

form.addEventListener('input', () => showLine(status, '修改尚未保存。'));
defaultId.addEventListener('input', () => loadThinkingLevels(defaultThinking, defaultId.value.trim(), true));

add.addEventListener('click', () => {
  if (add.disabled) return;
  const input = addRow();
  updateControls();
  input.focus();
  showLine(status);
});

bindSettings<ModelSettings>(form, MODEL_SETTINGS_PATH, {
  status, error: errorLine, render,
  saving: '正在保存设置…', saved: '模型设置已保存。',
  saveError: '无法保存模型设置，请重试。', loadError: '无法读取模型设置，请刷新后重试。',
  busy(value) {
    saving = value;
    updateControls();
  },
  readDraft() {
    if (save.disabled) return;
    return {
      models: Array.from(drafts.values(), row => ({
        ...(row.id.startsWith('new-') ? { draftId: row.id } : { id: row.id }),
        alias: row.alias.value, modelId: row.modelId.value, thinkingLevel: row.thinking.select.value,
        allowedThinkingLevels: row.thinking.allowed?.selected,
      })),
      defaultThinkingLevel: defaultThinking.select.value, defaultModelId: defaultId.value.trim(),
      tierDefaults: tiers.value,
    };
  },
});
