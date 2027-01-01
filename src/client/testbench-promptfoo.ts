import { TESTBENCH_PATH } from '../contracts.js';
import type { PromptfooPrompt, PromptfooSelection, PromptfooWorkbench } from '../contracts.js';
import { element, node, showLine } from './dom.js';
import { ApiError, fetchJson } from './http.js';
import { message, setText } from './i18n.js';

type FormSelection = Omit<PromptfooSelection, 'prompts' | 'description'>;
type Request = { selection: FormSelection; config: unknown; activeScorers: string[] };

export function promptfooEditor(readForm: () => Request | undefined, restore: (saved: PromptfooSelection) => void,
  baseline: () => string) {
  let endpoint = '';
  let scope = new AbortController();
  const fields = element<HTMLFieldSetElement>('tuning-settings');
  const prompts = element('tuning-prompts');
  const addButton = element<HTMLButtonElement>('tuning-add-prompt');
  const toggle = element<HTMLButtonElement>('tuning-edit-yaml');
  const apply = element<HTMLButtonElement>('tuning-apply');
  const yaml = element<HTMLTextAreaElement>('tuning-yaml');
  const status = element('tuning-yaml-status');
  const error = element('tuning-yaml-error');
  const hint = element('tuning-yaml-hint');
  const promptRows = new Set<() => PromptfooPrompt>();
  let description = 'Playfeel · Promptfoo';
  let saved: PromptfooWorkbench | undefined;
  let loading = false;
  let saving = false;
  let editing = false;
  let rendered = '';
  let previewTimer: ReturnType<typeof setTimeout> | undefined;
  let previewRequest: AbortController | undefined;

  const failure = (value: unknown) => value instanceof ApiError ? value.message : '无法读取或保存 Promptfoo 配置。';
  const request = <T>(method: string, data: unknown, signal?: AbortSignal) => fetchJson<T>(endpoint,
    '无法读取或保存 Promptfoo 配置。', { method, signal, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });

  function add(prompt: PromptfooPrompt) {
    const name = node('input', '', '', { type: 'text', maxLength: 120, value: prompt.label });
    const raw = node('textarea', '', '', { rows: 4, maxLength: 20_000, spellcheck: false, value: prompt.raw });
    const enabled = node('input', '', '', { type: 'checkbox', checked: prompt.enabled });
    const read = () => ({ label: name.value, raw: raw.value, enabled: enabled.checked });
    const remove = node('button', 'button button-quiet', message('移除提示词'), { type: 'button', onclick: () => {
      promptRows.delete(read);
      row.remove();
      addButton.disabled = false;
      addButton.focus();
      refresh();
    } });
    const title = node('span', 'testbench-disclosure-title');
    const enabledStatus = node('span', 'testbench-scorer-status');
    const updateTitle = () => setText(title, name.value.trim() || message('未命名提示词'));
    const updateStatus = () => {
      setText(enabledStatus, message(enabled.checked ? '已启用' : '已停用'));
      enabledStatus.classList.toggle('is-enabled', enabled.checked);
    };
    const summary = node('summary', '', [title, enabledStatus]);
    const row = node('details', 'bench-settings testbench-scorer', [summary, node('div', 'testbench-disclosure-body', [
      node('label', 'prompt-field', [node('span', '', message('提示词名称')), name]),
      node('label', 'prompt-field', [node('span', '', message('提示词正文')), raw]),
      node('div', 'tuning-prompt-actions', [node('label', '', [enabled, node('span', '', message('启用此提示词'))]), remove]),
    ])]);
    name.addEventListener('input', updateTitle);
    enabled.addEventListener('input', updateStatus);
    for (const control of [name, raw, enabled]) control.addEventListener('input', refresh);
    updateTitle();
    updateStatus();
    promptRows.add(read);
    prompts.append(row);
    addButton.disabled = promptRows.size >= 20;
    return { name, row };
  }

  function renderPrompts(values: PromptfooPrompt[]) {
    prompts.replaceChildren();
    promptRows.clear();
    addButton.disabled = false;
    for (const prompt of values) add(prompt);
  }

  function read() {
    const form = readForm();
    if (!form) return;
    const prompts = [...promptRows].map(read => read());
    const enabled = prompts.filter(prompt => prompt.enabled);
    if (!enabled.length || enabled.some(prompt => !prompt.label.trim() || !prompt.raw.trim())
      || new Set(enabled.map(prompt => prompt.label.trim())).size !== enabled.length) {
      showLine(error, '请至少启用一个提示词，且使用不同的名称。');
      return;
    }
    return { ...form, selection: { ...form.selection, prompts, description } };
  }

  function refresh() {
    if (!saved || editing || saving) return;
    clearTimeout(previewTimer);
    previewRequest?.abort();
    toggle.disabled = apply.disabled = true;
    showLine(error);
    const input = read();
    if (!input) {
      yaml.value = '';
      showLine(status, '请启用至少一个可运行的测试用例。');
      return;
    }
    const controller = new AbortController();
    previewRequest = controller;
    previewTimer = setTimeout(async () => {
      showLine(status, '正在生成 YAML…');
      try {
        const result = await request<Pick<PromptfooWorkbench, 'yaml' | 'path'>>('POST', input, controller.signal);
        if (controller.signal.aborted) return;
        rendered = yaml.value = result.yaml;
        toggle.disabled = apply.disabled = false;
        showLine(status, result.yaml === saved?.yaml ? message('已应用到 {path}', { path: result.path }) : '有待应用的配置。');
      } catch (value) {
        if (controller.signal.aborted) return;
        yaml.value = '';
        showLine(status);
        showLine(error, failure(value));
      }
    }, 300);
  }

  function setEditing(next: boolean) {
    editing = next;
    fields.disabled = loading || editing || saving;
    yaml.readOnly = !editing || saving;
    hint.hidden = !editing;
    setText(toggle, message(editing ? '返回表单' : '编辑 YAML'));
  }

  toggle.addEventListener('click', () => {
    yaml.value = rendered;
    showLine(error);
    setEditing(!editing);
    if (editing) yaml.focus();
  });

  apply.addEventListener('click', async () => {
    if (!saved || saving) return;
    const input = read();
    if (!input) return;
    const { signal } = scope;
    saving = true;
    setEditing(editing);
    apply.disabled = toggle.disabled = true;
    showLine(error);
    showLine(status, '正在应用 Promptfoo 配置…');
    try {
      const result = await request<PromptfooWorkbench>('PUT', { ...input, revision: saved.revision,
        ...(editing ? { yaml: yaml.value } : {}) }, signal);
      if (signal.aborted) return;
      saved = result;
      if (editing && saved.selection) {
        renderPrompts(saved.selection.prompts);
        description = saved.selection.description;
      }
      rendered = yaml.value = saved.yaml;
      setEditing(false);
      showLine(status, message('已应用到 {path}', { path: saved.path }));
    } catch (value) {
      if (signal.aborted) return;
      showLine(status);
      showLine(error, failure(value));
    } finally {
      if (!signal.aborted) {
        saving = false;
        setEditing(editing);
        apply.disabled = toggle.disabled = false;
      }
    }
  });

  addButton.addEventListener('click', () => {
    const entry = add({ label: '', raw: '', enabled: true });
    entry.row.open = true;
    entry.name.focus();
    refresh();
  });

  return { refresh, select(testId: string, title: string) {
    scope.abort();
    scope = new AbortController();
    clearTimeout(previewTimer);
    previewRequest?.abort();
    endpoint = TESTBENCH_PATH + '/promptfoo/' + encodeURIComponent(testId);
    description = 'Playfeel · ' + title;
    saved = undefined;
    loading = saving = false;
    rendered = yaml.value = '';
    renderPrompts([]);
    setEditing(false);
    toggle.disabled = apply.disabled = true;
    showLine(status);
    showLine(error);
  }, async open() {
    if (saved || loading) return;
    const { signal } = scope;
    loading = fields.disabled = true;
    showLine(error);
    try {
      const result = await fetchJson<PromptfooWorkbench>(endpoint, '无法读取或保存 Promptfoo 配置。', { signal });
      if (signal.aborted) return;
      saved = result;
      if (saved.selection) {
        const selection = saved.selection;
        description = selection.description;
        renderPrompts(selection.prompts);
        restore(selection);
      } else {
        renderPrompts([{ label: message('基线')(), raw: baseline(), enabled: true }]);
        refresh();
      }
    } catch (value) {
      if (!signal.aborted) showLine(error, failure(value));
    } finally {
      if (!signal.aborted) loading = fields.disabled = false;
    }
  } };
}
