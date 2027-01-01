import { RECOMMENDATION_TIERS } from '../contracts.js';
import type { ExperienceProblem, Recommendation } from '../contracts.js';
import { element, node } from './dom.js';
import { message, setText } from './i18n.js';
import type { LocalizedText } from './i18n.js';
import { problemCard, problemGroups, problemOverview, renderText } from './report-reader.js';
import type { ProblemText } from './report-reader.js';
import { partialReviewNotice, problemTimeline, recommendationGroups } from './recommendations.js';

function isRecommendation(value: unknown): value is Recommendation {
  if (!value || typeof value !== 'object') return false;
  const item = value as Record<string, unknown>;
  return RECOMMENDATION_TIERS.some(tier => tier === item.tier)
    && ['title', 'current', 'target', 'solution', 'tradeoff'].every(field => typeof item[field] === 'string')
    && Array.isArray(item.evidenceIds) && item.evidenceIds.every(id => typeof id === 'string');
}

function hasTitleAndType(item: Record<string, unknown>) {
  return typeof item.title === 'string' && typeof item.type === 'string';
}

function isProblem(value: unknown): value is ExperienceProblem {
  if (!value || typeof value !== 'object') return false;
  const item = value as Record<string, unknown>;
  return typeof item.id === 'string' && typeof item.description === 'string'
    && (item.importance === 'major' || item.importance === 'minor' || hasTitleAndType(item))
    && Array.isArray(item.evidenceIds) && item.evidenceIds.every(id => typeof id === 'string')
    && Array.isArray(item.videoFrames) && item.videoFrames.every(Number.isSafeInteger)
    && Array.isArray(item.citations) && item.citations.every(ref => Number.isSafeInteger(ref?.frame));
}

