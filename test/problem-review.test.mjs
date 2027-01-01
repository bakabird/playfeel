import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { evidenceProblem } from '../dist/server/commentary-evidence.js';
import { ProblemReview } from '../dist/server/problem-review.js';

const fact = { modelId: 'test/vision', thinkingLevel: 'low' };
const grammar = { modelId: 'test/text', thinkingLevel: 'auto' };
const first = { id: 'p1', importance: 'major', description: '数字与场景颜色接近，读起来费力。', evidenceKind: 'visual', citations: [], videoFrames: [1], evidenceIds: [] };
const second = { ...first, id: 'p2', importance: 'minor', description: '三颗星的轮廓叠在一起。' };
const labelled = {
  id: 'p1', title: '数字与场景难区分', type: '信息辨识', description: '**数字和背景颜色接近。**\n\n- 可能增加辨认负担。\n- 对视力较弱的玩家尤其如此。',
  evidenceKind: 'visual', citations: [], videoFrames: [1], evidenceIds: [],
};
const final = problems => JSON.stringify({ overview: '围绕数字展开的游戏。', problems });

function setup(version, style, { factModel = fact, grammarModel = grammar, wholeGame = false, skip = [] } = {}) {
  const research = {
    evidenceVersion: 2, timeline: [0, 1000, 2000], citationIssues: value => Array.isArray(value) ? [] : ['须为数组。'],
    reviewFrames: item => [...item.videoFrames, ...item.citations.map(ref => ref.frame)],
    correction: ref => ref, affectedBy: (a, b) => a.entryId === b.entryId,
    draftProblem: (item, seen) => item.videoFrames.every(n => seen.has(n)) ? undefined : '作者尚未读取',
    reviewProblem: (item, row) => item.videoFrames.every(n => row.frames.includes(n)) ? undefined : '取帧不全',
  };
  const review = new ProblemReview(factModel, [], () => {}, research, 'fact', { model: grammarModel, definition: 'grammar' }, version, style, wholeGame, skip);
  const frames = [1, 2].map(frame => ({ frame, timeUs: research.timeline[frame] }));
  review.event({ kind: 'authorImage', call: 'read', frames });
  const check = (role, problems, options = {}) => {
    const { child = randomUUID(), errors = {}, corrections = [], failedRead, wrongModel } = options;
    const event = { role, call: randomUUID(), draft: { problems } };
    const { block, dispatch } = review.guard({ ...event, kind: 'preflight' });
    if (block) return { block };
    assert.ok(review.event({ ...event, kind: 'draft', dispatch }));
    review.event({ ...event, kind: 'child', child });
    if (role === 'fact' && !failedRead) review.event({ kind: 'frames', child, frames });
    const findings = dispatch.problems.map(({ id }) => {
      if (options.missing === id) return { id, issues: [], verdict: 'insufficient', basis: 'frame', reason: '未取到画面', frames: [], evidenceIds: [] };
      const issues = errors[id] ? [{ kind: role, severity: errors[id], reason: '有疑点' }] : [];
      return role === 'grammar' ? { id, issues } : { id, issues, verdict: issues.length ? 'contradicted' : 'supported',
        basis: 'frame', reason: '原片', frames: [1, 2], evidenceIds: [] };
    });
    review.event({ ...event, kind: 'verdict', child, model: wrongModel ?? (role === 'fact' ? factModel : grammarModel).modelId,
      level: options.level ?? 'low', findings, corrections });
    return { dispatch, ...review.guard({ ...event, kind: 'decision' }) };
  };
  return { review, check };
}

test('experiment reviewer switches never bypass author evidence, readability or the remaining reviewer', () => {
  const { review, check } = setup(3, undefined, { skip: ['fact'] });
  assert.match(check('fact', [labelled]).block, /未启用/);
  assert.match(review.repair(final([labelled])).error, /grammar-review/);
  assert.match(check('grammar', [{ ...labelled, videoFrames: [0] }]).block, /尚未读取/);
  assert.match(check('grammar', [labelled]).message, /均已通过/);
  assert.equal(review.publish(final([labelled]), 'author').status, 'complete');
  const unchecked = setup(3, undefined, { skip: ['fact', 'grammar'] }).review;
  assert.match(unchecked.repair(final([{ ...labelled, title: '' }])).error, /title/);
  assert.match(unchecked.repair(final([{ ...labelled, citations: [{ frame: 0 }] }])).error, /缺少 0/);
  unchecked.verifyReads = () => { throw new Error('未读完物料'); };
  assert.match(unchecked.repair(final([labelled])).error, /未读完/);
  assert.equal(unchecked.publish(final([labelled]), 'author').status, 'failed');
  assert.equal(unchecked.rounds.length, 0);
});

