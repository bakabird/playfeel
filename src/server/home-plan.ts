import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { PublishedPlan } from '../analysis-plans.js';
import { FULL_ANALYSIS_TIER, HOME_ANALYSIS_TIERS, QUICK_ANALYSIS_TIER, tierStages } from '../contracts.js';
import type { AnalysisPlanProgress, AnalysisTier, JobView, ModelOption } from '../contracts.js';
import type { History, QueuedAnalysisSettings } from './history.js';
import { experimentResearch } from './experiment-research.js';
import { reusedStages } from './home-resume.js';
import { recordingDigest } from './archive.js';
import { matchesRecording } from './plan-evidence.js';
import { InputError } from './process.js';
import { PlanExecutionError, runPublishedPlan } from './published-plans.js';
import { testbenchFlows } from './testbench-flows.js';
import { defaults, stageReminders } from './research-runtime.js';
import { quickResearch } from './quick-research.js';
import { stageWindow } from './report-timing.js';

const legacyFocus: Record<AnalysisTier['types'][number], string> = {
  description: '按分段独立阅读画面，核对玩家看到的目标、操作和反馈。覆盖主要场景，保留关键差异。',
  segments: '先看全片概览，集中核对页面和关卡的切换点。一次批量比较多个候选边界。不要按重复操作拆段。',
  elements: '优先核对玩家操作的对象、与它交互的对象和决定落点或路线的标记。取能区分状态的代表帧，省略不影响判断的装饰。',
  interface: '优先核对目标、操作提示、得分和结算。逐字保留原文。相同控件选清晰的代表帧，状态改变时再补图。',
  events: '优先记录 4 至 6 个能解释玩法的独立事件。选取可对照的成功、失误或不同反馈。批量核对前中后帧，不凑数。',
  gameplay: '控制、交互、目标和循环各选最有依据的规则。优先核实明文提示及多次独立的同类事件，主动找反例。不能确认时保留疑问。',
  feedback: '按事件合并取帧，对照提示出现前后的动作结果和画面。重点检查短暂反馈和残留提示。不要从画面推断声音。',
  behavior: '结合关键事件核对玩家的尝试、重试和探索路径。区分可见行为与意图推测，不从重复动作推断动机。',
};

const wholeGameFocus: typeof legacyFocus = {
  segments: '沿用场景切换边界。同一地点再次出现时，沿用 title。用 summary 点出本次选择、结果或去向的可见差异。不要按重复操作拆段。',
  description: '按时间串起目标提示、当时可见的选择与代价、结果反馈和下一次选择。对照前后阶段，说明哪些条件发生变化，哪些保持原样。保留不符合初步判断的片段和回看位置。抽样不能证明帧间过程或因果。',
  elements: '从分段中找路线分叉、得失和重试的候选位置。核对可选对象、通路或资源标记的变化。确认是同一对象时，在同一条目的 observations 保留跨段实读帧。逐帧记录 scene、position 和 state，身份不明时分开记录。',
  interface: '对照选择前的目标与代价提示、选择后的结算和下一次机会。对同一控件，按场景把可用状态和提示文字的不同实例写进 observations。逐帧保留 text 原文，区分选择前可见的信息与事后反馈。',
  events: '找出决定路线、资源得失或重试节奏的候选变化。将选择、结果和再次行动分别记录为可核对的独立事件。比较不同阶段的相似情境和相反结果。各自保留 before、during 和 after 的可见状态，推测只写入 hypotheses。',
  gameplay: '比较不同选择的代价与回报。在 loop 类核查反馈回路，确认本次得失是否改变下一次选择。用 scope 限定适用条件。将支持和反例分别记作 support 和 counter。证据冲突时不要确认规则，用 check 写明怎样复验。',
  feedback: '比较同类事件在不同阶段的反馈。区分旧提示残留、即时结果和下次行动前仍可见的线索。逐个 eventId 在各自 clip 内取证。用 observations 保留含 during 的实读帧，changes 只配对同一事件内的变化，不从画面推断声音。',
  behavior: '对照前后尝试的路线、重置后的起点与再次选择。核对挑战、喘息和重试的节奏。用 occurrences 保留独立事件与互不重叠的实读帧。重试须有 resetFrame。可能的解释和替代解释写入 hypotheses，不推断玩家动机。',
};

export function homePlanChoices(history: History) {
  const published = history.publishedPlans();
  const defaults = HOME_ANALYSIS_TIERS.filter(tier => !published.some(item => item.planId === tier.planId));
  return [...published, ...defaults.map(({ planId, name }) => ({ planId, name, version: 1 }))];
}

function usesQuickDescription(planId: string, targetMinutes: AnalysisTier['targetMinutes']) {
  return planId === QUICK_ANALYSIS_TIER.planId || (typeof targetMinutes === 'number' && planId !== FULL_ANALYSIS_TIER.planId);
}

