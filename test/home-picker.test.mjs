import assert from 'node:assert/strict';
import { test } from 'node:test';
import { homeModels } from '../dist/client/home-models.js';
import { planName, planPicker } from '../dist/client/home-plan.js';
import { ANALYSIS_TIERS, COMMENTARY_MODEL_HEADER, DEFAULT_ANALYSIS_TIER, FACT_MODEL_HEADER, FULL_ANALYSIS_TIER,
  GRAMMAR_MODEL_HEADER, HOME_ANALYSIS_TIERS, MODEL_SETTINGS_PATH, OBSERVATION_MODEL_HEADER, PUBLISHED_PLANS_PATH,
  QUICK_ANALYSIS_TIER } from '../dist/contracts.js';

const choice = ({ planId, name }) => ({ planId, name, version: 1 });
const key = ({ planId, version }) => planId + '/' + version;
const standard = choice(DEFAULT_ANALYSIS_TIER);
const quick = choice(QUICK_ANALYSIS_TIER);
const timed = HOME_ANALYSIS_TIERS.map(choice);
const labels = ['速评 · 10 分钟', '深评 · 60 分钟'];
const oldDeep = { planId: 'fa859239-c529-41af-94dd-fe453fd40d52', name: '深评', version: 1 };
const oldFull = { planId: '370fa4fa-9989-42a6-976e-0a92824c5cef', name: '全量', version: 1 };
const retired = [
  { planId: '5aec00e1-d5b0-4d3f-ac24-a07788e602f3', name: '全量', version: 1 },
  { planId: 'f9f7e8fc-69d8-4b2a-824a-eacf8e13136a', name: '60 分钟', version: 1 },
];

function controls(t) {
  class Control {
    constructor(text, value) { this.textContent = text; this.value = value; }
    setAttribute(name, value) { this[name] = value; }
    removeAttribute(name) { delete this[name]; }
    replaceChildren(...children) { this.children = children; }
    append(child) { this.children.push(child); }
    add(child) { this.append(child); }
    prepend(child) { this.children.unshift(child); }
    change(value) { this.value = value; this.onchange(); }
  }
  const nodes = new Map();
  function getElementById(id) {
    if (!nodes.has(id)) nodes.set(id, new Control());
    return nodes.get(id);
  }
  globalThis.document = { getElementById, createElement: () => new Control() };
  globalThis.Option = Control;
  t.after(() => { delete globalThis.document; delete globalThis.Option; });
  return getElementById;
}

test('the two time tiers show processing targets and default to Quick review', t => {
  const get = controls(t);
  const picker = planPicker(timed.toReversed(), () => {});
  const hints = [/分批取帧.*事实与文法审查/, /先用速评定位局部问题.*玩家行为.*玩法规则.*视听反馈.*整体体验/];
  assert.equal(key(picker.selection), key(quick));
  assert.deepEqual(picker.select.children.map(item => item.textContent), labels);
  for (const [index, plan] of timed.entries()) {
    picker.select.change(key(plan));
    const hint = get('analysis-plan-hint').textContent;
    assert.match(hint, hints[index]);
    assert.match(hint, /目标用时不含排队.*首稿完成后按剩余时间安排补充核验/);
    assert.doesNotMatch(hint, /处理时长不限/);
    assert.equal(planName(plan), labels[index] + ' · v1');
    assert.equal(picker.fixedResearch, false);
    assert.equal(picker.invalid, false);
  }
});

test('retired half-hour requests require a new choice while full-hour requests keep their ID and history label', async t => {
  const get = controls(t);
  const plans = [quick, oldDeep, oldFull];
  t.mock.method(globalThis, 'fetch', async () => Response.json(plans));
  const picker = planPicker(plans, () => {});
  const hint = () => get('analysis-plan-hint').textContent;
  assert.deepEqual(picker.select.children.map(item => item.textContent), labels);
  assert.equal(planName(oldDeep), '深评 · 30 分钟 · v1');
  assert.equal(planName(oldFull), '全量 · 60 分钟 · v1');
  picker.set(oldDeep);
  assert.equal(picker.invalid, true);
  assert.match(hint(), /原评测档位已停用/);
  await picker.refresh();
  assert.equal(picker.invalid, true);
  assert.equal(picker.select.children.at(-1).disabled, true);
  assert.equal(picker.select.children.at(-1).textContent, planName(oldDeep));
  picker.select.change(key(quick));
  assert.equal(picker.invalid, false);
  assert.deepEqual(picker.select.children.map(item => item.textContent), labels);
  picker.set(oldFull);
  assert.equal(picker.invalid, false);
  assert.equal(picker.select.value, key(timed[1]));
  assert.match(hint(), /玩家行为/);
});

