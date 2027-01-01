import { dirname } from 'node:path';
import { testbenchFlows } from '../../dist/server/testbench-flows.js';
import { generate } from '../../dist/tuning/engine.js';
import { OmpError } from '../../dist/tuning/omp.js';
import { evaluationSignal, session, writeJson } from './session.mjs';

export default class VideoProvider {
  constructor(options) {
    this.config = options.config;
  }

  id() {
    return this.config.generator;
  }

  async callApi(prompt, context, options) {
    const { model, system, directory, flow } = this.config;
    const { video, materialVideo, generationProgress, initialPrompt } = context.test.metadata;
    const target = session(directory, dirname(video));
    let effectiveThinkingLevel;
    let generationFailure;
    let result;
    const signal = evaluationSignal(options?.abortSignal, generationProgress);
    if (generationProgress && !signal.aborted) await writeJson(generationProgress + '.started', { generationSession: target.id });
    const start = performance.now();
    try {
      if (flow) {
        const test = testbenchFlows.get(flow.testId);
        if (!test || !Number.isSafeInteger(materialVideo?.durationMs) || materialVideo.durationMs <= 0) {
          throw Error('实验缺少有效的测试项或录像资料。');
        }
        const run = await test.run({ video: materialVideo, path: video, workspace: target.workspace,
          sessionId: target.id, sessionDirectory: target.sessionDirectory, recordSession() {}, model,
          values: { ...flow.values, [test.promptField]: initialPrompt ?? prompt }, signal });
        effectiveThinkingLevel = run.effectiveThinkingLevel;
        result = { output: run.text };
      } else {
        const output = await generate(model, system, initialPrompt ?? prompt, video, target, signal, level => { effectiveThinkingLevel = level; });
        result = { output };
      }
    } catch (error) {
      result = { error: error.message };
      generationFailure = error instanceof OmpError && error.failure ? error.failure : { kind: signal.aborted ? 'cancelled' : 'unknown' };
    }
    result.metadata = { generationSession: target.id, sessionDirectory: target.sessionDirectory,
      generationMs: Math.round(performance.now() - start), effectiveThinkingLevel, generationFailure };
    if (generationProgress) await writeJson(generationProgress, result);
    return result;
  }
}
