import { GAMEPLAY_BASES, GAMEPLAY_CATEGORIES, GAMEPLAY_KINDS, GAMEPLAY_STATUSES, TESTBENCH_PATH } from '../contracts.js';
import type { GameplayEvidence, GameplayMaterial, GameplayReview, GameplayRule, ModelOption, TestbenchMaterial,
  TestbenchMaterialSummary } from '../contracts.js';
import { node, option, showLine } from './dom.js';
import { ApiError, fetchJson } from './http.js';
import { message, setText } from './i18n.js';
import { evidencePreview, evidenceTime } from './testbench-materials.js';
import { modelEditor } from './testbench-scorers.js';

type Screen = { result: TestbenchMaterial; material: GameplayMaterial; review: GameplayReview; models: ModelOption[];
  open(item: Pick<TestbenchMaterialSummary, 'id' | 'testId'>): void; saved(id: string): void };
type Resource = 'revisions' | 'cases';
const drafts = new Map<string, ReturnType<typeof saveForm>>();
const draftKey = (id: string, resource: Resource, ruleId?: string) => [id, resource, ruleId].join('/');

export function hasGameplayDrafts() {
  return drafts.size > 0;
}

const states = { confirmed: 'complete', hypothesis: 'running', unknown: 'waiting', refuted: 'failed' };

function field(label: string, control: HTMLElement) {
  setText(control, message(label), 'aria-label');
  return node('label', 'prompt-field', [node('span', '', message(label)), control]);
}

function picker(choices: Record<string, string>, value?: string) {
  return node('select', '', Object.entries(choices).map(([key, label]) => option(message(label), key, key === value)));
}

function area(value = '', required = true) {
  return node('textarea', '', [], { value, rows: 2, required, maxLength: 2000 });
}

function link(text: string | (() => string), onclick: () => void) {
  return node('button', 'button button-quiet', text, { type: 'button', onclick });
}

function evidence(screen: Screen, obs: GameplayEvidence) {
  const { result, material, open } = screen;
  const { preview, heading } = evidencePreview(result, obs.state, obs);
  heading.prepend(node('strong', '', message(GAMEPLAY_KINDS[obs.kind])));
  const links = node('div', 'bench-material-deps');
  const label = '#' + obs.segment.index + ' · ' + obs.segment.title;
  for (const key of ['segments', 'events', 'elements', 'interface'] as const) {
    const source = material.sources[key];
    const input = result.dependencies?.find(item => item.material.id === source.materialId);
    const names = key === 'segments' ? [label] : obs[key].map(ref => ref.id + ' · ' + ref.name);
    for (const name of names) {
      const caption = name + ' · v' + source.version;
      const text = key === 'events' ? () => message('模型标题 · 待核实')() + ' · ' + caption : caption;
      links.append(input ? link(text, () => open(input.material)) : node('span', '', text));
    }
  }
  const origin = obs.stateOrigin === 'model' ? '模型描述 · 未经独立核实' : obs.stateOrigin === 'human' ? '人工填写的描述' : '描述来源未记录';
  return node('li', 'bench-evidence', [preview, node('div', '', [heading,
    node('p', 'settings-hint', message(origin)), node('p', '', obs.state),
    ...obs.interface.flatMap(ui => ui.text ? [
      node('small', 'settings-hint', message('界面转录 · {id}', { id: ui.id })), node('blockquote', '', ui.text),
    ] : []), links])]);
}

