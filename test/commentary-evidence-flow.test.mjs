import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isolated, replay, submission } from './fixtures/home-plan.mjs';
import { useLegacyResearchQueue } from './fixtures/legacy-queue.mjs';

async function run(t, mode, legacy = false) {
  const env = await isolated(t, mode === 'repair-description' ? 'full' : mode);
  if (legacy) useLegacyResearchQueue(env.db);
  const { plan, video } = env;
  let { server } = env;
  if (mode === 'repair-description') {
    await server.stop();
    server = await env.start(mode);
  }
  const { id } = await server.json('/api/jobs', submission(video, plan));
  const { job } = await replay(server, id);
  assert.ok(job.plan.stages.every(stage => stage.status === 'complete'), job.error);
  const path = '/api/history/' + id;
  const { sessions } = await server.json(path);
  assert.equal(sessions.length, 1);
  const sessionPath = path + '/sessions/' + sessions[0].id;
  const session = await server.json(sessionPath);
  assert.equal(session.label, '评论输出');
  return { job, session, review: session.videoReview, turn: index => server.json(sessionPath + '/turns/' + session.turns[index].id) };
}

test('an independently checked visual observation can use a fresh author frame without a rule-event pair', async t => {
  const { job, review } = await run(t, 'direct-visual');
  assert.equal(job.phase, 'complete', job.error);
  const [rule] = JSON.parse(job.materials.gameplay.text).entries;
  assert.equal(rule.status, 'confirmed');
  assert.deepEqual(rule.observations[0].events, []);
  assert.equal(review.diagnostics.confirmedRules, 1);
  assert.equal(review.diagnostics.events, 1);
  assert.equal(review.diagnostics.linkedPairs, 0);
  const [item] = job.report.commentary.problems;
  assert.equal(item.evidenceKind, 'visual');
  assert.deepEqual(item.citations, []);
  assert.deepEqual(item.videoFrames, [8]);
  assert.deepEqual(job.report.reviewFrameTimesUs, { 8: 800000 });
  assert.deepEqual(review.authorReads[0].frames, [{ frame: 8, timeUs: 800000 }]);
  assert.deepEqual(review.rounds[0].frames, review.authorReads[0].frames);
  assert.equal(review.rounds[0].findings[0].basis, 'frame');
});

for (const [mode, authorFrame, reviewerFrame] of [['direct-author-gap', 2, 8], ['direct-review-gap', 8, 0]]) {
  test('both readers must actually receive the cited frame: ' + mode, async t => {
    const { job, review } = await run(t, mode);
    assert.equal(job.phase, 'failed');
    assert.equal(job.report.commentary.status, 'failed');
    assert.equal(job.report.commentary.problems, undefined);
    assert.deepEqual(review.authorReads[0].frames.map(row => row.frame), [authorFrame]);
    if (mode === 'direct-author-gap') {
      assert.equal(review.rounds.length, 0);
      assert.match(review.checks[0].reason, /没有成功读取帧 8/);
      return;
    }
    assert.deepEqual(review.rounds[0].frames.map(row => row.frame), [reviewerFrame]);
    assert.deepEqual(review.rounds[0].draft.problems[0].videoFrames, [8]);
    assert.equal(review.rounds[0].findings[0].verdict, 'supported');
  });
}

test('a late author read only enables a future dispatch', async t => {
  const { job, session, review } = await run(t, 'direct-late');
  assert.equal(job.phase, 'complete', job.error);
  assert.deepEqual(session.turns.map(turn => turn.status), ['failed', 'complete']);
  assert.equal(review.authorReads.length, 1);
  assert.match(review.checks[0].reason, /没有成功读取帧 8/);
  assert.deepEqual(review.rounds.map(row => row.role), ['fact', 'grammar']);
  assert.match(review.rounds[0].child, /^revision-/);
  assert.deepEqual(job.report.commentary.problems[0].videoFrames, [8]);
});

