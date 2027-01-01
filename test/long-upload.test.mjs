import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { isLongRecording, LIBRARY_VIDEO_ENCODING, MAX_LONG_UPLOAD_BYTES, MAX_UPLOAD_BYTES,
  VIDEO_LIBRARY_PATH, VIDEO_TRANSFER_DIGEST_HEADER } from '../dist/contracts.js';
import { extractAudio, prepareVideo, probe } from '../dist/server/media.js';
import { service } from './fixtures/home-plan.mjs';

const run = promisify(execFile);
const signal = new AbortController().signal;
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const headers = digest => ({ 'content-type': 'application/octet-stream', [VIDEO_TRANSFER_DIGEST_HEADER]: digest });

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'totolook-long-'));
  let server;
  t.after(async () => {
    await server?.stop();
    await rm(dir, { recursive: true, force: true });
  });
  server = await service(dir, 'normal');
  return { dir, server };
}

async function recording(dir, seconds, { rate = 1, size = '32x32', ext = 'mp4', audio, timescale } = {}) {
  const path = join(dir, 'input.' + ext);
  await run('ffmpeg', [
    '-nostdin', '-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=s=' + size + ':r=' + rate + ':d=' + seconds,
    ...(audio ? ['-f', 'lavfi', '-i', 'anullsrc=r=8000:cl=mono:d=' + audio, '-c:a', ext === 'mov' ? 'pcm_s16le' : 'aac'] : []),
    ...(ext === 'webm' ? ['-c:v', 'libvpx'] : ['-c:v', 'libx264', '-preset', 'ultrafast']), '-threads:v', '2',
    ...(timescale ? ['-video_track_timescale', String(timescale)] : []), path,
  ]);
  const bytes = await readFile(path);
  const id = sha(bytes);
  const item = VIDEO_LIBRARY_PATH + '/' + id;
  const short = item + '/upload?encoding=' + LIBRARY_VIDEO_ENCODING;
  return { bytes, path, id, item, short, long: short + '&mode=long' };
}

function put(server, source, endpoint = source.long, { offset = 0, size = source.bytes.length, digest = source.id } = {}) {
  return server.request(endpoint + '&offset=' + offset + '&size=' + size, {
    method: 'PUT', headers: headers(digest), body: source.bytes.subarray(offset),
  });
}

test('long uploads use the visual track and enforce both duration boundaries and the short recording limit', async t => {
  const { dir, server } = await setup(t);
  for (const seconds of [600, 601, 1799, 1800, 7200, 7201]) {
    const source = await recording(dir, seconds);
    const long = seconds > 600 && seconds <= 7200;
    assert.equal(isLongRecording(seconds * 1000), long);
    if (long) assert.equal((await put(server, source, source.short)).status, 400);
    const uploaded = await put(server, source);
    assert.equal(uploaded.status, long ? 200 : 400, String(seconds));
    if (long) {
      const { video } = await uploaded.json();
      assert.equal(video.durationMs, seconds * 1000);
      assert.equal(video.size, source.bytes.length);
      const archived = Buffer.from(await (await server.request(source.item + '/video')).arrayBuffer());
      assert.deepEqual(archived, source.bytes);
    } else {
      assert.match((await uploaded.json()).error, /超过 10 分钟且不超过 2 小时/);
    }
    assert.equal((await put(server, source, source.short)).status, seconds === 600 ? 200 : 400);
  }
  const padded = await recording(dir, 2, { audio: 1800 });
  assert.equal((await put(server, padded)).status, 400);
  assert.equal((await server.request(padded.item)).status, 404);
});