test('retired Max and seven-stage tiers keep their history labels and prefill the current full hour', async t => {
  const get = controls(t);
  const plans = [...retired, ...timed];
  t.mock.method(globalThis, 'fetch', async () => Response.json(plans));
  const picker = planPicker(plans, () => {});
  const hint = () => get('analysis-plan-hint').textContent;
  assert.deepEqual(retired.map(planName), ['全量 · Max · v1', '60 分钟 · v1']);
  for (const plan of retired) {
    picker.set(plan);
    assert.equal(key(picker.selection), key(choice(FULL_ANALYSIS_TIER)));
    assert.equal(picker.select.value, key(picker.selection));
    assert.equal(picker.fixedResearch, false);
    assert.equal(picker.invalid, false);
    assert.deepEqual(picker.select.children.map(item => item.textContent), labels);
    assert.equal(hint(), '原请求使用「' + planName(plan).replace(' · v1', '') + '」。本次回填改用「深评 · 60 分钟」。目标用时不含排队。');
    await picker.refresh();
    assert.equal(key(picker.selection), key(choice(FULL_ANALYSIS_TIER)));
    assert.deepEqual(picker.select.children.map(item => item.textContent), labels);
    assert.match(hint(), /玩家行为/);
    assert.doesNotMatch(hint(), /回填/);
    picker.set(plan);
    picker.select.change(key(quick));
    assert.doesNotMatch(hint(), /回填/);
  }
});

test('prefill never substitutes a similarly named custom plan or revives Max if the full tier is missing', t => {
  controls(t);
  const custom = { planId: 'custom', version: 1, name: '全量' };
  const picker = planPicker([custom, quick, ...retired], () => {});
  picker.set(custom);
  assert.equal(key(picker.selection), key(custom));
  assert.equal(picker.fixedResearch, true);
  picker.set(retired[0]);
  assert.equal(picker.invalid, true);
  assert.equal(picker.select.children.at(-1).disabled, true);
  assert.ok(picker.select.children.every(item => !item.textContent.includes('Max')));
});

test('legacy v1 plans reappear on prefill, stay selectable on refresh and yield to published versions', async t => {
  const get = controls(t);
  let plans = timed;
  t.mock.method(globalThis, 'fetch', async () => Response.json(plans));
  const picker = planPicker(timed, () => {});
  picker.set();
  assert.equal(key(picker.selection), key(standard));
  assert.equal(picker.invalid, false);
  for (const tier of ANALYSIS_TIERS) {
    const selected = choice(tier);
    picker.set(selected);
    assert.deepEqual(picker.select.children.map(item => item.textContent), [...labels, tier.name + ' · v1']);
    picker.select.change(key(quick));
    picker.select.change(key(selected));
    await picker.refresh();
    assert.equal(key(picker.selection), key(selected));
    assert.equal(picker.invalid, false);
    assert.equal(picker.fixedResearch, false);
    assert.doesNotMatch(get('analysis-plan-hint').textContent, /目标用时|处理时长不限/);
  }
  picker.set(standard);
  plans = [...timed, { ...standard, version: 2 }];
  await picker.refresh();
  assert.equal(picker.invalid, true);
  assert.equal(picker.select.children.at(-1).disabled, true);
  picker.select.change(key(plans.at(-1)));
  assert.equal(picker.fixedResearch, true);
  assert.equal(picker.invalid, false);
});

test('published and custom plans keep their names, models and versions apart from the time tiers', t => {
  const get = controls(t);
  const published = { ...standard, version: 2, stageModels: [{ modelId: 'test/eye', thinkingLevel: 'low' }] };
  const custom = { planId: 'custom', name: quick.name, version: 1 };
  const plans = [published, custom, ...timed];
  const picker = planPicker(plans, () => {});
  assert.equal(key(picker.selection), key(quick));
  assert.equal(picker.fixedResearch, false);
  assert.deepEqual(picker.select.children.map(item => item.textContent), [...labels, '常规 · v2', '自定义 · 速评 · v1']);
  picker.set();
  assert.equal(picker.select.value, key(published));
  assert.equal(picker.fixedResearch, true);
  assert.equal(get('fixed-research-models').children[0].textContent, 'test/eye · low');
  picker.set(standard);
  assert.equal(picker.invalid, true);
  assert.equal(picker.select.children.at(-1).disabled, true);
  picker.select.change(key(custom));
  assert.equal(picker.fixedResearch, true);
  assert.equal(picker.invalid, false);
  assert.doesNotMatch(get('analysis-plan-hint').textContent, /目标用时|处理时长不限/);
  picker.select.change(key(quick));
  assert.equal(get('observation-field').hidden, false);
  assert.equal(planPicker([standard], () => {}).select.value, key(standard));
});

