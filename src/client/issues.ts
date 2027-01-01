import { ANALYSIS_JOB_ID, ISSUE_NOTE_LIMIT, problemScopeLabel } from '../contracts.js';
import type { IssueEditorData, IssueEditorItem } from '../contracts.js';
import { element, node, showLine } from './dom.js';
import { ApiError, fetchJson } from './http.js';
import { initializeLanguage, message, setText } from './i18n.js';
import { renderText } from './report-reader.js';

initializeLanguage();

const params = new URLSearchParams(location.search);
const analysis = params.get('analysis') ?? '';
const endpoint = '/api/issue-pages/' + analysis;
const loading = element('issues-loading');
const workspace = element('issues-workspace');
const list = element('issues-list');
const all = element<HTMLInputElement>('issues-all');
const save = element<HTMLButtonElement>('issues-save');
const preview = element<HTMLAnchorElement>('issues-preview');
const download = element<HTMLAnchorElement>('issues-download');
const dialog = element<HTMLDialogElement>('issue-image-dialog');
const enlarged = element<HTMLImageElement>('issue-image');
const original = element<HTMLAnchorElement>('issue-original');
const imageCaption = element('issue-image-caption');
const link = element<HTMLButtonElement>('issues-copy');
const markdown = element<HTMLButtonElement>('issues-markdown');
const revoke = element<HTMLButtonElement>('issues-revoke');
const status = element('issues-status');
const error = element('issues-action-error');
const manual = element<HTMLTextAreaElement>('issues-manual-copy');
const conflict = '问题页已更新或停止分享，请刷新后重试。';
let data: IssueEditorData;
let rows: ReturnType<typeof row>[] = [];
let dirty = false;
let busy = false;
let stale = false;

function screenshots(item: IssueEditorItem, index: number) {
  const shots = item.images.map((src, i) => {
    const label = message('问题 {n} · 截图 {i}', { n: index + 1, i: i + 1 });
    const image = node('img', '', '', { src, loading: 'lazy', decoding: 'async' });
    setText(image, label, 'alt');
    const button = node('button', 'issue-shot', [image], { type: 'button' });
    button.setAttribute('aria-haspopup', 'dialog');
    setText(button, message('放大查看 · {image}', { image: label }), 'aria-label');
    image.onerror = () => {
      button.replaceWith(node('p', 'issue-missing', message('截图不可用')));
    };
    button.onclick = () => {
      setText(imageCaption, label);
      setText(enlarged, label, 'alt');
      original.href = enlarged.src = src;
      dialog.showModal();
    };
    return button;
  });
  const content: HTMLElement[] = [];
  if (shots.length) content.push(node('div', 'issue-shots', shots));
  if (!shots.length || item.missingImages) {
    content.push(node('p', 'issue-missing', shots.length
      ? message('另有 {count} 张截图不可用。', { count: item.missingImages })
      : message('此问题没有可用截图，将仅分享文字。')));
  }
  return content;
}

function row(item: IssueEditorItem, index: number) {
  const checkbox = node('input', '', '', { type: 'checkbox', checked: item.selected });
  const heading = node('label', 'issue-check', [
    checkbox, node('span', 'issue-number', String(index + 1).padStart(2, '0')), node('span', '', item.title),
  ]);
  const scope = problemScopeLabel(item.scope);
  const meta = node('div', 'problem-heading');
  if (scope) meta.append(node('span', 'problem-scope', message(scope)));
  meta.append(node('span', 'problem-type', item.type));
  const note = node('textarea', '', '', { rows: 2, maxLength: ISSUE_NOTE_LIMIT, value: item.note });
  setText(note, message('问题 {n} 的补充说明', { n: index + 1 }), 'aria-label');
  setText(note, message('例如，补充复现步骤或希望 Agent 检查的内容。'), 'placeholder');
  const count = node('small');
  const caption = node('span', 'issue-note-label', [node('span', '', message('补充说明（可选）')), count]);
  const detail = node('div', 'issue-detail', [meta, renderText(item.description, 'problem'), ...screenshots(item, index),
    node('label', '', [caption, note])]);
  const card = node('article', 'card issue-item', [node('h2', '', [heading]), detail]);
  function sync() {
    detail.hidden = !checkbox.checked;
    count.textContent = note.value.length + ' / ' + ISSUE_NOTE_LIMIT;
  }
  sync();
  return { card, checkbox, note, sync, item };
}

function controls() {
  const selected = rows.filter(row => row.checkbox.checked).length;
  const locked = busy || stale;
  all.checked = selected === rows.length;
  all.indeterminate = selected > 0 && selected < rows.length;
  all.disabled = revoke.disabled = locked;
  setText(element('issues-count'), message('已选 {count} / {total}', { count: selected, total: rows.length }));
  save.hidden = !dirty;
  save.disabled = locked || !selected;
  link.hidden = dirty;
  link.disabled = markdown.disabled = locked || dirty;
  for (const anchor of [preview, download]) {
    if (locked || dirty) {
      anchor.removeAttribute('href');
      anchor.setAttribute('aria-disabled', 'true');
    } else {
      anchor.href = new URL(data.url).pathname + (anchor === download ? '.html' : '');
      anchor.removeAttribute('aria-disabled');
    }
  }
  for (const { checkbox, note } of rows) {
    checkbox.disabled = locked;
    note.readOnly = locked;
  }
}

