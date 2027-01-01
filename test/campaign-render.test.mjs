import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { renderCampaign } from '../dist/server/campaign-render.js';
import { config } from '../dist/server/config.js';

const run = promisify(execFile);
const draft = {
  game: '小岛', overview: '走到海边。', headline: '在海边，慢慢走', shortReview: '节奏轻松。',
  framing: 'fit', center: 50, problems: [{
    title: '去哪里找船？', type: '方向辨识', description: '路牌没写码头在哪。', startMs: 0, endMs: 1000,
  }],
};

test('cancelled exports never start synthesis or create working files', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'playfeel-cancel-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await assert.rejects(renderCampaign({
    directory, draft, video: '', signal: AbortSignal.abort(), onProgress: assert.fail,
  }), { name: 'AbortError' });
  assert.deepEqual(await readdir(directory), []);
});

test('the host exports a narrated chaptered movie with two plays of a silent landscape clip', {
  skip: process.env.npm_lifecycle_event !== 'test:campaign' && process.env.PLAYFEEL_RENDER_TEST !== '1', timeout: 150_000,
}, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'playfeel-video-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const video = join(directory, 'original.mp4');
  await run(config.ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=white:s=320x180:r=24:d=1', '-an', video]);
  const progress = [];
  await renderCampaign({ directory, draft, video, signal: AbortSignal.timeout(120_000), onProgress: n => progress.push(n) });
  assert.ok(progress.at(-1) > 95 && progress.every((v, i) => !i || v >= progress[i - 1]));
  assert.deepEqual((await readdir(directory)).sort(), ['original.mp4', 'subtitles.srt', 'video.mp4']);
  const movie = join(directory, 'video.mp4');
  const metadata = JSON.parse((await run(config.ffprobe, [
    '-v', 'error', '-show_chapters', '-show_streams', '-of', 'json', movie,
  ])).stdout);
  const [picture, audio] = metadata.streams;
  assert.deepEqual([picture.codec_name, picture.width, picture.height, audio.codec_name], ['h264', 1080, 1920, 'aac']);
  assert.ok(Math.abs(Number(picture.duration) - Number(audio.duration)) < .04);
  assert.deepEqual(metadata.chapters.map(item => item.tags.title), [
    '游感速评 · 片头', '游戏概述', '短评', '问题一 · 方向辨识 · 去哪里找船？', '游感 Playfeel · 片尾',
  ]);
  const frame = async time => (await run(config.ffmpeg, [
    '-v', 'error', '-ss', String(time), '-i', movie, '-frames:v', '1',
    '-vf', 'scale=54:96:flags=area,format=rgb24', '-f', 'rawvideo', '-',
  ], { encoding: 'buffer' })).stdout;
  const pixel = (image, x, y) => image.subarray(3 * (54 * y + x), 3 * (54 * y + x + 1));
  const closeTo = (actual, rgb) => rgb.every((channel, i) => Math.abs(actual[i] - channel) < 14);
  const panel = [64, 87, 174];
  const opening = await frame(1);
  assert.ok(pixel(opening, 2, 2).every(channel => channel > 240));
  assert.ok(pixel(opening, 28, 20).every(channel => channel < 40));
  assert.ok(closeTo(pixel(opening, 14, 35), [36, 72, 255]));
  assert.ok(closeTo(pixel(opening, 2, 88), panel));
  const ending = await frame(Number(metadata.chapters.at(-1).start_time) + 1);
  assert.ok(closeTo(pixel(ending, 2, 2), panel));
  assert.ok(closeTo(pixel(ending, 22, 30), [241, 244, 255]));
  const replay = await frame(Number(metadata.chapters.at(-1).start_time) - 2.25);
  assert.ok(closeTo(pixel(replay, 2, 2), [52, 72, 112]));
  const subtitles = await readFile(join(directory, 'subtitles.srt'), 'utf8');
  assert.deepEqual(subtitles.trim().split(/\n\n/).map(block => block.split('\n').slice(2).join('')), [
    '《小岛》', '走到海边。', '短评', '节奏轻松。', '问题一', '去哪里找船？', '问题类型，方向辨识。', '路牌没写码头在哪。', '游感，AI 懂「好玩」吗？',
  ]);
  const { stdout } = await run(config.ffmpeg, ['-v', 'error', '-i', movie, '-vf', 'scale=1:9:flags=neighbor,format=gray',
    '-f', 'rawvideo', '-'], { encoding: 'buffer' });
  const matches = [];
  let consecutive = 0;
  for (let i = 0; i < stdout.length; i += 9) {
    if (stdout[i] < 70 && stdout[i + 4] > 240 && stdout[i + 8] < 70) consecutive++;
    else {
      if (consecutive >= 30) matches.push(consecutive);
      consecutive = 0;
    }
  }
  assert.equal(matches.length, 2);
});