export function renderJson(text: string, frameTimes?: Record<number, number>) {
  const source = text.trim();
  const fenced = /^(`{3,}|~{3,})[ \t]*json[ \t]*\r?\n([\s\S]*?)\r?\n\1[ \t]*$/i.exec(source);
  const input = fenced?.[2].trimStart() ?? source;
  if (input[0] !== '[' && input[0] !== '{' && input[0] !== '"') return;
  try {
    const value = JSON.parse(input);
    if (Array.isArray(value.problems) && value.problems.every(isProblem)) {
      const sections: HTMLElement[] = [];
      if (typeof value.overview === 'string') sections.push(
        node('h3', '', message('概述短评')), problemOverview(value.overview),
      );
      sections.push(node('h3', '', message('体验问题')));
      const groups = problemGroups(problemTimeline(value.problems, frameTimes), (item, times) => {
        const frames = [...new Set([...item.videoFrames, ...item.citations.map(ref => ref.frame)])];
        const points = times.map(ms => (ms / 1000).toFixed(3) + 's');
        if (!points.length) points.push(...frames.map(frame => '#' + frame));
        return [node('small', 'history-reader-evidence', [item.id, ...points, ...item.evidenceIds].join(' · '))];
      });
      return node('div', 'history-reader-text history-reader-report', [...sections, ...groups]);
    }
    if (Array.isArray(value.problems) && value.problems.every((item: Record<string, unknown>) =>
      typeof item?.id === 'string' && typeof item.description === 'string'
      && (Object.keys(item).length === 2 || (hasTitleAndType(item) && Object.keys(item).length === 4)))) {
      return node('div', 'history-reader-text history-reader-report', [
        node('h3', '', message('文法审查')),
        node('div', 'problem-group', value.problems.map((item: ProblemText) =>
          problemCard(item, [node('small', 'history-reader-evidence', item.id)]))),
      ]);
    }
    if (typeof value.overview === 'string' && Array.isArray(value.recommendations) && value.recommendations.every(isRecommendation)) {
      const groups = recommendationGroups(value.recommendations, ({ evidenceIds, citations, videoFrames }) => [
        ...(evidenceIds.length ? [node('p', 'history-reader-evidence', message('证据 ID · {ids}', { ids: evidenceIds.join(', ') }))] : []),
        ...(Array.isArray(videoFrames) && videoFrames.length && videoFrames.every(Number.isSafeInteger)
          ? [node('p', 'history-reader-evidence', message('作者引用帧号 · {frames}', { frames: videoFrames.join(', ') }))] : []),
        ...(citations ? [node('pre', 'history-reader-evidence', JSON.stringify(citations, null, 2))] : []),
      ]);
      const omitted = Array.isArray(value.omitted) ? value.omitted.length : 0;
      return node('div', 'history-reader-text history-reader-report', [
        node('h3', '', message(omitted ? '已核实的观察' : '概述短评')),
        ...partialReviewNotice(value.recommendations.length, omitted), node('p', 'recommendation-overview', value.overview),
        node('h3', '', message('改动建议')),
        ...(groups.length ? groups : [node('p', 'empty-copy', message('暂无改动建议。'))]),
      ]);
    }
    return node('pre', 'history-reader-text history-reader-plain', JSON.stringify(value, null, 2));
  } catch {
    return;
  }
}

export function createHistoryReader(content: HTMLElement) {
  const reader = element<HTMLDialogElement>('history-reader');
  const title = element('history-reader-title');
  const body = element('history-reader-body');
  const switchView = element<HTMLButtonElement>('history-reader-original');
  let restore: (() => void) | undefined;
  let measurement = 0;

  function updateButtons() {
    for (const block of content.querySelectorAll<HTMLElement>('.history-log')) {
      const preview = block.querySelector('pre');
      const button = block.querySelector('button');
      if (preview && button) button.hidden = preview.clientHeight === 0 || (!block.dataset.problems && preview.scrollHeight <= preview.clientHeight);
    }
  }

  function measureSoon() {
    if (measurement) return;
    measurement = requestAnimationFrame(() => {
      measurement = 0;
      updateButtons();
    });
  }

  new ResizeObserver(measureSoon).observe(content);
  new MutationObserver(measureSoon).observe(content, { childList: true, subtree: true });
  content.addEventListener('toggle', measureSoon, true);
  reader.addEventListener('close', () => {
    body.replaceChildren();
    switchView.onclick = null;
    restore?.();
    restore = undefined;
  });

  function showViews(container: HTMLElement, toggle: HTMLButtonElement, text: string, formatted: HTMLElement, raw = false) {
    const same = formatted.matches('pre') && formatted.textContent === text;
    toggle.hidden = same;
    let original = raw && !same;
    function display() {
      setText(toggle, message(original ? '返回阅读视图' : '查看原文'));
      container.replaceChildren(original ? node('pre', 'history-reader-text history-reader-plain', text) : formatted);
      container.scrollTop = 0;
    }
    toggle.onclick = () => {
      original = !original;
      display();
    };
    display();
    return () => original;
  }

  function readerButton(label: LocalizedText, preview: HTMLElement, display: () => void) {
    const button = node('button', 'button button-quiet history-read-button', message('全屏阅读'), {
      type: 'button',
      onclick() {
        const { scrollTop, scrollLeft } = preview;
        const { scrollX, scrollY } = window;
        restore = () => {
          (button.hidden ? preview : button).focus({ preventScroll: true });
          preview.scrollTo({ top: scrollTop, left: scrollLeft, behavior: 'instant' });
          window.scrollTo({ top: scrollY, left: scrollX, behavior: 'instant' });
        };
        setText(title, label);
        display();
        reader.showModal();
        body.scrollTop = 0;
      },
    });
    setText(preview, label, 'aria-label');
    setText(button, message('全屏阅读 · {block}', { block: label }), 'aria-label');
    return button;
  }

  function logBlock(label: LocalizedText, text: string, plain = false, frameTimes?: Record<number, number>) {
    const preview = node('pre', '', text, { tabIndex: 0 });
    const button = readerButton(label, preview, () => {
      const json = renderJson(text, frameTimes);
      if (json) showViews(body, switchView, text, json);
      else {
        switchView.hidden = true;
        body.replaceChildren(renderText(text, plain ? 'plain' : 'auto'));
      }
    });
    button.hidden = true;
    const block = node('section', 'history-log', [node('div', 'history-log-heading', [node('h3', '', label), button]), preview]);
    if (/"problems"\s*:\s*\[/.test(text)) block.dataset.problems = 'true';
    return block;
  }

  function finalBlock(label: LocalizedText, text: string, meta: HTMLElement, format?: () => HTMLElement, frameTimes?: Record<number, number>) {
    const preview = node('div', 'history-final-preview', '', { tabIndex: 0 });
    const toggle = node('button', 'button button-quiet history-read-button', '', { type: 'button' });
    const view = format ?? (() => renderJson(text, frameTimes) ?? renderText(text, 'auto'));
    const raw = showViews(preview, toggle, text, view());
    const full = readerButton(label, preview, () => showViews(body, switchView, text, view(), raw()));
    return node('section', 'history-final', [
      node('header', '', [node('div', '', [node('h3', '', label), meta]), node('div', 'history-final-actions', [toggle, full])]),
      preview,
    ]);
  }
  return { logBlock, finalBlock };
}
