import { message, setText } from './i18n.js';
import type { LocalizedText } from './i18n.js';
import type { EventEntry, GameplayMaterial, RecognitionEntry, RecognitionMaterial, ThinkingLevel } from '../contracts.js';

export function element<T extends HTMLElement = HTMLElement>(id: string) {
  const target = document.getElementById(id);
  if (!target) throw new Error('Missing page element: ' + id);
  return target as T;
}

export function node<K extends keyof HTMLElementTagNameMap>(tag: K, className = '',
  content: LocalizedText | Node[] = '', properties?: Partial<NoInfer<HTMLElementTagNameMap[K]>>): HTMLElementTagNameMap[K] {
  const target = Object.assign(document.createElement(tag), properties);
  if (className) target.className = className;
  if (Array.isArray(content)) target.append(...content);
  else setText(target, content);
  return target;
}

export function showLine(target: HTMLElement, copy: LocalizedText = '') {
  target.hidden = !copy;
  setText(target, typeof copy === 'string' && copy ? message(copy) : copy);
}

export { timeLabel } from '../contracts.js';

export function loadOnOpen(panel: HTMLDetailsElement, load: () => boolean | Promise<boolean | undefined>) {
  let loading = false;
  async function refresh() {
    if (!panel.open || loading) return;
    loading = true;
    try {
      const complete = await load();
      if (complete) panel.removeEventListener('toggle', refresh);
    } finally {
      loading = false;
    }
  }
  panel.addEventListener('toggle', refresh);
}

export function option(copy: LocalizedText, value: string, selected = false) {
  const target = new Option('', value, selected, selected);
  setText(target, copy);
  return target;
}

export const sampledPhases = { before: '前段采样', during: '中段采样', after: '后段采样' };

export function eventSamplingNote(entry: EventEntry) {
  return node('p', 'settings-hint', message(entry.evidenceMode === 'sampled'
    ? '离散采样 · 仅反映所取帧的状态，无法确认帧间过程。'
    : '连续取帧 · 已读取该区间内的每一帧。'));
}

export function roleQuote({ quote, sourceEntryId }: Exclude<RecognitionEntry['role'], '未知'>) {
  return sourceEntryId ? message('功能或角色引文（来自 {id} 的同帧转录） · {quote}', { id: sourceEntryId, quote })
    : message('功能或角色引文（模型转录） · {quote}', { quote });
}

export function materialAdjustments(counts: RecognitionMaterial['adjustments'] | GameplayMaterial['adjustments']) {
  if (!counts) return [];
  const notes: (() => string)[] = [];
  if ('droppedRules' in counts) {
    if (counts.droppedRules) notes.push(message('已排除 {count} 条规则', { count: counts.droppedRules }));
    if (counts.unknownRules) notes.push(message('{count} 条规则因证据不足改为未知', { count: counts.unknownRules }));
    if (counts.droppedReferences) notes.push(message('已移除 {count} 处错帧引用', { count: counts.droppedReferences }));
  } else {
    if (counts.droppedEntries) notes.push(message('已略过 {count} 个条目', { count: counts.droppedEntries }));
    if (counts.droppedObservations) notes.push(message('已略过 {count} 条观察', { count: counts.droppedObservations }));
    if (counts.unknownRoles) notes.push(message('{count} 项角色或功能改为未知', { count: counts.unknownRoles }));
    if (counts.unknownTeachings) notes.push(message('{count} 条教学信息改为未知', { count: counts.unknownTeachings }));
  }
  return notes.length ? [node('p', 'settings-hint', () => notes.map(note => note()).join(' · '))] : [];
}

export function renderThinkingOptions(select: HTMLSelectElement, levels: readonly ThinkingLevel[], current?: ThinkingLevel) {
  select.replaceChildren(...levels.map(level => new Option(level, level)));
  if (current && !levels.includes(current)) {
    const previous = option(message('{level}（已停用）', { level: current }), current);
    previous.disabled = true;
    select.prepend(previous);
    select.setAttribute('aria-invalid', 'true');
  } else select.removeAttribute('aria-invalid');
  select.value = current ?? '';
}