test('v3 requires plain titles and experience types and accepts Markdown instead of grading problems', () => {
  const { check, review } = setup(3);
  assert.match(check('fact', [first]).block, /importance[\s\S]*title[\s\S]*type/);
  for (const [key, value] of [
    ['title', ''], ['title', '数'.repeat(41)], ['title', '# 数字'], ['title', '数\n字'], ['title', '对比 **数字**'],
    ['type', '   '], ['type', '类'.repeat(17)], ['type', '重点问题'], ['type', '一般问题'], ['type', 'major'], ['type', 'EV001 的操作'],
    ['description', '---'], ['description', '字'.repeat(801)], ['description', '**EV**001 是重要的证据。'],
    ['description', '[文字](https://example.com)'], ['description', '![画面](./photo.png)'], ['description', '<b>文字</b>'],
  ]) {
    assert.match(check('fact', [{ ...labelled, [key]: value }]).block, new RegExp(key));
  }
  const long = { ...labelled, title: '数'.repeat(40), type: '类'.repeat(16), description: '字'.repeat(800) };
  assert.deepEqual(check('fact', [long]).dispatch.problems, [long]);
  assert.equal(review.publish(final([long]), 'author').version, 3);
  assert.match(setup(2).check('fact', [labelled]).block, /importance/);
});

test('bullet reviews reject prose, mixed blocks and invalid entries in both fields before publication', () => {
  const { review, check } = setup(3, 'ste-zh-bullets');
  const invalid = [
    '整段文字。', '1. 编号。', '前言\n- 内容。', '- 一项。\n后记', '- 一项。\n  - 二级。',
    '-  第一项。\n- ', '- > 引用', '- # 标题', '- - 二级。', '- 1. 编号', '-     缩进代码',
    '- 一项。二项。', '- ' + '字'.repeat(41), '- **EV**001', '- [文字](https://example.com)',
    '- ![截图](test.png)', '- <b>文字</b>', '- **', '- 一项\\n- 二项', '- 内容\u2028后记',
  ];
  for (const description of invalid) {
    assert.match(check('fact', [{ ...labelled, description }]).block, /p1 description/, description);
  }
  assert.equal(review.rounds.length, 0);
  const item = { ...labelled, description: '- **分数**叠在天空上。\r\n\r\n- 玩家很难看清分数。' };
  const draft = [item];
  check('fact', draft);
  check('grammar', draft);
  const reply = overview => JSON.stringify({ overview, problems: draft });
  for (const text of [...invalid, Array(7).fill('- 内容。').join('\n')]) {
    assert.match(review.repair(reply(text)).error, /overview/, text);
  }
  const overview = '- **得分**很难辨认。\n- 数字和天空的颜色相近。';
  const result = review.publish(reply(overview), 'author');
  assert.equal(result.status, 'complete');
  assert.equal(result.overview, overview);
  assert.deepEqual(result.problems, draft);
  assert.deepEqual(review.rounds.map(r => r.role), ['fact', 'grammar']);
});

test('an empty problem list still needs a bullet overview and the original independent check', () => {
  const { check, review } = setup(3, 'ste-zh-bullets');
  const overview = '- ' + '字'.repeat(40);
  const reply = JSON.stringify({ overview, problems: [] });
  assert.match(review.repair(reply).error, /独立审查/);
  check('fact', []);
  assert.match(review.repair(final([])).error, /overview 必须使用项目符号列表/);
  assert.equal(review.publish(reply, 'author').overview, overview);
  assert.equal(review.rounds.length, 1);
});

