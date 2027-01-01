import { evaluate } from '../../dist/tuning/engine.js';
import { builtinPromptScore, evaluatePrompt } from '../../dist/tuning/prompt-scoring.js';
import { evaluationSignal, session, writeJson } from './session.mjs';

function details(result) {
  return [
    result.score + '/100 · ' + result.reason,
    ...(result.questions ?? []).flatMap(question => [
      '题目 ' + question.id,
      ...question.criteria.map(item => `${item.required ? '必须' : '可选'} · ${item.met ? '满足' : '不满足'} · ${item.standard}\n${item.reason}`),
    ]),
    ...(result.metrics ?? []).map(metric => metric.label + ' · ' + metric.value + (metric.threshold ? ' · 阈值 ' + metric.threshold : '')),
    ...(result.findings ?? []).map(item => item.message + ' 扣 ' + item.penalty + ' 分'),
  ].join('\n\n');
}

export default async function grade(output, context) {
  const { scorer, threshold, directory, progress } = context.config;
  const builtin = scorer.kind === 'length' || scorer.kind === 'readability';
  const target = builtin ? undefined : session(directory);
  const signal = evaluationSignal(context.abortSignal, progress);
  const source = { sessionId: target?.id, sessionDirectory: target?.sessionDirectory };
  let assertion;
  try {
    const result = builtin ? builtinPromptScore(scorer, output) : scorer.kind === 'model'
      ? await evaluatePrompt(scorer, output, target, signal, () => {})
      : await evaluate(scorer.model, scorer.system, scorer.questions, output, target, signal, () => {});
    assertion = {
      pass: result.score > threshold,
      score: result.score / 100,
      reason: result.score + '/100 · ' + result.reason,
      metadata: { ...result, ...source, graderOutputs: { final: details(result) } },
    };
  } catch (error) {
    assertion = { pass: false, score: 0, reason: error.message, metadata: { ...source, error: error.message } };
  }
  if (progress) await writeJson(progress, assertion);
  return assertion;
}