function change() {
  dirty = rows.some(({ item, checkbox, note }) => item.selected !== checkbox.checked || item.note !== note.value);
  manual.hidden = true;
  showLine(error);
  controls();
  showLine(status, !dirty ? '' : !rows.some(row => row.checkbox.checked) ? '请至少选择一个问题。'
    : '修改尚未保存。保存后可预览、下载和复制。');
}

function show(page: IssueEditorData) {
  data = page;
  const access = element('issues-access');
  const address = new URL(page.url);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(address.hostname);
  access.toggleAttribute('data-local', local);
  showLine(access, local ? '链接仅限本机访问。跨设备分享时，请发送下载的 HTML 文件或复制 Markdown。'
    : message('能访问 {host} 的人和 Agent 都能通过链接阅读。', { host: address.host }));
  element('issues-source').textContent = page.title;
  rows = page.items.map(row);
  list.replaceChildren(...rows.map(row => row.card));
  dirty = false;
  workspace.hidden = false;
  controls();
}

async function action(callback: () => Promise<void>, fallback: string) {
  if (busy || stale) return;
  busy = true;
  controls();
  showLine(status);
  showLine(error);
  manual.hidden = true;
  try {
    await callback();
  } catch (reason) {
    stale = reason instanceof ApiError && (reason.status === 409 || reason.status === 404);
    showLine(error, stale ? conflict : reason instanceof ApiError ? reason.message : fallback);
  } finally {
    busy = false;
    controls();
  }
}

async function copy(asMarkdown: boolean) {
  let content = data.url;
  if (asMarkdown) {
    const response = await fetch(new URL(data.url).pathname + '.md', { signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw new ApiError('无法读取 Markdown，请重试。', response.status);
    content = await response.text();
  }
  try {
    await navigator.clipboard.writeText(content);
    showLine(status, asMarkdown ? '已复制 Markdown。' : '已复制只读链接。');
  } catch {
    manual.value = content;
    manual.hidden = false;
    manual.select();
    showLine(status, '请手动复制选中的内容。');
  }
}

function write(method: 'PUT' | 'DELETE') {
  const items = method === 'PUT' ? rows.map(({ item, checkbox, note }) => ({
    id: item.id, selected: checkbox.checked, note: note.value,
  })) : undefined;
  return { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ revision: data.revision, items }),
    signal: AbortSignal.timeout(15000) };
}

all.onchange = () => {
  for (const row of rows) {
    row.checkbox.checked = all.checked;
    row.sync();
  }
  change();
};
list.oninput = event => {
  const target = event.target;
  rows.find(row => row.checkbox === target || row.note === target)?.sync();
  change();
};
link.onclick = () => action(() => copy(false), '无法复制链接，请重试。');
markdown.onclick = () => action(() => copy(true), '无法读取 Markdown，请重试。');
save.onclick = () => action(async () => {
  show(await fetchJson<IssueEditorData>(endpoint, '无法保存问题页，请重试。', write('PUT')));
  showLine(status, '保存成功。原链接同步更新。');
}, '无法保存问题页，请重试。');
revoke.onclick = () => {
  if (!confirm(message('停止分享后，原链接立即失效，所有补充说明和选择都会清除。确定停止分享？')())) return;
  void action(async () => {
    await fetchJson(endpoint, '无法停止分享，请重试。', write('DELETE'));
    dirty = false;
    workspace.hidden = true;
    element('issues-stopped').hidden = false;
    history.replaceState(null, '', '/issues?analysis=' + analysis + '&stopped=1');
  }, '无法停止分享，请重试。');
};

window.addEventListener('beforeunload', event => {
  if (!dirty) return;
  event.preventDefault();
  event.returnValue = '';
});
window.addEventListener('pageshow', event => {
  if (!event.persisted || workspace.hidden) return;
  void action(async () => {
    const response = await fetch(new URL(data.url).pathname, { method: 'HEAD', signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw new ApiError('无法核对分享链接，请刷新后重试。', response.status);
  }, '无法核对分享链接，请刷新后重试。');
});

async function openEditor() {
  const failed = '无法生成问题页，请重试。';
  try {
    if (!new RegExp('^' + ANALYSIS_JOB_ID + '$').test(analysis)) {
      showLine(element('issues-error'), '请从评测报告生成问题页。');
      return;
    }
    const report = element<HTMLAnchorElement>('issues-report');
    report.href = '/?analysis=' + analysis;
    report.hidden = false;
    if (params.get('stopped') === '1') {
      element('issues-stopped').hidden = false;
      return;
    }
    show(await fetchJson<IssueEditorData>(endpoint, failed, { method: 'POST', signal: AbortSignal.timeout(120000) }));
  } catch (reason) {
    showLine(element('issues-error'), reason instanceof ApiError ? reason.message : failed);
  } finally {
    loading.hidden = true;
  }
}

void openEditor();