function modelControls(t, plans = timed) {
  const get = controls(t);
  const models = homeModels(() => models.setBusy(false));
  const sync = () => {
    models.setPlan(picker.selection.planId, picker.fixedResearch);
    models.setBusy(false);
  };
  const picker = planPicker(plans, sync);
  sync();
  function request() {
    assert.equal(models.invalid, false);
    const headers = new Headers();
    models.apply(headers);
    return [OBSERVATION_MODEL_HEADER, COMMENTARY_MODEL_HEADER, FACT_MODEL_HEADER, GRAMMAR_MODEL_HEADER]
      .map(name => JSON.parse(headers.get(name)));
  }
  return { get, models, picker, request };
}

test('without tier defaults switching tiers and refreshing plans preserve explicit choices', async t => {
  const { get, models, picker } = modelControls(t);
  const preset = { id: 'vision', alias: 'Vision', modelId: 'test/vision', thinkingLevel: 'max', allowedThinkingLevels: ['auto', 'max'] };
  t.mock.method(globalThis, 'fetch', async path => Response.json(path === PUBLISHED_PLANS_PATH ? timed : { models: [preset.modelId] }));
  await models.refresh({ revision: 1, models: [preset], defaultModelId: 'test/base', defaultThinkingLevel: 'low' });
  get('observation-model').change(preset.id);
  get('observation-thinking').change('auto');
  get('fact-model').change('');
  for (const selected of timed) {
    picker.select.change(key(selected));
    await picker.refresh();
    assert.equal(key(picker.selection), key(selected));
    const headers = new Headers();
    models.apply(headers);
    assert.deepEqual(JSON.parse(headers.get(OBSERVATION_MODEL_HEADER)), { id: preset.id, modelId: preset.modelId, thinkingLevel: 'auto' });
    assert.deepEqual(JSON.parse(headers.get(FACT_MODEL_HEADER)), { id: '', modelId: 'test/base', thinkingLevel: 'low' });
  }
});

const base = { id: '', modelId: 'test/base', thinkingLevel: 'low' };
const study = { id: 'eye', modelId: 'test/eye', thinkingLevel: 'auto' };
const write = { id: 'author', modelId: 'test/author', thinkingLevel: 'low' };
const edit = { id: 'text', modelId: 'test/text', thinkingLevel: 'high' };
const follows = value => ({ ...value, follow: true });
const images = { models: [study.modelId, write.modelId] };
const settings = {
  revision: 1, defaultModelId: base.modelId, defaultThinkingLevel: base.thinkingLevel,
  models: [study, write, edit].map(model => ({ ...model, alias: model.id, allowedThinkingLevels: [model.thinkingLevel, 'medium'] })),
  tierDefaults: {
    [quick.planId]: { observation: { id: study.id }, commentary: { id: write.id }, grammar: { id: edit.id } },
    [timed[1].planId]: { observation: { id: write.id, thinkingLevel: 'medium' }, commentary: { id: study.id }, fact: { id: '' } },
  },
};

test('initial and switched tiers apply only the target defaults and reviewer links to the submitted headers', async t => {
  const custom = { planId: 'custom', version: 1, name: '自定义' };
  const { picker, models, get, request } = modelControls(t, [...timed, custom]);
  t.mock.method(globalThis, 'fetch', async () => Response.json(images));
  await models.refresh(settings);
  assert.deepEqual(request(), [study, write, follows(study), edit]);
  assert.equal(get('grammar-model').value, edit.id);
  assert.equal(get('fact-model').value, 'follow');
  get('observation-thinking').change('medium');
  get('fact-model').change(write.id);
  picker.select.change(key(timed[1]));
  assert.deepEqual(request(), [{ ...write, thinkingLevel: 'medium' }, study, base, follows(study)]);
  assert.equal(get('observation-thinking').value, 'medium');
  assert.equal(get('fact-model').value, '');
  get('commentary-model').change(write.id);
  picker.select.change(key(quick));
  assert.deepEqual(request(), [study, write, follows(study), edit]);
  picker.select.change(key(custom));
  assert.deepEqual(request(), [null, base, follows(base), follows(base)]);
  assert.equal(get('observation-model').disabled, true);
  picker.select.change(key(quick));
  assert.deepEqual(request(), [study, write, follows(study), edit]);
});

