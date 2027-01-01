import assert from 'node:assert/strict';
import { appendFile, copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { researchStats, summarizeUsage, usageLogs } from '../dist/server/research-stats.js';

async function session(t) {
  const dir = await mkdtemp(join(tmpdir(), 'totolook-research-stats-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, file: join(dir, 'session.jsonl') };
}

function rows(...entries) {
  return entries.map(entry => JSON.stringify(entry)).join('\n') + '\n';
}

function result(frames, images = frames.length) {
  return {
    type: 'message',
    message: {
      role: 'toolResult', toolName: 'read', content: Array(images).fill({ type: 'image' }),
      details: { totolookFrames: { version: 1, frames } },
    },
  };
}

function frame(n) {
  return { status: 'complete', frame: n, timeUs: n * 33333 };
}

test('research stats count actual images, assistant usage and auxiliary usage without double counting compactions', async t => {
  const { dir, file } = await session(t);
  const reply = { type: 'message', id: 'a', message: { role: 'assistant', usage: { totalTokens: 200, reasoningTokens: 80, cost: { total: 0.001 } } } };
  const usage = { type: 'model_usage', purpose: 'compaction:soft', usage: { totalTokens: 50, cost: { total: 0.002 } } };
  await writeFile(file, rows(
    { type: 'session', id: 'one' }, reply, reply, usage, usage, { type: 'compaction' },
    { type: 'message', message: { role: 'assistant', usage: { totalTokens: 30, cost: { total: 0 } } } },
    { type: 'message', message: { role: 'toolResult', toolName: 'read', content: [{ type: 'image' }] } },
    result([frame(0), frame(1), { status: 'failed' }], 2), result([frame(0), frame(1), frame(1), frame(2)]),
    result([frame(3)], 0), result([{ status: 'complete', frame: -1, timeUs: 1 }]),
  ));
  await copyFile(file, join(dir, 'duplicate.jsonl'));
  await writeFile(join(dir, 'outside.txt'), rows(usage));
  await symlink(join(dir, 'outside.txt'), join(dir, 'link.jsonl'));
  assert.deepEqual(await researchStats(dir), {
    availability: 'partial', tokens: 330, costUSD: 0.005, unpriced: 1, missingUsage: 0, compactions: 1,
    frames: 6, distinctFrames: 3, repeats: 3,
    hotspots: [{ frame: 1, timeMs: 33.333, count: 3 }, { frame: 0, timeMs: 0, count: 2 }],
  });
});

test('only logged steering messages count as recorded reminders and zero usage is flagged', async t => {
  const { dir, file } = await session(t);
  const timestamp = '2026-12-13T12:37:47.929Z';
  await writeFile(file, rows(
    { type: 'message', timestamp, message: { role: 'assistant', usage: { totalTokens: 0 } } },
    { type: 'message', timestamp, message: { role: 'user', steering: true, timestamp: 42, content: [{ type: 'text', text: '提醒' }] } },
    { type: 'message', timestamp, message: { role: 'user', content: [{ type: 'text', text: '未送达' }] } },
  ));
  const stats = await researchStats(dir, [{ message: '提醒' }, { message: '未送达' }]);
  assert.deepEqual(stats.reminderLog, [Date.parse(timestamp), null]);
  assert.equal(stats.missingUsage, 1);
});

test('live stats tolerate partial records, concurrent refresh, long lines, truncation and missing logs', async t => {
  const { dir, file } = await session(t);
  const unavailable = await researchStats(join(dir, 'missing'));
  assert.equal(unavailable.availability, 'missing');
  assert.equal(unavailable.costUSD, null);
  const chunk = Buffer.from(rows({ ...result([frame(7)]), label: '采样'.repeat(50000) }));
  await writeFile(file, Buffer.concat([Buffer.from('bad\n' + rows(result([frame(7)]))), chunk.subarray(0, -5)]));
  assert.equal((await researchStats(dir)).frames, 1);
  await appendFile(file, chunk.subarray(-5));
  const refresh = await Promise.all(Array.from({ length: 5 }, () => researchStats(dir)));
  assert.ok(refresh.every(stats => stats.frames === 2 && stats.repeats === 1));
  await writeFile(file, JSON.stringify(result(Array.from({ length: 12 }, (_, i) => frame(i % 6)))));
  const reset = await researchStats(dir);
  assert.equal(reset.frames, 12);
  assert.deepEqual(reset.hotspots.map(item => item.frame), [0, 1, 2, 3, 4]);
  await appendFile(file, '\n' + rows(result([frame(0)])));
  assert.equal((await researchStats(dir)).frames, 13);
  await rm(file);
  assert.deepEqual(await researchStats(dir), unavailable);
});

function assistant(id, totalTokens, total) {
  return { id, type: 'message', message: { role: 'assistant', usage: { totalTokens, cost: { total } } } };
}

function task(call, child, totalTokens, total) {
  return {
    type: 'message', timestamp: '2026-12-13T16:40:00Z',
    message: { role: 'toolResult', toolName: 'task', toolCallId: call,
      details: { results: [{ id: child, durationMs: 1000, usage: { totalTokens, cost: { total } } }] } },
  };
}

test('empty or unreadable logs, partial records and priced zero-frame sessions remain distinguishable', async t => {
  const { dir, file } = await session(t);
  assert.equal(summarizeUsage([]).availability, 'missing');
  await writeFile(file, 'damaged\n');
  assert.equal((await researchStats(dir)).availability, 'missing');
  await writeFile(file, rows({ type: 'session', id: 's' }, assistant('response', 98, 0.05)));
  const good = await researchStats(dir);
  assert.equal(good.availability, 'complete');
  assert.equal(good.frames, 0);
  await appendFile(file, '{"type":"mes');
  assert.equal((await researchStats(dir)).availability, 'partial');
  await appendFile(file, 'sage","message":{"role":"user"}}\n');
  assert.deepEqual(await researchStats(dir), good);
  await appendFile(file, rows(assistant('no-price', 2), assistant('invalid', 10, -1), assistant('string', 10, '1.0'),
    assistant('zero', 4, 0), assistant('no-tokens')));
  const partial = await researchStats(dir);
  assert.equal(partial.availability, 'partial');
  assert.equal(partial.costUSD, 0.05);
  assert.equal(partial.tokens, 124);
  assert.equal(partial.unpriced, 4);
  assert.equal(partial.missingUsage, 1);
});

test('review usage matches native children by call and name and never adds a parent rollup twice', async t => {
  const { dir, file } = await session(t);
  const children = join(dir, 'session');
  await mkdir(children);
  await writeFile(file, rows({ type: 'session', id: 'parent' }, assistant('a', 500, 0.06),
    { type: 'model_usage', usage: { totalTokens: 20, cost: { total: 0.01 } } },
    result([frame(1)]), task('one', 'Zebra', 50, 0.2), task('two', 'Apple', 10, 0.1)));
  await writeFile(join(children, 'Zebra.jsonl'), rows({ type: 'session', id: 'review-1' }, assistant('a', 50, 0.2),
    result([frame(1), frame(2)]), { type: 'compaction' }));
  await writeFile(join(children, 'Apple.jsonl'), rows({ type: 'session', id: 'review-2' }, assistant('a', 10, 0.1),
    result([frame(2), frame(2), frame(3)])));
  await copyFile(join(children, 'Apple.jsonl'), join(children, 'duplicate.jsonl'));
  const logs = await usageLogs(dir, { rounds: [{ call: 'one' }, { call: 'two', child: 'Apple' }] });
  assert.deepEqual(logs.map(row => [row.round, row.id, row.stats.tokens]), [
    [undefined, 'parent', 520], [1, 'review-1', 50], [2, 'review-2', 10],
  ]);
  assert.equal(logs[1].finishedAt - logs[1].startedAt, 1000);
  assert.equal((await researchStats(dir)).tokens, 520);
  const totals = summarizeUsage([...logs, ...JSON.parse(JSON.stringify(logs))]);
  assert.equal(totals.availability, 'complete');
  assert.equal(totals.tokens, 580);
  assert.ok(Math.abs(totals.costUSD - 0.37) < 1e-9);
  assert.equal(totals.compactions, 1);
  assert.equal(totals.frames, 6);
  assert.equal(totals.distinctFrames, 3);
  assert.equal(totals.repeats, 3);
  assert.deepEqual(totals.hotspots.map(row => [row.frame, row.count]), [[2, 3], [1, 2]]);
});

test('missing child sessions can use parent usage but missing rounds are not zero-cost results', async t => {
  const { dir, file } = await session(t);
  await writeFile(file, rows({ type: 'session', id: 'parent' }, assistant('a', 20, 0.01), task('one', 'Zebra', 100, 0.02)));
  const options = { rounds: [{ call: 'one' }, { call: 'two', child: 'Missing' }] };
  const logs = await usageLogs(dir, options);
  assert.deepEqual(logs.map(row => [row.round, row.stats.availability, row.stats.costUSD]),
    [[undefined, 'complete', 0.01], [1, 'partial', 0.02], [2, 'missing', null]]);
  const total = summarizeUsage(logs);
  assert.equal(total.availability, 'partial');
  assert.equal(total.tokens, 120);
  assert.equal(total.costUSD, 0.03);
  const missing = await usageLogs(join(dir, 'missing'), options);
  assert.equal(missing.length, 3);
  assert.equal(summarizeUsage(missing).availability, 'missing');
});

test('closed sessions exclude manual continuation activity and preserve logged reminders', async t => {
  const { dir, file } = await session(t);
  const timestamp = '2026-12-13T16:40:00Z';
  const reminders = [{ message: '收敛' }];
  const before = { ...assistant('a', 100, 0.1), timestamp };
  const after = { ...assistant('b', 200, 0.2), timestamp: '2026-12-13T16:41:00Z' };
  await writeFile(file, rows({ type: 'session', id: 's' }, before, result([frame(1)]),
    { type: 'message', timestamp, message: { role: 'user', steering: true, content: [{ type: 'text', text: '收敛' }] } },
    after, { ...result([frame(1)]), timestamp: after.timestamp }));
  const finishedAt = Date.parse(timestamp);
  const logs = await usageLogs(dir, { reminders, finishedAt });
  const snapshot = summarizeUsage(logs);
  assert.deepEqual(snapshot.reminderLog, [finishedAt]);
  assert.equal(snapshot.frames, 1);
  assert.equal(snapshot.tokens, 100);
  assert.equal((await researchStats(dir)).tokens, 300);
  assert.deepEqual(await researchStats(dir, reminders, finishedAt), snapshot);
});
