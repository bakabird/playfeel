import { RECOMMENDATION_TIERS } from '../contracts.js';
import type { Recommendation } from '../contracts.js';
import { node } from './dom.js';
import { message, setText } from './i18n.js';
import type { LocalizedText } from './i18n.js';

const seconds = String.raw`\d+(?:\.\d{1,3})?`;
const unit = String.raw`(?:秒|[sS](?![a-zA-Z0-9_]))`;
const part = String.raw`${seconds}(?:[ \t]*${unit})?`;
const timedPart = String.raw`${seconds}[ \t]*${unit}`;
const timeGroup = String.raw`(?<![\w.+~～\-–—−])(?:(?:${part}[ \t]*[~～\-–—至到、/／]|${timedPart}[ \t]*[,，])[ \t]*)*${timedPart}`;
const recordingPrefix = /(?:第|(?:录像|录屏|视频|画面|时间点)(?:的|中|里)?[ \t]*[:：]?[ \t]*(?:在[ \t]*)?)[ \t]*$/u;
const recordingSuffix = /^[ \t]*(?:处|的位置)/u;
const durationPrefix = /(?:持续|耗时|用时|历时|间隔|时长|延迟|每隔|每|等待|长按|保持|停留|停顿|倒计时|冷却|经过|需要|超过|不到)[ \t]*(?:约[ \t]*)?$/u;
const durationSuffix = /^[ \t]*(?:钟|内|以内|之内|间隔|时长|长按|冷却|延迟|倒计时|杀)/u;

export function recordingTimeReferences(text: string, durationMs: number, allowImplicit = false) {
  return Array.from(text.matchAll(new RegExp(timeGroup, 'gu'))).flatMap(group => {
    const start = group.index;
    const before = text.slice(0, start);
    const after = text.slice(start + group[0].length);
    const explicit = recordingPrefix.test(before) || recordingSuffix.test(after);
    if (durationPrefix.test(before) || durationSuffix.test(after)
      || (!explicit && (!allowImplicit || /^[ \t]*[前后]/u.test(after)))) return [];

    return Array.from(group[0].matchAll(new RegExp(part, 'gu'))).flatMap(match => {
      const ms = Math.round(Number.parseFloat(match[0]) * 1000);
      return ms < durationMs ? [{ start: start + match.index, text: match[0], ms }] : [];
    });
  });
}

interface RecommendationVideo {
  durationMs: number;
  seek: (ms: number) => void;
  preview: (ms: number, image: string) => void;
  observe: (target: HTMLElement, ms: number, display: (image: string | undefined) => void) => void;
}

function timestampButton(ms: number, className: string, content: LocalizedText, video: RecommendationVideo) {
  const button = node('button', className, content, { type: 'button', onclick: () => video.seek(ms) });
  setText(button, message('跳到 {time}', { time: message('{seconds} 秒', { seconds: ms / 1000 }) }), 'aria-label');
  return button;
}

function renderTimestamps(text: string, timestamps: Set<number>, video?: RecommendationVideo, allowImplicit = false) {
  if (!video) return text;
  const references = recordingTimeReferences(text, video.durationMs, allowImplicit);
  if (!references.length) return text;
  const content: Node[] = [];
  let end = 0;
  for (const reference of references) {
    timestamps.add(reference.ms);
    if (reference.start > end) content.push(document.createTextNode(text.slice(end, reference.start)));
    content.push(timestampButton(reference.ms, 'recommendation-timestamp', reference.text, video));
    end = reference.start + reference.text.length;
  }
  if (end < text.length) content.push(document.createTextNode(text.slice(end)));
  return content;
}

export function screenshotGallery(timestamps: Set<number>, video?: RecommendationVideo, label = '录像截图') {
  if (!video || !timestamps.size) return [];
  const screenshots = Array.from(timestamps, ms => {
    const time = message('{seconds} 秒', { seconds: Math.round(ms) / 1000 });
    const preview = node('button', 'recommendation-screenshot-preview', message('正在读取截图…'), { type: 'button', disabled: true });
    setText(preview, message('查看 {time} 的截图', { time }), 'aria-label');
    video.observe(preview, ms, image => {
      setText(preview, image ? '' : message('截图不可用'));
      if (!image) return;
      preview.append(node('img', '', '', { src: image, alt: '', decoding: 'async' }));
      preview.onclick = () => video.preview(ms, image);
      preview.disabled = false;
    });
    return node('li', 'recommendation-screenshot', [preview, timestampButton(ms, 'recommendation-screenshot-time', time, video)]);
  });
  const list = node('ul', 'recommendation-screenshot-list', screenshots);
  setText(list, message(label), 'aria-label');
  return [node('div', 'recommendation-screenshots', [node('h6', '', message(label)), list])];
}

export function partialReviewNotice(accepted: number, omitted = 0) {
  if (!omitted) return [];
  return [node('p', 'settings-hint', [node('strong', '', message('部分收录 · 已收录 {accepted} 条建议，另有 {omitted} 条未通过引用校验。', { accepted, omitted }))])];
}

export { problemTimeline } from '../contracts.js';

export function recommendationGroups(recommendations: Recommendation[], renderEvidence: (item: Recommendation) => Node[], video?: RecommendationVideo) {
  const tiers = { strong: '强力建议', explore: '值得探索', low: '低建议' };
  return RECOMMENDATION_TIERS.flatMap(tier => {
    const cards = recommendations.filter(item => item.tier === tier).map(item => {
      const timestamps = new Set<number>();
      const title = node('h5', 'recommendation-title', renderTimestamps(item.title, timestamps, video));
      const fields = [
        ['现状', item.current], ['改动目标', item.target], ['解决方案', item.solution], ['取舍', item.tradeoff],
      ].flatMap(([label, text]) => [node('dt', '', message(label)),
        node('dd', '', renderTimestamps(text, timestamps, video, label === '现状'))]);
      return node('article', 'review', [
        title, node('dl', 'recommendation-fields', fields), ...renderEvidence(item),
        ...(item.videoFrames?.length ? [] : screenshotGallery(timestamps, video)),
      ]);
    });
    if (!cards.length) return [];
    const group = node('section', 'recommendation-tier', [node('h4', '', message(tiers[tier])), node('div', 'results-list', cards)]);
    group.dataset.tier = tier;
    return [group];
  });
}