test('a visual problem can cite the exact position of an element at the frame checked by the reviewer', async t => {
  const { job, review, session } = await run(t, 'element-position');
  assert.equal(job.phase, 'complete', job.error);
  assert.equal(session.turns, undefined);
  const material = job.materials.elements;
  const [entry] = JSON.parse(material.text).entries;
  const [observation] = entry.observations;
  assert.notEqual(observation.position, observation.state);
  const [item] = job.report.commentary.problems;
  assert.equal(item.evidenceKind, 'visual');
  assert.deepEqual(item.videoFrames, []);
  assert.deepEqual(item.citations, [{ materialId: material.id, version: material.version, entryId: entry.id,
    frame: observation.frame, quote: observation.position }]);
  assert.deepEqual(review.rounds.map(row => row.role), ['fact', 'grammar']);
  assert.deepEqual(review.rounds[0].findings[0].frames, [observation.frame]);
});

test('a visual interface quote from text gets field-specific repair guidance before the position is independently reviewed', async t => {
  const { job, session, review, turn } = await run(t, 'repair-position');
  assert.equal(job.phase, 'complete', job.error);
  assert.deepEqual(session.turns.map(row => row.status), ['failed', 'complete']);
  const [original, repair] = await Promise.all([turn(0), turn(1)]);
  const [check] = review.checks;
  assert.match(check.reason, /citations\[0\]\.quote.*UI01.*第 0 帧/);
  assert.match(check.reason, /state="模拟观察"/);
  assert.match(check.reason, /position="上方"/);
  assert.ok(repair.message.includes(original.error));
  assert.match(repair.message, /重新用 task/);
  assert.deepEqual(review.rounds.map(row => row.role), ['fact', 'grammar']);
  const [second] = review.rounds;
  const material = job.materials.interface;
  const [entry] = JSON.parse(material.text).entries;
  const [observation] = entry.observations;
  const ref = { materialId: material.id, version: material.version, entryId: entry.id, frame: observation.frame };
  assert.deepEqual(second.draft.problems[0].citations, [{ ...ref, quote: observation.position }]);
  assert.deepEqual(second.frames.map(row => row.frame), [observation.frame]);
  assert.deepEqual(job.report.commentary.problems[0].citations, second.draft.problems[0].citations);
});

test('a description excerpt cannot substitute for the author reading its cited position before review', async t => {
  const { job, session, review } = await run(t, 'repair-description');
  assert.equal(job.phase, 'complete', job.error);
  assert.deepEqual(session.turns.map(turn => turn.status), ['failed', 'complete']);
  assert.deepEqual(review.authorReads.flatMap(row => row.frames.map(position => position.frame)), [2, 0]);
  assert.deepEqual(review.rounds.map(row => row.role), ['fact', 'grammar']);
  assert.match(review.checks[0].reason, /亲自读取引用帧 0/);
  assert.match(review.rounds[0].child, /^revision-/);
  const [ref] = job.report.commentary.problems[0].citations;
  assert.equal(ref.materialId, job.materials.description.id);
  assert.equal(ref.frame, 0);
});

test('a legacy author receives all bad references before dispatch and can retain the independently checked subset', async t => {
  const { job, review, session } = await run(t, 'direct-partial', true);
  assert.equal(job.phase, 'complete', job.error);
  assert.equal(session.turns, undefined);
  assert.equal(review.checks.length, 1);
  assert.equal(review.checks[0].kind, 'invalid');
  assert.match(review.checks[0].reason, /UI01[\s\S]*visual.*R001/);
  assert.equal(review.rounds.length, 1);
  assert.equal(review.rounds[0].draft.recommendations.length, 1);
  const result = job.report.commentary;
  assert.equal(result.status, 'complete');
  assert.deepEqual(result.omitted.map(row => row.id), ['r2']);
  assert.deepEqual(result.recommendations, review.published.recommendations);
  assert.equal(result.recommendations.length, 1);
  assert.equal(result.overview, result.recommendations[0].current);
  assert.doesNotMatch(JSON.stringify(result), /玩家可以拖动角色/);
  assert.match(session.reply, /玩家可以拖动角色/);
});

