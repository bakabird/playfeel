import { PROMPT_REQUEST_VARIABLES, PROMPT_TEMPLATE_KEYS, PROMPT_TEMPLATES_PATH } from '../contracts.js';
import type { PromptTemplateSettings } from '../contracts.js';
import { element, node, showLine } from './dom.js';
import { initializeLanguage, message } from './i18n.js';
import { bindSettings } from './settings-form.js';

initializeLanguage();

const form = element<HTMLFormElement>('prompt-form');
const fields = element<HTMLFieldSetElement>('prompt-fields');
const save = element<HTMLButtonElement>('save-prompts');
const status = element('prompt-status');
const error = element('prompt-error');
let current: PromptTemplateSettings | undefined;
let saving = false;
const editorTypes = [
  { values: 'templates', defaults: 'defaults', prefix: 'prompt-', restorePrefix: 'restore-' },
  { values: 'requests', defaults: 'defaultRequests', prefix: 'request-', restorePrefix: 'restore-request-' },
] as const;
const editors = PROMPT_TEMPLATE_KEYS.flatMap(key => editorTypes.map(({ values, defaults, prefix, restorePrefix }) => ({
  key, values, defaults,
  field: element<HTMLTextAreaElement>(prefix + key), restore: element<HTMLButtonElement>(restorePrefix + key),
})));

function updateControls() {
  fields.disabled = !current || saving;
  save.disabled = fields.disabled || !editors.some(({ key, values, field }) => field.value !== current?.[values][key]);
  for (const { key, defaults, field, restore } of editors) restore.disabled = field.value === current?.[defaults][key];
}

for (const { key, values, defaults, field, restore } of editors) {
  field.addEventListener('input', () => {
    updateControls();
    showLine(status);
  });
  restore.addEventListener('click', () => {
    if (!current) return;
    field.value = current[defaults][key];
    field.focus();
    updateControls();
    showLine(error);
    showLine(status, values === 'requests' ? '已填入默认请求内容，保存后生效。' : '已填入默认提示词，保存后生效。');
  });
  if (values !== 'requests') continue;
  const list = element('request-' + key + '-variables');
  const variables: [string, string][] = Object.entries(PROMPT_REQUEST_VARIABLES[key]);
  if (key === 'commentary') variables.push(['observation:json', '研究物料阅读指令（JSON 字符串）']);
  for (const [name, description] of variables) {
    const token = '{{' + name + '}}';
    const button = node('button', 'button button-quiet', [node('code', '', token)], { type: 'button' });
    button.addEventListener('click', () => {
      field.setRangeText(token, field.selectionStart, field.selectionEnd, 'end');
      field.focus();
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    list.append(node('li', '', [button, node('span', '', message(description))]));
  }
}

bindSettings<PromptTemplateSettings>(form, PROMPT_TEMPLATES_PATH, {
  status, error,
  saving: '正在保存提示词模板…', saved: '提示词模板已保存。',
  saveError: '无法保存提示词模板，请重试。', loadError: '无法读取提示词模板，请刷新后重试。',
  busy(value) {
    saving = value;
    updateControls();
  },
  render(data) {
    current = data;
    for (const { key, values, field } of editors) field.value = data[values][key];
    updateControls();
  },
  readDraft() {
    if (save.disabled) return;
    const draft = (values: 'templates' | 'requests') => Object.fromEntries(editors.filter(editor => editor.values === values)
      .map(({ key, field }) => [key, field.value]));
    return { templates: draft('templates'), requests: draft('requests') };
  },
});
