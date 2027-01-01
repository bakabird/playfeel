import { overviewKeys, ratingDimensions, ratingKeys, scales, scoreDimension, weights } from '../experiment-ratings.js';
import type { ExperimentRatings, ItemRating, RatingKey } from '../experiment-ratings.js';
import { box, button, dialog, el, pill, sub } from './experiments-ui.js';
import { message, setText } from './i18n.js';

export const dimensions = { fact: '事实准确', discovery: '问题重要性', depth: '归因合理', clarity: '表达清晰', whole: '整体理解' };
const guides = {
  fact: '录像能支持文中陈述的事实吗？',
  discovery: '高表示影响核心体验，中表示影响局部体验，低表示影响轻微。',
  depth: '报告给出的原因有依据，能解释这个问题吗？',
  clarity: '优表示一读就懂，可表示需要重读，差表示难以理解。',
  whole: '哪份报告更能把局部问题和游戏目标、节奏或系统联系起来？',
};
const labels = { no: '否', yes: '是', poor: '差', fair: '可', good: '优' };
const importance = { ...labels, poor: '低', fair: '中', good: '高' };
const comparison = { left: '甲优', tie: '相当', right: '乙优', unable: '无法判断' };
const rules = '问题重要性按高、中、低分别计 3、2、1 份权重。概述与短评和未评重要性的问题按 2 份计。';

export function rubric() {
  dialog('盲评标准', [
    el('h3', '', '逐项评分'),
    ...Object.entries(dimensions).map(([key, text]) => box('pair', el('b', '', text), '　', guides[key as keyof typeof guides])),
    el('h3', '', '如何汇总'),
    el('ul', '', el('li', '', '是、否分别计 100、0 分。高、中、低和优、可、差分别计 100、50、0 分。'),
      el('li', '', rules),
      el('li', '', '各维度单独计算加权平均分。未评分的项不计入该维度。'),
      el('li', '', '概述与短评合算一项，只计入事实准确和表达清晰。')),
    el('h3', '', '如果只能给开发者发一份报告，你会选哪份？'),
    el('p', '', '整体理解和最终选择由你判断。评分不会自动决定胜负。'),
    el('p', '', '价值接近可选「两份相当」。缺少足够证据时选「无法判断」。'),
  ]);
}

export function ratingPanel(row: ItemRating, overview: boolean, change?: () => void) {
  const keys = overview ? overviewKeys : ratingKeys;
  const count = sub('', 'rated-count');
  const weight = sub('');
  const refresh = () => {
    setText(count, message('已评 {n} / {total}', { n: keys.filter(key => row[key] !== undefined).length, total: keys.length }));
    setText(weight, message('权重 ×{n}', { n: weights[row.discovery ?? 'fair'] }));
  };
  function control(key: RatingKey) {
    const part = box('rating-field', el('b', '', dimensions[key]));
    part.dataset.dimension = key;
    part.setAttribute('role', 'group');
    setText(part, message(dimensions[key]), 'aria-label');
    setText(part, message(guides[key]), 'title');
    setText(part, message(guides[key]), 'aria-description');
    const grade = row[key];
    const names = key === 'discovery' ? importance : labels;
    if (!change) {
      part.append(el('span', grade ? 'rated-value' : 'muted', grade ? names[grade] : '未评'));
      return part;
    }
    const options = box('rating-options');
    const scale = key === 'discovery' ? [...scales.discovery].reverse() : scales[key];
    scale.forEach(value => {
      const option = button(names[value], () => {
        if (row[key] === value) delete row[key];
        else Object.assign(row, { [key]: value });
        scale.forEach((v, i) => options.children[i].setAttribute('aria-pressed', String(row[key] === v)));
        refresh();
        change();
      }, 'grade');
      option.setAttribute('aria-pressed', String(grade === value));
      options.append(option);
    });
    part.append(options);
    return part;
  }
  refresh();
  const panel = box('rating-panel' + (overview ? ' rating-overview' : '') + (change ? '' : ' rating-readonly'),
    box('rating-caption', count, weight), box('rating-fields', ...keys.map(control)));
  return panel;
}

function scoreCell({ score, count, total }: ReturnType<typeof scoreDimension>, key: RatingKey, side: 'left' | 'right', cards?: Element) {
  const bar = el('progress', 'progress');
  bar.setAttribute('aria-hidden', 'true');
  bar.max = 100;
  bar.value = score ?? 0;
  const label = message('{n}/{total} 项', { n: count, total });
  if (!cards || count === total) return box('rating-score', el('b', '', score === undefined ? '—' : String(score)), bar, sub(label));
  const next = button('', () => {
    const field = cards.querySelector<HTMLElement>('[data-side="' + side + '"] [data-dimension="' + key + '"]:not(:has([aria-pressed=true]))');
    if (!field) return;
    field.scrollIntoView({ block: 'center' });
    field.querySelector('button')?.focus({ preventScroll: true });
  }, 'rating-jump');
  setText(next, label);
  setText(next, message('跳到首个未评项'), 'title');
  setText(next, message('{side} · {dimension} · {count} · 跳到首个未评项', {
    side: message(side === 'left' ? '甲' : '乙'), dimension: message(dimensions[key]), count: label,
  }), 'aria-label');
  return box('rating-score', el('b', '', score === undefined ? '—' : String(score)), bar, next);
}

export function ratingSummary(ratings: ExperimentRatings, cards?: HTMLElement) {
  const winners = ratingDimensions(ratings);
  return box('rating-summary',
    box('rating-row rating-heading', el('b', '', '维度'), el('b', '', '甲'), el('b', '', '乙'), el('b', '', '对比')),
    ...ratingKeys.map(key => box('rating-row', el('span', '', dimensions[key]),
      scoreCell(scoreDimension(ratings.left, key), key, 'left', cards),
      scoreCell(scoreDimension(ratings.right, key), key, 'right', cards),
      winners[key] ? pill(comparison[winners[key]], winners[key] === 'tie' ? '' : 'rating-winner') : sub('—'))),
    sub('按已评项计算加权平均分。未评分的项不计入该维度。', 'rating-foot'));
}