test('a tier without defaults uses the global model when switching from a configured tier', async t => {
  const { picker, models, request } = modelControls(t);
  t.mock.method(globalThis, 'fetch', async () => Response.json(images));
  await models.refresh({ ...settings, tierDefaults: { [quick.planId]: settings.tierDefaults[quick.planId] } });
  assert.deepEqual(request(), [study, write, follows(study), edit]);
  picker.select.change(key(timed[1]));
  assert.deepEqual(request(), [base, base, follows(base), follows(base)]);
});

test('settings refresh updates untouched roles but keeps explicit global, follow and thinking choices', async t => {
  const { get, picker, models, request } = modelControls(t);
  const next = { ...settings, revision: 2, tierDefaults: { [quick.planId]: {
    observation: { id: write.id }, commentary: { id: study.id }, fact: { id: write.id }, grammar: { id: edit.id },
  } } };
  t.mock.method(globalThis, 'fetch', async path => Response.json(path === MODEL_SETTINGS_PATH ? next
    : path === PUBLISHED_PLANS_PATH ? timed : images));
  await models.refresh(settings);
  get('observation-model').change('');
  get('commentary-thinking').change('medium');
  get('grammar-model').change('follow');
  await Promise.all([models.refresh(), picker.refresh()]);
  const changed = { ...write, thinkingLevel: 'medium' };
  assert.deepEqual(request(), [base, changed, write, follows(changed)]);
  picker.select.change(key(timed[1]));
  picker.select.change(key(quick));
  assert.deepEqual(request(), [write, study, write, edit]);
});

test('a history prefill during capability lookup wins over tier defaults and survives focus refresh', async t => {
  const { models, picker, request } = modelControls(t);
  t.mock.method(globalThis, 'fetch', async () => Response.json(images));
  const initial = models.refresh(settings);
  assert.equal(models.invalid, true);
  picker.set(timed[1]);
  models.prefill({ observationModel: study, commentaryModel: write, factFollow: true, grammarFollow: true });
  await initial;
  await models.refresh({ ...settings, revision: 2 });
  assert.deepEqual(request(), [study, write, follows(study), follows(write)]);
  picker.select.change(key(quick));
  assert.deepEqual(request(), [study, write, follows(study), edit]);
});

test('a tier switch during settings refresh uses the incoming defaults and clears the previous override', async t => {
  const { get, picker, models, request } = modelControls(t);
  const pending = Promise.withResolvers();
  t.mock.method(globalThis, 'fetch', async path => path === MODEL_SETTINGS_PATH ? pending.promise : Response.json(images));
  await models.refresh({ ...settings, tierDefaults: {} });
  get('commentary-model').change(write.id);
  const refresh = models.refresh();
  picker.select.change(key(timed[1]));
  assert.equal(models.invalid, true);
  pending.resolve(Response.json({ ...settings, revision: 2 }));
  await refresh;
  assert.deepEqual(request(), [{ ...write, thinkingLevel: 'medium' }, study, base, follows(study)]);
});

test('overlapping refreshes use the newest tier defaults and unavailable assignments block submission', async t => {
  const { get, models, request } = modelControls(t);
  const delayed = Promise.withResolvers();
  t.mock.method(globalThis, 'fetch', async path => path === MODEL_SETTINGS_PATH ? delayed.promise : Response.json(images));
  const previous = models.refresh();
  await models.refresh(settings);
  delayed.resolve(Response.json({ ...settings, tierDefaults: {} }));
  await previous;
  assert.deepEqual(request(), [study, write, follows(study), edit]);
  await models.refresh({ ...settings, revision: 2, tierDefaults: { [quick.planId]: {
    observation: { id: 'removed' }, commentary: { id: edit.id }, fact: { id: study.id, thinkingLevel: 'max' },
  } } });
  assert.equal(models.invalid, true);
  assert.equal(get('observation-model').value, 'unavailable');
  assert.equal(get('commentary-model').value, 'unavailable');
  assert.equal(get('fact-thinking')['aria-invalid'], 'true');
  get('observation-model').change(study.id);
  get('commentary-model').change(write.id);
  get('fact-model').change('follow');
  assert.deepEqual(request(), [study, write, follows(study), follows(write)]);
});
