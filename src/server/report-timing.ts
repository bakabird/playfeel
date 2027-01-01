import { homeAnalysisTier, legacyHomeAnalysisTier, QUICK_ANALYSIS_TIER } from '../contracts.js';
import type { AnalysisTarget, ResearchLimits } from '../contracts.js';
import type { QueuedAnalysisSettings } from './history.js';

type Research = NonNullable<QueuedAnalysisSettings['research']>;
const reviewMinutes = { 10: 8, 30: 10, 60: 15 };
const continuationRoundsByTarget = { 10: 1, 30: 6, 60: 6 };

export function validTiming({ snapshot, targetMinutes, limits }: Research) {
  const tier = homeAnalysisTier(snapshot.planId) ?? legacyHomeAnalysisTier(snapshot.planId);
  const expected = tier?.targetMinutes;
  if (targetMinutes === undefined) return expected === undefined || snapshot.planId === QUICK_ANALYSIS_TIER.planId;
  if (snapshot.version !== 1 || targetMinutes !== expected) return false;
  const validMs = (ms: number | null): ms is number => ms !== null && Number.isSafeInteger(ms) && ms > 0 && ms <= 86_400_000;
  return snapshot.stages.every(({ id }) => {
    const stage = limits?.[id];
    if (!stage || !validMs(stage.idleMs)) return false;
    const { softMs, hardMs } = stage;
    return targetMinutes === null ? softMs === null && hardMs === null
      : validMs(softMs) && validMs(hardMs) && softMs < hardMs;
  });
}

export function reportTargetAt(minutes: AnalysisTarget | undefined, startedAt: number) {
  return minutes == null ? undefined : startedAt + minutes * 60_000;
}

export function shouldContinueBudget(minutes: AnalysisTarget | undefined, targetAt: number | undefined, now = Date.now(), previousPassMs = 0) {
  if (minutes === undefined || minutes === null || targetAt === undefined) return false;
  const reserve = minutes === 10 ? Math.max(150_000, previousPassMs + 20_000)
    : Math.max(30_000, Math.round(minutes * 60_000 * 0.1));
  return now < targetAt - reserve;
}

export function continuationRounds(minutes: AnalysisTarget | undefined) {
  return minutes === undefined || minutes === null ? 0 : continuationRoundsByTarget[minutes];
}

export function stageWindow(research: Research, id: string,
  limits: ResearchLimits, startedAt: number, targetAt?: number): ResearchLimits {
  const { targetMinutes, snapshot } = research;
  if (targetAt === undefined || targetMinutes == null || limits.softMs === null) return limits;
  const reserve = reviewMinutes[targetMinutes] + (research.commentary?.local ? 5 : 0);
  const remaining = targetAt - startedAt - reserve * 60_000;
  function following(stageId: string): number {
    const children = snapshot.stages.filter(stage => Object.values(stage.sources).some(source =>
      'stageId' in source && source.stageId === stageId));
    return Math.max(0, ...children.map(stage => (research.limits?.[stage.id]?.softMs ?? 0) + following(stage.id)));
  }
  const fixed = research.experiment !== undefined;
  const window = fixed ? (targetMinutes - reserve) * 60_000 : remaining;
  const duration = fixed
    ? Math.max(limits.softMs, ...snapshot.stages.map(stage => (research.limits?.[stage.id]?.softMs ?? 0) + following(stage.id)))
    : limits.softMs + following(id);
  const softMs = Math.min(limits.softMs, Math.max(1, Math.round(window * (limits.softMs / duration) / 30_000)) * 30_000);
  return { ...limits, softMs };
}

export function reviewTimingHint(targetAt?: number) {
  if (targetAt === undefined) return '';
  const seconds = Math.ceil((targetAt - Date.now()) / 1000);
  if (seconds > 300) return '';
  const timing = seconds > 0 ? '距整份报告的目标时间约 ' + seconds + ' 秒。' : '已到整份报告的目标时间。';
  return '\n' + timing + '不扩展选题。优先解决当前异议，证据不足就缩小主张或删项。完成必要审查后立即交稿。';
}
