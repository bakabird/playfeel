import assert from 'node:assert/strict';
import subprocess, { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { createFrameReader, videoFrameTimes } from '../scripts/experiment-video-frames.mjs';

const run = promisify(execFile);

async function recording(t, duration, extra = []) {
  const dir = await mkdtemp(join(tmpdir(), 'totolook-long-frames-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const file = join(dir, 'upload.mp4');
  await run('ffmpeg', [
    '-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=32x32:r=1/2:d=' + duration,
    '-c:v', 'libx264', '-threads:v', '2', '-x264-params', 'b-adapt=0', '-video_track_timescale', '1000', ...extra, file,
  ]);
  return file;
}

function watchProbes(t) {
  const calls = [];
  const { spawn } = subprocess;
  const response = {};
  t.mock.method(subprocess, 'spawn', (command, args, options) => {
    const kind = args.find(arg => arg === '-show_packets' || arg === '-show_frames');
    if (kind) {
      calls.push(kind);
      if (response[kind]) return spawn(process.execPath, ['-e', 'process.stdout.write(' + JSON.stringify(response[kind]) + ')'], options);
    }
    return spawn(command, args, options);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return { calls, response };
}

test('two-hour H.264 packet order matches decoded B frames with a nonzero origin and permits seeking the last frame', async t => {
  const file = await recording(t, 7200, ['-output_ts_offset', '7']);
  const { stdout } = await run('ffprobe', [
    '-v', 'error', '-select_streams', 'V:0', '-show_frames', '-show_entries', 'frame=best_effort_timestamp', '-of', 'json', file,
  ]);
  const exact = JSON.parse(stdout).frames.map(frame => (frame.best_effort_timestamp - 7000) * 1000);
  assert.equal(exact.length, 3600);
  assert.equal(exact.at(-1), 7_198_000_000);
  const { calls } = watchProbes(t);
  assert.deepEqual(await videoFrameTimes(file), exact);
  const read = createFrameReader(file);
  const result = await read([{ frame: 3599 }, { timeUs: 7_199_999_999 }, { timeUs: 7_200_000_000 }]);
  assert.deepEqual(result.details.totolookFrames.frames.map(item => item.frame), [3599, 3599, undefined]);
  assert.equal(result.content[1].data, result.content[3].data);
  assert.equal((await read([{ timeUs: 0 }])).details.totolookFrames.frames[0].frame, 0);
  assert.deepEqual(calls, ['-show_packets', '-show_packets']);
});

test('discard flags, missing packets, duplicate PTS and invalid durations trigger exact decoding', async t => {
  const file = await recording(t, 1800);
  const { stdout } = await run('ffprobe', [
    '-v', 'error', '-select_streams', 'V:0', '-show_packets', '-show_entries', 'packet=pts,dts,duration,size,flags:packet_side_data=',
    '-of', 'compact', file,
  ]);
  const packets = stdout.trim().split('\n');
  const expected = Array.from({ length: 900 }, (_, index) => index * 2_000_000);
  const { calls, response } = watchProbes(t);
  for (const change of [
    rows => { rows[1] = rows[1].replace(/flags=.+/, 'flags=_D_'); },
    rows => { rows.pop(); },
    rows => { rows[1] = rows[1].replace(/pts=\d+/, 'pts=0'); },
    rows => { rows[2] = rows[2].replace(/duration=\d+/, 'duration=1'); },
  ]) {
    const rows = [...packets];
    change(rows);
    response['-show_packets'] = rows.join('\n');
    assert.deepEqual(await videoFrameTimes(file), expected);
    assert.deepEqual(calls.splice(0), ['-show_packets', '-show_frames']);
  }
});

test('short timelines use decoded frames and preserve the numbering of unlocatable frames', async t => {
  const file = await recording(t, 6);
  const { calls, response } = watchProbes(t);
  response['-show_frames'] = [
    'frame|best_effort_timestamp=0|duration=2000',
    'frame|best_effort_timestamp=N/A|duration=2000',
    'frame|best_effort_timestamp=4000|pkt_duration=2000',
  ].join('\n');
  assert.deepEqual(await videoFrameTimes(file), [0, undefined, 4_000_000]);
  const result = await createFrameReader(file)([{ frame: 1 }, { timeUs: 5_999_999 }, { timeUs: 6_000_000 }]);
  assert.deepEqual(result.details.totolookFrames.frames.map(item => item.frame), [undefined, 2, undefined]);
  assert.deepEqual(calls, ['-show_frames', '-show_frames']);
});
