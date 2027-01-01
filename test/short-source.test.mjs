import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { LIBRARY_VIDEO_ENCODING, MAX_LONG_UPLOAD_BYTES, MAX_UPLOAD_BYTES, VIDEO_LIBRARY_PATH,
  VIDEO_TRANSFER_DIGEST_HEADER } from '../dist/contracts.js';
import { config } from '../dist/server/config.js';
import { service } from './fixtures/home-plan.mjs';

const run = promisify(execFile);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const headers = digest => ({ 'Content-Type': 'application/octet-stream', [VIDEO_TRANSFER_DIGEST_HEADER]: digest });

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'playfeel short source-'));
  let server;
  t.after(async () => {
    await server?.stop();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  server = await service(dir, 'normal');

  async function recording(args, ext = 'mp4') {
    const path = join(dir, 'source.' + ext);
    await run(config.ffmpeg, ['-nostdin', '-v', 'error', '-y', ...args, '-threads:v', '2', path]);
    const bytes = await readFile(path);
    const id = sha(bytes);
    const item = VIDEO_LIBRARY_PATH + '/' + id;
    const browser = item + '/upload?encoding=' + LIBRARY_VIDEO_ENCODING;
    const native = browser + '&mode=short-source';
    const put = ({ url = native, offset = 0, size = bytes.length, body = bytes.subarray(offset), digest = id } = {}) =>
      server.request(url + '&offset=' + offset + '&size=' + size, { method: 'PUT', headers: headers(digest), body });
    return { bytes, id, item, browser, native, put };
  }

  return { dir, server, recording };
}

const sample = seconds => ['-f', 'lavfi', '-i', 'color=s=64x64:r=1:d=' + seconds, '-c:v', 'libx264'];

function partial(server, source, count, size = source.bytes.length) {
  return new Promise((resolve, reject) => {
    const req = request(server.base + source.native + '&offset=0&size=' + size, {
      method: 'PUT', headers: headers(source.id),
    }, res => {
      res.resume();
      res.once('end', () => resolve(res.statusCode));
    });
    req.once('error', reject);
    req.write(source.bytes.subarray(0, count));
    req.end();
  });
}

test('native short MOV encoding preserves audible sound, rotation bounds and a shared browser cache key', async t => {
  const { server, dir, recording } = await setup(t);
  const source = await recording([
    '-f', 'lavfi', '-i', 'testsrc2=s=810x1440:r=60:d=1', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'pcm_s16le',
  ], 'mov');
  const result = await source.put();
  const { video, error } = await result.json();
  assert.equal(result.status, 200, error);
  assert.equal(video.id, source.id);
  assert.equal(video.encoding, LIBRARY_VIDEO_ENCODING);
  assert.equal(video.mime, 'video/mp4');
  assert.ok(video.size <= MAX_UPLOAD_BYTES);
  assert.ok(Math.abs(video.durationMs - 1000) < 50);
  const path = join(dir, 'video-library', video.id + '-' + video.encoding + '.mp4');
  const { stdout } = await run(config.ffprobe, ['-v', 'error', '-show_streams', '-of', 'json', path]);
  const { streams } = JSON.parse(stdout);
  assert.deepEqual(streams.map(track => track.codec_name), ['h264', 'aac']);
  assert.equal(streams[0].pix_fmt, 'yuv420p');
  assert.equal(streams[0].width, 720);
  assert.equal(streams[0].height, 1280);
  assert.equal(streams[0].avg_frame_rate, '30/1');
  assert.equal(streams[1].sample_rate, '48000');
  assert.equal(streams[1].channels, 2);
  const pcm = await run(config.ffmpeg, ['-nostdin', '-v', 'error', '-i', path, '-vn', '-ac', '1', '-ar', '8000', '-f', 's16le', 'pipe:1'],
    { encoding: 'buffer' });
  assert.ok(pcm.stdout.length >= 15000 && pcm.stdout.some(byte => byte !== 0));
  assert.deepEqual((await server.json(source.browser)).video, video);
  assert.deepEqual((await server.json(source.native)).video, video);
  assert.equal((await server.request(source.browser + '&mode=long')).status, 400);
  assert.equal((await server.json(VIDEO_LIBRARY_PATH)).items.length, 1);
});

test('source transfers verify original hashes, isolate partial uploads and resume without joining encoded bytes', async t => {
  const { server, recording } = await setup(t);
  const source = await recording(sample(3));
  const { bytes, id, item, native, browser, put } = source;
  for (const url of [item + '/upload?mode=short-source', native + '&mode=short-source', native + '&mode=long']) {
    assert.equal((await server.request(url)).status, 400);
  }
  assert.equal((await put({ size: MAX_LONG_UPLOAD_BYTES + 1 })).status, 413);
  assert.equal((await put({ url: browser, size: MAX_UPLOAD_BYTES + 1 })).status, 413);
  assert.equal((await put({ digest: '0'.repeat(64) })).status, 400);
  const altered = Buffer.from(bytes);
  altered[0] ^= 1;
  assert.equal((await put({ body: altered })).status, 400);
  assert.equal((await server.request(item)).status, 404);
  const cut = Math.floor(bytes.length / 2);
  assert.equal(await partial(server, source, cut), 400);
  assert.deepEqual(await server.json(native), { digest: id, size: bytes.length, offset: cut });
  assert.equal((await server.request(browser)).status, 410);
  assert.equal((await server.request(browser + '&mode=long')).status, 410);
  assert.equal((await put()).status, 409);
  const completed = await put({ offset: cut });
  assert.equal(completed.status, 200);
  const { video } = await completed.json();
  assert.equal(video.id, id);
  assert.deepEqual((await server.json(browser)).video, video);
  const stored = Buffer.from(await (await server.request(item + '/video')).arrayBuffer());
  assert.notEqual(sha(stored), id);
  assert.equal(stored.length, video.size);
});

test('short originals can exceed the browser transfer limit and reuse a browser-prepared recording', async t => {
  const { server, recording } = await setup(t);
  const source = await recording(sample(2));
  const size = MAX_UPLOAD_BYTES + 1;
  assert.equal(await partial(server, source, 32, size), 400);
  assert.deepEqual(await server.json(source.native), { digest: source.id, size, offset: 32 });
  const result = await source.put({ url: source.browser });
  assert.equal(result.status, 200);
  const { video } = await result.json();
  assert.deepEqual((await server.json(source.native)).video, video);
  assert.equal((await server.json(VIDEO_LIBRARY_PATH)).items.length, 1);
});

test('native short uploads accept ten minutes, reject longer videos and reject audio with only an attached picture', async t => {
  const { recording } = await setup(t);
  const limit = await recording(sample(600));
  const result = await limit.put();
  assert.equal(result.status, 200);
  assert.equal((await result.json()).video.durationMs, 600000);
  const longer = await recording(sample(601));
  assert.equal((await longer.put()).status, 400);
  const picture = await recording([
    '-f', 'lavfi', '-i', 'sine=duration=1', '-f', 'lavfi', '-i', 'color=s=64x64:d=1',
    '-map', '0:a', '-map', '1:v', '-c:a', 'aac', '-c:v', 'mjpeg', '-frames:v', '1', '-disposition:v:0', 'attached_pic',
  ]);
  assert.equal((await picture.put()).status, 400);
});
