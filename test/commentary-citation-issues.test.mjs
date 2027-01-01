import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { CommentaryMaterials } from '../dist/server/commentary-materials.js';
import { CommentaryReview } from '../dist/server/commentary-review.js';

function bundle(version = 2) {
  const sourceSha256 = 'a'.repeat(64);
  const video = { id: 'jelly', durationMs: 1000, sourceSha256 };
  const result = { video, sourceSha256, snapshot: { stages: [] }, materials: {}, stages: [] };
  const timeline = Array.from({ length: 10 }, (_, i) => i * 100000);
  const observed = (frame, info) => ({ frame, timeUs: timeline[frame], ...info });
  function add(type, data, upstream = []) {
    const base = { id: type, type, video, version: 1, testId: type, shelfId: type, runId: 'run-' + type, model: {} };
    const dependencies = Object.fromEntries(upstream.map(key => [key, result.materials[key]]));
    const sources = Object.fromEntries(upstream.map(key => [key, { materialId: key, version: 1 }]));
    const details = { videoId: video.id, durationMs: video.durationMs, type, schemaVersion: 1, sourceSha256, sources, ...data };
    const frames = [...new Set(data.entries?.flatMap(entry => entry.observations.map(obs => obs.frame)))];
    const evidence = frames.map(frame => observed(frame, { sha256: sourceSha256 }));
    const hashes = data.entries && Object.fromEntries(frames.map(frame => [frame, sourceSha256]));
    result.materials[type] = { ...base, dependencies, sourceSha256, hashes, evidence, origin: 'model',
      independentlyVerified: false, text: JSON.stringify(details) };
    result.snapshot.stages.push({ id: type, testId: type, outputType: type, outputShelf: type, model: {},
      sources: Object.fromEntries(upstream.map(key => [key, { stageId: key }])) });
    result.stages.push({ stageId: type, status: 'complete', attempts: [{ ...base, sourceSha256, inputs: dependencies, output: base }] });
  }
  add('segments', { segments: [{ startMs: 0, endMs: 500, title: '标题', summary: '初始画面' }] });
  add('interface', { entries: [{ id: 'UI01', observations: [observed(0, { text: '任意拖拽进入', state: '提示仍可见', position: '屏幕下方' })] }] });
  add('events', { entries: [{ id: 'EV001', title: '地图提示', titleStatus: 'unverified_model_text', timeUs: timeline[1],
    evidenceMode: 'sampled', verification: { frameTimes: 'checked', referenceIds: 'checked', input: 'unknown', causality: 'unknown', outcome: 'unknown' },
    observations: ['before', 'during', 'after'].map((phase, frame) => observed(frame, { phase, state: '提示可见', stateStatus: 'unverified_model_text' })) }] });
  add('gameplay', { entries: [{ id: 'R001', claim: 'WASD 走路', status: 'confirmed', basis: 'text', evidenceCheck: 'same-frame-quotes',
    origin: { kind: 'model', independentlyVerified: false }, observations: [1, 4].map(frame => observed(frame, {
      kind: 'support', stateOrigin: 'model', events: frame === 1 ? [{ id: 'EV001', name: '地图提示', titleStatus: 'unverified_model_text' }] : [],
    })) }] }, ['events']);
  add('feedback', { schemaVersion: 2, evidenceScope: 'sampledFrames', modelAssessment: 'unverified',
    entries: [{ id: 'F01', observations: [observed(1, { eventId: 'EV001', phase: 'during' })] }] }, ['events']);
  return new CommentaryMaterials(result, timeline, version);
}

test('masked inputs never enter the author index, permitted reads, evidence registry or reviewer prompts', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'playfeel-mask-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { result, timeline } = bundle();
  const masked = new CommentaryMaterials(result, timeline, 2, ['events', 'interface']);
  const saved = { ompWorkspace: () => dir, saveWorkspace() {} };
  const { workspace, materialAccess } = await masked.prepare(saved, 'job', 'sample', true);
  assert.deepEqual(Object.keys(masked.result.materials), ['segments', 'gameplay', 'feedback']);
  assert.equal(masked.diagnostics.events, 0);
  assert.equal(masked.diagnostics.linkedPairs, 0);
  assert.doesNotMatch(masked.reviewLocations(), /任意拖拽进入|EV001|UI01/);
  assert.doesNotMatch(await readFile(join(workspace, 'INDEX.md'), 'utf8'), /(?:events|interface)\.json|EV001|UI01/);
  assert.ok(materialAccess.paths.every(path => !/events|interface/.test(path)));
  const manual = JSON.parse(await readFile(join(workspace, 'materials', 'gameplay.json'), 'utf8'));
  assert.deepEqual(manual.sources, {});
  assert.ok(JSON.parse(result.materials.gameplay.text).sources.events);
  const ref = { materialId: 'events', version: 1, entryId: 'EV001', frame: 1, quote: '切换' };
  assert.match(masked.citationIssues([ref], 'visual').join(''), /物料目录/);
  assert.equal(masked.correction({ ...ref, reason: '错误' }, new Set([1])), undefined);
});