test('long transfers isolate resume offsets, original hashes, limits and completed cache hits by mode', async t => {
  const { dir, server } = await setup(t);
  const source = await recording(dir, 1800);
  const { bytes, id, item, short, long } = source;
  for (const endpoint of [item + '/upload?mode=long', short + '&mode=other', long + '&mode=long']) {
    assert.equal((await server.request(endpoint)).status, 400);
  }
  assert.equal((await put(server, source, long, { size: MAX_LONG_UPLOAD_BYTES + 1 })).status, 413);
  assert.equal((await put(server, source, short, { size: MAX_UPLOAD_BYTES + 1 })).status, 413);
  assert.equal((await put(server, source, long, { digest: '0'.repeat(64) })).status, 400);
  const altered = { ...source, bytes: Buffer.from(bytes) };
  altered.bytes[0] ^= 1;
  assert.equal((await put(server, altered)).status, 400);
  const cut = Math.floor(bytes.length / 2);
  await new Promise((resolve, reject) => {
    const req = request(server.base + long + '&offset=0&size=' + bytes.length, { method: 'PUT', headers: headers(id) }, res => {
      res.resume();
      res.on('end', resolve);
    });
    req.on('error', reject);
    req.write(bytes.subarray(0, cut));
    req.end();
  });
  assert.deepEqual(await server.json(long), { offset: cut, size: bytes.length, digest: id });
  assert.equal((await server.request(short)).status, 410);
  assert.equal((await put(server, source)).status, 409);
  const completed = await put(server, source, long, { offset: cut });
  assert.equal(completed.status, 200);
  const { video } = await completed.json();
  assert.deepEqual((await server.json(long)).video, video);
  assert.deepEqual((await (await put(server, source)).json()).video, video);
  assert.equal((await put(server, source, long, { digest: '0'.repeat(64) })).status, 400);
  assert.equal((await server.request(short)).status, 400);
  assert.equal((await server.request(item + '/upload')).status, 400);
  const tail = await server.request(item + '/video', { headers: { range: 'bytes=-64' } });
  assert.equal(tail.status, 206);
  assert.deepEqual(Buffer.from(await tail.arrayBuffer()), bytes.subarray(-64));
});

test('native conversion handles WebM packet timestamps, scales MOV and keeps audio past ten minutes', async t => {
  const { dir, server } = await setup(t);
  const webm = await recording(dir, 1800, { ext: 'webm' });
  assert.equal((await probe(webm.path, signal)).durationMs, 1_800_000);
  assert.equal((await put(server, webm)).status, 200);
  const mov = await recording(dir, 1800, { ext: 'mov', size: '1440x810', rate: '1/30', audio: 610 });
  const saved = await put(server, mov);
  assert.equal(saved.status, 200);
  const { video } = await saved.json();
  assert.equal(video.id, mov.id);
  assert.equal(video.encoding, LIBRARY_VIDEO_ENCODING);
  assert.equal(video.durationMs, 1_800_000);
  const path = join(dir, 'video-library', video.id + '-' + video.encoding + '.mp4');
  assert.equal((await prepareVideo(path, dir, signal)).path, path);
  const { stdout } = await run('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name,width,height', '-of', 'json', path]);
  assert.deepEqual(JSON.parse(stdout).streams, [{ codec_name: 'h264', width: 1280, height: 720 }, { codec_name: 'aac' }]);
  const wave = await extractAudio(path, dir, signal);
  assert.ok((await stat(wave)).size >= 609 * 16000 * 2);
});

test('a rounded 30 fps time base passes through while 31 fps is re-encoded', async t => {
  const { dir, server } = await setup(t);
  for (const rate of [30, 31]) {
    const source = await recording(dir, 1800.03, { size: '16x16', rate, timescale: 1000, audio: rate === 30 ? 1800.17 : undefined });
    const { stdout } = await run('ffprobe', [
      '-v', 'error', '-select_streams', 'V:0', '-show_entries', 'stream=avg_frame_rate', '-of', 'json', source.path,
    ]);
    const [numerator, denominator] = JSON.parse(stdout).streams[0].avg_frame_rate.split('/').map(Number);
    assert.ok(numerator / denominator > 30);
    assert.equal((await put(server, source)).status, 200);
    const path = join(dir, 'video-library', source.id + '-' + LIBRARY_VIDEO_ENCODING + '.mp4');
    assert.equal(sha(await readFile(path)) === source.id, rate === 30);
    assert.equal((await prepareVideo(path, dir, signal)).path, path);
  }
});
