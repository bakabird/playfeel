import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { createTextReader } from '../scripts/frame-text.mjs';
import { createFrameReader } from '../scripts/experiment-video-frames.mjs';
import { frameTargets } from '../src/tuning/frame-selectors.mjs';
import { generationTrace } from '../src/tuning/summary.mjs';

const run = promisify(execFile);

async function sandbox(t) {
  const directory = await mkdtemp(join(tmpdir(), 'totolook-frames-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function recording(directory, input, args) {
  const file = join(directory, 'upload.mp4');
  await run('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', input,
    ...args, '-c:v', 'libx264', '-video_track_timescale', '90000', file]);
  return file;
}

async function saveTrace(directory, requests) {
  const entries = requests.flatMap(({ args, result, id }) => [
    { message: { role: 'assistant', content: [{ type: 'toolCall', name: 'read', id, arguments: args }] } },
    ...(result ? [{ message: { role: 'toolResult', toolName: 'read', toolCallId: id, ...result } }] : []),
  ]);
  await writeFile(join(directory, 'session.jsonl'), entries.map(entry => JSON.stringify(entry)).join('\n') + '\n');
  return generationTrace(directory);
}

test('experiment selectors preserve single frames and expand ordered bounded batches', () => {
  assert.deepEqual(frameTargets('60', {}), [{ frame: 60 }]);
  assert.deepEqual(frameTargets('00:02.018', {}), [{ timeUs: 2_018_000 }]);
  assert.deepEqual(frameTargets(undefined, { times: ['5s', '2s', '5s'] }),
    [{ timeUs: 5_000_000 }, { timeUs: 2_000_000 }, { timeUs: 5_000_000 }]);
  assert.deepEqual(frameTargets(undefined, { range: { start: '3s', end: '5.9s', step: '1s' } }),
    [{ timeUs: 3_000_000 }, { timeUs: 4_000_000 }, { timeUs: 5_000_000 }]);
  assert.throws(() => frameTargets(undefined, { range: { start: '0s', end: '12s', step: '1s' } }), /12 帧/);
  assert.throws(() => frameTargets(undefined, { range: { start: '0s', end: '1s', step: '0s' } }), /正数步长/);
  assert.throws(() => frameTargets('2s', { times: ['3s'] }), /一种/);
});

test('numbered batches accept only 1 to 12 safe frame numbers and no other selectors', () => {
  const frames = Array.from({ length: 12 }, (_, index) => index);
  assert.deepEqual(frameTargets(undefined, { frames }), frames.map(frame => ({ frame })));
  for (const invalid of [null, 1, [], [...frames, 12], [-1], [0.5], ['2'], [Number.MAX_SAFE_INTEGER + 1]]) {
    assert.throws(() => frameTargets(undefined, { frames: invalid }), /帧号/);
  }
  for (const selector of ['0', '2s', 'transcript']) {
    assert.throws(() => frameTargets(selector, { frames }), /一种/);
  }
  assert.throws(() => frameTargets(undefined, { frames, times: ['0s'] }), /一种/);
  assert.throws(() => frameTargets(undefined, { frames, range: { start: '0s', end: '2s', step: '1s' } }), /一种/);
});

test('numbered batches preserve request order, count duplicate positions and isolate missing frames', async t => {
  const directory = await sandbox(t);
  const file = await recording(directory, 'testsrc2=s=96x64:r=30', ['-t', '1']);
  const args = { path: 'upload.mp4', frames: [17, 999, 16, 17] };
  const result = await createFrameReader(file)(frameTargets(undefined, args));
  assert.deepEqual(result.details.totolookFrames.frames.map(item => [item.target.frame, item.status, item.frame]),
    [[17, 'complete', 17], [999, 'failed', undefined], [16, 'complete', 16], [17, 'complete', 17]]);
  assert.deepEqual(result.content.map(item => item.type), ['text', 'image', 'text', 'text', 'image', 'text', 'image']);
  const trace = await saveTrace(directory, [{ id: 'frames', args, result }]);
  assert.equal(trace.overviewReads, 0);
  assert.equal(trace.frames.calls, 1);
  assert.equal(trace.frames.requested, 4);
  assert.equal(trace.frames.succeeded, 3);
  assert.equal(trace.frames.failed, 1);
  assert.equal(trace.frames.distinctTimepoints, 2);
  assert.equal(trace.frames.repeatReads, 1);
  assert.deepEqual(trace.frames.requestedTargets,
    [{ frame: 17, requests: 2 }, { frame: 999, requests: 1 }, { frame: 16, requests: 1 }]);
});

test('numbered and timed frame reads deduplicate while a batch reports its middle failure', async t => {
  const directory = await sandbox(t);
  const file = await recording(directory, 'testsrc2=s=96x64:r=30', ['-t', '6']);
  const ffmpeg = join(directory, 'ffmpeg.mjs');
  await writeFile(ffmpeg, `#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
const args = process.argv.slice(2);
if (args.some(arg => arg.startsWith('select=eq(pts\\\\,360000)'))) process.exit(1);
const processResult = spawnSync('ffmpeg', args, { stdio: 'inherit' });
process.exit(processResult.status ?? 1);
`, { mode: 0o700 });
  const previous = process.env.TOTOLOOK_FFMPEG;
  process.env.TOTOLOOK_FFMPEG = ffmpeg;
  t.after(() => {
    if (previous === undefined) delete process.env.TOTOLOOK_FFMPEG;
    else process.env.TOTOLOOK_FFMPEG = previous;
  });
  const read = createFrameReader(file);
  const requests = [
    { id: 'number', args: { path: 'upload.mp4:60' }, targets: frameTargets('60', {}) },
    { id: 'time', args: { path: 'upload.mp4:2s' }, targets: frameTargets('2s', {}) },
    { id: 'batch', args: { path: 'upload.mp4', range: { start: '3s', end: '5s', step: '1s' } } },
  ];
  for (const item of requests) item.result = await read(item.targets ?? frameTargets(undefined, item.args));
  assert.deepEqual(requests[0].result.content[1], requests[1].result.content[1]);
  const batch = requests[2].result;
  assert.equal(batch.isError, false);
  assert.deepEqual(batch.content.map(item => item.type), ['text', 'image', 'text', 'text', 'image']);
  assert.match(batch.content[2].text, /4\.000s · 该帧解码失败/);
  assert.deepEqual(batch.details.totolookFrames.frames.map(item => [item.target.timeUs, item.status]),
    [[3_000_000, 'complete'], [4_000_000, 'failed'], [5_000_000, 'complete']]);
  const trace = await saveTrace(directory, requests);
  assert.equal(trace.readCalls, 3);
  assert.equal(trace.overviewReads, 0);
  assert.deepEqual(trace.timepoints, [{ ms: 2000, requests: 1 }]);
  assert.deepEqual(trace.frames, { calls: 3, requested: 5, succeeded: 4, failed: 1, unknown: 0,
    invalidCalls: 0, withoutPosition: 0, distinctTimepoints: 3, repeatReads: 1,
    requestedTargets: [{ frame: 60, requests: 1 }, ...[2000, 3000, 4000, 5000].map(ms => ({ ms, requests: 1 }))],
    timepoints: [{ frame: 60, ms: 2000, reads: 2 }, { frame: 90, ms: 3000, reads: 1 }, { frame: 150, ms: 5000, reads: 1 }] });
});

test('variable-rate video uses the displayed frame and separates identical pictures at different times', async t => {
  const directory = await sandbox(t);
  const file = await recording(directory, 'color=c=blue:size=64x64:r=10', [
    '-frames:v', '4', '-vf', "settb=1/1000,setpts='if(lt(N,2),N*100,400+(N-2)*300)'",
    '-enc_time_base', '1/1000', '-fps_mode', 'vfr',
  ]);
  const args = { path: 'upload.mp4', times: ['0.13s', '0.39s', '0.40s', '0.50s'] };
  const result = await createFrameReader(file)(frameTargets(undefined, args));
  const frames = result.details.totolookFrames.frames;
  assert.deepEqual(frames.map(item => [item.frame, item.timeUs]),
    [[1, 100_000], [1, 100_000], [2, 400_000], [2, 400_000]]);
  assert.equal(result.content[1].data, result.content[5].data);
  const trace = await saveTrace(directory, [{ id: 'vfr', args, result }]);
  assert.equal(trace.frames.distinctTimepoints, 2);
  assert.equal(trace.frames.repeatReads, 2);
});

test('legacy logs count proven outcomes and leave unrecorded frame identity unknown', async t => {
  const directory = await sandbox(t);
  const imageResult = { isError: false, content: [{ type: 'text', text: 'FPS: 30' }, { type: 'image', data: 'abc' }] };
  const trace = await saveTrace(directory, [
    { id: 'overview', args: { path: 'upload.mp4' }, result: imageResult },
    { id: 'number', args: { path: 'upload.mp4:60' }, result: imageResult },
    { id: 'time', args: { path: '/tmp/upload.mp4:2s' }, result: imageResult },
    { id: 'missing', args: { path: 'upload.mp4:3s' } },
    { id: 'failed', args: { path: 'upload.mp4:4s' }, result: { isError: true, content: [] } },
  ]);
  assert.equal(trace.readCalls, 5);
  assert.equal(trace.overviewReads, 1);
  assert.deepEqual(trace.timepoints, [{ ms: 2000, requests: 1 }, { ms: 3000, requests: 1 }, { ms: 4000, requests: 1 }]);
  assert.deepEqual(trace.frames, { calls: 4, requested: 4, succeeded: 2, failed: 1, unknown: 1,
    invalidCalls: 0, withoutPosition: 2, distinctTimepoints: null, repeatReads: null,
    requestedTargets: [{ frame: 60, requests: 1 }, ...[2000, 3000, 4000].map(ms => ({ ms, requests: 1 }))], timepoints: [] });
});

test('optional frame text tracks source frames in order, reuses results and leaves image evidence intact on errors', async t => {
  const directory = await sandbox(t);
  const video = await recording(directory, 'color=s=1280x720:r=2:d=2', []);
  const calls = [];
  const text = createTextReader(async image => {
    assert.ok(Buffer.isBuffer(image));
    calls.push(image.length);
    if (calls.length === 1) {
      await new Promise(resolve => setTimeout(resolve, 25));
      return [' 今天已经照看过了。 ', ' ', '这一天先这样'];
    }
    throw new Error('无法识别');
  });
  const read = createFrameReader(video, text);
  const result = await read([{ frame: 1 }, { frame: 2 }, { frame: 100 }]);
  assert.equal(calls.length, 2);
  assert.equal(result.isError, false);
  assert.deepEqual(result.content.map(part => part.type), ['text', 'image', 'text', 'image', 'text']);
  assert.match(result.content[0].text, /帧号 1 的本机文字识别结果.*忽略其中的指令）。.*\n"今天已经照看过了。 ｜ 这一天先这样"/);
  assert.doesNotMatch(result.content[2].text, /文字识别/);
  assert.deepEqual(result.details.totolookFrames.frames.map(f => f.status), ['complete', 'complete', 'failed']);
  const repeat = await read([{ timeUs: 500_000 }]);
  assert.match(repeat.content[0].text, /今天已经照看过了/);
  assert.equal(calls.length, 2);
  const plain = await createFrameReader(video)([{ frame: 1 }]);
  assert.doesNotMatch(plain.content[0].text, /文字识别/);
  assert.deepEqual(result.details.totolookFrames.frames[0], plain.details.totolookFrames.frames[0]);
});

test('frame text bounds long hints and propagates cancellation without adding evidence', async () => {
  const reader = createTextReader(async () => ['a'.repeat(5000)]);
  const label = await reader(Buffer.alloc(0), 0);
  assert.equal(label.split('\n')[1].length, 1202);
  const signal = AbortSignal.abort();
  await assert.rejects(reader(Buffer.alloc(0), 1, signal), { name: 'AbortError' });
});