test('commentary and resume reject a damaged transcript source without rewriting the original evidence', () => {
  const { result, timeline } = bundle();
  const material = result.materials.interface;
  const data = JSON.parse(material.text);
  const target = data.entries[0];
  const text = '拖动图标';
  data.entries.push({ id: 'UI02', role: '未知', observations: [{ ...target.observations[0], text }] });
  target.role = { frame: 0, quote: text, sourceEntryId: 'UI02' };
  material.text = JSON.stringify(data);
  assert.doesNotThrow(() => new CommentaryMaterials(result, timeline));
  target.role.sourceEntryId = 'UI03';
  material.text = JSON.stringify(data);
  assert.throws(() => new CommentaryMaterials(result, timeline), /同帧文字依据/);
  assert.equal(material.text, JSON.stringify(data));
});

const ui = { materialId: 'interface', version: 1, entryId: 'UI01', frame: 0, quote: '提示仍可见' };
const rule = { materialId: 'gameplay', version: 1, entryId: 'R001', frame: 1, quote: 'WASD 走路' };
const event = { materialId: 'events', version: 1, entryId: 'EV001', frame: 1, quote: '地图提示' };

function reviewedBatch({ draftConflict = true, missingFrame = false, contradiction = false } = {}) {
  const model = { modelId: 'reviewer', thinkingLevel: 'low' };
  const review = new CommentaryReview(model, [], () => {}, bundle());
  const recommendations = Array.from({ length: 8 }, (_, i) => ({
    tier: 'explore', title: '建议' + (i + 1), current: i === 3 ? '地图上的操作方式不明确' : '提示仍可见',
    target: '辨认', solution: '注明操作', tradeoff: '占用空间', evidenceIds: [], evidenceKind: 'visual',
    videoFrames: [], citations: i === 3 && draftConflict ? [ui, rule] : [ui],
  }));
  const draft = { recommendations: recommendations.map((row, i) => ({ ...row, id: 'r' + (i + 1) })) };
  review.event({ kind: 'draft', call: 'audit', draft: structuredClone(draft) });
  review.event({ kind: 'frames', child: 'audit-child', frames: [{ frame: 0, timeUs: 0 }, { frame: 1, timeUs: 100000 }] });
  const findings = draft.recommendations.map(({ id }, i) => ({
    id, verdict: contradiction && i === 1 ? 'contradicted' : 'supported', basis: 'frame', reason: '核对原片',
    issues: contradiction && i === 1 ? [{ kind: 'fact', severity: 'major', reason: '不符' }] : [],
    frames: missingFrame && i === 0 ? [1] : [0, 1], evidenceIds: [],
  }));
  review.event({ kind: 'verdict', call: 'audit', child: 'audit-child', model: model.modelId, level: 'low', findings });
  const final = { overview: '地图上的操作方式不明确', recommendations };
  return { review, final, publish: () => review.publish(JSON.stringify(final), 'author') };
}

test('one visual rule citation cannot suppress the other seven recommendations or leak through the overview', () => {
  const { review, publish, final } = reviewedBatch();
  assert.match(review.evidenceProblem(), /recommendations\[3\]\.citations\[1\].*R001/);
  const result = publish();
  assert.equal(result.status, 'complete');
  assert.deepEqual(result.recommendations, final.recommendations.filter((_, i) => i !== 3));
  assert.deepEqual(result.omitted.map(row => row.id), ['r4']);
  assert.equal(result.overview, '提示仍可见');
  assert.doesNotMatch(JSON.stringify(result), /地图上的操作方式不明确/);
  assert.equal(review.rounds[0].draft.recommendations.length, 8);
});

