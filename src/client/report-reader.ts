import MarkdownIt from './markdown-it.js';
import { problemScopeLabel } from '../contracts.js';
import type { ExperienceProblem, ProblemScope } from '../contracts.js';
import { node } from './dom.js';
import { message } from './i18n.js';
import type { problemTimeline } from './recommendations.js';

const markdown = new MarkdownIt({ html: false, breaks: true });
const markdownTypes = new Set([
  'heading_open', 'bullet_list_open', 'ordered_list_open', 'blockquote_open', 'table_open', 'fence', 'code_block', 'hr',
  'strong_open', 'em_open', 's_open', 'code_inline', 'link_open', 'image',
]);

markdown.renderer.rules.image = (tokens, index, options, env, renderer) =>
  markdown.utils.escapeHtml(renderer.renderInlineAsText(tokens[index].children ?? [], options, env));
markdown.renderer.rules.link_open = (tokens, index, options, _env, renderer) => {
  const token = tokens[index];
  if (/^https?:\/\//i.test(String(token.attrGet('href') ?? ''))) {
    token.attrSet('target', '_blank');
    token.attrSet('rel', 'noopener noreferrer');
  } else token.attrs = null;
  return renderer.renderToken(tokens, index, options);
};

export function renderText(text: string, mode: 'auto' | 'plain' | 'problem') {
  if (mode !== 'plain') {
    const env = {};
    const tokens = markdown.parse(text, env);
    if (mode === 'problem' || tokens.some(token => markdownTypes.has(token.type) || token.children?.some(child => markdownTypes.has(child.type)))) {
      const body = node('div', (mode === 'problem' ? 'problem-description' : 'history-reader-text') + ' history-reader-markdown');
      body.innerHTML = markdown.renderer.render(tokens, markdown.options, env);
      return body;
    }
  }
  return node('pre', 'history-reader-text history-reader-plain', text);
}

export function problemOverview(text: string) {
  const lines = text.split(/\r?\n/).filter(line => line.trim());
  if (!lines.length || !lines.every(line => /^- +\S/.test(line))) return node('p', 'recommendation-overview', text);
  return node('ul', 'recommendation-overview', lines.map(line => {
    const item = node('li');
    item.innerHTML = markdown.renderInline(line.slice(2).trim());
    return item;
  }));
}

export type ProblemText = { id: string; description: string; scope?: ProblemScope } & ({ title: string; type: string } | { title?: never; type?: never });

export function problemCard(item: ProblemText, scene: Node[]) {
  if (item.title === undefined) return node('article', 'review experience-problem', [node('p', '', item.description), ...scene]);
  const [location, ...screenshots] = scene;
  const heading = node('div', 'problem-heading', [
    node(item.scope ? 'h5' : 'h4', 'problem-title', item.title), node('span', 'problem-type', item.type),
  ]);
  if (location) heading.append(location);
  return node('article', 'review experience-problem', [heading, renderText(item.description, 'problem'), ...screenshots]);
}

export function problemGroups(timeline: ReturnType<typeof problemTimeline>, renderScene: (item: ExperienceProblem, times: number[]) => Node[]) {
  if (!timeline.length) return [node('p', 'empty-copy', message('本次没有收录体验问题。'))];
  return timeline.map(({ importance, scope, rows }) => {
    const cards = rows.map(({ item, times }) => problemCard(item, renderScene(item, times)));
    const label = problemScopeLabel(scope) ?? (importance === 'major' ? '重点问题' : importance === 'minor' ? '一般问题' : undefined);
    if (!label) return node('div', 'problem-group', cards);
    const title = node('h4', '', [
      node('span', '', message(label)),
      node('span', 'count', String(rows.length)),
    ]);
    const group = node('section', 'problem-group', [title, ...cards]);
    if (importance) group.dataset.importance = importance;
    if (scope) group.dataset.scope = scope;
    return group;
  });
}