function saveForm(screen: Screen, resource: Resource, ruleId: string | undefined, children: HTMLElement[], read: () => unknown) {
  const key = draftKey(screen.result.id, resource, ruleId);
  const status = node('p', 'settings-status error', '', { role: 'alert', hidden: true });
  const button = node('button', 'button button-primary', message(resource === 'cases' ? '保存复验题' : '另存为人工修订版'), { type: 'submit' });
  const controls = node('fieldset', 'testbench-fields', [...children, node('div', '', [button])]);
  const discard = node('button', 'button button-quiet', message('放弃草稿'), { type: 'button' });
  const notice = node('span', 'settings-hint', message('本页暂存 · 刷新后清除'));
  const tools = node('div', 'settings-actions', [notice, discard], { hidden: true });
  const form = node('form', 'gameplay-form', [tools, controls, status]);
  let saved = screen.saved;
  const draft = { form, restore(current: Screen) {
    saved = current.saved;
    if (resource === 'revisions' && current.review.successorId) {
      button.disabled = true;
      setText(notice, message('此版已有后续修订。请复制所需内容，打开后续修订核对后再改。'));
    }
  } };
  function remember() {
    drafts.set(key, draft);
    tools.hidden = false;
  }
  form.addEventListener('input', remember);
  form.addEventListener('change', remember);
  discard.addEventListener('click', () => {
    if (controls.disabled || !confirm(message('放弃这份未保存的草稿？')())) return;
    drafts.delete(key);
    const panel = form.closest('details')!;
    if (button.disabled) panel.remove();
    else {
      panel.open = false;
      form.remove();
    }
  });
  let pending: { id: string; body: string } | undefined;
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (controls.disabled || button.disabled) return;
    remember();
    const body = JSON.stringify(read());
    if (pending?.body !== body) pending = { id: crypto.randomUUID(), body };
    controls.disabled = true;
    showLine(status);
    try {
      const path = TESTBENCH_PATH + '/materials/' + screen.result.id + '/' + resource + '/' + pending.id;
      const result = await fetchJson<{ id: string }>(path, '无法保存测试台数据。', {
        method: 'PUT', body, headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(30_000),
      });
      drafts.delete(key);
      saved(resource === 'cases' ? screen.result.id : result.id);
    } catch (error) {
      controls.disabled = false;
      showLine(status, error instanceof ApiError ? error.message : '无法保存测试台数据。');
    }
  });
  return draft;
}

function caseEditor(screen: Screen, rule: GameplayRule) {
  const name = node('input', '', [], { required: true, maxLength: 60,
    value: rule.id + ' · v' + screen.result.version + ' · ' + rule.scope.slice(0, 32) });
  const model = modelEditor(screen.models[0], screen.models);
  const edited = rule.origin?.kind === 'human' || screen.material.revision?.ruleId === rule.id;
  const draft = edited ? message('在「{scope}」范围内，将命题「{claim}」判为「{status}」，并说明画面依据或证据缺口。', {
    scope: rule.scope, claim: rule.claim, status: message(GAMEPLAY_STATUSES[rule.status]),
  })().replace(/\s+/g, ' ') : '';
  const required = area(draft.length <= 2000 ? draft : '');
  const optional = area('', false);
  const lines = (input: HTMLTextAreaElement) => input.value.split(/\r?\n/).map(value => value.trim()).filter(Boolean);
  return saveForm(screen, 'cases', rule.id, [
    ...(required.value ? [node('strong', '', message('已按本条人工修订起草，请核对后再保存。'))] : []),
    node('p', 'settings-hint', message('按本片可复核事实填写标准，每行一条。请写清适用场景和不能推出的结论。保存后在录像 ID 和内容摘要都相同的说明书中选择「重新评分」。')),
    field('复验题名称', name), model.view, field('必须项', required), field('可选项', optional),
  ], () => ({ name: name.value, ruleId: rule.id, model: model.read(), required: lines(required), optional: lines(optional) }));
}

