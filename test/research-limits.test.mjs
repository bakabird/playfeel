import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HOME_ANALYSIS_TIERS, legacyHomeAnalysisTier } from '../dist/contracts.js';
import { defaults, stageInstructions, stageLimits, stageReminders } from '../dist/server/research-runtime.js';

function homeStages(minutes) {
  const tier = minutes === null ? legacyHomeAnalysisTier('5aec00e1-d5b0-4d3f-ac24-a07788e602f3')
    : minutes === 30 ? legacyHomeAnalysisTier('fa859239-c529-41af-94dd-fe453fd40d52')
    : HOME_ANALYSIS_TIERS.find(item => item.targetMinutes === minutes);
  return { stages: tier.types.map(id => ({ id, outputType: id })) };
}

test('each timed plan assigns a target to every research stage and keeps the safety limits', () => {
  for (const [minutes, expected] of [
    [10, { description: 2 }],
    [30, { segments: 6, description: 6, elements: 11, interface: 11 }],
    [60, { segments: 8, description: 8, elements: 10, interface: 10, events: 13, gameplay: 14, feedback: 14, behavior: 14 }],
  ]) {
    const limits = stageLimits(homeStages(minutes), '{}', minutes);
    assert.deepEqual(limits, Object.fromEntries(Object.entries(expected).map(([id, value]) =>
      [id, { ...defaults, softMs: value * 60_000 }])));
    for (const stage of Object.values(limits)) {
      const reminders = stageReminders(stage);
      assert.equal(reminders.at(-1).offset, stage.softMs);
      assert.ok(reminders.every(item => item.offset > 0));
    }
  }
  const plan = homeStages(30);
  const limits = stageLimits(plan, '{"*":{"idleMs":5000},"interface":{"softMs":2000,"hardMs":3000}}', 30);
  assert.deepEqual(limits.interface, { softMs: 2000, hardMs: 3000, idleMs: 5000 });
  assert.match(stageInstructions(limits.interface), /2 秒内交稿，硬时限 3 秒，连续 5 秒无进展/);
  assert.equal(limits.elements.softMs, 11 * 60_000);
  assert.throws(() => stageLimits(plan, '{"elements":{"hardMs":660000}}', 30), /TOTOLOOK_STAGE_LIMITS/);
});

test('Max removes both deadlines and scheduled reminders, including when the environment sets numeric limits', () => {
  const plan = homeStages(null);
  const raw = '{"*":{"softMs":12000,"hardMs":24000},"segments":{"idleMs":60000}}';
  const limits = stageLimits(plan, raw, null);
  for (const { id } of plan.stages) {
    assert.deepEqual(limits[id], { softMs: null, hardMs: null, idleMs: id === 'segments' ? 60_000 : defaults.idleMs });
    assert.deepEqual(stageReminders(limits[id]), []);
    assert.doesNotMatch(stageInstructions(limits[id]), /目标时间|硬时限|交稿目标/);
  }
  assert.match(stageInstructions(limits.segments), /不限时.*1 分钟无进展/);
  assert.equal(stageLimits(plan, raw).segments.hardMs, 24_000);
});

test('an hour-old Max stage can still finish, stop manually or time out for inactivity', { timeout: 8000 }, async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'totolook-max-'));
  const previous = process.env;
  t.after(async () => {
    process.env = previous;
    await rm(workspace, { recursive: true, force: true });
  });
  process.env = { ...previous, TOTOLOOK_OMP: join(import.meta.dirname, 'fixtures', 'omp.mjs'), TOTOLOOK_TEST_OMP: 'normal' };
  const { askOmp } = await import('../dist/tuning/omp.js');
  const model = { modelId: 'mock/eye', thinkingLevel: 'low' };
  const config = { ...stageLimits(homeStages(null), '{}', null).segments, id: 'segments', label: '视频分段',
    durationMs: 300_000, startedAt: Date.now() - 3_600_000 };
  const run = (id, idleMs, signal = new AbortController().signal, sent = () => {}) =>
    askOmp(stageInstructions(config), '画面观察：\n画面正中是一块测试色板。', signal, model, sent, undefined,
      { id, workspace, stage: { config: { ...config, idleMs }, reminders: stageReminders(config) } });
  assert.match(await run('complete', 4000), /画面中央/);
  process.env.TOTOLOOK_TEST_OMP = 'visual-wait';
  await assert.rejects(run('idle', 200), /连续无进展/);
  const controller = new AbortController();
  await assert.rejects(run('manual', 4000, controller.signal, () => controller.abort()), /请求已取消/);
});
