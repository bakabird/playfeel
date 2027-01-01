import { EXPERIMENTS_PATH } from '../experiments.js';
import type { ExperimentChoice, ExperimentPairDetail, IssueAlignment, IssueMatch, MatchSuggestion } from '../experiments.js';
import type { ExperimentRatings } from '../experiment-ratings.js';
import { changeMatch, issueGroups } from './experiments-alignment.js';
import type { IssueGroup, Side } from './experiments-alignment.js';
import { reviewPlayer } from './experiments-player.js';
import { ratingPanel } from './experiments-scoring.js';
import { box, button, card, dialog, el, icon, link, literal, modal, pill, read, sub } from './experiments-ui.js';
import { fetchJson } from './http.js';
import { message, setText } from './i18n.js';
import { problemOverview, renderText } from './report-reader.js';

const sides = ['left', 'right'] as const;
const names = { left: '甲', right: '乙' };
const label = (side: Side, index: number) => () => message(names[side])() + ' ' + (index + 1);
const number = (i: number) => String(i + 1).padStart(2, '0');

interface Edit {
  change: () => void;
  path: string;
  signal: AbortSignal;
}

export function comparison(pair: ExperimentPairDetail, duration: number, alignment: IssueAlignment, ratings?: ExperimentRatings, edit?: Edit) {
  const cards = box('stack review-cards');
  const groups = box('stack review-groups');
  const summary = box('between comparison-count');
  const suggestions = box('flex suggestion');
  const submittedCount = sub('');
  const sidePanel = box('review-aside');
  const player = reviewPlayer(pair, duration, selectIssue);
  const canPair = !!(pair.left.problems.length && pair.right.problems.length);
  const controls = box('stack comparison-content', cards);
  const element = box('comparison-layout', sidePanel, controls);
  const back = link('返回当前点评', () => groups.querySelector('.current')?.scrollIntoView({ block: 'center' }));
  back.classList.add('return-issue');
  sidePanel.append(player.element);
  if (pair.left.problems.length || pair.right.problems.length) player.element.append(back);
  let active: { side: Side; index: number } | undefined;
  let edited = !!(pair.draft || pair.vote?.alignment);
  let selected = pair.vote?.choice;
  let suggestion = pair.suggestion;
  const markChanged = edit && (() => {
    edited = true;
    edit.change();
  });

  function highlight(side: Side, index: number) {
    active = { side, index };
    for (const item of groups.querySelectorAll<HTMLElement>('.review-item')) {
      const focused = item.dataset.side === side && item.dataset.index === String(index);
      item.classList.toggle('current', focused);
      item.querySelector('.issue-target')!.setAttribute('aria-pressed', String(focused));
    }
  }

  function alignIssue() {
    const style = getComputedStyle(sidePanel);
    if (style.position !== 'sticky') return false;
    const item = groups.querySelector<HTMLElement>('.review-item.current')!;
    const viewport = element.closest('dialog') ?? document.documentElement;
    const offset = item.getBoundingClientRect().top - element.getBoundingClientRect().top;
    const height = offset + viewport.clientHeight - parseFloat(style.top);
    element.style.setProperty('--review-min-height', Math.ceil(height) + 'px');
    sidePanel.scrollTop = 0;
    item.style.scrollMarginTop = style.top;
    item.scrollIntoView({ block: 'start' });
    return true;
  }

  function selectIssue(side: Side, index: number) {
    highlight(side, index);
    return alignIssue();
  }

  function identify(side: Side, index?: number) {
    const tag = el('span', 'review-side', index === undefined ? names[side] : label(side, index));
    const picked = pill('本次选择', 'good selected-side');
    picked.hidden = selected !== side;
    return box('flex review-identity', tag, picked);
  }

  function mark(choice?: ExperimentChoice) {
    selected = choice;
    for (const item of cards.querySelectorAll<HTMLElement>('[data-side]')) {
      const badge = item.querySelector<HTMLElement>('.selected-side');
      if (badge) badge.hidden = item.dataset.side !== selected;
    }
  }

  function overview(side: Side) {
    const block = el('article', 'report review-item', identify(side), problemOverview(pair[side].overview),
      ratings && ratingPanel(ratings[side].overview, true, markChanged));
    block.dataset.side = side;
    return block;
  }

  function adjust(side: Side, index: number, group: IssueGroup) {
    const other = side === 'left' ? 'right' : 'left';
    const current = group[other];
    const apply = (match: IssueMatch, action: 'pair' | 'split' | 'different') => {
      modal.close();
      changeMatch(alignment, match, action);
      active = { side, index };
      redraw();
      markChanged?.();
      const target = groups.querySelector<HTMLElement>('.current .issue-target')!;
      target.focus({ preventScroll: true });
      if (!alignIssue()) target.scrollIntoView({ block: 'nearest' });
    };
    const options = pair[other].problems.map((problem, i) => {
      const match = side === 'left' ? { left: index, right: i } : { left: i, right: index };
      const occupied = alignment.matches.find(m => m[other] === i);
      const different = alignment.different.some(m => m[side] === index && m[other] === i);
      const choose = button(i === current ? '拆开' : '配成同题', () => apply(match, i === current ? 'split' : 'pair'));
      setText(choose, message('{action} · {side}', { action: message(i === current ? '拆开' : '配成同题'), side: label(other, i) }), 'aria-label');
      return box('pair match-option', box('between', box('flex', el('b', '', label(other, i)),
        i === current ? pill('当前配对', 'good') : occupied && pill(message('与 {side} 同题', { side: label(side, occupied[side]) })),
        different && pill('不同题')), box('flex', i === current && link('标为不同题', () => apply(match, 'different')), choose)),
        el('h3', '', literal(problem.title)), renderText(problem.description, 'problem'));
    });
    dialog('调整同题配对', [
      box('quiet', el('b', '', label(side, index), ' · ', literal(pair[side].problems[index].title)),
        renderText(pair[side].problems[index].description, 'problem')),
      sub('按玩家遇到的体验障碍配对。换配对会拆开涉及的旧组合，原评分保留。', 'mt'),
      current !== undefined && sub('仅在确定两条点评涉及不同障碍时，才标为不同题。'),
      ...options,
    ]);
  }

  function issue(group: IssueGroup, side: Side, index: number) {
    const item = pair[side].problems[index];
    function focus() {
      player.show(group, side);
      if (!selectIssue(side, index)) player.element.scrollIntoView({ block: 'nearest' });
    }
    const target = button('', focus, 'issue-target');
    target.append(el('span', 'issue-title', literal(item.title)), item.type ? pill(literal(item.type)) : '',
      item.timesMs.length ? el('span', 'issue-play', icon('play'), message('{n} 个时间点', { n: item.timesMs.length })) : sub('未标注时间点'));
    target.setAttribute('aria-pressed', 'false');
    const text = renderText(item.description, 'problem');
    text.onclick = event => {
      if (!(event.target as Element).closest('a') && !window.getSelection()?.toString()) focus();
    };
    const paired = group.left !== undefined && group.right !== undefined;
    const block = el('article', 'report review-item',
      box('between', identify(side, index), !!edit && canPair && link(paired ? '调整配对' : '配对', () => adjust(side, index, group))),
      target, text, ratings && ratingPanel(ratings[side].problems[index], false, markChanged));
    block.dataset.side = side;
    block.dataset.index = String(index);
    return block;
  }

  function redraw() {
    element.style.removeProperty('--review-min-height');
    const rows = issueGroups(pair.left.problems.length, pair.right.problems.length, alignment.matches);
    setText(submittedCount, message('本次确认 {n} 组同题', { n: alignment.matches.length }));
    if (edit && canPair && suggestion) showSuggestion();
    summary.replaceChildren(el('h3', '', '体验问题'), sub(message('{count} 组 · {paired} 组同题', { count: rows.length, paired: alignment.matches.length })));
    groups.replaceChildren(...rows.map((row, i) => {
      const paired = row.left !== undefined && row.right !== undefined;
      const header = box('flex group-heading', el('b', 'group-num', number(i)), paired ? pill('同题', 'badge') : sub('独立点评'));
      const items = sides.flatMap(side => row[side] === undefined ? [] : [issue(row, side, row[side])]);
      const group = el('section', 'panel issue-group', header, box('group-items', ...items));
      group.dataset.group = String(i);
      return group;
    }));
    const row = rows.find(item => active && item[active.side] === active.index) ?? rows[0];
    if (row) {
      const side = active?.side ?? (row.left === undefined ? 'right' : 'left');
      highlight(side, row[side]!);
      player.show(row, side, false);
    } else groups.append(card(sub('本次没有收录体验问题。')));
  }

  function showSuggestion() {
    if (suggestion?.status === 'failed') {
      suggestions.replaceChildren(sub('自动配对失败，可手动配对。'), link('重试配对', () => request(true)));
    } else if (suggestion?.status === 'complete') {
      const matches = suggestion.matches;
      suggestions.replaceChildren(sub(message('自动配对建议 · {n} 组', { n: matches.length })));
      const available = matches.filter(({ left, right }) =>
        !alignment.matches.some(m => m.left === left || m.right === right)
        && !alignment.different.some(m => m.left === left && m.right === right));
      if (available.length) {
        const apply = link('', () => {
          alignment.matches.push(...available);
          redraw();
          markChanged?.();
        });
        setText(apply, message('补配 {n} 组', { n: available.length }));
        suggestions.append(apply);
      }
      if (matches.length) suggestions.append(link('查看建议', () => {
        const rows = matches.map(({ left, right }) => box('pair',
          el('p', '', label('left', left), ' · ', literal(pair.left.problems[left].title)),
          el('p', '', label('right', right), ' · ', literal(pair.right.problems[right].title))));
        dialog('自动配对建议', [
          sub('采用全部建议会替换当前配对。评分保留。'), ...rows,
        ], [button('采用全部建议', () => {
          alignment.matches = [];
          for (const match of matches) changeMatch(alignment, match, 'pair');
          modal.close();
          redraw();
          markChanged?.();
        }, 'primary')]);
      }));
    } else suggestions.replaceChildren(sub('正在配对，可先评分或手动配对。'));
  }

  async function request(start: boolean) {
    if (!edit || edit.signal.aborted) return;
    suggestion = { status: 'pending', matches: [] };
    showSuggestion();
    try {
      const path = edit.path + '/suggest/' + pair.id;
      const result = start
        ? await fetchJson<MatchSuggestion>(EXPERIMENTS_PATH + path, '自动配对失败，可手动配对。', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', signal: edit.signal,
        })
        : await read<MatchSuggestion | null>(path, edit.signal);
      if (edit.signal.aborted) return;
      suggestion = result ?? { status: 'failed', matches: [] };
      if (suggestion.status === 'pending') window.setTimeout(() => void request(false), 2000);
      if (suggestion.status === 'complete' && !edited && !modal.open) {
        alignment.matches = [...suggestion.matches];
        return redraw();
      }
    } catch {
      if (edit.signal.aborted) return;
      suggestion = { status: 'failed', matches: [] };
    }
    showSuggestion();
  }

  const top = card(el('h3', '', '概述与短评'), box('group-items overview-items', ...sides.map(overview)));
  cards.append(top, box('comparison-head', summary, suggestions), groups);
  redraw();
  if (edit && canPair) {
    if (!suggestion && !pair.vote?.alignment) void request(true);
    else if (suggestion?.status === 'pending') void request(false);
  }
  return { element, cards, controls, sidePanel, submittedCount, mark, touch() { edited = true; } };
}
