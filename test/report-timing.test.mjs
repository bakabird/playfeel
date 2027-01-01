import assert from 'node:assert/strict';
import test from 'node:test';
import { HOME_ANALYSIS_TIERS, legacyHomeAnalysisTier } from '../dist/contracts.js';
import { defaultTierPlan } from '../dist/server/home-plan.js';
import { quickResearch } from '../dist/server/quick-research.js';
import { continuationRounds, reportTargetAt, reviewTimingHint, shouldContinueBudget, stageWindow, validTiming } from '../dist/server/report-timing.js';
import { stageLimits } from '../dist/server/research-runtime.js';

const minute = 60_000;
const started = 1_800_000_000_000;
function timing(targetMinutes) {
  const tier = targetMinutes === null ? legacyHomeAnalysisTier('5aec00e1-d5b0-4d3f-ac24-a07788e602f3')
    : targetMinutes === 30 ? legacyHomeAnalysisTier('fa859239-c529-41af-94dd-fe453fd40d52')
    : HOME_ANALYSIS_TIERS.find(item => item.targetMinutes === targetMinutes);
  const snapshot = defaultTierPlan(tier, { modelId: 'mock/eye', thinkingLevel: 'auto' });
  const limits = stageLimits(snapshot, '{}', targetMinutes);
  const target = reportTargetAt(targetMinutes, started);
  const at = (id, elapsed) => stageWindow({ targetMinutes, snapshot, limits }, id, limits[id], started + elapsed * minute, target);
  return { target, limits, at, snapshot };
}

test('report targets exclude time in queue and leave Max and old snapshots without a countdown', () => {
  for (const minutes of [10, 30, 60]) assert.equal(timing(minutes).target, started + minutes * minute);
  assert.equal(reportTargetAt(undefined, started), undefined);
  const { target, limits, at } = timing(null);
  assert.equal(target, undefined);
  for (const id of Object.keys(limits)) assert.equal(at(id, 120), limits[id]);
});

test('existing single-pass deep snapshots keep eight stages and the original fifteen-minute review window', () => {
  const { limits, at, snapshot } = timing(60);
  assert.equal(snapshot.stages.length, 8);
  assert.equal(snapshot.stages.find(stage => stage.id === 'description').sources.segments.stageId, 'segments');
  for (const stage of snapshot.stages) assert.match(stage.values.initialPrompt, /目标用时为 60 分钟/);
  assert.equal(at('segments', 0).softMs, 8 * minute);
  assert.equal(at('interface', 8).softMs, 10 * minute);
  assert.equal(at('events', 18).softMs, 13 * minute);
  for (const id of ['behavior', 'feedback', 'gameplay']) {
    assert.equal(at(id, 31).softMs, 14 * minute);
    assert.equal(at(id, 39).softMs, 6 * minute);
    assert.equal(at(id, 60).hardMs, limits[id].hardMs);
  }
});

test('two-pass deep review shares one hour and leaves twenty minutes for the authors and reviewers', () => {
  const { snapshot, limits, target } = timing(60);
  const research = { snapshot, limits, targetMinutes: 60, commentary: { local: {} } };
  const at = (id, minuteOffset) => stageWindow(research, id, limits[id], started + minuteOffset * minute, target);
  assert.equal(at('segments', 0).softMs, 7 * minute);
  assert.equal(at('events', 16).softMs, 11.5 * minute);
  for (const id of ['gameplay', 'behavior', 'feedback']) {
    assert.equal(at(id, 28).softMs, 12 * minute);
    assert.equal(at(id, 39).softMs, minute);
    assert.equal(at(id, 60).hardMs, limits[id].hardMs);
  }
});

test('deep research preserves comparisons in stage-specific outputs without adding dependencies', () => {
  const { snapshot } = timing(60);
  const stages = Object.fromEntries(snapshot.stages.map(stage => [stage.id, stage]));
  const prompts = Object.fromEntries(snapshot.stages.map(stage => [stage.id, stage.values.initialPrompt]));
  for (const prompt of Object.values(prompts)) {
    assert.match(prompt, /目标和约束.*下一次选择/);
    assert.match(prompt, /跨阶段反例.*缺少对照/);
    assert.match(prompt, /最终交稿.*不新增字段/);
    assert.doesNotMatch(prompt, /不得据此断言玩法规则/);
  }
  assert.match(prompts.segments, /summary.*可见差异/);
  assert.match(prompts.elements, /observations.*跨段实读帧/);
  assert.match(prompts.interface, /text 原文.*事后反馈/);
  assert.match(prompts.description, /选择与代价.*结果反馈.*下一次选择/);
  assert.deepEqual(Object.keys(stages.elements.sources), ['segments']);
  assert.deepEqual(Object.keys(stages.interface.sources), ['segments']);
  assert.match(prompts.events, /独立事件.*相反结果/);
  assert.doesNotMatch(prompts.events, /4 至 6 个/);
  assert.match(prompts.gameplay, /反馈回路.*scope.*support.*counter.*check/);
  assert.match(prompts.feedback, /eventId.*clip.*during.*changes/);
  assert.match(prompts.behavior, /重试的节奏.*occurrences.*resetFrame.*hypotheses/);
  for (const name of ['feedback', 'behavior']) {
    assert.deepEqual(Object.keys(stages[name].sources).sort(), ['elements', 'events', 'interface', 'segments']);
  }
});

