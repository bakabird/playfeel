import { EXPERIMENTS_PATH } from '../experiments.js';
import type { ExperimentState } from '../experiments.js';
import { element, node } from './dom.js';
import { fetchJson } from './http.js';
import { message, setText } from './i18n.js';
import type { LocalizedText } from './i18n.js';

export type Child = LocalizedText | Node | false | undefined;
export type Action = () => void | Promise<void>;
export type Screen = 'sets' | 'create' | 'runs' | 'blind' | 'results';
export const view = element('experiment-view');
export const modal = element<HTMLDialogElement>('experiment-dialog');
const status = element('experiment-status');
const alert = element('experiment-error');
const feedback = element('experiment-toast');
let toastTimer: number | undefined;

export const copy = (value: LocalizedText) => typeof value === 'string' ? message(value) : value;
export const literal = (value: string) => () => value;

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, ...children: Child[]) {
  const target = node(tag, className);
  for (const child of children) {
    if (child === false || child === undefined) continue;
    if (child instanceof Node || typeof child === 'string' && !/\p{Script=Han}/u.test(child)) target.append(child);
    else if (children.length === 1) setText(target, copy(child));
    else target.append(node('span', '', copy(child)));
  }
  return target;
}

export const box = (style: string, ...children: Child[]) => el('div', style, ...children);
export const card = (...children: Child[]) => el('section', 'panel pad', ...children);
export const pill = (text: LocalizedText, style = '') => el('span', 'pill ' + style, text);
export const sub = (text: LocalizedText, style = '') => el('small', style, text);
export const letter = (index: number) => String.fromCharCode(65 + index);
export const metric = (value: string | number, label: string) => box('metric', String(value), sub(label));
export const line = () => el('hr', 'line');
export const title = (heading: string, text: string, ...actions: Child[]) =>
  box('top', box('', el('h2', '', heading), el('p', '', text)), box('actions', ...actions));
export const titleRow = (label: string, ...actions: Child[]) => box('between sub', el('h3', '', label), ...actions);

const paths = {
  plus: 'M12 5v14M5 12h14',
  close: 'm6 6 12 12M6 18 18 6',
  film: 'M3 4h18v16H3zM7 4v16M17 4v16M3 9h4m10 0h4M3 15h4m10 0h4',
  lock: 'M5 11h14v10H5zM8 11V7a4 4 0 0 1 8 0v4m-4 4v2',
  eye: 'M2 12Q12 -3 22 12Q12 27 2 12ZM9 12a3 3 0 1 0 6 0a3 3 0 1 0-6 0',
  split: 'M4 6h16l-4-4m4 4-4 4M20 18H4l4-4m-4 4 4 4',
  hide: 'M3 3l18 18M10 5q6-1 12 7l-3 4M5 7l-3 5q7 10 15 6m-7-8a3 3 0 0 0 4 4',
  flow: 'M4 3h6v5H4zM14 16h6v5h-6zM7 8v10h7M10 5h7v6m-3-3 3 3 3-3',
  box: 'm12 2 9 5v10l-9 5-9-5V7zM3 7l9 5 9-5M12 12v10',
  check: 'm4 12 5 5L20 6',
  play: 'M6 4l13 8-13 8z',
  pause: 'M8 5v14M16 5v14',
};

export function icon(name: keyof typeof paths) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', 'ico');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', paths[name]);
  svg.append(path);
  return svg;
}

export function failure(error?: unknown) {
  const target = modal.open ? element('experiment-modal-error') : alert;
  target.hidden = !error;
  setText(target, message(error ? error instanceof Error ? error.message : '操作失败，请重试。' : ''));
  if (error) target.scrollIntoView({ block: 'nearest' });
}

export function busy(active: boolean) {
  status.hidden = !active;
  view.setAttribute('aria-busy', String(active));
}

export function toast(text: string) {
  clearTimeout(toastTimer);
  setText(feedback, message(text));
  toastTimer = window.setTimeout(() => { setText(feedback, ''); }, 3300);
}

export function button(text: string, action: Action, style = 'btn', mark?: keyof typeof paths) {
  const control = el('button', style, mark && icon(mark), text);
  control.type = 'button';
  control.onclick = async () => {
    failure();
    try {
      const work = action();
      if (work) {
        control.disabled = true;
        try { await work; } finally { control.disabled = false; }
      }
    } catch (error) {
      failure(error);
    }
  };
  return control;
}

export const link = (text: string, action: Action) => button(text, action, 'link');

export function choice(label: LocalizedText, options: readonly LocalizedText[], current: number, apply: (index: number) => void) {
  const select = el('select', '');
  setText(select, copy(label), 'aria-label');
  for (const [index, item] of options.entries()) select.add(node('option', '', copy(item), { value: String(index) }));
  select.selectedIndex = current;
  select.onchange = () => apply(select.selectedIndex);
  return select;
}

export function check(label: LocalizedText, checked: boolean, apply: (value: boolean) => void) {
  const input = node('input', '', '', { type: 'checkbox', checked });
  setText(input, copy(label), 'aria-label');
  input.onchange = () => apply(input.checked);
  return input;
}

export function segment(labels: readonly string[], selected: number, update: (index: number) => void) {
  return box('seg', ...labels.map((label, i) => {
    const item = button(label, () => update(i), selected === i ? 'on' : '');
    item.setAttribute('aria-pressed', String(selected === i));
    return item;
  }));
}

export function table(headers: Child[], rows: Child[][], matrix = false) {
  return box(matrix ? 'matrix mt' : 'wrap mt', el('table', matrix ? 'checktable' : '',
    el('thead', '', el('tr', '', ...headers.map(text => el('th', '', text)))),
    el('tbody', '', ...rows.map(row => el('tr', '', ...row.map(value => el('td', '', value)))))));
}

export function dialog(title: LocalizedText, content: Child[], actions: Child[] = [], wide = false) {
  const error = node('p', 'error-text', '', { id: 'experiment-modal-error', role: 'alert', hidden: true });
  const close = () => modal.close();
  const cross = button('', close, 'iconbtn', 'close');
  setText(cross, message('关闭'), 'aria-label');
  modal.classList.toggle('wide-dialog', wide);
  modal.replaceChildren(box('dhead between', node('h2', '', copy(title), { id: 'experiment-dialog-title' }), cross),
    box('dbody read', ...content), box('dfoot flex', error, button(actions.length ? '取消' : '关闭', close), ...actions));
  if (!modal.open) modal.showModal();
  modal.scrollTop = 0;
}

modal.addEventListener('close', () => { if (!modal.open) modal.replaceChildren(); });

export function read<T>(route = '', signal?: AbortSignal) {
  return fetchJson<T>(EXPERIMENTS_PATH + route, '无法读取测试台，请刷新重试。', { signal });
}

export interface Bench {
  beforeLeave?: () => Promise<void> | undefined;
  state: ExperimentState;
  go: (screen: Screen, id?: string) => void;
  refresh: () => void;
  save: (path: string, payload?: unknown) => Promise<void>;
}
