import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';

process.env.TOTOLOOK_OMP = join(import.meta.dirname, 'fixtures', 'omp.mjs');
const { isolated, replay, submission } = await import('./fixtures/home-plan.mjs');
const { FULL_ANALYSIS_TIER } = await import('../dist/contracts.js');
const { inspectRewind, prepareRewind } = await import('../dist/server/rewind.js');
const { runOriginalReview } = await import('../dist/server/rewind-original.js');

afterEach(() => {
  delete process.env.TOTOLOOK_REWIND_PROMPTS;
  delete process.env.TOTOLOOK_PLAN_MOCK;
});

test('an original evaluation replays the archived prompt in a fresh RPC session without altering history', async t => {
  const { server, plan, video, db, dir } = await isolated(t, 'normal');
  const { id } = await server.json('/api/jobs', submission(video, plan));
  const { job } = await replay(server, id);
  assert.equal(job.phase, 'complete', job.error);
  await server.stop();
  const dataVersion = () => db.prepare('PRAGMA data_version').get().data_version;
  const before = dataVersion();
  const sessionIds = new Set();
  const lines = [];
  let stop;
  t.mock.method(console, 'log', message => {
    lines.push(message);
    if (message.includes('事实审查开始')) stop?.abort();
  });

  async function evaluate(mode, error, signal = new AbortController().signal) {
    const directory = await mkdtemp(join(dir, 'original review '));
    const input = await prepareRewind(join(dir, 'history.sqlite'), id, directory, signal);
    const { sessionId, model, message, systemPrompt, workspace } = input;
    assert.ok(!sessionIds.has(sessionId));
    sessionIds.add(sessionId);
    const prompts = join(directory, 'prompts.jsonl');
    process.env.TOTOLOOK_PLAN_MOCK = mode;
    process.env.TOTOLOOK_REWIND_PROMPTS = prompts;
    lines.length = 0;
    if (error) await assert.rejects(runOriginalReview(input, signal), error);
    else await runOriginalReview(input, signal);
    const messages = (await readFile(prompts, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(messages[0], { id: 'prompt', sessionId, message });
    const archive = join(directory, 'sessions', sessionId);
    assert.equal(await readFile(join(archive, 'system-prompt.txt'), 'utf8'), systemPrompt);
    const agents = join(workspace, '.omp', 'agents');
    assert.equal(await readFile(join(agents, 'totolook-fact-review.md'), 'utf8'),
      input.definition + '\n本次声音线索：' + JSON.stringify(input.evidence));
    assert.equal(await readFile(join(agents, 'totolook-grammar-review.md'), 'utf8'), input.grammarDefinition);
    const config = JSON.parse(await readFile(join(archive, 'commentary-config.json'), 'utf8'));
    assert.deepEqual(config.task.agentModelOverrides, {
      'totolook-fact-review': input.factModel.modelId + ':' + input.factModel.thinkingLevel,
      'totolook-grammar-review': input.grammarModel.modelId + ':' + input.grammarModel.thinkingLevel,
    });
    assert.equal(config.task.maxRuntimeMs, 0);
    assert.equal(config.compaction, undefined);
    assert.equal(model.modelId, job.report.commentary.modelId);
    assert.equal(dataVersion(), before);
    if (error) assert.ok(!lines.some(line => line.startsWith('{')));
    return { messages, archive, sessionId, result: error ? undefined : JSON.parse(lines.at(-1)) };
  }

  await t.test('only the edited problem is sent to each reviewer again', async () => {
    const { messages, archive, sessionId, result } = await evaluate('direct-grammar');
    assert.equal(messages.length, 1);
    assert.deepEqual(result.problems.map(row => row.description), ['- 上方有一处模拟标记。', '- 标记与背景相近，可能不易分辨。']);
    assert.equal(result.overview, job.report.commentary.overview);
    assert.equal((await readdir(join(archive, sessionId))).filter(file => file.endsWith('.jsonl')).length, 4);
    assert.equal(lines.filter(line => line.includes('事实审查开始')).length, 2);
    assert.equal(lines.filter(line => line.includes('文法审查开始')).length, 2);
  });

  await t.test('an unreviewed final edit gets one in-session repair and no new dispatch', async () => {
    const { messages, result, sessionId } = await evaluate('repair-edited');
    assert.equal(messages.length, 2);
    assert.equal(messages[1].id, 'repair-prompt');
    assert.equal(messages[1].sessionId, sessionId);
    assert.match(messages[1].message, /未经双审/);
    assert.deepEqual(result.problems, job.report.commentary.problems);
    assert.equal(lines.filter(line => line.includes('审查开始')).length, 2);
  });

  await t.test('an empty list still receives an independent fact check', async () => {
    const { result } = await evaluate('direct-empty');
    assert.deepEqual(result.problems, []);
    assert.equal(lines.filter(line => line.includes('事实审查开始')).length, 1);
    assert.equal(lines.filter(line => line.includes('文法审查开始')).length, 0);
  });

  await t.test('unread materials and missing independent frame evidence cannot be published after one repair', async () => {
    for (const mode of ['unread', 'direct-review-gap']) {
      const { messages } = await evaluate(mode, /尚未完成独立审查|未经双审/);
      assert.deepEqual(messages.map(row => row.id), ['prompt', 'repair-prompt']);
    }
  });

  await t.test('cancelling mid-review stops the RPC session before publication or repair', async () => {
    stop = new AbortController();
    const { messages } = await evaluate('direct-grammar', /已取消/, stop.signal);
    assert.equal(messages.length, 1);
  });
});

test('deep rewind verifies both archives and only passes newly reviewed local findings to the overall author', async t => {
  const { server, video, db, dir } = await isolated(t, 'whole-game-normal');
  const { id } = await server.json('/api/jobs', submission(video, { planId: FULL_ANALYSIS_TIER.planId, version: 1 }));
  const { job } = await replay(server, id);
  assert.equal(job.phase, 'complete', job.error);
  await server.stop();
  const database = join(dir, 'history.sqlite');
  const [local, overall] = db.prepare(`SELECT id, message, system_prompt FROM omp_sessions
    WHERE job_id=? AND stage='synthesizing' ORDER BY rowid LIMIT 2`).all(id);
  const version = db.prepare('PRAGMA data_version').get().data_version;
  const lines = [];
  t.mock.method(console, 'log', line => lines.push(line));
  for (const mode of ['whole-game-normal', 'whole-game-local-empty']) {
    const directory = await mkdtemp(join(dir, 'deep-rewind-'));
    const input = await prepareRewind(database, id, directory, t.signal);
    assert.notEqual(input.local.sessionId, input.sessionId);
    assert.equal(input.local.systemPrompt, local.system_prompt);
    assert.equal(input.systemPrompt, overall.system_prompt);
    assert.equal(input.message, local.message);
    const prompts = join(directory, 'prompts.jsonl');
    process.env.TOTOLOOK_PLAN_MOCK = mode;
    process.env.TOTOLOOK_REWIND_PROMPTS = prompts;
    await runOriginalReview(input, t.signal);
    const calls = (await readFile(prompts, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(calls.map(call => call.sessionId), [input.local.sessionId, input.sessionId]);
    assert.equal(calls[0].message, local.message);
    const { problems, overview } = JSON.parse(lines.at(-1));
    assert.equal(overview, job.report.commentary.overview);
    if (mode === 'whole-game-normal') {
      assert.equal(calls[1].message, overall.message);
      assert.deepEqual(problems, job.report.commentary.problems);
    } else {
      assert.notEqual(calls[1].message, overall.message);
      assert.deepEqual(JSON.parse(calls[1].message.split('\n').at(-1)), []);
      assert.equal(problems.length, 11);
      assert.ok(problems.every(item => item.scope === 'overall'));
    }
  }
  assert.equal(db.prepare('PRAGMA data_version').get().data_version, version);
  for (const author of [local, overall]) {
    const change = db.prepare('UPDATE omp_sessions SET message=? WHERE id=?');
    change.run('tampered', author.id);
    await assert.rejects(inspectRewind(database, id, t.signal), /归档/);
    change.run(author.message, author.id);
  }
});
