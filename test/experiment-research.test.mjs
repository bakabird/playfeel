import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { FULL_ANALYSIS_TIER, QUICK_ANALYSIS_TIER } from '../dist/contracts.js';
import { missingDependencies } from '../dist/experiments.js';

process.env.TOTOLOOK_OMP = join(import.meta.dirname, 'fixtures', 'omp.mjs');
process.env.TOTOLOOK_PLAN_MOCK = 'full';
const { recordingDigest } = await import('../dist/server/archive.js');
const { experimentStages } = await import('../dist/server/experiment-research.js');
const { History } = await import('../dist/server/history.js');
const { defaultTierPlan, researchVideo } = await import('../dist/server/home-plan.js');
const { stageWindow } = await import('../dist/server/report-timing.js');
const { stageLimits } = await import('../dist/server/research-runtime.js');

const model = { id: 'manual', alias: 'simulation', modelId: 'mock/stage', thinkingLevel: 'low' };
const full = defaultTierPlan(FULL_ANALYSIS_TIER, model);
const flow = { kind: 'flow', route: 'linked', target: '', omitted: [], borrowed: [], models: {}, skip: [] };

test('model experiments pin unaffected inputs and rerun all affected consumers', () => {
  for (const [target, expected] of Object.entries({
    description: ['description', 'gameplay'],
    events: ['events', 'gameplay', 'feedback', 'behavior'],
    'overall.author': [],
    segments: [...FULL_ANALYSIS_TIER.types],
  })) {
    const { fixed } = experimentStages(full, { ...flow, kind: 'model', target });
    assert.deepEqual(FULL_ANALYSIS_TIER.types.filter(id => !fixed.has(id)), expected);
  }
  const mask = { ...flow, kind: 'mask', omitted: ['segments', 'events'] };
  assert.deepEqual([...experimentStages(full, mask).fixed], [...FULL_ANALYSIS_TIER.types]);
  const quick = defaultTierPlan(QUICK_ANALYSIS_TIER, model);
  assert.deepEqual([...experimentStages(quick, { ...mask, omitted: ['description'] }).fixed], ['description']);
});

test('flow ablation removes optional edges and exposes borrowed versions only to required consumers', () => {
  const omitted = ['segments', 'interface'];
  const before = structuredClone(full);
  assert.throws(() => experimentStages(full, { ...flow, omitted }), /缺少/);
  const { snapshot, fixed } = experimentStages(full, { ...flow, omitted, borrowed: omitted });
  const inputs = Object.fromEntries(snapshot.stages.map(stage => [stage.id, Object.keys(stage.sources).sort()]));
  assert.deepEqual([...fixed], ['segments', 'interface']);
  assert.deepEqual(inputs.description, []);
  assert.deepEqual(inputs.elements, []);
  assert.deepEqual(inputs.events, ['elements', 'segments']);
  assert.deepEqual(inputs.feedback, ['elements', 'events', 'segments']);
  assert.deepEqual(inputs.behavior, ['elements', 'events', 'segments']);
  assert.deepEqual(inputs.gameplay, ['description', 'elements', 'events', 'interface', 'segments']);
  assert.deepEqual(full, before);
});

test('all dependency-resolved research matrices schedule a valid graph, including empty research', () => {
  const types = [...FULL_ANALYSIS_TIER.types];
  for (let mask = 0; mask < 2 ** types.length; mask++) {
    const arm = { ...flow, borrowed: [], omitted: types.filter((_, index) => mask & (1 << index)) };
    for (let pass = 0; pass < 2; pass++) {
      arm.borrowed.push(...new Set(missingDependencies(arm).flatMap(dep => dep.missing)));
    }
    const { snapshot } = experimentStages(full, arm);
    assert.deepEqual(snapshot.stages.map(s => s.id).filter(id => !arm.omitted.includes(id)), types.filter(id => !arm.omitted.includes(id)));
    if (arm.omitted.length === types.length) assert.equal(snapshot.stages.length, 0);
  }
});

test('experiments fix time per step from the complete plan and never recycle saved time', () => {
  const limits = stageLimits(full, '{}', 60);
  const research = { snapshot: full, targetMinutes: 60, commentary: { local: {} }, limits, experiment: flow };
  for (const id of FULL_ANALYSIS_TIER.types) {
    const at = (elapsed, omitted) => stageWindow({ ...research, experiment: { ...flow, omitted } }, id, limits[id], elapsed * 60_000, 60 * 60_000);
    const expected = at(0, []);
    assert.deepEqual(at(59, ['events', 'behavior']), expected);
    assert.equal(expected.hardMs, limits[id].hardMs);
    assert.ok(expected.softMs <= limits[id].softMs);
    if (id === 'segments') assert.equal(expected.softMs, 7 * 60_000);
    if (id === 'gameplay') assert.equal(expected.softMs, 12.5 * 60_000);
  }
});