function editEvidence(screen: Screen, remove: () => void, obs?: GameplayEvidence) {
  const kind = picker(GAMEPLAY_KINDS, obs?.kind ?? 'context');
  const state = area(obs?.state);
  const frames = screen.review.frames;
  const frame = node('select', '', [option(message('选择已取证的画面'), ''), ...frames.map(item => {
    const refs = [...item.events, ...item.interface, ...item.elements].map(ref => ref.id).join(' ');
    return option(evidenceTime(item.timeUs) + ' · #' + item.frame + ' · ' + refs, String(item.frame), item.frame === obs?.frame);
  })], { required: true });
  const preview = node('div', 'bench-evidence');
  const selected = (name: string) => Array.from(preview.querySelectorAll<HTMLInputElement>('input[name="' + name + '"]:checked'), el => el.value);
  function show() {
    const item = frames.find(item => String(item.frame) === frame.value);
    preview.replaceChildren();
    if (!item) return;
    const { preview: image, heading } = evidencePreview({ ...screen.result, id: item.imageId }, '#' + item.frame, item);
    const choices = node('div', '', [heading]);
    for (const key of ['events', 'elements', 'interface'] as const) {
      for (const ref of item[key]) {
        const checked = item.frame === obs?.frame && obs[key].some(entry => entry.id === ref.id);
        const label = ref.id + ' · ' + ref.name + ('text' in ref && ref.text ? ' · ' + ref.text : '');
        choices.append(node('label', 'gameplay-check', [node('input', '', [], { type: 'checkbox', value: ref.id, name: key, checked }),
          node('span', '', key === 'events' ? () => message('模型标题 · 待核实')() + ' · ' + label : label)]));
      }
    }
    preview.append(image, choices);
  }
  frame.addEventListener('change', () => { state.value = ''; show(); });
  show();
  return {
    view: node('fieldset', 'testbench-question', [
      node('div', 'testbench-pair', [field('证据类型', kind), field('证据帧', frame)]), preview, field('这一帧可见的事实', state),
      node('button', 'button button-quiet', message('移除证据'), { type: 'button', onclick: remove }),
    ]),
    read: () => ({ frame: Number(frame.value), state: state.value, kind: kind.value,
      eventIds: selected('events'), elementIds: selected('elements'), interfaceIds: selected('interface') }),
  };
}

function ruleEditor(screen: Screen, entry?: GameplayRule) {
  const category = picker(GAMEPLAY_CATEGORIES, entry?.category);
  const status = picker(GAMEPLAY_STATUSES, entry?.status ?? 'unknown');
  const basis = picker(GAMEPLAY_BASES, entry?.basis ?? 'inference');
  const scope = area(entry?.scope);
  const claim = area(entry?.claim);
  const reason = area(entry?.reason);
  const check = area(entry?.check);
  const author = node('input', '', [], { required: true, maxLength: 80 });
  const note = area();
  const list = node('div', 'testbench-scorer-list');
  const editors = new Set<ReturnType<typeof editEvidence>>();
  const changed = () => list.dispatchEvent(new Event('input', { bubbles: true }));
  function add(obs?: GameplayEvidence) {
    const item = editEvidence(screen, () => { editors.delete(item); item.view.remove(); changed(); }, obs);
    editors.add(item);
    list.append(item.view);
  }
  entry?.observations.forEach(add);
  const more = node('button', 'button button-quiet', message('添加证据'), { type: 'button', onclick: () => { add(); changed(); } });
  return saveForm(screen, 'revisions', entry?.id, [
    node('p', 'settings-hint', message('另存版本会保留旧版及下游引用。每次保存一条规则。请同时核对原片和固定版本的编号。')),
    field('分类', category), field('适用范围', scope), field('命题', claim),
    node('div', 'testbench-pair', [field('判断', status), field('依据', basis)]),
    field('判断理由与反例排查', reason), field('复验方法与待确认事项', check),
    node('p', 'settings-hint', message('请勾选同帧引用，保留原片中发现的其他反例。确认界面文字时，每个支持帧都须勾选界面并逐字抄录同帧原文。否定界面文字时，每个反例帧也须引用同帧原文。确认可见规律须有互不重叠的事件。证据冲突时保留推测或未知。')),
    list, node('div', '', [more]), field('修订人', author), field('修订理由与来源', note),
  ], () => ({ ruleId: entry?.id ?? null, author: author.value, note: note.value, rule: {
    category: category.value, scope: scope.value, claim: claim.value, status: status.value, basis: basis.value,
    reason: reason.value, check: check.value, observations: [...editors].map(item => item.read()),
  } }));
}