test('the author receives all bad references before dispatch and can retain the independently checked subset', async t => {
  const { job, review, session } = await run(t, 'direct-partial');
  assert.equal(job.phase, 'complete', job.error);
  assert.equal(session.turns, undefined);
  assert.equal(review.checks.length, 1);
  assert.equal(review.checks[0].kind, 'invalid');
  assert.match(review.checks[0].reason, /UI01[\s\S]*visual.*R001/);
  assert.deepEqual(review.rounds.map(row => row.role), ['fact', 'grammar']);
  assert.equal(review.rounds[0].draft.problems.length, 1);
  const result = job.report.commentary;
  assert.equal(result.status, 'complete');
  assert.equal(result.omitted, undefined);
  assert.deepEqual(result.problems, review.published.problems);
  assert.equal(result.problems.length, 1);
  assert.equal(result.overview, '- 模拟评测，仅供流程验证。');
  assert.doesNotMatch(JSON.stringify(result), /玩家可以拖动角色/);
  assert.doesNotMatch(session.reply, /玩家可以拖动角色/);
});

test('repairing a blocked draft in the tool loop needs one review per role and keeps the full overview', async t => {
  const { job, review, session } = await run(t, 'direct-fixed');
  assert.equal(job.phase, 'complete', job.error);
  assert.equal(session.turns, undefined);
  assert.equal(review.checks[0].kind, 'invalid');
  assert.deepEqual(review.rounds.map(row => row.role), ['fact', 'grammar']);
  assert.equal(job.report.commentary.problems.length, 2);
  assert.equal(job.report.commentary.omitted, undefined);
  assert.equal(job.report.commentary.overview, '- 模拟评测，仅供流程验证。');
});

test('grammar revision rechecks only the rewritten problem with two fresh independent children', async t => {
  const { job, review, session } = await run(t, 'direct-grammar');
  assert.equal(job.phase, 'complete', job.error);
  assert.equal(session.turns, undefined);
  assert.deepEqual(review.rounds.map(row => row.role), ['fact', 'grammar', 'fact', 'grammar']);
  assert.equal(new Set(review.rounds.map(row => row.child)).size, 4);
  const [, grammar, factAgain, grammarAgain] = review.rounds;
  assert.deepEqual(grammar.blocked, { p2: '缺少宾语' });
  assert.deepEqual(grammar.grammarFindings.map(row => row.issues[0].severity), ['minor', 'moderate']);
  assert.deepEqual(factAgain.versions, { p1: 1, p2: 2 });
  assert.deepEqual(factAgain.dispatch.problems.map(row => row.id), ['p2']);
  const [unchanged, revised] = job.report.commentary.problems;
  assert.deepEqual(unchanged, grammar.draft.problems[0]);
  assert.equal(revised.description, '- 标记与背景相近，可能不易分辨。');
  assert.deepEqual(grammarAgain.dispatch.problems, [{ id: 'p2', title: revised.title, type: revised.type, description: revised.description }]);
});

test('dropping the sole blocked problem and independently reviewing an empty draft preserves the overview', async t => {
  const { job, review, session } = await run(t, 'direct-empty');
  assert.equal(review.checks[0].kind, 'invalid');
  assert.deepEqual(review.rounds.map(row => row.role), ['fact']);
  assert.deepEqual(review.rounds[0].findings, []);
  assert.deepEqual(review.rounds[0].frames, [{ frame: 8, timeUs: 800000 }]);
  assert.equal(session.turns, undefined);
  assert.equal(job.phase, 'complete', job.error);
  assert.deepEqual(job.report.commentary.problems, []);
  assert.equal(job.report.commentary.omitted, undefined);
  assert.equal(job.report.commentary.overview, '- 模拟评测，仅供流程验证。');
});

test('a supported draft returns a stop signal and a second dispatch never creates a child or invalidates the approval', async t => {
  const { job, session, review } = await run(t, 'direct-duplicate');
  assert.equal(job.phase, 'complete', job.error);
  assert.equal(session.turns, undefined);
  assert.deepEqual(review.rounds.map(row => row.role), ['fact', 'grammar']);
  assert.deepEqual(review.checks.map(row => row.kind), ['duplicate']);
  assert.match(review.checks[0].reason, /停止派发 task/);
  assert.equal(job.report.commentary.problems.length, 1);
});

