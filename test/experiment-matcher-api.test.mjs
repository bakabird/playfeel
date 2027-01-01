import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { MODEL_SETTINGS_PATH } from '../dist/contracts.js';
import { emptyRatings } from '../dist/experiment-ratings.js';
import { EXPERIMENTS_PATH } from '../dist/experiments.js';
import { service, until, upload } from './fixtures/home-plan.mjs';

const post = data => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) });

test('blind review keeps automatic suggestions separate from submitted corrections across restart and sealing', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'playfeel-suggestions-'));
  let server;
  t.after(async () => {
    await server?.stop();
    await rm(dir, { recursive: true, force: true });
  });
  server = await service(dir, 'experiment', true);
  const video = join(dir, 'game.mp4');
  execFileSync('ffmpeg', ['-nostdin', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=128x96:r=10:d=3', '-c:v', 'libx264', video]);
  const videoId = await upload(server, video);
  const { revision } = await server.json(MODEL_SETTINGS_PATH);
  const { models: [candidate] } = await server.json(MODEL_SETTINGS_PATH, { ...post({ revision,
    models: [{ alias: '候选', modelId: 'mock/author', thinkingLevel: 'medium' }] }), method: 'PUT' });
  const { sets: [set] } = await server.json(EXPERIMENTS_PATH + '/sets', post({ name: '同题配对', videoIds: [videoId] }));
  const { runs: [run] } = await server.json(EXPERIMENTS_PATH + '/runs', post({
    setId: set.id, mode: 'quick', kind: 'model', target: 'local.author', arms: [], repeats: 1, pairing: 'baseline',
    models: [{ id: '', modelId: 'mock/default', thinkingLevel: 'low' }, candidate],
  }));
  const path = EXPERIMENTS_PATH + '/runs/' + run.id;
  const detail = await until(() => server.json(path), value => !['queued', 'running'].includes(value.status), 1500);
  assert.equal(detail.status, 'ready', JSON.stringify(detail));
  const pairId = detail.tickets[0].id;
  const url = path + '/pairs/' + pairId;
  const pair = await until(() => server.json(url), value => value.suggestion?.status !== 'pending');
  const suggestion = { status: 'complete', matches: [{ left: 0, right: 0 }] };
  assert.deepEqual(pair.suggestion, suggestion);
  assert.deepEqual(await server.json(path + '/suggest/' + pairId, post({})), suggestion);
  assert.doesNotMatch(JSON.stringify(pair), /magpie|mock\/|leftId|rightId|cheap-first/);
  const alignment = { matches: [], different: suggestion.matches };
  const ratings = { left: emptyRatings(pair.left), right: emptyRatings(pair.right) };
  const draft = { alignment, ratings, tags: [], note: '两条点评涉及的操作不同。' };
  const saved = await server.json(path + '/draft/' + pairId, post({ revision: pair.revision, draft }));
  assert.equal((await server.json(path)).voted, 0);
  await server.stop();
  server = await service(dir, 'experiment', true);
  const reopened = await server.json(url);
  assert.deepEqual(reopened.draft, draft);
  assert.deepEqual(reopened.suggestion, suggestion);
  const vote = { ...draft, pairId, dimensions: {}, choice: 'tie' };
  await server.json(path + '/vote', post({ revision: saved.revision, ...vote }));
  assert.equal((await server.json(path)).voted, 1);
  await server.json(path + '/seal', post({}));
  const sealed = await server.json(url);
  assert.deepEqual(sealed.vote, vote);
  assert.equal(sealed.draft, undefined);
  assert.deepEqual(sealed.suggestion, suggestion);
  assert.equal((await server.request(path + '/suggest/' + pairId, post({}))).status, 409);
});
