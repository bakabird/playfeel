import { createInterface } from 'node:readline';
import { parseArgs, stripVTControlCharacters } from 'node:util';
import type { AnalysisModel } from '../contracts.js';
import { ompModelCapabilities } from './omp.js';
import { rewindOmpEnvironment, runRewindChat } from './rewind-chat.js';
import { withRewindDirectory } from './rewind-directory.js';
import { runOriginalReview } from './rewind-original.js';
import { prepareRewind } from './rewind.js';
import type { RewindEnvironment } from './rewind.js';

function display(text: string) {
  return stripVTControlCharacters(text).replace(/[\p{Cc}\p{Cf}]/gu, c => c === '\n' || c === '\t' ? c : '');
}

function environmentSummary(input: RewindEnvironment, original: boolean) {
  const seconds = Math.floor(input.durationMs / 1000);
  const duration = [Math.floor(seconds / 60), seconds % 60].map(v => String(v).padStart(2, '0')).join(':');
  const role = (model: AnalysisModel) => model.modelId + ' · ' + model.thinkingLevel;
  return [
    '游感 · 时空回溯', '',
    '录像        ' + display(input.fileName) + ' · ' + duration,
    '分析方案    ' + display(input.plan),
    '评论模型    ' + role(input.model),
    ...(original ? ['事实审查    ' + role(input.factModel), '文法审查    ' + role(input.grammarModel)] : []),
    '研究物料    ' + input.materialCount + ' 份',
    '可用工具    ' + (original ? 'read、task' : 'read'),
    '模式        ' + (original ? '原样评价' : '自由问答'), '',
    ...(original && input.local ? ['先执行局部速评，再将本次通过审查的条目交给整体深评。'] : []),
    '已回到评价开始前，未载入原评价结论。退出后清理本次会话，模型调用可能产生费用。',
  ].join('\n');
}

async function confirmRequest(message: string, signal: AbortSignal) {
  console.log('\n原始评价请求\n\n' + display(message) + '\n');
  const lines = createInterface({ input: process.stdin, signal });
  lines.on('SIGINT', () => lines.close());
  try {
    process.stdout.write('确认按原文发送并执行完整评价？[y/N] ');
    for await (const line of lines) return /^(y|yes)$/i.test(line.trim());
    return false;
  } finally {
    lines.close();
    process.stdin.pause();
  }
}

async function requireModel(model: AnalysisModel, role: string, visual: boolean) {
  const { modelId, thinkingLevel } = model;
  const caps = await ompModelCapabilities(modelId).catch(() => undefined);
  if (!caps || !caps.input.includes(visual ? 'image' : 'text')
    || !(caps.thinkingLevels.length ? caps.thinkingLevels.includes(thinkingLevel) : thinkingLevel === 'off')) {
    throw new Error(role + '的原模型或档位不可用，请检查本机 OMP 配置（' + modelId + ' · ' + thinkingLevel + '）。');
  }
}

async function main(signal: AbortSignal) {
  const { history, job, mode } = parseArgs({ options: {
    history: { type: 'string' }, job: { type: 'string' }, mode: { type: 'string', default: 'ask' },
  } }).values;
  if (!history || !job || (mode !== 'ask' && mode !== 'original')) throw new Error('请从报告或请求记录复制完整的回溯命令。');
  const original = mode === 'original';
  await withRewindDirectory(async directory => {
    const input = await prepareRewind(history, job, directory, signal);
    const summary = environmentSummary(input, original);
    console.log(summary);
    if (original && !await confirmRequest(input.message, signal)) {
      console.log('已取消，未发送评价请求。');
      return;
    }
    signal.throwIfAborted();
    process.env = await rewindOmpEnvironment(directory);
    await requireModel(input.model, '评论作者', true);
    if (original) {
      signal.throwIfAborted();
      await requireModel(input.factModel, '事实审查员', true);
      signal.throwIfAborted();
      await requireModel(input.grammarModel, '文法审查员', false);
      await runOriginalReview(input, signal);
    } else {
      await runRewindChat({ ...input, summary }, signal);
    }
  });
}

const controller = new AbortController();
for (const event of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(event, () => controller.abort());
try {
  await main(controller.signal);
} catch (error) {
  console.error(controller.signal.aborted ? '已取消回溯。' : '回溯失败。' + display(error instanceof Error ? error.message : String(error)));
  process.exitCode = controller.signal.aborted ? 130 : 1;
}