async function isolatedResearch(t) {
  const dir = await mkdtemp(join(tmpdir(), 'playfeel-experiment-research-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const path = join(dir, 'sample.mp4');
  execFileSync('ffmpeg', ['-nostdin', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=128x96:r=10:d=3', '-c:v', 'libx264', path]);
  const digest = await recordingDigest(path);
  const history = new History(join(dir, 'history.sqlite'));
  const video = { id: digest, sourceSha256: digest, fileName: 'sample.mp4', alias: 'sample', durationMs: 3000 };
  async function execute(experiment, input = video) {
    const id = randomUUID();
    const snapshot = structuredClone(full);
    for (const stage of snapshot.stages) stage.model = experiment.models[stage.id] ?? model;
    const research = { snapshot, video: input, sourceSha256: digest, targetMinutes: 60, commentary: { local: {} },
      limits: stageLimits(full, '{}', 60), experiment };
    history.enqueueJob(id, input.fileName, { videoId: input.id }, { research });
    const job = { id, durationMs: input.durationMs };
    const result = await researchVideo(research, path, job, history, AbortSignal.timeout(90_000), () => {}, Date.now() + 60 * 60_000);
    return { id, result, stages: Object.fromEntries(history.planProgress(id).stages.map(stage => [stage.id, stage])) };
  }
  return { execute, history, video };
}

test('replacing the event model uses identical upstream versions and fresh independent downstream outputs', async t => {
  const { execute } = await isolatedResearch(t);
  const comparison = { ...flow, kind: 'model', target: 'events' };
  const { id: baselineId, result: base } = await execute(comparison);
  const candidate = { ...model, modelId: 'mock/other', thinkingLevel: 'medium' };
  const { result, stages } = await execute({ ...comparison, baselineId, models: { events: candidate } });
  assert.deepEqual(result.materials.events.dependencies, base.materials.events.dependencies);
  assert.equal(result.materials.events.model.modelId, candidate.modelId);
  assert.equal(result.materials.events.effectiveThinkingLevel, candidate.thinkingLevel);
  for (const id of ['segments', 'elements', 'interface', 'description']) {
    assert.equal(stages[id].reusedFrom, baselineId);
    assert.equal(result.materials[id].id, base.materials[id].id);
  }
  assert.notEqual(result.materials.events.id, base.materials.events.id);
  for (const id of ['gameplay', 'behavior', 'feedback']) {
    assert.notEqual(result.materials[id].id, base.materials[id].id);
    assert.equal(result.materials[id].dependencies.events.id, result.materials.events.id);
    assert.deepEqual(result.materials[id].model, model);
  }
});

test('isolated trials verify baseline archives, omit selected inputs and only charge fresh research', async t => {
  const { execute, history, video } = await isolatedResearch(t);
  const { id: baselineId, result: base } = await execute(flow);
  const experiment = { ...flow, baselineId, omitted: ['description', 'behavior', 'events'], borrowed: ['events'] };
  const { id, result, stages } = await execute(experiment);
  assert.equal(stages.description.status, 'stale');
  assert.equal(stages.events.reusedFrom, baselineId);
  assert.equal(result.materials.events.id, base.materials.events.id);
  assert.equal(result.materials.gameplay.dependencies.events.id, base.materials.events.id);
  assert.equal(result.materials.gameplay.dependencies.description, undefined);
  assert.doesNotMatch(result.materials.gameplay.workspace.index, /description\.md/);
  assert.notEqual(result.materials.gameplay.id, base.materials.gameplay.id);
  assert.deepEqual(Object.keys(history.materials(id)).sort(), ['feedback', 'gameplay']);
  assert.notEqual(result.materials.feedback.id, base.materials.feedback.id);
  assert.equal(history.stageFinal(baselineId, stages.events.materialId, stages.events).text, base.materials.events.text);
  const linked = await execute({ ...flow, baselineId, route: 'independent' });
  assert.equal(linked.result.materials.gameplay.id, base.materials.gameplay.id);
  assert.ok(Object.values(linked.stages).every(stage => stage.reusedFrom === baselineId));
  assert.equal(Object.keys(history.materials(linked.id)).length, 0);
  const empty = await execute({ ...flow, baselineId, omitted: FULL_ANALYSIS_TIER.types });
  assert.deepEqual(empty.result.stages, []);
  assert.deepEqual(Object.keys(empty.result.materials), []);
  await assert.rejects(execute(experiment, { ...video, id: 'different' }), /录像版本不一致/);
  const file = join(history.ompWorkspace(baselineId), 'research', stages.events.materialId, 'workspace', 'results', 'events.json');
  await rename(file, file + '.missing');
  await assert.rejects(execute(experiment), /归档物料缺失/);
});
