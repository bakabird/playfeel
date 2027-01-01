import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier !== './markdown-it.js') return next(specifier, context);
    return { shortCircuit: true, url: new URL('../node_modules/markdown-it/dist/browser/markdown-it.esm.min.mjs', import.meta.url).href };
  },
});
const { renderJson } = await import('../dist/client/history-reader.js');
const { problemOverview, problemCard } = await import('../dist/client/report-reader.js').finally(() => hooks.deregister());

function documentFixture(t) {
  globalThis.document = { createElement: tag => ({ tag, children: [], dataset: {}, setAttribute() {}, append(...items) { this.children.push(...items); } }) };
  t.after(() => { delete globalThis.document; });
}

test('bullet overviews and issue bodies render lists with inline emphasis and no executable HTML', t => {
  documentFixture(t);
  const text = '- **得分**上升。\r\n\r\n- 画面显示 <img src="x">。\r\n- ![标记](https://example.org/icon.png)';
  const overview = problemOverview(text);
  assert.equal(overview.tag, 'ul');
  assert.equal(overview.className, 'recommendation-overview');
  assert.deepEqual(overview.children.map(item => item.tag), ['li', 'li', 'li']);
  assert.deepEqual(overview.children.map(item => item.innerHTML),
    ['<strong>得分</strong>上升。', '画面显示 &lt;img src=&quot;x&quot;&gt;。', '标记']);
  const card = problemCard({ id: 'p1', title: '得分难辨', type: '信息辨识', description: text }, []);
  const body = card.children[1].innerHTML;
  assert.match(body, /^<ul>/);
  assert.equal(body.match(/<li>/g).length, 3);
  assert.doesNotMatch(body, /<img|icon\.png/);
});

test('historical prose, mixed text and incomplete lists stay literal paragraphs', t => {
  documentFixture(t);
  for (const text of ['**原文** <br>。', '开局。\n- 得分。', '- 得分。\n下一句。', '- ', '']) {
    const overview = problemOverview(text);
    assert.equal(overview.tag, 'p');
    assert.equal(overview.textContent, text);
    assert.equal(overview.innerHTML, undefined);
  }
});

test('a deep review has one overview and lists specific moments before overall issues in chronological order per group', t => {
  documentFixture(t);
  const problems = ['overall', 'local', 'overall', 'local'].map((scope, i) => ({
    scope, id: 'p' + (i + 1), title: '体验 ' + (i + 1), type: '节奏', description: '- 奖励延迟出现。',
    videoFrames: [i], evidenceIds: [], citations: [],
  }));
  const text = JSON.stringify({ overview: '- 奖励反馈较慢。', problems });
  const reader = renderJson(text, { 0: 200000, 1: 400000, 2: 100000, 3: 300000 });
  assert.equal(reader.children.filter(item => item.className === 'recommendation-overview').length, 1);
  const groups = reader.children.filter(item => item.tag === 'section');
  assert.deepEqual(groups.map(({ dataset, children: [title, ...cards] }) => [
    dataset.scope, title.children[0].textContent, title.children[1].textContent,
    cards.map(card => card.children[0].children[0].textContent),
  ]), [
    ['local', '局部体验', '2', ['体验 4', '体验 2']],
    ['overall', '整体体验', '2', ['体验 3', '体验 1']],
  ]);
  const single = renderJson(JSON.stringify({ problems: [problems[0]] }));
  assert.deepEqual(single.children.filter(item => item.tag === 'section').map(item => item.dataset.scope), ['overall']);
});

test('history formats long final reviews and grammar drafts including double-digit issue IDs', t => {
  documentFixture(t);
  const draft = Array.from({ length: 11 }, (_, i) => ({
    id: 'p' + (i + 1), title: '路线选择' + (i + 1), type: '节奏', description: '- 路线代价不清。\n- 建议先展示代价。',
  }));
  const problems = draft.map((item, i) => ({ ...item, videoFrames: [i], evidenceIds: [], citations: [] }));
  for (const value of [{ overview: '- 先选路线，再核对得分。', problems }, { problems: draft }]) {
    const reader = renderJson(JSON.stringify(value));
    assert.equal(reader.className, 'history-reader-text history-reader-report');
    const cards = reader.children.at(-1).children;
    assert.equal(cards.length, 11);
    assert.match(cards[9].children[0].children.at(-1).textContent, /^p10\b/);
    assert.match(cards[10].children[1].innerHTML, /建议先展示代价/);
  }
});
