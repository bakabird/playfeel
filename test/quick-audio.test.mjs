import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { ANALYSIS_TIERS, HOME_ANALYSIS_TIERS, QUICK_ANALYSIS_TIER } from '../dist/contracts.js';

const target = new URL('../dist/server/analysis.js', import.meta.url).href;
const mocks = new Map([
  ['./media.js', 'export const probe = () => ({durationMs:3000, hasAudio:true}), extractAudio = input => input;'],
  ['./audio.js', 'export const analyzeAudio = (input, dir, ms, signal) => input.audio(signal);'],
  ['./home-plan.js', 'export const researchVideo = (plan, input, job, history, signal) => input.video(signal);'],
  ['./commentary-materials.js', 'export const materialInstructions = "", commentaryMaterials = result => result;'],
]);
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL !== target || !mocks.has(specifier)) return next(specifier, context);
    return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(mocks.get(specifier)) };
  },
});
const { analyze } = await import(target).finally(() => hooks.deregister());

function start(input, snapshot = QUICK_ANALYSIS_TIER) {
  const stop = new AbortController();
  const job = { progress: 0, warnings: [] };
  const queued = {
    reviewVersion: 3, defaultModel: {}, grammarModel: {}, factModel: {},
    research: { snapshot, targetMinutes: snapshot.targetMinutes, commentary: { hardMs: null, grammarDefinition: 'fixture' } },
    prompts: { requests: { commentary: '{{evidence}}' } },
  };
  const author = new Error('author');
  const history = {
    startSession(id, info, prompt, message) { job.sent = JSON.parse(message); throw author; },
  };
  const done = analyze(input, '', job, stop.signal, history, queued, () => {}).catch(error => {
    if (error !== author) throw error;
  });
  return { job, stop, done };
}

test('timed reviews start research with audio pending and send all cues to the author after both finish', async () => {
  const evidence = [{ id: 'A1', kind: 'sound' }, { id: 'A2', kind: 'dialogue' }];
  const oldQuick = { planId: QUICK_ANALYSIS_TIER.planId };
  for (const plan of [oldQuick, ...HOME_ANALYSIS_TIERS, ...ANALYSIS_TIERS]) {
    const audio = Promise.withResolvers();
    let started = false;
    const { job, done } = start({ audio: () => audio.promise, video() { started = true; return {}; } }, plan);
    await setImmediate();
    assert.equal(started, plan === oldQuick || typeof plan.targetMinutes === 'number');
    assert.equal(job.sent, undefined);
    audio.resolve({ evidence, warnings: ['音效识别不完整'] });
    await done;
    assert.equal(started, true);
    assert.deepEqual(job.sent, evidence);
    assert.deepEqual(job.warnings, ['音效识别不完整']);
  }
});

test('audio failure keeps visual research and its warning', async () => {
  const video = Promise.withResolvers();
  const { job, done } = start({ audio() { throw new Error('音轨损坏'); }, video: () => video.promise });
  await setImmediate();
  assert.equal(job.sent, undefined);
  video.resolve({});
  await done;
  assert.deepEqual(job.sent, []);
  assert.deepEqual(job.warnings, ['无法读取音轨，已继续分析画面。']);
});

for (const manual of [false, true]) {
  test((manual ? 'manual stop' : 'research failure') + ' cancels pending audio and awaits cleanup', async () => {
    const reason = new Error('stop');
    const video = Promise.withResolvers();
    const tasks = [];
    async function pending(signal, label) {
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      await setImmediate();
      tasks.push(label);
      signal.throwIfAborted();
    }
    const { job, stop, done } = start({
      audio: signal => pending(signal, 'audio'),
      video: signal => manual ? pending(signal, 'video') : video.promise,
    });
    await setImmediate();
    if (manual) stop.abort(reason);
    else video.reject(reason);
    await assert.rejects(done, error => error === reason);
    assert.deepEqual(tasks.sort(), manual ? ['audio', 'video'] : ['audio']);
    assert.deepEqual(job.warnings, []);
    assert.equal(job.sent, undefined);
  });
}
