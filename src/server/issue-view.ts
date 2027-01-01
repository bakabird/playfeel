import MarkdownIt from 'markdown-it';
import { problemScopeLabel } from '../contracts.js';
import type { SharedIssueItem, SharedIssuePage } from '../contracts.js';

const markdown = new MarkdownIt('zero', { html: false, breaks: true }).enable(['list', 'emphasis', 'backticks', 'newline']);
const escape = markdown.utils.escapeHtml;
type OfflineAssets = { css: string; logo: string };
export const offlinePolicy = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";

function screenshots(item: SharedIssueItem, path: string, offline: boolean) {
  const prefix = path + '/images/' + item.id + '/';
  const images = item.images.filter(src => offline
    ? /^data:image\/jpeg;base64,[A-Za-z0-9+/]+=*$/.test(src)
    : src.startsWith(prefix) && /^\d+\.jpg$/.test(src.slice(prefix.length)));
  const missing = item.missingImages + item.images.length - images.length;
  if (!images.length) return '<p class="missing">该问题暂无可用截图。</p>';
  const shots = images.map((src, index) => {
    const name = '图 ' + (index + 1);
    return `<details class="shot">
    <summary>
      <img src="${escape(src)}" alt="${escape(item.title)} · ${name}" loading="lazy">
      <span>${name} · <span class="enlarge">点击放大</span><span class="shrink">点击收起</span></span>
    </summary>
  </details>`;
  });
  return `<div class="gallery">${shots.join('\n    ')}</div>${missing ? '<p class="missing">另有 ' + missing + ' 张截图不可用。</p>' : ''}`;
}

function issueCard(item: SharedIssueItem, index: number, path: string, offline: boolean) {
  const anchor = 'issue-' + encodeURIComponent(item.id);
  const scope = problemScopeLabel(item.scope);
  return `<article id="${anchor}" aria-labelledby="${anchor}-title">
  <header>
    <a href="#${anchor}" aria-label="问题 ${index + 1} 的链接">问题 ${index + 1}</a>
    ${scope ? `<span class="scope">${scope}</span>` : ''}<span class="type">${escape(item.type)}</span>
  </header>
  <h2 id="${anchor}-title">${escape(item.title)}</h2>
  <div class="description">${markdown.render(item.description)}</div>
  ${screenshots(item, path, offline)}
  ${item.note.trim() ? `<aside><h3>补充说明</h3><p>${escape(item.note)}</p></aside>` : ''}
</article>`;
}

export function issueHtml(page: SharedIssuePage, path: string, offline?: OfflineAssets) {
  const title = escape(page.title);
  const source = escape(path) + '.md';
  const logo = offline ? escape(offline.logo) : '/brand/mark.svg';
  const resources = offline
    ? `<meta http-equiv="Content-Security-Policy" content="${offlinePolicy}">
  <style>${offline.css.replaceAll('<', '\\3c ')}</style>`
    : `<link rel="icon" type="image/svg+xml" href="/brand/mark.svg">
  <link rel="stylesheet" href="/issue-view.css">
  <link rel="alternate" type="text/markdown" href="${source}">`;
  const actions = offline ? '' : `<nav aria-label="分享格式">
        <a href="${source}" type="text/markdown">查看 Markdown</a>
        <a class="download" href="${escape(path)}.html" download>下载 HTML</a>
      </nav>`;
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex,nofollow,noarchive">
  <title>${title} · 体验问题 · 游感 Playfeel</title>
  ${resources}
</head>
<body>
  <header class="top">
    <div class="shell">
      <div class="brand"><img src="${logo}" width="34" height="34" alt="">游感 <span lang="en">Playfeel</span></div>
      ${actions}
    </div>
  </header>
  <main class="shell">
    <header class="intro">
      <h1>${title}</h1>
      <p><strong>${page.items.length} 条体验问题</strong></p>
    </header>
    ${page.items.map((item, index) => issueCard(item, index, path, !!offline)).join('\n    ')}
  </main>
</body>
</html>
`;
}

function plain(text: string) {
  return escape(text).replace(/[\\`*_{}[\]()#+!|~-]/g, '\\$&');
}

function singleLine(text: string) {
  return plain(text.replace(/[\r\n]+/g, ' '));
}

export function issueMarkdown(page: SharedIssuePage) {
  const sections = [`# ${singleLine(page.title)} · 体验问题`, `共 ${page.items.length} 条`];
  page.items.forEach((item, index) => {
    const scope = problemScopeLabel(item.scope);
    sections.push(`## 问题 ${index + 1} · ${singleLine(item.title)}`, `${scope ? '**' + scope + '** · ' : ''}**问题类型** ${singleLine(item.type)}`);
    const body = item.description.split(/\r\n?|\n/).map(line => line.startsWith('- ') ? '- ' + plain(line.slice(2)) : plain(line));
    sections.push(body.join('  \n'));
    if (item.note.trim()) {
      sections.push('**补充说明**', item.note.split(/\r\n?|\n/).map(line => '> ' + plain(line)).join('  \n'));
    }
  });
  return sections.join('\n\n') + '\n';
}