test('STE checks visible sentences before dispatch and leaves archived v3 reviews unchanged', () => {
  const { check, review } = setup(3, 'ste-zh');
  const line = '字'.repeat(36) + '「MISS!」**塔顶** score_2。';
  const tooLong = { ...labelled, description: '提示。' + line.replace('塔顶', '塔顶上') };
  assert.match(check('fact', [tooLong]).block, /p1 description 第 1 段第 2 句有 41 字/);
  assert.match(check('fact', [{ ...labelled, description: '开局。'.repeat(7) }]).block, /每段最多 6 句/);
  assert.equal(review.rounds.length, 0);
  const item = { ...labelled, description: '开局。'.repeat(6) + '\n\n- ' + line + '\n- ' + line };
  assert.deepEqual(check('fact', [item]).dispatch.problems, [item]);
  assert.deepEqual(setup(3).check('fact', [tooLong]).dispatch.problems, [tooLong]);
});

test('STE repairs the overview without sending accepted problems back to reviewers', () => {
  const { check, review } = setup(3, 'ste-zh');
  const reply = overview => JSON.stringify({ overview, problems: [labelled] });
  check('fact', [labelled]);
  check('grammar', [labelled]);
  const limit = '字'.repeat(37) + 'SCORE ２４５０ 2.5。';
  assert.equal(review.repair(reply('字'.repeat(39) + '128,256。')), undefined);
  assert.match(review.repair(reply('字'.repeat(39) + '128，256。')).error, /41 字/);
  assert.equal(review.repair(reply('画面中央出现提示「你已经获得了双倍经验奖励！」玩家很难从浅色的背景中看清下面那行白色的小字。')), undefined);
  assert.match(review.repair(reply('加' + limit)).error, /overview 第 1 段第 1 句有 41 字/);
  assert.match(review.repair(reply('开局。'.repeat(7))).error, /每段最多 6 句/);
  assert.equal(review.repair(reply(limit)), undefined);
  const result = review.publish(reply(limit), 'author');
  assert.equal(result.overview, limit);
  assert.deepEqual(result.problems, [labelled]);
  assert.deepEqual(review.rounds.map(item => item.role), ['fact', 'grammar']);
});

test('an empty STE review can repair its overview after the independent empty-draft check', () => {
  const { check, review } = setup(3, 'ste-zh');
  check('fact', []);
  const long = JSON.stringify({ overview: '甲'.repeat(20) + '，' + '乙'.repeat(21) + '。', problems: [] });
  assert.match(review.repair(long).error, /overview.*41 字/);
  assert.equal(review.publish(final([]), 'author').status, 'complete');
  assert.deepEqual(review.rounds.map(item => item.role), ['fact']);
});

test('v3 checks visible claims in all three text fields, including across Markdown emphasis', () => {
  const { check, review } = setup(3);
  review.research.draftProblem = (item, seen) => evidenceProblem(item, undefined, [], [], seen, 2);
  for (const changed of [
    { title: '按下后没有反馈' }, { type: '反馈延迟' }, { description: '没有**反馈**。' },
  ]) {
    assert.match(check('fact', [{ ...labelled, ...changed }]).block, /timing/);
  }
  assert.deepEqual(check('fact', [labelled]).dispatch.problems, [labelled]);
});

test('v3 rechecks only edits to title, type, Markdown or evidence and keeps grammar limited to visible text', () => {
  const { check, review } = setup(3);
  const other = { ...labelled, id: 'p2', title: '轮廓难分', type: '视觉层次', description: second.description };
  let item = labelled;
  const grammarOnly = ({ id, title, type, description }) => ({ id, title, type, description });
  const draft = [item, other];
  assert.deepEqual(check('fact', draft).dispatch.problems, draft);
  assert.deepEqual(check('grammar', draft).dispatch.problems, draft.map(grammarOnly));
  for (const edit of [{ title: '读数费力' }, { type: '视觉对比' }, { description: '数字**难以区分**。' }]) {
    item = { ...item, ...edit };
    const rows = [item, other];
    assert.match(review.repair(final(rows)).error, /未经双审的问题 p1/);
    assert.deepEqual(check('fact', rows).dispatch.problems, [item]);
    assert.match(review.repair(final(rows)).error, /grammar-review/);
    assert.deepEqual(check('grammar', rows).dispatch.problems, [grammarOnly(item)]);
    assert.equal(review.repair(final(rows)), undefined);
  }
  item = { ...item, videoFrames: [2] };
  assert.match(check('fact', [item, other]).message, /停止派发/);
  assert.match(check('grammar', [item, other]).block, /停止派发/);
  assert.deepEqual(review.rounds.at(-1).versions, { p1: 5, p2: 1 });
  const result = review.publish(final([item, other]), 'author');
  assert.equal(result.version, 3);
  assert.deepEqual(result.problems, [item, other]);
});

