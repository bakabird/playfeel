import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { FULL_ANALYSIS_TIER } from '../dist/contracts.js';

process.env.TOTOLOOK_OMP = join(import.meta.dirname, 'fixtures', 'omp.mjs');
process.env.TOTOLOOK_PLAN_MOCK = 'full';
const { recordingDigest } = await import('../dist/server/archive.js');
const { resumeSources, resumeAudio, saveExperimentAudio } = await import('../dist/server/experiment-sources.js');
const { History } = await import('../dist/server/history.js');
const { defaultTierPlan, researchVideo } = await import('../dist/server/home-plan.js');
const { stageLimits } = await import('../dist/server/research-runtime.js');

const model = { id: 'manual', alias: 'simulation', modelId: 'mock/stage', thinkingLevel: 'low' };
const arm = { kind: 'model', route: 'linked', target: 'events', omitted: [], borrowed: [], models: {}, skip: [] };

async function scenario(t) {
  const dir = await mkdtemp(join(tmpdir(), 'playfeel-research-resume-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const path = join(dir, 'sample.mp4');
  execFileSync('ffmpeg', ['-nostdin', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=128x96:r=10:d=3', '-c:v', 'libx264', path]);
  const digest = await recordingDigest(path);
  const history = new History(join(dir, 'history.sqlite'));
  const video = { id: digest, sourceSha256: digest, fileName: 'sample.mp4', alias: 'sample', durationMs: 3000 };
  const template = defaultTierPlan(FULL_ANALYSIS_TIER, model);
  async function execute(experiment) {
    const id = randomUUID();
    const snapshot = structuredClone(template);
    for (const stage of snapshot.stages) stage.model = experiment.models[stage.id] ?? model;
    const research = { snapshot, video, sourceSha256: digest, targetMinutes: 60, commentary: { local: {} },
      limits: stageLimits(template, '{}', 60), experiment };
    history.enqueueJob(id, video.fileName, { videoId: video.id }, { research });
    const job = { id, durationMs: video.durationMs };
    const result = await researchVideo(research, path, job, history, AbortSignal.timeout(180_000), () => {});
    return { id, result, stages: Object.fromEntries(history.planProgress(id).stages.map(stage => [stage.id, stage])) };
  }
  function fail(id, stage) {
    const progress = history.planProgress(id);
    progress.stages.find(row => row.id === stage).status = 'failed';
    history.saveProgress(id, progress);
  }
  return { history, execute, fail };
}

test('a resumed baseline preserves stage ownership across multiple failed jobs and group-specific retries', async t => {
  const { history, execute, fail } = await scenario(t);
  const first = await execute(arm);
  fail(first.id, 'behavior');
  const second = await execute({ ...arm, resumeId: first.id });
  assert.deepEqual(Object.keys(history.materials(second.id)), ['behavior']);
  assert.equal(second.stages.events.reusedFrom, first.id);
  fail(second.id, 'gameplay');
  const third = await execute({ ...arm, resumeId: second.id });
  assert.deepEqual(Object.keys(history.materials(third.id)), ['gameplay']);
  assert.equal(third.stages.events.reusedFrom, first.id);
  assert.equal(third.stages.behavior.reusedFrom, second.id);
  const models = { events: { ...model, modelId: 'mock/second', thinkingLevel: 'medium' } };
  const candidate = { ...arm, baselineId: third.id, models };
  const other = await execute(candidate);
  assert.equal(other.stages.description.reusedFrom, first.id);
  assert.notEqual(other.stages.events.materialId, first.stages.events.materialId);
  fail(other.id, 'feedback');
  const resumed = await execute({ ...candidate, resumeId: other.id });
  assert.deepEqual(Object.keys(history.materials(resumed.id)), ['feedback']);
  assert.equal(resumed.stages.description.reusedFrom, first.id);
  assert.equal(resumed.stages.events.reusedFrom, other.id);
  assert.equal(resumed.result.materials.feedback.dependencies.events.id, other.stages.events.materialId);
  await assert.rejects(execute({ ...candidate, resumeId: other.id, models: { events: model } }), /配置或录像版本/);
  await assert.rejects(execute({ ...candidate, resumeId: other.id, baselineId: first.id }), /配置或录像版本/);
});

test('source checks validate the frozen prompts and model settings before reusing sound or research', async t => {
  const root = await mkdtemp(join(tmpdir(), 'playfeel-audio-resume-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const id = randomUUID();
  const research = { experiment: arm, sourceSha256: 'a'.repeat(64), video: { durationMs: 3000 } };
  const original = { research, prompts: { title: 'first' }, factModel: model };
  const current = { ...original, research: { ...research, experiment: { ...arm, resumeId: id } } };
  const history = { analysisSnapshot: () => original, ompWorkspace: job => join(root, job) };
  const ids = resumeSources(history, current.research, current);
  assert.deepEqual([...ids], [id]);
  for (const changed of [{ prompts: { title: 'second' } }, { factModel: { ...model, thinkingLevel: 'medium' } }]) {
    assert.throws(() => resumeSources(history, current.research, { ...current, ...changed }), /配置或录像版本/);
  }
  const audio = [{ id: 'A1', kind: 'sound', observation: '提示音', startMs: 1000, endMs: 1300 }];
  await mkdir(history.ompWorkspace(id));
  await saveExperimentAudio(history, id, research.sourceSha256, audio);
  assert.deepEqual(await resumeAudio(history, ids, research), audio);
  assert.equal(await resumeAudio(history, ids, { ...research, sourceSha256: 'b'.repeat(64) }), undefined);
  await writeFile(join(history.ompWorkspace(id), 'experiment-audio.json'), '{');
  assert.equal(await resumeAudio(history, ids, research), undefined);
  assert.throws(() => resumeSources({ analysisSnapshot: () => current }, current.research, current), /配置或录像版本/);
});