export function defaultTierPlan(tier: AnalysisTier, model: ModelOption): PublishedPlan {
  const now = Date.now();
  const stages = tierStages(tier, model, id => testbenchFlows.get(id)!);
  if (typeof tier.targetMinutes === 'number') {
    const wholeGame = tier.planId === FULL_ANALYSIS_TIER.planId && tier.targetMinutes === FULL_ANALYSIS_TIER.targetMinutes;
    for (const stage of stages) {
      if (stage.outputType === 'description' && usesQuickDescription(tier.planId, tier.targetMinutes)) {
        stage.label = '关键画面与玩法';
        stage.sources = {};
        stage.values = { ...quickResearch };
        continue;
      }
      stage.values.initialPrompt += '\n\n整份报告的目标用时为 ' + tier.targetMinutes + ' 分钟。';
      if (!wholeGame) {
        stage.values.initialPrompt += legacyFocus[stage.outputType] + '优先分批核对原片，复用本轮实读帧。首稿完成后继续检查反例和边界，接近目标时间再交稿。';
        continue;
      }
      stage.values.initialPrompt += [
        '从本段录像的目标和约束出发，追踪选择、得失和反馈。检查下一次选择的条件有何不同。仅按本阶段的职责取证。',
        wholeGameFocus[stage.outputType],
        '分批回看原片，寻找跨阶段反例。按实际条件区分实例。缺少对照时只保留可核实的局部证据。接近本阶段目标时间时交稿。',
        '把回看线索保留在最终交稿中。遵循原定格式，不新增字段。',
      ].join('\n');
    }
  }
  return { planId: tier.planId, name: tier.name, version: 1, createdAt: now, publishedAt: now, schemaVersion: 1, stages };
}

export function planChoice({ planId, version, name }: PublishedPlan) {
  return { planId, version, name };
}

export function initialPlan({ snapshot, sourceSha256 }: NonNullable<QueuedAnalysisSettings['research']>): AnalysisPlanProgress {
  return {
    ...planChoice(snapshot), sourceSha256, revision: 0,
    stages: snapshot.stages.map(({ id, label, model }) => ({ id, label, model, status: 'waiting' })),
  };
}

export function interruptPlan(plan: AnalysisPlanProgress, reason = '这次分析已中断。') {
  for (const stage of plan.stages) {
    if (stage.status === 'running' || stage.status === 'waiting') {
      stage.status = 'interrupted';
      stage.reason = reason;
    }
  }
  plan.revision++;
}

export async function researchVideo(research: NonNullable<QueuedAnalysisSettings['research']>, path: string, job: JobView,
  history: History, signal: AbortSignal, notify: () => void, targetAt?: number) {
  if (research.video.sourceSha256 !== research.sourceSha256 || await recordingDigest(path, signal) !== research.sourceSha256) throw new InputError('排队期间录像内容已改变。');
  const plan = job.plan ??= initialPlan(research);
  job.phase = 'research';
  job.progress = 32;
  notify();
  function publish() {
    plan.revision++;
    const complete = plan.stages.filter(item => item.status === 'complete' || item.status === 'stale').length;
    job.progress = 32 + Math.floor(55 * complete / plan.stages.length);
    history.saveProgress(job.id, plan);
    notify();
  }
  try {
    const video = { ...research.video, durationMs: job.durationMs! };
    const { snapshot, reuse } = research.experiment
      ? await experimentResearch(history, research, research.experiment, plan, video, path, signal)
      : { snapshot: research.snapshot, reuse: await reusedStages(history, job.id, plan, research.snapshot, video, path, signal) };
    if (reuse || snapshot.stages.length !== research.snapshot.stages.length) publish();
    if (research.experiment && (!snapshot.stages.length || reuse?.stages.every(stage => stage.status === 'complete'))) {
      signal.throwIfAborted();
      const startedAt = Date.now();
      return { id: randomUUID(), snapshot, video, sourceSha256: research.sourceSha256, startedAt, finishedAt: startedAt,
        stages: reuse?.stages ?? [], materials: reuse?.materials ?? {} };
    }
    const result = await runPublishedPlan({
      snapshot, video, reuse,
      path, directory: join(history.ompWorkspace(job.id), 'research'), signal,
      onMaterial(stageId, material) {
        if (material.video.id !== research.video.id || !matchesRecording(material, research.sourceSha256)) {
          throw new InputError('阶段物料来源与排队录像不符。');
        }
        history.saveMaterial(job.id, stageId, material);
      },
      stageRuntime(id, sessionId, startedAt) {
        const stage = plan.stages.find(item => item.id === id)!;
        const limits = stageWindow(research, id, research.limits?.[id] ?? defaults, startedAt, targetAt);
        const quick = id === 'description' && usesQuickDescription(research.snapshot.planId, research.targetMinutes);
        return {
          config: { ...limits, id, label: stage.label, durationMs: job.durationMs!, startedAt, quick,
            budgeted: typeof research.targetMinutes === 'number', quickReport: research.targetMinutes === 10 },
          reminders: quick ? [] : stageReminders(limits),
          onReminder(message) {
            (stage.reminders ??= []).push({ at: Date.now(), message });
            publish();
          },
          onDraft(content, observations) {
            stage.draftCount = history.saveDraft(job.id, sessionId, content, observations);
            publish();
          },
        };
      },
      onRepair(stageId, repair) {
        plan.stages.find(item => item.id === stageId)!.repair = repair;
        publish();
      },
      onSession(stageId, fileName, level) {
        const stage = plan.stages.find(item => item.id === stageId)!;
        stage.nativeFile = fileName;
        stage.effectiveThinkingLevel = level;
        publish();
      },
      onProgress(state) {
        const stage = plan.stages.find(item => item.id === state.stageId)!;
        const attempt = state.attempts.at(-1);
        stage.status = signal.aborted && state.status !== 'complete' ? 'interrupted' : state.status;
        stage.reason = stage.status === 'interrupted' ? '这次分析已中断。' : state.reason;
        stage.startedAt = attempt?.startedAt;
        stage.sessionId = attempt?.id;
        stage.finishedAt = attempt?.finishedAt;
        stage.materialId = attempt?.output?.id;
        publish();
      },
    });
    if (result.sourceSha256 !== research.sourceSha256 || await recordingDigest(path, signal) !== research.sourceSha256) {
      throw new InputError('分析期间录像内容已改变。');
    }
    return result;
  } catch (error) {
    if (error instanceof PlanExecutionError) throw new InputError(error.message);
    throw error;
  }
}