test('a correction outside its source frames blocks the round without losing other verified corrections', () => {
  const model = { modelId: 'reviewer', thinkingLevel: 'low' };
  const review = new CommentaryReview(model, [], () => {}, bundle());
  const fix = { materialId: 'interface', version: 1, entryId: 'UI01', frame: 0, reason: '与该帧矛盾' };
  review.event({ kind: 'draft', call: 'audit', draft: { recommendations: [] } });
  review.event({ kind: 'frames', child: 'audit-child', frames: [{ frame: 0, timeUs: 0 }, { frame: 1, timeUs: 100000 }] });
  review.event({ kind: 'verdict', call: 'audit', child: 'audit-child', model: model.modelId, level: 'low',
    findings: [], corrections: [fix, { ...fix, frame: 1 }] });
  assert.match(review.evidenceProblem(), /corrections\[1\].*原登记帧/);
  assert.deepEqual(review.rounds[0].corrections, [fix]);
  assert.equal(review.publish(JSON.stringify({ overview: '画面中的提示', recommendations: [] }), 'author').status, 'failed');
});

for (const limit of [3, 1]) test('recovery with an initial limit of ' + limit + ' narrows only dispatched rounds and never accepts disputed advice', () => {
  const { final } = reviewedBatch({ draftConflict: false });
  const model = { modelId: 'reviewer', thinkingLevel: 'low' };
  const review = new CommentaryReview(model, [], () => {}, bundle(), undefined, limit);
  const draft = count => ({ recommendations: final.recommendations.slice(0, count).map((row, i) => ({ ...row, id: 'r' + (i + 1) })) });
  const counts = limit === 1 ? [1, 1, 1] : [3, 2, 1, 1];
  for (const [i, count] of counts.entries()) {
    const call = 'pass' + i;
    const child = 'child' + i;
    const preflight = size => review.guard({ kind: 'preflight', call, draft: draft(size) });
    assert.ok(preflight(count + 1).block.includes('最多 ' + count + ' 条'));
    assert.deepEqual(preflight(count), {});
    review.event({ kind: 'draft', call, draft: draft(count) });
    review.event({ kind: 'frames', child, frames: [{ frame: 0, timeUs: 0 }] });
    const findings = draft(count).recommendations.map(({ id }) => ({
      id, verdict: 'insufficient', reason: '证据不足', basis: 'frame', frames: [0], evidenceIds: [],
      issues: [{ kind: 'fact', severity: 'minor', reason: '证据不足' }],
    }));
    review.event({ kind: 'verdict', call, child, model: model.modelId, level: 'low', findings });
    const { message } = review.guard({ kind: 'decision', call });
    assert.match(message, /本稿未通过/);
    assert.equal(message.includes('连续复核仍有争议'), limit === 1 && i >= 2);
  }
  assert.equal(review.publish(JSON.stringify({ ...final, recommendations: final.recommendations.slice(0, 1) }), 'author').status, 'failed');
});

test('the author gets all coverage gaps alongside factual objections and a shared deadline without bypassing review', () => {
  const { review, publish } = reviewedBatch({ missingFrame: true, contradiction: true });
  const { message } = review.guard({ kind: 'decision', call: 'audit' }, undefined, Date.now() + 90000);
  assert.match(message, /共剩约 \d+ 秒/);
  assert.match(message, /优先删除/);
  assert.match(message, /r1 .*缺少帧 0/);
  assert.match(message, /r2 contradicted/);
  assert.match(message, /recommendations\[3\]\.citations/);
  assert.match(message, /可原样保留 r3、r5、r6、r7、r8/);
  assert.equal(publish().status, 'failed');
});

test('partial release never bypasses review, factual contradictions, missing coverage or changed prose', () => {
  for (const scenario of [{ missingFrame: true }, { contradiction: true }]) {
    assert.equal(reviewedBatch(scenario).publish().status, 'failed');
  }
  for (const mutate of [
    ({ review }) => review.rounds.pop(),
    ({ review }) => review.rounds[0].findings.pop(),
    ({ final }) => final.recommendations[0].current = '新增说法',
    ({ final }) => final.recommendations[3].solution = '新方案',
    ({ final }) => final.recommendations.reverse(),
    ({ final }) => final.recommendations[0].citations = [{ ...ui, quote: '屏幕下方' }],
  ]) {
    const batch = reviewedBatch();
    mutate(batch);
    assert.equal(batch.publish().status, 'failed');
  }
});

test('a nonempty submission with no valid citations cannot be released as an approved empty draft', () => {
  const { publish, final } = reviewedBatch({ draftConflict: false });
  for (const item of final.recommendations) item.citations = [rule];
  assert.equal(publish().status, 'failed');
});

test('a broken citation introduced at final submission excludes only that unchanged item', () => {
  const { publish, final } = reviewedBatch({ draftConflict: false });
  final.recommendations[3].citations = [rule];
  const result = publish();
  assert.equal(result.status, 'complete');
  assert.equal(result.recommendations.length, 7);
  assert.deepEqual(result.omitted.map(row => row.id), ['r4']);
});

