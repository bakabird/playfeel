import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { History } from '../../dist/server/history.js';
import { testbenchFlows } from '../../dist/server/testbench-flows.js';
import { JOB_ID_HEADER, LIBRARY_VIDEO_HEADER, PLAN_HEADER, TESTBENCH_MATERIALS,
  VIDEO_TRANSFER_DIGEST_HEADER, isAnalysisFinished } from '../../dist/contracts.js';

export const model = { modelId: 'mock/stage', id: 'manual', alias: 'mock', thinkingLevel: 'low' };
export function samplePlan(full = false) {
  const types = ['segments', 'elements', 'interface', 'events', 'gameplay'];
  if (full) types.push('description', 'behavior', 'feedback');
  const stages = types.map(id => {
    const { test: testId, shelf: outputShelf } = TESTBENCH_MATERIALS[id];
    const { inputs, label, fields } = testbenchFlows.get(testId);
    const values = Object.fromEntries(fields.filter(f => f.kind === 'text').map(f => [f.key, f.defaultValue]));
    const sources = Object.fromEntries(inputs.filter(p => types.includes(p.type)).map(p => [p.key, { stageId: p.type }]));
    return { id, label, testId, inputs, sources, outputType: id, outputShelf, model, values };
  });
  return { planId: randomUUID(), version: 1, schemaVersion: 1, name: '模拟分析', stages, createdAt: Date.now() };
}

export async function service(dir, mode, dev = false) {
  const child = spawn(process.execPath, ['dist/server/index.js', ...(dev ? ['--dev'] : [])], {
    env: { ...process.env, TMPDIR: dir, TOTOLOOK_PORT: '0', TOTOLOOK_HISTORY_PATH: join(dir, 'history.sqlite'),
      TOTOLOOK_MODEL: 'mock/default', TOTOLOOK_OMP: resolve(import.meta.dirname, 'omp.mjs'),
      ...(mode === 'unlimited' ? { TOTOLOOK_COMMENTARY_HARD_MS: '50' } : {}),
      TOTOLOOK_PLAN_MOCK: mode, TOTOLOOK_TEST_OMP: 'normal',
      ...(mode.startsWith('draft-') ? { TOTOLOOK_STAGE_LIMITS: JSON.stringify({ segments: {
        softMs: 1500, hardMs: mode === 'draft-hard' ? 12000 : 60000, idleMs: 8000,
      } }) } : {}) },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const closed = once(child, 'close');
  const lines = createInterface({ input: child.stdout });
  const [line] = await Promise.race([once(lines, 'line'), closed]);
  const base = line?.toString().match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
  assert.ok(base, '服务启动失败');
  const request = (path, options) => fetch(base + path, options);
  const json = async (path, options) => {
    const response = await request(path, options);
    const value = await response.json();
    assert.ok(response.ok, path + JSON.stringify(value));
    return value;
  };
  return { base, request, json, async stop(signal = 'SIGTERM') {
    if (child.exitCode === null && !child.signalCode) child.kill(signal);
    await closed;
  } };
}

export async function upload(server, file, sourceId) {
  const body = await readFile(file);
  const digest = createHash('sha256').update(body).digest('hex');
  const id = sourceId ?? digest;
  await server.json('/api/library/' + id + '/upload?offset=0&size=' + body.length, {
    method: 'PUT', body, headers: { 'content-type': 'application/octet-stream', [VIDEO_TRANSFER_DIGEST_HEADER]: digest,
      'x-totolook-filename': 'sample.mp4' },
  });
  return id;
}

export function submission(video, plan, id = randomUUID()) {
  return { method: 'POST', headers: { [JOB_ID_HEADER]: id, [LIBRARY_VIDEO_HEADER]: video,
    ...(plan ? { [PLAN_HEADER]: JSON.stringify({ planId: plan.planId, version: plan.version }) } : {}) } };
}

export async function until(read, predicate, attempts = 600) {
  let value;
  for (let i = 0; i < attempts; i++) {
    value = await read();
    if (predicate(value)) return value;
    await delay(50);
  }
  assert.fail(JSON.stringify(value).slice(0, 1800));
}

export async function replay(server, id) {
  await until(() => server.json('/api/jobs/' + id), job => isAnalysisFinished(job.phase), 3600);
  return server.json('/api/history/' + id + '/result');
}

export async function isolated(t, mode = 'normal') {
  const dir = await mkdtemp(join(tmpdir(), 'totolook-home-'));
  const dbPath = join(dir, 'history.sqlite');
  const plan = samplePlan(mode === 'full');
  if (mode === 'segments') plan.stages = plan.stages.slice(0, 1);
  if (mode === 'auto-level') {
    for (const stage of plan.stages) stage.model = { ...stage.model, thinkingLevel: 'auto' };
  }
  const history = new History(dbPath, true);
  const db = new DatabaseSync(dbPath, { timeout: 5000 });
  db.prepare('INSERT INTO analysis_plan_versions (plan_id, version, name, created_at, snapshot, verified) VALUES (?, 1, ?, ?, ?, 1)')
    .run(plan.planId, plan.name, plan.createdAt, JSON.stringify(plan));
  history.testbench.plans.publish(plan);
  const servers = [];
  t.after(async () => {
    for (const server of servers) await server.stop();
    db.close();
    await rm(dir, { recursive: true, force: true });
  });
  async function start(mode) {
    const server = await service(dir, mode);
    servers.push(server);
    return server;
  }
  const server = await start(mode);
  const file = join(dir, 'video.mp4');
  execFileSync('ffmpeg', ['-nostdin', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=128x96:r=10:d=3', '-c:v', 'libx264', file]);
  const video = await upload(server, file);
  return { server, video, plan, db, dir, start };
}
