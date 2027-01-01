import type { AnalysisModel } from '../contracts.js';

export function reviewConfiguration(model: AnalysisModel, grammar?: AnalysisModel, retainFrameBatches = false) {
  const reviewer = grammar ? 'totolook-fact-review' : 'totolook-video-review';
  const agentModelOverrides = { [reviewer]: model.modelId + ':' + model.thinkingLevel };
  if (grammar) agentModelOverrides['totolook-grammar-review'] = grammar.modelId + ':' + grammar.thinkingLevel;
  const task = { batch: false, steps: false, speculativeLaunch: false, structured: true, peerMessaging: false,
    maxRecursionDepth: 1, maxRuntimeMs: 0, maxEffort: 'max', agentModelOverrides };
  const frames = retainFrameBatches ? { compaction: { supersedeReads: false } } : {};
  return { task, ...frames, async: { enabled: false }, dev: { autoqa: false } };
}