function hasDigest(material: GameplayMaterial) {
  return typeof material.sourceSha256 === 'string' && /^[a-f0-9]{64}$/.test(material.sourceSha256);
}

function editor(screen: Screen, label: string, resource: Resource, entry?: GameplayRule) {
  const key = draftKey(screen.result.id, resource, entry?.id);
  const draft = drafts.get(key);
  if (!draft && resource === 'revisions' && screen.review.successorId) return [];
  if (resource === 'cases' && !hasDigest(screen.material)) return [];
  const panel = node('details', 'bench-material-details', [node('summary', '', message(label))]);
  if (draft) {
    draft.restore(screen);
    panel.append(draft.form);
    panel.open = true;
  }
  panel.addEventListener('toggle', () => {
    if (panel.open && panel.childElementCount === 1) {
      panel.append((resource === 'cases' ? caseEditor(screen, entry!) : ruleEditor(screen, entry)).form);
    }
  });
  return [panel];
}

function ruleSource(entry: GameplayRule) {
  const { origin, evidenceCheck } = entry;
  const originLabel = origin?.kind === 'human' ? message('本条由 {author} 修订', { author: origin.author })
    : message(origin?.kind === 'model' ? '模型判断 · 未经独立核实' : '判断来源未记录');
  const line = node('p', 'settings-hint', [node('span', '', originLabel)]);
  if (evidenceCheck === 'same-frame-quotes') line.append(node('span', '', message(entry.status === 'refuted'
    ? ' · 每个反例帧均引自同帧转录' : ' · 每个支持帧均引自同帧转录')));
  if (evidenceCheck === 'separate-events') line.append(node('span', '', message(' · 已核对事件区间不重叠')));
  return line;
}

function ruleCard(screen: Screen, entry: GameplayRule) {
  const { status, id, scope, basis, claim, observations, reason, check } = entry;
  const heading = node('h3', '', [node('code', '', id),
    node('span', 'bench-state bench-state-' + states[status], message(GAMEPLAY_STATUSES[status])),
    node('span', 'settings-hint', message(GAMEPLAY_BASES[basis])), node('span', '', scope)]);
  const card = node('article', 'bench-recognition-entry bench-event gameplay-rule', [heading,
    ruleSource(entry), node('p', 'gameplay-claim', claim), node('p', '', reason),
    node('div', 'bench-event-note', [node('strong', '', message('待核对')), node('span', '', check)]),
  ]);
  const counts = (kind: GameplayEvidence['kind']) => observations.filter(item => item.kind === kind).length;
  if (observations.length) card.append(node('details', 'bench-material-details', [
    node('summary', '', message('查看 {count} 帧 · 支持 {support} · 反例 {counter}', {
      count: observations.length, support: counts('support'), counter: counts('counter'),
    })), node('ol', '', observations.map(obs => evidence(screen, obs))),
  ]));
  else card.append(node('p', 'settings-hint', message('尚无可引用画面')));
  if (entry.origin?.kind === 'human' && screen.material.revision?.ruleId !== entry.id) {
    card.append(node('p', 'settings-hint', entry.origin.note));
  }
  card.append(...editor(screen, '人工修正', 'revisions', entry), ...editor(screen, '转为复验题', 'cases', entry));
  return card;
}