test('quick, retired and unrelated plans retain their own research prompts regardless of matching durations', () => {
  const model = { modelId: 'mock/eye', thinkingLevel: 'auto' };
  assert.deepEqual(timing(10).snapshot.stages[0].values, quickResearch);
  const oldHour = legacyHomeAnalysisTier('f9f7e8fc-69d8-4b2a-824a-eacf8e13136a');
  for (const tier of [oldHour, ...HOME_ANALYSIS_TIERS.slice(1).map(item => ({ ...item, planId: 'custom' }))]) {
    const { stages } = defaultTierPlan(tier, model);
    assert.deepEqual(stages.find(stage => stage.id === 'description').values, quickResearch);
    assert.ok(stages.every(stage => !stage.values.initialPrompt.includes('跨阶段反例')));
  }
  assert.ok(timing(null).snapshot.stages.every(stage => !stage.values.initialPrompt.includes('跨阶段反例')));
});

test('retired Max and seven-stage hour snapshots keep their original deadlines and distinct identities', () => {
  const current = timing(60);
  const max = timing(null);
  const earlier = legacyHomeAnalysisTier('f9f7e8fc-69d8-4b2a-824a-eacf8e13136a');
  const snapshot = defaultTierPlan(earlier, { modelId: 'mock/eye', thinkingLevel: 'auto' });
  assert.equal(snapshot.stages.length, 7);
  assert.equal(new Set([current.snapshot.planId, max.snapshot.planId, snapshot.planId]).size, 3);
  assert.equal(validTiming({ ...max, targetMinutes: null }), true);
  assert.equal(validTiming({ ...max, targetMinutes: 60, limits: current.limits }), false);
  assert.equal(validTiming({ ...current, targetMinutes: null, limits: max.limits }), false);
  assert.equal(validTiming({ snapshot, targetMinutes: 60, limits: stageLimits(snapshot, '{}', 60) }), true);
});

test('quick research leaves eight minutes for commentary without shortening its safety limits', () => {
  const { limits, at } = timing(10);
  assert.deepEqual(at('description', 0), { softMs: 2 * minute, hardMs: 35 * minute, idleMs: 10 * minute });
  assert.deepEqual(at('description', 1), { ...limits.description, softMs: minute });
  assert.deepEqual(at('description', 3), { ...limits.description, softMs: 30_000 });
});

test('the retired half-hour plan retains its time budget when late parallel stages share the remaining time and preserve review time without moving the hard limit', () => {
  const scene = timing(30);
  assert.equal(scene.at('elements', 6).softMs, 11 * minute);
  assert.equal(scene.at('elements', 14).softMs, 6 * minute);
  assert.equal(scene.at('interface', 14).softMs, 6 * minute);
  assert.equal(scene.at('interface', 40).softMs, 30_000);
  assert.equal(scene.limits.interface.softMs, 11 * minute);
});

test('the author gets a time reminder near the target without skipping review', t => {
  t.mock.method(Date, 'now', () => started);
  assert.equal(reviewTimingHint(), '');
  assert.equal(reviewTimingHint(started + 6 * minute), '');
  assert.match(reviewTimingHint(started + 5 * minute), /300 秒.*必要审查/);
  assert.match(reviewTimingHint(started - minute), /已到.*必要审查/);
});

test('quick continuation reserves at least 150 seconds or the previous pass plus 20 seconds', () => {
  const target = reportTargetAt(10, started);
  assert.equal(shouldContinueBudget(10, target, target - 150_001), true);
  assert.equal(shouldContinueBudget(10, target, target - 150_000, minute), false);
  assert.equal(shouldContinueBudget(10, target, target - 260_001, 4 * minute), true);
  assert.equal(shouldContinueBudget(10, target, target - 260_000, 4 * minute), false);
});

test('other timed plans keep a ten percent reserve and untimed plans skip continuation', () => {
  for (const minutes of [30, 60]) {
    const target = reportTargetAt(minutes, started);
    const cutoff = target - minutes * minute / 10;
    assert.equal(shouldContinueBudget(minutes, target, cutoff - 1, 7 * minute), true);
    assert.equal(shouldContinueBudget(minutes, target, cutoff, 7 * minute), false);
  }
  assert.equal(shouldContinueBudget(null, undefined, started), false);
  assert.equal(shouldContinueBudget(undefined, undefined, started), false);
});

test('quick commentary allows one optional pass without changing other plans', () => {
  assert.equal(continuationRounds(10), 1);
  assert.equal(continuationRounds(30), 6);
  assert.equal(continuationRounds(60), 6);
  assert.equal(continuationRounds(null), 0);
  assert.equal(continuationRounds(undefined), 0);
});