test('the overview and single-paragraph problems keep review diagnostics out of playable scenes', () => {
  const { review, check } = setup();
  assert.match(check('fact', [{ ...first, description: '问题 p1 被文法审查员驳回。' }]).block, /内部编号/);
  assert.match(check('fact', [{ ...first, description: '现状\n目标' }]).block, /一段/);
  check('fact', []);
  for (const overview of ['本次无可收录问题。', 'p2 双审通过。', '事实审查失败。']) {
    assert.match(review.repair(JSON.stringify({ overview, problems: [] })).error, /内部诊断/);
  }
  assert.equal(review.repair(JSON.stringify({ overview: 'P1 的位置标记贴着画面左侧。', problems: [] })), undefined);
});

test('independent approvals only repeat for changed text or changed evidence', () => {
  const { review, check } = setup();
  const rows = [first, second];
  assert.match(check('grammar', rows).block, /fact-review/);
  assert.deepEqual(check('fact', rows).dispatch.problems, rows);
  assert.match(check('fact', rows).block, /grammar-review/);
  const initial = check('grammar', rows, { errors: { p1: 'moderate', p2: 'minor' } });
  assert.deepEqual(initial.dispatch.problems, rows.map(({ id, description }) => ({ id, description })));
  assert.ok(review.repair(final(rows)));
  const edited = { ...first, description: '数字和背景同色，很难读清。' };
  assert.deepEqual(check('fact', [edited, second]).dispatch.problems, [edited]);
  assert.deepEqual(check('grammar', [edited, second]).dispatch.problems, [{ id: edited.id, description: edited.description }]);
  const evidence = { ...edited, videoFrames: [2] };
  assert.ok(review.repair(final([evidence, second])));
  assert.match(check('fact', [evidence, second]).message, /停止派发/);
  assert.deepEqual(review.rounds.at(-1).versions, { p1: 3, p2: 1 });
  assert.match(check('grammar', [evidence, second]).block, /停止派发/);
  assert.equal(review.publish(final([evidence, second]), 'author').status, 'complete');
  assert.equal(review.rounds.length, 5);
});

test('deleting a disputed item reuses approved text and never publishes an unsent addition', () => {
  const { review, check } = setup();
  check('fact', [first, second], { errors: { p2: 'major' } });
  assert.ok(review.repair(final([first])));
  assert.match(check('grammar', [first]).message, /停止派发/);
  assert.ok(review.repair(final([first, second])));
  assert.ok(review.repair(final([{ ...first, solution: '删除' }])));
  assert.ok(review.repair(final([{ ...first, description: '已改变' }])));
  assert.ok(review.repair('not JSON'));
  const result = review.publish(final([first]), 'author');
  assert.equal(result.status, 'complete');
  assert.deepEqual(result.problems, [first]);
  assert.match(result.omitted[0].reason, /有疑点/);
});

test('empty publication needs an independent check, corrections invalidate earlier approvals', () => {
  const { check, review } = setup();
  assert.ok(review.repair(final([])));
  const citation = { entryId: 'E01' };
  const item = { ...first, citations: [citation] };
  check('fact', [item, second], { errors: { p2: 'major' } });
  check('fact', [item, { ...second, description: '新版文字' }], { corrections: [citation] });
  assert.match(check('grammar', [item]).block, /已纠错/);
  assert.ok(review.repair(final([])));
  check('fact', [], { failedRead: true });
  assert.ok(review.repair(final([])));
  assert.match(check('fact', []).message, /停止派发/);
  assert.equal(review.publish(final([]), 'author').status, 'complete');
});

test('review must use independent children, assigned models and actual frames', () => {
  for (const options of [{ failedRead: true }, { wrongModel: grammar.modelId }]) {
    const { check, review } = setup();
    check('fact', [first], options);
    assert.ok(check('grammar', [first]).block);
    assert.ok(review.repair(final([first])));
  }
  const { check, review } = setup();
  check('fact', [first], { child: 'reused' });
  check('grammar', [first], { child: 'reused' });
  assert.equal(review.publish(final([first]), 'author').status, 'failed');
  assert.ok(check('grammar', [first], { errors: { p1: 'major' } }).message);
  assert.equal(review.publish(final([first]), 'author').status, 'failed');
});

