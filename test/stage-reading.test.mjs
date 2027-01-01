import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier !== './markdown-it.js') return next(specifier, context);
    return { shortCircuit: true, url: new URL('../node_modules/markdown-it/dist/browser/markdown-it.esm.min.mjs', import.meta.url).href };
  },
});
const { stageReading } = await import('../dist/client/stage-reading.js').finally(() => hooks.deregister());

test.beforeEach(() => {
  globalThis.document = { createElement: tag => ({
    tag, children: [], append(...items) { this.children.push(...items); }, setAttribute() {},
  }) };
});
test.afterEach(() => { delete globalThis.document; });

function text(node) {
  assert.doesNotMatch(node.tag, /^(img|button|video)$/);
  assert.equal(node.innerHTML, undefined);
  return [node.textContent, ...node.children.map(text)].filter(Boolean).join(' ');
}

function read(type, item, extra = {}) {
  const view = stageReading({ type, text: JSON.stringify({ type, entries: [item], ...extra }) });
  assert.equal(view.tag, 'section');
  return text(view);
}

test('stage descriptions sanitize Markdown and segments show their exact time range and summary', () => {
  const body = stageReading({ type: 'description', text: '- **过场** <img src=x>' });
  assert.match(body.innerHTML, /<strong>过场<\/strong> &lt;img src=x&gt;/);
  const segments = [{ startMs: 65035, endMs: 120000, title: '进入大厅', summary: '玩家打开商店。' }];
  const view = stageReading({ type: 'segments', text: JSON.stringify({ segments }) });
  assert.match(text(view), /进入大厅 S1 · 01:05.035–02:00 玩家打开商店。/);
});

test('recognition, events and gameplay retain visible details and separate observations from hypotheses', () => {
  const observed = { timeUs: 1000000, scene: '大厅', position: '左下角', state: '按钮闪烁' };
  const item = { id: 'E01', name: '按钮', appearance: '红色', observations: [observed] };
  assert.match(read('elements', item), /按钮 E01 红色 00:01 · 大厅 · 左下角 · 按钮闪烁/);
  const ui = read('interface', { ...item, observations: [{ ...observed, text: '<script>按 E', teaching: '按 E' }] });
  assert.match(ui, /<script>按 E.*教学信息 · 按 E/);
  const event = read('events', { id: 'EV1', title: '文字出现', timeUs: 1000000, evidenceMode: 'sampled',
    observations: [{ ...observed, phase: 'during' }], hypotheses: ['可以互动'], questions: ['按键是什么'] });
  assert.match(event, /文字出现.*离散采样.*中段采样.*按钮闪烁.*推测 · 可以互动.*未决问题 · 按键是什么/);
  const rule = read('gameplay', { id: 'R1', claim: '按键互动', status: 'hypothesis', category: 'controls', basis: 'text',
    scope: '大厅', reason: '文字提示', check: '再次进入大厅', observations: [{ ...observed, kind: 'counter' }] });
  assert.match(rule, /按键互动.*推测.*大厅.*文字提示.*反例.*按钮闪烁.*再次进入大厅/);
});

test('behavior and feedback show event references, uncertainties and the recorded sound cue', () => {
  const event = { id: 'EV1', timeUs: 1000000 };
  assert.match(read('behavior', { id: 'B1', kind: 'attempt', observedCount: 1, occurrences: [{ event, spanUs: 500000 }],
    hypotheses: ['尝试开门'] }, { questions: ['是否成功'] }), /尝试.*EV1.*0.5 秒.*推测 · 尝试开门.*未决问题 · 是否成功/);
  const missing = { status: 'insufficient' };
  const feedback = read('feedback', { id: 'F1', event, channels: { animation: missing, effect: missing, camera: missing,
    interface: { status: 'reported', frames: [10, 16] }, state: missing }, audio: { cues: [{ id: 'A' }] } },
  { audio: { warnings: [], evidence: [{ id: 'A', startMs: 1100, observation: '响了一声' }] } });
  assert.match(feedback, /EV1.*采样不足.*界面 · 模型标注 · 帧 10 → 16.*响了一声/);
});

test('empty results retain open questions while invalid or legacy materials remain literal', () => {
  const view = stageReading({ type: 'behavior', text: JSON.stringify({ type: 'behavior', entries: [], questions: ['有更多片段吗'] }) });
  assert.match(text(view), /本阶段没有可展示的条目。.*有更多片段吗/);
  for (const source of ['<svg>', '{"entries":[]}', '{"type":"events","entries":[null]}', '{"type":"events","entries":[{}]}']) {
    const body = stageReading({ type: 'events', text: source });
    assert.equal(body.tag, 'pre');
    assert.equal(text(body), source);
  }
});