test('preflight lists every bad quote, version, frame and incompatible rule in one pass', () => {
  const data = bundle();
  const refs = [{ ...ui, quote: '任意拖拽进入', version: 3 }, { ...ui, frame: 2 }, rule];
  const hints = data.citationIssues(refs, 'visual');
  assert.ok(hints.some(issue => /^\[0\]\.version.*1/.test(issue)));
  assert.ok(hints.some(issue => /^\[0\]\.quote.*UI01.*state="提示仍可见".*position="屏幕下方"/.test(issue)));
  assert.ok(hints.some(issue => /^\[1\]\.frame.*UI01/.test(issue)));
  assert.ok(hints.some(issue => /^\[2\]\.entryId.*visual.*R001.*mechanic/.test(issue)));
  assert.equal(data.citations(refs, 'visual'), undefined);
  for (const quote of ['提示仍可见', '屏幕下方']) {
    const corrected = [{ ...ui, quote }];
    assert.deepEqual(data.citationIssues(corrected, 'visual'), []);
    assert.deepEqual(data.citations(corrected, 'visual'), corrected);
  }
});

test('the author sees all citation errors before dispatch and can repair them without a reviewer turn', () => {
  const review = new CommentaryReview({ modelId: 'reviewer', thinkingLevel: 'auto' }, [], () => {}, bundle());
  const row = { tier: 'explore', title: '入口提示', current: '标题页可见提示', target: '了解操作',
    solution: '注明操作方式', tradeoff: '占用空间', evidenceIds: [], evidenceKind: 'visual', videoFrames: [] };
  const first = { ...row, id: 'r3', citations: [{ ...ui, quote: '不是原文' }] };
  const second = { ...row, id: 'r4', citations: [{ ...ui, quote: '任意拖拽进入' }, rule] };
  const check = call => review.guard({ kind: 'preflight', call, draft: { recommendations: [first, second] } });
  const { block } = check('initial');
  assert.match(block, /recommendations\[0\]\.citations\[0\]\.quote/);
  assert.match(block, /recommendations\[1\]\.citations\[0\]\.quote/);
  assert.match(block, /recommendations\[1\]\.citations\[1\]\.entryId.*R001/);
  first.citations = [ui];
  second.citations = [{ ...ui, quote: '屏幕下方' }];
  assert.equal(check('repaired').block, undefined);
  assert.equal(review.rounds.length, 0);
});

test('author frames freeze at dispatch and repeated reviewer frames count only within their own round', () => {
  const review = new CommentaryReview({ modelId: 'reviewer', thinkingLevel: 'low' }, [], () => {}, bundle());
  const draft = { recommendations: [{ id: 'r1', tier: 'explore', title: '入口提示', current: '标题页可见提示',
    target: '了解操作', solution: '注明操作方式', tradeoff: '占用空间', evidenceIds: [], evidenceKind: 'visual',
    videoFrames: [0], citations: [] }] };
  const findings = [{ id: 'r1', verdict: 'supported', basis: 'frame', reason: '可见提示', issues: [], frames: [0], evidenceIds: [] }];
  const frames = [{ frame: 0, timeUs: 0 }];
  const verdict = call => review.event({ kind: 'verdict', call, child: call, model: 'reviewer', level: 'low', findings });
  review.event({ kind: 'draft', call: 'first', draft });
  review.event({ kind: 'authorImage', call: 'late', frames });
  for (let i = 0; i < 2; i++) review.event({ kind: 'frames', child: 'first', frames });
  verdict('first');
  assert.deepEqual(review.rounds[0].frames, frames);
  assert.equal(review.rounds[0].frameCount, 2);
  assert.match(review.evidenceProblem(), /派发前没有成功读取帧 0/);
  assert.deepEqual(review.guard({ kind: 'preflight', call: 'second', draft }), {});
  review.event({ kind: 'draft', call: 'second', draft });
  review.event({ kind: 'frames', child: 'second', frames: [{ frame: 1, timeUs: 100000 }] });
  verdict('second');
  assert.match(review.evidenceProblem(), /未成功读取/);
  assert.deepEqual(review.rounds[1].findings[0].frames, []);
});

