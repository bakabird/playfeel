import assert from 'node:assert/strict';
import test from 'node:test';
import { HOME_ANALYSIS_TIERS } from '../dist/contracts.js';
import { tierModelFields } from '../dist/client/tier-models.js';

function editor(t) {
  const controls = new Map();
  class Control {
    children = [];
    constructor(text, value) { this.textContent = text; this.value = value; }
    set id(value) { this.key = value; controls.set(value, this); }
    get id() { return this.key; }
    setAttribute(name, value) { this[name] = value; }
    getAttribute(name) { return this[name]; }
    append(...nodes) { this.children.push(...nodes); }
    prepend(node) { this.children.unshift(node); }
    add(node) { this.append(node); }
    replaceChildren(...nodes) { this.children = nodes; }
    change(value) { this.value = value; this.onchange(); }
  }
  const get = id => controls.get(id);
  controls.set('tier-models', new Control());
  controls.set('tier-error', new Control());
  globalThis.document = { createElement: () => new Control(), getElementById: get };
  globalThis.Option = Control;
  t.after(() => { delete globalThis.document; delete globalThis.Option; });
  const base = { id: '', alias: 'base', modelId: 'test/base', thinkingLevel: 'low', levels: [] };
  const visual = { id: 'new-1', alias: 'Image', modelId: 'test/vision', input: ['image', 'text'], thinkingLevel: 'low', levels: ['low', 'high'] };
  const text = { ...visual, id: 'text', alias: 'Text', modelId: 'test/text', input: ['text'] };
  const refresh = () => fields.render(base, [visual, text], false);
  const fields = tierModelFields(refresh);
  return { fields, refresh, visual, get };
}

test('settings distinguish a reviewer following its parent from a reviewer pinned to the global model', t => {
  const { fields, refresh, get } = editor(t);
  const [quick, deep] = HOME_ANALYSIS_TIERS;
  assert.ok(refresh());
  assert.equal(get('tier-models').children.length, 2);
  assert.equal(get('tier-30-observation'), undefined);
  get('tier-10-observation').change('new-1');
  get('tier-10-observation-thinking').change('high');
  assert.equal(get('tier-10-fact').value, 'follow');
  assert.equal(get('tier-10-fact-thinking').children[0].textContent, 'high');
  assert.equal(get('tier-10-fact-thinking').disabled, true);
  assert.equal(get('tier-60-observation').value, '');
  assert.equal(get('tier-10-fact').children.some(item => item.value === 'text'), false);
  assert.equal(get('tier-10-grammar').children.some(item => item.value === 'text'), true);
  get('tier-60-grammar').change('text');
  get('tier-10-fact').change('');
  assert.deepEqual(fields.value, {
    [quick.planId]: { observation: { id: 'new-1', thinkingLevel: 'high' }, fact: { id: '' } },
    [deep.planId]: { grammar: { id: 'text' } },
  });
  get('tier-10-fact').change('follow');
  get('tier-10-observation').change('');
  get('tier-60-grammar').change('follow');
  assert.deepEqual(fields.value, {});
});

test('renames preserve a tier assignment and unavailable models or levels require correction before saving', t => {
  const { fields, refresh, visual, get } = editor(t);
  fields.load({ [HOME_ANALYSIS_TIERS[1].planId]: { commentary: { id: visual.id, thinkingLevel: 'high' } } });
  visual.alias = 'Updated';
  assert.ok(refresh());
  assert.equal(get('tier-60-grammar').children[0].textContent, '跟随作者 · Updated');
  visual.levels = ['low'];
  assert.equal(refresh(), false);
  assert.equal(get('tier-60-commentary-thinking')['aria-invalid'], 'true');
  assert.equal(get('tier-error').hidden, false);
  get('tier-60-commentary-thinking').change('');
  assert.ok(refresh());
  visual.input = ['text'];
  assert.equal(refresh(), false);
  assert.equal(get('tier-60-commentary')['aria-invalid'], 'true');
  get('tier-60-commentary').change('');
  assert.ok(refresh());
  assert.equal(get('tier-error').hidden, true);
});