function reviewHeader(screen: Screen) {
  const { result, review, material, open } = screen;
  const { revision } = material;
  const header = node('div', 'gameplay-review');
  const openVersion = (id: string) => open({ id, testId: result.testId });
  const versionLink = (id: string, label: string) => {
    const version = result.versions.find(item => item.id === id);
    return node('button', 'button button-quiet', message('{label} · v{version}', { label: message(label), version: version?.version ?? '?' }),
      { type: 'button', onclick: () => openVersion(id) });
  };
  if (revision) {
    header.append(node('strong', '', message('人工修订 · {id} · {author}', { id: revision.ruleId, author: revision.author })),
      node('p', '', revision.note));
    const before = review.previous;
    const after = material.entries.find(item => item.id === revision.ruleId)!;
    for (const [key, rule] of [['修订前', before], ['修订后', after]] as const) {
      if (rule) header.append(node('p', '', message('{label} · {status} · {claim}', {
        label: message(key), status: message(GAMEPLAY_STATUSES[rule.status]), claim: rule.claim,
      })));
    }
    header.append(versionLink(revision.parentId, '查看上一版'));
    if ([...drafts.keys()].some(key => key.startsWith(revision.parentId + '/'))) {
      header.append(node('p', 'settings-hint', message('上一版仍有未保存的草稿。请返回上一版查看。')));
    }
    if (revision.rootId !== revision.parentId) header.append(versionLink(revision.rootId, '查看模型原版'));
  } else header.append(node('strong', '', message('模型整理 · 待人工审阅')));
  if (review.successorId) header.append(versionLink(review.successorId, '打开后续修订'));
  header.append(node('p', 'settings-hint', message('判断只针对所列范围。请回看原片，核对反例。输入、因果和胜负条件仍需作者确认。')));
  if (!hasDigest(material)) header.append(node('p', 'settings-hint', message('本版缺少录像摘要，无法关联复验题。请重新生成说明书。')));
  if (result.sourceMismatch) header.append(node('p', 'settings-hint', message('无法确认当前录像与本版说明书一致。请点击归档截图核对，原片回看已停用。')));
  header.append(...editor(screen, '补充规则', 'revisions'));
  if (review.cases.length) header.append(node('details', 'bench-material-details', [
    node('summary', '', message('本片复验题（{count}）', { count: review.cases.length })),
    node('p', 'settings-hint', message('请在下方「重新评分」中选择复验题。')),
    ...review.cases.map(item => node('div', 'bench-event-note', [
      link(item.scorer.name + ' · ' + item.ruleId + ' · ' + item.materialId.slice(0, 8), () => openVersion(item.materialId)),
      ...item.scorer.questions.flatMap(q => [node('p', '', q.required.join('\n')), node('p', 'settings-hint', q.optional.join('\n'))]),
    ])),
  ]));
  return header;
}

export function gameplayView(screen: Screen) {
  const search = node('input', '', [], { type: 'search' });
  const status = picker({ '': '全部判断', ...GAMEPLAY_STATUSES });
  const count = node('p', 'settings-hint', '', { role: 'status' });
  const view = node('section', 'bench-recognition gameplay-view', [
    reviewHeader(screen), node('div', 'testbench-pair', [field('搜索命题、原文或编号', search), field('判断', status)]), count,
  ]);
  const groups = Object.entries(GAMEPLAY_CATEGORIES).map(([category, label]) => {
    const section = node('section', 'gameplay-category', [node('h3', '', message(label))]);
    const cards = screen.material.entries.filter(rule => rule.category === category).map(rule => {
      const card = ruleCard(screen, rule);
      section.append(card);
      return { card, status: rule.status, text: card.textContent!.toLowerCase() };
    });
    view.append(section);
    return { section, cards };
  });
  function filter() {
    const query = search.value.trim().toLowerCase();
    let shown = 0;
    for (const { section, cards } of groups) {
      for (const item of cards) {
        item.card.hidden = Boolean(status.value && item.status !== status.value) || !item.text.includes(query);
        if (!item.card.hidden) shown++;
      }
      section.hidden = cards.every(item => item.card.hidden);
    }
    setText(count, message('{shown}/{total} 条', { shown, total: screen.material.entries.length }));
  }
  search.addEventListener('input', filter);
  status.addEventListener('change', filter);
  filter();
  return view;
}
