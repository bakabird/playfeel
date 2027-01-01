import type { PublishedPlan } from '../analysis-plans.js';
import type { AnalysisTarget, ResearchLimits, TestbenchMaterialType } from '../contracts.js';
import { InputError, parseRecord, record } from './process.js';

export const defaults = { softMs: 25 * 60_000, hardMs: 35 * 60_000, idleMs: 10 * 60_000 } satisfies ResearchLimits;

const stageMinutes: Record<NonNullable<AnalysisTarget>, Partial<Record<TestbenchMaterialType, number>>> = {
  10: { description: 2 },
  30: { description: 6, segments: 6, elements: 11, interface: 11 },
  60: { description: 8, segments: 8, elements: 10, interface: 10, events: 13, gameplay: 14, feedback: 14, behavior: 14 },
};

export function stageLimits(plan: Pick<PublishedPlan, 'stages'>, raw = process.env.TOTOLOOK_STAGE_LIMITS, targetMinutes?: AnalysisTarget) {
  const config = parseRecord(raw ?? '{}');
  const problem = 'TOTOLOOK_STAGE_LIMITS 配置无效。请按阶段设置毫秒数，软时限须早于硬时限。';
  if (!config) throw new InputError(problem);
  for (const entry of Object.values(config)) {
    const limits = record(entry);
    if (!limits || Object.entries(limits).some(([key, ms]) => !Object.hasOwn(defaults, key)
      || typeof ms !== 'number' || !Number.isSafeInteger(ms) || ms <= 0 || ms > 86_400_000)) throw new InputError(problem);
  }
  return Object.fromEntries(plan.stages.map(stage => {
    const minutes = targetMinutes == null ? undefined : stageMinutes[targetMinutes][stage.outputType];
    const softMs = minutes === undefined ? defaults.softMs : minutes * 60_000;
    const limits = { ...defaults, softMs, ...record(config['*']), ...record(config[stage.outputType]), ...record(config[stage.id]) };
    if (targetMinutes === null) return [stage.id, { softMs: null, hardMs: null, idleMs: limits.idleMs }];
    if (limits.softMs >= limits.hardMs) throw new InputError(problem);
    return [stage.id, limits];
  })) as Record<string, ResearchLimits>;
}

export function stageInstructions({ softMs, hardMs, idleMs }: ResearchLimits) {
  const duration = (ms: number) => ms % 60_000 === 0 ? ms / 60_000 + ' 分钟' : ms / 1000 + ' 秒';
  const target = softMs === null || hardMs === null ? '本阶段不限时。'
    : '本阶段目标在 ' + duration(softMs) + '内交稿，硬时限 ' + duration(hardMs) + '，';
  const submission = softMs === null ? '核对关键证据和反例后，以最终回复交付完整结果。'
    : '优先在目标时间前以最终回复交付完整结果，留出一次原会话补证的时间。';
  return [
    target + '连续 ' + duration(idleMs) + '无进展将停止。',
    '先覆盖整段录像。形成初步结论后立即调用 save_draft，content 写当前草稿，observations 记录已核对的结论和待核对线索。补充证据后更新草稿。用 frame_history 恢复观察、检查遗漏和重复位置，必要时仍可复查。',
    '草稿未校验，不会提交给下游。' + submission + '只报告有依据的内容。',
  ].join('\n');
}

export function stageReminders({ softMs }: ResearchLimits) {
  if (softMs === null) return [];
  const schedule: [number, string][] = [
    [600_000, '距交稿目标 10 分钟。请用 frame_history 检查录像覆盖，优先核对遗漏区间并保存阶段草稿。'],
    [300_000, '距交稿目标 5 分钟。请用 save_draft 保存完整草稿，集中核对存疑边界和必要证据。'],
    [120_000, '距交稿目标 2 分钟。请收敛结论，检查格式和证据引用，尽快提交完整结果。'],
    [30_000, '距交稿目标 30 秒。请停止继续取证，立即提交完整结果。'],
    [0, '已到交稿目标。请立即以最终回复提交完整结果，保留必要的不确定性。'],
  ];
  return schedule.filter(([before]) => softMs > before).map(([before, message]) => ({ offset: softMs - before, message }));
}