test('missing task dispatch triggers one author repair and the repaired problem has an independent review', async t => {
  const { job, session, review } = await run(t, 'repair-missed-dispatch');
  assert.equal(job.phase, 'complete', job.error);
  assert.deepEqual(session.turns.map(turn => turn.status), ['failed', 'complete']);
  assert.deepEqual(review.rounds.map(row => row.role), ['fact', 'grammar']);
  assert.match(review.rounds[0].child, /^revision-/);
  assert.equal(review.rounds[0].findings[0].verdict, 'supported');
  assert.equal(job.report.commentary.problems.length, 1);
});

test('an author submitting a contradicted problem gets one chance to remove it and dispatch a new review', async t => {
  const { job, session, review } = await run(t, 'repair-contradiction');
  assert.equal(job.phase, 'complete', job.error);
  assert.deepEqual(session.turns.map(turn => turn.status), ['failed', 'complete']);
  assert.equal(review.rounds.length, 2);
  const [first, second] = review.rounds;
  assert.equal(first.findings[0].verdict, 'contradicted');
  assert.notEqual(first.child, second.child);
  assert.ok(second.frames.length > 0);
  assert.deepEqual(second.draft.problems, []);
  assert.deepEqual(job.report.commentary.problems, []);
});

test('a contradictory rule correction survives independent re-review of an empty draft without changing the source', async t => {
  const { job, review } = await run(t, 'correct-source');
  assert.equal(job.phase, 'complete', job.error);
  const material = job.materials.gameplay;
  const [rule] = JSON.parse(material.text).entries;
  assert.equal(rule.claim, '拾取提示显示 F 键');
  assert.equal(rule.status, 'confirmed');
  assert.equal(review.rounds.length, 2);
  const [first, second] = review.rounds;
  assert.equal(first.findings[0].verdict, 'contradicted');
  assert.deepEqual(first.corrections, [{ materialId: material.id, version: material.version, entryId: rule.id,
    frame: 0, reason: '原片显示 E，说明书误记为 F。' }]);
  assert.notEqual(first.child, second.child);
  assert.deepEqual(second.draft.problems, []);
  assert.ok(second.frames.length > 0);
  assert.deepEqual(job.report.commentary.problems, []);
});

test('a changed final submission can restore the approved text without claiming an extra review', async t => {
  const { job, session, review } = await run(t, 'repair-edited');
  assert.equal(job.phase, 'complete', job.error);
  assert.deepEqual(session.turns.map(turn => turn.status), ['failed', 'complete']);
  assert.deepEqual(review.rounds.map(row => row.role), ['fact', 'grammar']);
  assert.equal(job.report.commentary.problems[0].description, '- 模拟提示切换。');
});

test('plain descriptions are blocked before dispatch and repairing the overview retains the approved bullet list', async t => {
  const { job, session, review } = await run(t, 'bullets-repair');
  assert.equal(job.phase, 'complete', job.error);
  assert.deepEqual(session.turns.map(turn => turn.status), ['failed', 'complete']);
  assert.equal(review.checks.length, 1);
  assert.match(review.checks[0].reason, /p1 description.*项目符号/);
  assert.deepEqual(review.rounds.map(row => row.role), ['fact', 'grammar']);
  assert.equal(job.report.commentary.overview, '- 画面上方有提示。\n- 提示标明当前操作。');
  assert.equal(job.report.commentary.problems[0].description, '- 模拟提示切换。');
  assert.deepEqual(job.report.commentary.problems, review.rounds[0].draft.problems);
});

test('technical evidence identifiers in an overview trigger one in-session rewrite without changing the approved problems', async t => {
  const { job, session, review } = await run(t, 'overview-leak');
  assert.equal(job.phase, 'complete', job.error);
  assert.deepEqual(session.turns.map(turn => turn.status), ['failed', 'complete']);
  assert.deepEqual(review.rounds.map(row => row.role), ['fact', 'grammar']);
  assert.equal(job.report.commentary.overview, '- 画面上方的提示标明当前操作。');
  const approved = review.rounds[0].draft.problems[0];
  assert.equal(approved.id, 'p1');
  assert.deepEqual(job.report.commentary.problems, [approved]);
});