test('pinned reviewer levels reject downgrades and identify the requested and actual level before retry', () => {
  const { review, check } = setup(3, undefined, {
    factModel: { ...fact, thinkingLevel: 'max' },
    grammarModel: { ...grammar, thinkingLevel: 'medium' },
  });
  for (const level of ['medium', 'high', 'low']) {
    const mismatch = '事实审查要求使用 max 档，实际使用 ' + level + ' 档。';
    assert.ok(check('fact', [labelled], { level }).message.startsWith(mismatch));
    assert.equal(review.rounds.at(-1).error, mismatch);
    assert.equal(review.rounds.at(-1).findings, undefined);
    assert.match(check('grammar', [labelled]).block, /fact-review/);
  }
  assert.match(check('fact', [labelled], { level: 'max' }).message, /grammar-review/);
  assert.match(check('grammar', [labelled], { level: 'low' }).message, /文法审查要求使用 medium 档，实际使用 low 档/);
  assert.ok(review.repair(final([labelled])));
  assert.match(check('grammar', [labelled], { level: 'medium' }).message, /停止派发/);
  assert.equal(review.publish(final([labelled]), 'author').status, 'complete');
});

test('automatic reviewer levels accept concrete levels but reject unknown levels', () => {
  const { review, check } = setup(3, undefined, { factModel: { ...fact, thinkingLevel: 'auto' } });
  assert.match(check('fact', [labelled], { level: 'unknown' }).message, /档位或返回的裁决无效/);
  assert.match(check('fact', [labelled], { level: 'high' }).message, /grammar-review/);
  assert.match(check('grammar', [labelled], { level: 'medium' }).message, /停止派发/);
  assert.equal(review.publish(final([labelled]), 'author').status, 'complete');
});

test('new counterevidence blocks a return to the old evidence for the same assertion', () => {
  const { review, check } = setup();
  check('fact', [first]);
  check('grammar', [first]);
  check('fact', [{ ...first, videoFrames: [1, 2] }], { errors: { p1: 'major' } });
  assert.ok(review.repair(final([first])));
  assert.match(check('fact', [first]).message, /停止派发/);
});

test('a missing frame blocks only its own problem', () => {
  const { review, check } = setup();
  check('fact', [first, second], { missing: 'p2' });
  assert.deepEqual(Object.keys(review.rounds[0].blocked), ['p2']);
  assert.match(check('grammar', [first]).message, /停止派发/);
  assert.equal(review.publish(final([first]), 'author').status, 'complete');
});

test('an abandoned preflight can be retried but a dispatched review holds its place', () => {
  const { review } = setup();
  const input = { kind: 'preflight', role: 'fact', draft: { problems: [first] } };
  const old = review.guard({ ...input, call: 'old' });
  const current = review.guard({ ...input, call: 'now' });
  assert.deepEqual(current.dispatch, input.draft);
  assert.equal(review.event({ ...input, ...old, call: 'old', kind: 'draft' }), false);
  assert.equal(review.event({ ...input, ...current, call: 'now', kind: 'draft' }), true);
  assert.match(review.guard({ ...input, call: 'late' }).block, /等待/);
  assert.equal(review.rounds.length, 1);
});

