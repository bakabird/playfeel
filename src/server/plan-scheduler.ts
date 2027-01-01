import { randomUUID } from 'node:crypto';
import type { PlanAttempt, PlanSnapshot, PlanSource, PlanStage, PlanStageRun } from '../analysis-plans.js';
import type { TestbenchMaterialSummary } from '../contracts.js';
import { OmpError } from './omp.js';
import { InputError } from './process.js';
import { testbenchFlows } from './testbench-flows.js';

export function dependencies(stage: PlanStage) {
  return [...new Set(Object.values(stage.sources).flatMap(source => 'stageId' in source ? [source.stageId] : []))];
}

type EventSources = (item: TestbenchMaterialSummary) => Record<string, PlanSource>;

function sameSource(a: PlanSource, b: PlanSource) {
  return 'stageId' in a ? 'stageId' in b && a.stageId === b.stageId
    : 'material' in b && a.material.id === b.material.id;
}

export function validateGraph(stages: PlanStage[], published = false, fixedSources?: EventSources) {
  const byId = new Map(stages.map(stage => [stage.id, stage]));
  if (!stages.length || stages.length > 32 || stages.length !== byId.size) throw new InputError('请设置 1 至 32 个编号不同的阶段。');
  const visiting = new Set<string>();
  const visited = new Set<string>();
  function visit(stage: PlanStage) {
    if (visited.has(stage.id)) return;
    if (visiting.has(stage.id)) throw new InputError('阶段存在循环依赖，请检查「' + stage.label + '」。');
    visiting.add(stage.id);
    const flow = testbenchFlows.get(stage.testId);
    if (!flow || flow.outputType !== stage.outputType || flow.inputs.length !== stage.inputs.length
      || flow.inputs.some(port => !stage.inputs.some(input => input.key === port.key
        && input.type === port.type && input.required === port.required))) {
      throw new InputError('「' + stage.label + '」的输入输出声明已变更，请另存新版本。');
    }
    const ports = stage.inputs.filter(port => port.type !== 'video');
    if (Object.keys(stage.sources).some(key => !ports.some(port => port.key === key))) {
      throw new InputError('「' + stage.label + '」含未声明的输入。');
    }
    for (const port of ports) {
      const source = stage.sources[port.key];
      const label = '「' + stage.label + '」的「' + port.purpose + '」';
      if (!source) {
        if (port.required) throw new InputError(label + '是必需输入。');
        continue;
      }
      if ('stageId' in source) {
        const parent = byId.get(source.stageId);
        if (!parent) throw new InputError(label + '依赖的阶段不存在。');
        if (parent === stage) throw new InputError(label + '不能依赖自身。');
        if (parent.outputType !== port.type) throw new InputError(label + '的类型不匹配。');
        visit(parent);
      } else {
        if (published) throw new InputError('固定录像物料只能用于测试，请将其改为上游阶段后再发布。');
        if (source.material.type !== port.type) throw new InputError(label + '的物料类型不匹配。');
      }
    }
    const events = ports.find(input => input.type === 'events');
    const source = events && stage.sources[events.key];
    if (source) {
      const bound = 'stageId' in source ? byId.get(source.stageId)!.sources : fixedSources?.(source.material);
      for (const port of ports) {
        if (!bound || !['segments', 'elements', 'interface'].includes(port.type)) continue;
        const expected = bound[port.type];
        const selected = stage.sources[port.key];
        if (!expected && port.type === 'interface' && (port.required || !selected)) continue;
        if (!expected || !selected || !sameSource(expected, selected)) {
          throw new InputError('「' + stage.label + '」的「' + port.purpose + '」须与关键事件引用的来源和版本一致。');
        }
      }
    }
    visiting.delete(stage.id);
    visited.add(stage.id);
  }
  stages.forEach(visit);
}

export function downstream(stages: PlanStage[], id: string) {
  const affected = new Set([id]);
  for (const parent of affected) {
    for (const stage of stages) if (dependencies(stage).includes(parent)) affected.add(stage.id);
  }
  affected.delete(id);
  return affected;
}

export function initialStages(snapshot: PlanSnapshot): PlanStageRun[] {
  return snapshot.stages.map(stage => ({ stageId: stage.id, status: 'waiting', attempts: [] }));
}

const waiting = new Set<() => void>();
let available = 2;

async function reserve(signal: AbortSignal) {
  signal.throwIfAborted();
  if (available) {
    available--;
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const cancel = () => {
      waiting.delete(take);
      reject(signal.reason);
    };
    const take = () => {
      waiting.delete(take);
      signal.removeEventListener('abort', cancel);
      resolve();
    };
    signal.addEventListener('abort', cancel, { once: true });
    waiting.add(take);
  });
}

function release() {
  const next = waiting.values().next().value;
  if (next) next();
  else available++;
}

interface Schedule {
  snapshot: PlanSnapshot;
  states: PlanStageRun[];
  sourceSha256: string;
  retry?: { stageId: string; inputs: PlanAttempt['inputs'] };
  signal: AbortSignal;
  execute(stage: PlanStage, attempt: PlanAttempt): Promise<TestbenchMaterialSummary>;
  changed(stage: PlanStageRun): void;
}

export async function schedule({ snapshot, states, sourceSha256, retry, signal, execute, changed }: Schedule) {
  const byId = new Map(states.map(state => [state.stageId, state]));
  const work = new Map<string, Promise<void>>();
  const stages = new Map(snapshot.stages.map(stage => [stage.id, stage]));
  function start(id: string): Promise<void> {
    const state = byId.get(id)!;
    const previous = work.get(id);
    if (previous) return previous;
    if (state.status !== 'waiting') return Promise.resolve();
    const stage = stages.get(id)!;
    const task = run(stage, state);
    work.set(id, task);
    return task;
  }
  async function run(stage: PlanStage, state: PlanStageRun) {
    const parents = dependencies(stage);
    await Promise.all(parents.map(start));
    const missing = parents.filter(id => byId.get(id)!.status !== 'complete');
    if (missing.length) {
      state.status = 'blocked';
      state.reason = '等待上游完成：' + missing.map(id => stages.get(id)!.label).join('、');
      changed(state);
      return;
    }
    const inputs = retry?.stageId === stage.id ? retry.inputs : Object.fromEntries(Object.entries(stage.sources).map(([key, source]) => [key,
      'material' in source ? source.material : byId.get(source.stageId)!.attempts.at(-1)!.output!]));
    let attempt: PlanAttempt | undefined;
    try {
      await reserve(signal);
      try {
        signal.throwIfAborted();
        attempt = { id: randomUUID(), runId: randomUUID(), sourceSha256, inputs, startedAt: Date.now() };
        state.attempts.push(attempt);
        state.status = 'running';
        changed(state);
        attempt.output = await execute(stage, attempt);
        state.status = 'complete';
      } finally {
        release();
      }
    } catch (error) {
      state.status = 'failed';
      state.reason = signal.aborted ? '运行已中断，可单独重跑。'
        : error instanceof InputError || error instanceof OmpError ? error.message : '本地服务未能完成阶段。';
      if (attempt) attempt.error = state.reason;
    }
    if (attempt) attempt.finishedAt = Date.now();
    changed(state);
  }
  const settled = await Promise.allSettled(snapshot.stages.map(stage => start(stage.id)));
  const failure = settled.find(result => result.status === 'rejected');
  if (failure) throw failure.reason;
}
