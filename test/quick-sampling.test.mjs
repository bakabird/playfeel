import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { videoFrameTimes } from '../scripts/experiment-video-frames.mjs';
import { config } from '../dist/server/config.js';
import { quickFrames } from '../dist/server/quick-sampling.js';

const signal = new AbortController().signal;

async function clip(t, ...filters) {
  const directory = await mkdtemp(join(tmpdir(), 'totolook-sampling-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'upload.mp4');
  await promisify(execFile)(config.ffmpeg, [
    '-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=128x72:r=10:d=12',
    ...filters, '-c:v', 'libx264', '-fps_mode', 'vfr', path,
  ]);
  const timeline = await videoFrameTimes(path, signal);
  return { path, timeline };
}

function coverage(frames, timeline) {
  assert.equal(frames.length, 24);
  assert.deepEqual(frames, [...new Set(frames)].sort((a, b) => a - b));
  assert.equal(frames[0], 0);
  assert.equal(frames.at(-1), timeline.length - 1);
  for (const [i, frame] of frames.entries()) {
    assert.ok(Number.isSafeInteger(timeline[frame]));
    if (i) assert.ok(timeline[frame] - timeline[frames[i - 1]] <= timeline.at(-1) / 8);
  }
}

test('quick review includes the before, transition and after frames at four separate cuts', async t => {
  const { path, timeline } = await clip(t, '-vf', "drawbox=color=white:t=fill:enable='between(n,12,41)+between(n,70,99)'");
  const frames = await quickFrames(path, timeline, signal);
  coverage(frames, timeline);
  for (const cut of [12, 42, 70, 100]) {
    assert.ok([cut - 1, cut, cut + 1].every(frame => frames.includes(frame)));
  }
  const mismatched = timeline.slice(0, -1);
  assert.deepEqual(await quickFrames(path, mismatched, signal), await quickFrames(path + '.missing', mismatched, signal));
});

test('static variable rate video and failed analysis both sample by presentation time', async t => {
  const { path, timeline } = await clip(t, '-vf', "setpts='if(lt(N,100),N,100+(N-100)*10)'");
  assert.equal(timeline.length, 120);
  assert.equal(timeline[101] - timeline[100], 1_000_000);
  const frames = await quickFrames(path, timeline, signal);
  coverage(frames, timeline);
  assert.ok(frames.filter(frame => frame >= 100).length >= 15);
  assert.deepEqual(await quickFrames(path + '.missing', timeline, signal), frames);
});

test('short or incomplete timelines only use real frame numbers', async () => {
  assert.deepEqual(await quickFrames('', [], signal), []);
  assert.deepEqual(await quickFrames('', [undefined, 0, undefined, 100, 200], signal), [1, 3, 4]);
  const timeline = Array.from({ length: 90 }, (_, i) => i % 3 ? 0 : undefined);
  const frames = await quickFrames('', timeline, signal);
  assert.equal(frames.length, 24);
  assert.ok(frames.every((frame, i) => frame % 3 && (!i || frames[i - 1] < frame)));
  assert.equal(frames[0], 1);
  assert.equal(frames.at(-1), 89);
});

test('long recordings cover every time window with local pairs, including both duration boundaries', async () => {
  for (const [seconds, groups] of [[1800, 6], [3600, 6], [3601, 7], [7200, 12]]) {
    const timeline = Array.from({ length: seconds * 30 }, (_, i) => Math.round(i * 1_000_000 / 30));
    const frames = await quickFrames('', timeline, signal, seconds * 1000);
    assert.equal(frames.length, groups * 6);
    assert.equal(frames[0], 0);
    assert.equal(frames.at(-1), timeline.length - 1);
    assert.deepEqual(frames, [...new Set(frames)].sort((a, b) => a - b));
    for (let i = 0; i < groups; i++) {
      const group = frames.slice(i * 6, i * 6 + 6);
      assert.ok(group.every(frame => Math.floor(frame / timeline.length * groups) === i));
      assert.equal(group[3] - group[2], 30);
    }
  }
});

test('long samples follow presentation time across variable frame rates and missing timestamps', async () => {
  const timeline = Array.from({ length: 5500 }, (_, i) =>
    i % 10 === 0 ? undefined : i < 5000 ? i * 180_000 : 900_000_000 + (i - 5000) * 1_800_000);
  const frames = await quickFrames('', timeline, signal, 1_800_000);
  assert.equal(frames[0], 1);
  assert.equal(frames.at(-1), 5499);
  assert.ok(frames.every(frame => timeline[frame] !== undefined));
  assert.ok(frames.filter(frame => frame >= 5000).length >= 15);
  assert.deepEqual(frames, [...new Set(frames)].sort((a, b) => a - b));
});

test('cancellation before or during FFmpeg analysis never returns a fallback sample', async t => {
  const controller = new AbortController();
  const { path, timeline } = await clip(t);
  const pending = quickFrames(path, timeline, controller.signal);
  const reason = new Error('cancelled');
  controller.abort(reason);
  await assert.rejects(pending, error => error === reason);
  await assert.rejects(quickFrames(path, [0], controller.signal), error => error === reason);
});