test('versioned rule-event and feedback references must match the same evidence', () => {
  const data = bundle();
  const unlinked = [{ ...rule, frame: 4 }, event];
  const feedback = { materialId: 'feedback', version: 1, entryId: 'F01', frame: 1, quote: '提示可见' };
  assert.deepEqual(data.citations([rule, event], 'mechanic'), [rule, event]);
  assert.equal(data.citations(unlinked, 'mechanic'), undefined);
  assert.match(data.citationIssues(unlinked, 'mechanic').join('\n'), /\[0\]\.frame.*配对\S*\n\[1\]\.entryId.*配对/);
  assert.match(data.citationIssues([feedback], 'sequence')[0], /同版关联事件 EV001/);
  assert.deepEqual(data.citations([feedback, event], 'sequence'), [feedback, event]);
  assert.equal(data.citations([event], 'visual'), undefined);
  assert.ok(data.citations([{ ...event, quote: '提示可见' }], 'visual'));
  const legacy = bundle(1);
  assert.equal(legacy.citations([ui]), undefined);
  assert.equal(legacy.citations([rule, event, { ...ui, quote: '屏幕下方' }]), undefined);
  assert.deepEqual(legacy.citations([rule, event, ui]), [rule, event, ui]);
});

test('malformed inputs and duplicates cannot bypass citation validation', () => {
  const data = bundle();
  for (const value of [null, [null], [ui, ui], [{ ...ui, extra: true }], [{ ...ui, frame: 100 }], [{ ...ui, quote: 1 }],
    [{ ...ui, materialId: 'missing' }], [{ ...ui, entryId: 'missing' }], [{ ...ui, frame: '0' }], [{ ...ui, version: undefined }]]) {
    assert.ok(data.citationIssues(value, 'visual').length);
    assert.equal(data.citations(value, 'visual'), undefined);
  }
});

test('draft evidence checks run without reviewer results and cannot stand in for independent coverage', () => {
  const data = bundle();
  const author = new Set([0, 1, 2, 4]);
  const base = { evidenceKind: 'visual', evidenceIds: [], videoFrames: [0], citations: [], current: '提示可见' };
  const check = changes => data.draftProblem({ ...base, ...changes }, author);
  assert.equal(check({}), undefined);
  assert.match(check({ videoFrames: [8, 9] }), /8、9/);
  assert.match(check({ citations: [{ materialId: 'segments', version: 1, entryId: 'S1', frame: 3, quote: '标题' }] }), /亲自读取引用帧 3/);
  assert.match(check({ evidenceKind: 'mechanic', citations: [rule], videoFrames: [1] }), /相符实例/);
  assert.equal(check({ evidenceKind: 'mechanic', citations: [rule], videoFrames: [2] }), undefined);
  assert.match(check({ evidenceKind: 'mechanic', citations: [rule, event], current: '按下后触发移动' }), /采样点/);
  assert.match(check({ evidenceKind: 'timing', videoFrames: [0, 2, 4] }), /连续/);
  assert.equal(check({ evidenceKind: 'timing', videoFrames: [0, 1, 2] }), undefined);
  assert.match(check({ evidenceKind: 'audio' }), /声音/);
  assert.match(check({ evidenceKind: 'pattern' }), /独立实例/);
  assert.match(check({ evidenceKind: 'sequence' }), /至少两个/);
  assert.match(data.reviewProblem(base, { basis: 'frame', frames: [1], evidenceIds: [] }, author), /缺少帧 0/);
});

test('whole-game fact batches budget event comparisons and continuous neighbours in addition to direct frames', () => {
  const data = bundle();
  const refs = { citations: [event, ui], videoFrames: [3] };
  const frames = (materials, evidenceKind) => [...materials.reviewFrames({ ...refs, evidenceKind })].sort((a, b) => a - b);
  assert.deepEqual(frames(data, 'visual'), [0, 1, 3]);
  assert.deepEqual(frames(data, 'sequence'), [0, 1, 2, 3]);
  const { result, timeline } = data;
  const raw = JSON.parse(result.materials.events.text);
  const entry = raw.entries[0];
  entry.evidenceMode = 'continuous';
  entry.timeUs = timeline[5];
  entry.observations = [0, 5, 8].map((frame, index) => ({ ...entry.observations[index], frame, timeUs: timeline[frame] }));
  const material = result.materials.events;
  material.text = JSON.stringify(raw);
  material.evidence = entry.observations.map(({ frame, timeUs }) => ({ frame, timeUs, sha256: result.sourceSha256 }));
  material.hashes = Object.fromEntries(material.evidence.map(({ frame, sha256 }) => [frame, sha256]));
  const adjusted = new CommentaryMaterials(result, timeline, 2);
  refs.citations = [{ ...event, frame: 5 }];
  assert.deepEqual(frames(adjusted, 'timing'), [0, 3, 4, 5, 8]);
});