test('whole-game reviews accept later discoveries only after both checks and isolate multi-digit edits', () => {
  const rows = Array.from({ length: 12 }, (_, n) => ({ ...labelled, id: 'p' + (n + 1), title: '选项' + (n + 1) + '的代价难以判断',
    description: '- 结算才显示花费。\n- 玩家很难事先比较不同路线。\n- 建议在岔路口标明代价。' }));
  const reply = problems => JSON.stringify({ overview: '- 这段探索让人难以权衡路线。', problems });
  const legacy = setup(3);
  assert.match(legacy.check('fact', rows).block, /最多 9 条/);
  assert.match(legacy.check('fact', rows.slice(-1)).block, /p1 至 p9/);
  legacy.check('fact', rows.slice(0, 1));
  assert.match(legacy.check('fact', rows.slice(0, 2)).block, /p1 至 p9/);
  const { review, check } = setup(3, 'ste-zh-bullets', { wholeGame: true });
  for (const id of ['p0', 'p01', 'p1', 'p-2', 'p1.2', 'r10']) {
    assert.match(check('fact', [rows[0], { ...rows[1], id }]).block, /不重复的正整数/);
  }
  assert.match(check('fact', [{ ...rows[0], type: '参见 p12' }]).block, /内部编号/);
  assert.match(check('fact', rows).message, /还有 3 条.*fact-review/);
  assert.match(check('grammar', rows).block, /fact-review/);
  assert.match(review.repair(reply(rows)).error, /p10/);
  assert.deepEqual(check('fact', rows).dispatch.problems, rows.slice(9));
  assert.match(check('grammar', rows).message, /还有 3 条.*grammar-review/);
  assert.match(review.repair(reply(rows)).error, /p10/);
  assert.match(check('grammar', rows).message, /停止派发/);
  assert.equal(review.repair(reply(rows)), undefined);
  const extra = { ...rows[0], id: 'p101', title: '重试缺少路线对照' };
  const updated = [extra, ...rows.slice(1)];
  assert.match(review.repair(reply(updated)).error, /未经双审的问题 p101/);
  assert.deepEqual(check('fact', updated).dispatch.problems, [extra]);
  assert.match(review.repair(reply(updated)).error, /grammar-review/);
  assert.deepEqual(check('grammar', updated).dispatch.problems.map(p => p.id), ['p101']);
  const edited = updated.map(p => p.id === 'p10' ? { ...p, description: p.description + '\n- 建议先试做一条新路线。' } : p);
  assert.match(review.repair(reply(edited)).error, /未经双审的问题 p10/);
  assert.deepEqual(check('fact', edited).dispatch.problems.map(p => p.id), ['p10']);
  assert.match(check('grammar', edited).message, /停止派发/);
  const result = review.publish(reply(edited), 'author');
  assert.deepEqual(result.problems, edited);
  assert.deepEqual(result.omitted.map(item => item.id), ['p1']);
});

test('whole-game fact batches deduplicate cited and direct frames and leave room for counterexamples', () => {
  const { review, check } = setup(3, undefined, { wholeGame: true });
  const frames = Array.from({ length: 40 }, (_, frame) => ({ frame, timeUs: frame * 1000 }));
  review.research.timeline = frames.map(row => row.timeUs);
  review.event({ kind: 'authorImage', call: 'batch', frames });
  const ids = (from, to) => frames.slice(from, to).map(row => row.frame);
  const rows = [
    { ...labelled, videoFrames: ids(0, 12) },
    { ...labelled, id: 'p2', videoFrames: ids(11, 23), citations: [{ frame: 23 }] },
    { ...labelled, id: 'p3', videoFrames: [23], citations: [{ frame: 24 }] },
  ];
  assert.deepEqual(check('fact', rows).dispatch.problems, rows.slice(0, 2));
  assert.match(check('grammar', rows).block, /fact-review/);
});

test('whole-game design proposals can change timing while premises stay subject to evidence checks', () => {
  const description = '- 结算页列出了两条路线的得分。\n- 建议结算后立即显示路线代价。\n- 可以试试让标记持续到下一轮。';
  const item = { ...labelled, description };
  const { review, check } = setup(3, 'ste-zh-bullets', { wholeGame: true });
  review.research.draftProblem = (claim, seen) => evidenceProblem(claim, undefined, [], [], seen, 2);
  review.research.reviewProblem = (claim, finding, seen) => evidenceProblem(claim, finding, [], [], seen, 2);
  assert.match(check('fact', [{ ...item, description: '- 结算后路线图立即消失。\n' + description }]).block, /timing/);
  assert.match(check('fact', [{ ...item, description: description + '\n- 建议改为慢放，因为结果立即消失。' }]).block, /timing/);
  assert.match(check('fact', [{ ...item, title: '分数立即消失' }]).block, /timing/);
  assert.deepEqual(check('fact', [item]).dispatch.problems, [item]);
  assert.equal(check('grammar', [item]).dispatch.problems[0].description, description);
  assert.equal(review.publish(JSON.stringify({ overview: '- 路线代价不清。', problems: [item] }), 'author').status, 'complete');
  const quick = setup(3, 'ste-zh-bullets');
  quick.review.research.draftProblem = review.research.draftProblem;
  assert.match(quick.check('fact', [item]).block, /timing/);
  assert.ok(quick.check('fact', [{ ...labelled, title: '「p10」选项难辨', description: '- 分数难辨。' }]).dispatch);
});
