import assert from 'node:assert/strict';
import { test } from 'node:test';
import MarkdownIt from 'markdown-it';
import { issueHtml, issueMarkdown } from '../dist/server/issue-view.js';

const path = '/issues/2b51f284-0746-4934-9c38-f22a18da7454';
const images = [0, 1].map(n => path + '/images/p12/' + n + '.jpg');
const item = { id: 'p12', title: '前后提示冲突', type: '信息辨识', images, missingImages: 0,
  description: '- **按键**提示在两次尝试之间变化。\n- 玩家仍从同一位置出发。', note: '先确认手柄。\n再试键盘。' };
const other = { ...item, id: 'p2', title: '落地反馈很短', description: '角色落地后立即消失。', images: [], note: '' };
const page = { title: '测试游戏.mp4', updatedAt: Date.UTC(2026, 10, 1), items: [other, item] };

test('issue pages render ordered screenshots, individually linkable feedback, plain Markdown and a download', () => {
  const html = issueHtml(page, path);
  assert.match(html, /<h1>测试游戏\.mp4<\/h1>/);
  assert.match(html, /2 条体验问题/);
  assert.ok(html.includes(`rel="alternate" type="text/markdown" href="${path}.md"`));
  assert.ok(html.includes(`href="${path}.html" download>下载 HTML</a>`));
  assert.deepEqual(Array.from(html.matchAll(/<img src="([^"]+)"/g), match => match[1]), ['/brand/mark.svg', ...images]);
  assert.match(html, /<details class="shot">\s*<summary>\s*<img/);
  assert.match(html, /alt="前后提示冲突 · 图 2"/);
  assert.match(html, /该问题暂无可用截图/);
  assert.ok(html.indexOf('id="issue-p2"') < html.indexOf('id="issue-p12"'));
  assert.match(html, /href="#issue-p12"[^>]+>问题 2</);
  assert.match(issueHtml({ ...page, items: [item] }, path), /href="#issue-p12"[^>]+>问题 1</);
  assert.match(html, /<li><strong>按键<\/strong>提示/);
  assert.match(html, /<aside><h3>补充说明<\/h3><p>先确认手柄。\n再试键盘。<\/p><\/aside>/);
  const text = issueMarkdown(page);
  assert.match(text, /## 问题 1 · 落地反馈很短.*## 问题 2 · 前后提示冲突/s);
  assert.match(text, /> 先确认手柄。 +\n> 再试键盘。/);
  for (const output of [text, html]) {
    assert.equal(output.match(/补充说明/g)?.length, 1);
    assert.doesNotMatch(output, /录像时间|更新于|\d+:\d\d/);
    assert.match(output, /信息辨识/);
  }
  assert.doesNotMatch(text, /!\[|<img|\/issues\/|\.jpg|data:image|截图|点击放大/);
});

test('offline issue pages embed all resources once and omit credentials, external navigation and time references', () => {
  const embedded = ['data:image/jpeg;base64,/9j/AQ==', 'data:image/jpeg;base64,/9j/Ag=='];
  const assets = { css: 'body { margin: 0; }', logo: 'data:image/svg+xml;base64,PHN2Zy8+' };
  const data = { ...page, items: [{ ...item, images: embedded }] };
  const html = issueHtml(data, path, assets);
  assert.deepEqual(Array.from(html.matchAll(/<img src="([^"]+)"/g), match => match[1]), [assets.logo, ...embedded]);
  assert.ok(html.includes('<style>' + assets.css + '</style>'));
  assert.ok(!html.includes(path));
  assert.match(html, /default-src 'none'; img-src data:/);
  assert.doesNotMatch(html, /<script|<nav|<link|<time|href="(?!#)|下载 HTML|录像时间|查看 Markdown/);
  assert.match(html, /补充说明/);
  assert.equal(issueMarkdown(data), issueMarkdown({ ...page, items: [item] }));
});

test('unavailable shots are announced without including invalid URLs or changing the Markdown', () => {
  const data = { ...page, items: [{ ...item, missingImages: 1, images: [images[0], path + '/images/p2/0.jpg', 'https://example.org/x'] }] };
  const html = issueHtml(data, path);
  assert.ok(html.includes(images[0]));
  assert.match(html, /另有 3 张截图不可用/);
  assert.doesNotMatch(html, /images\/p2|example\.org/);
  assert.equal(issueMarkdown(data), issueMarkdown({ ...page, items: [item] }));
});

test('untrusted report text and notes cannot add HTML, images, remote links or extra Markdown issues', () => {
  const bad = '<script>alert(1)</script> ![x](https://example.org/x) [x](https://example.org)\n## 注入';
  const data = { ...page, title: bad, items: [{ ...item, id: '" onload="', title: bad, type: bad, description: bad, note: bad }] };
  const html = issueHtml(data, path);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<script| onload=|href="https?:|src="https?:|<form|<input|<textarea|\/api\//i);
  assert.equal(html.match(/<img/g)?.length, 1);
  const rendered = new MarkdownIt({ html: true }).render(issueMarkdown(data));
  assert.doesNotMatch(rendered, /<script|<img|<a /i);
  assert.equal(rendered.match(/<h2>/g)?.length, 1);
});
