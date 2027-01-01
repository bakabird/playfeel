import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { config } from '../dist/server/config.js';
import { run } from '../dist/server/process.js';

const target = new URL('../dist/server/audio.js', import.meta.url).href;
const processUrl = new URL('./process.js', target).href;
const mockUrl = 'data:text/javascript,' + encodeURIComponent(`
  export { record } from '${processUrl}';
  export const tools = {};
  export const run = (...args) => tools.run(...args);
`);
const { tools } = await import(mockUrl);
const hooks = registerHooks({
  resolve(specifier, context, next) {
    return context.parentURL === target && specifier === './process.js' ? { shortCircuit: true, url: mockUrl }
      : next(specifier, context);
  },
});
const { analyzeAudio } = await import(target).finally(() => hooks.deregister());

const signal = new AbortController().signal;
const dialogue = (from, to) => ({ text: '出发', offsets: { from, to } });
const sound = (start, end, label) => ({ start, end, scores: [{ label, confidence: 0.9 }] });

async function fixture(t, seconds, { transcribe, classify }) {
  const dir = await mkdtemp(join(tmpdir(), 'totolook-long-audio-'));
  const original = { ...config };
  t.after(async () => {
    Object.assign(config, original);
    delete tools.run;
    await rm(dir, { recursive: true, force: true });
  });
  const path = join(dir, 'soundtrack.wav');
  await run(config.ffmpeg, ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono:d=' + seconds,
    '-c:a', 'pcm_s16le', path], signal, 30_000);
  config.whisperModel = config.vadModel = path;
  const lengths = [];
  let speechCalls = 0;
  tools.run = async (command, args, ...rest) => {
    if (command === config.whisper) {
      const transcription = await transcribe(speechCalls++);
      await writeFile(args[args.indexOf('-of') + 1] + '.json', JSON.stringify({ transcription }));
      return;
    }
    if (command === config.soundClassifier) {
      const { stdout } = await run(config.ffprobe, ['-v', 'error', '-show_entries', 'stream=duration', '-of', 'csv=p=0',
        args[0]], signal, 10_000);
      const index = lengths.length;
      lengths.push(Number(stdout));
      return { stdout: JSON.stringify(await classify(index)) };
    }
    return run(command, args, ...rest);
  };
  return { path, dir, lengths, get speechCalls() { return speechCalls; } };
}

test('long audio uses real ten-minute WAVs, merges boundary detections and clips the last cue beyond one hour', async t => {
  const fixtureAudio = await fixture(t, 3602.125, {
    transcribe: () => [dialogue(100, 5000)],
    classify: i => i === 5 ? [sound(599, 602, 'piano')] : i === 6 ? [sound(0, 1, 'piano'), sound(1, 4, 'beep')] : [],
  });
  const { path, dir, lengths } = fixtureAudio;
  const result = await analyzeAudio(path, dir, 7_200_000, signal);
  assert.deepEqual(lengths, [600, 600, 600, 600, 600, 600, 2.125]);
  assert.equal(fixtureAudio.speechCalls, 7);
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(result.evidence.slice(-3).map(({ kind, startMs, endMs }) => [kind, startMs, endMs]), [
    ['music', 3_599_500, 3_601_000], ['dialogue', 3_600_100, 3_602_125], ['sound', 3_601_562, 3_602_125],
  ]);
  assert.deepEqual(await readdir(dir), ['soundtrack.wav']);
});

test('long recordings share the dialogue, music and effect limits and retain the final window', async t => {
  const { path, dir } = await fixture(t, 1800, {
    transcribe: () => Array.from({ length: 150 }, (_, i) => dialogue(i * 4000, i * 4000 + 1000)),
    classify: () => Array.from({ length: 20 }, (_, i) => i * 30)
      .flatMap(s => [sound(s, s + 1, 'music'), sound(s + 1, s + 2, 'music'), sound(s + 3, s + 4, 'click')]),
  });
  const { evidence } = await analyzeAudio(path, dir, 1_800_000, signal);
  for (const [kind, count] of [['dialogue', 100], ['music', 24], ['sound', 36]]) {
    const cues = evidence.filter(cue => cue.kind === kind);
    assert.equal(cues.length, count);
    assert.ok(cues[0].startMs < 4000);
    assert.ok(cues.at(-1).startMs >= 1_770_000);
  }
  assert.ok(evidence.every((cue, i) => cue.id === 'A' + (i + 1) && (!i || evidence[i - 1].startMs <= cue.startMs)));
});

test('a failed segment keeps earlier and later cues and persistent failures stop independently', async t => {
  const audio = await fixture(t, 2400, {
    transcribe(i) {
      if (i === 1) throw new Error('transcription unavailable');
      return [dialogue(0, 1000)];
    },
    classify() { throw new Error('classifier unavailable'); },
  });
  const result = await analyzeAudio(audio.path, audio.dir, 2_400_000, signal);
  assert.equal(audio.lengths.length, 2);
  assert.equal(audio.speechCalls, 4);
  assert.deepEqual(result.evidence.map(item => item.startMs), [0, 1_200_000, 1_800_000]);
  assert.equal(result.warnings.length, 2);
  assert.match(result.warnings[0], /部分时段/);
  assert.equal(result.classification, 'failed');
  assert.equal(result.transcription, 'failed');
});

test('missing tools stop both analyses and cancellation cleans up the current part', async t => {
  const stop = new AbortController();
  const audio = await fixture(t, 1800, {
    classify(i) {
      if (!i) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      stop.abort();
      return [];
    },
  });
  config.whisperModel = join(audio.dir, 'missing');
  const result = await analyzeAudio(audio.path, audio.dir, 1_800_000, signal);
  assert.equal(result.warnings.length, 2);
  assert.equal(audio.speechCalls, 0);
  assert.equal(audio.lengths.length, 1);
  await assert.rejects(analyzeAudio(audio.path, audio.dir, 1_800_000, stop.signal), { name: 'AbortError' });
  assert.equal(audio.lengths.length, 2);
  assert.deepEqual(await readdir(audio.dir), ['soundtrack.wav']);
});

test('a failed WAV cut preserves prior cues and a short clip uses its single original WAV', async t => {
  const audio = await fixture(t, 601, {
    transcribe: () => [dialogue(0, 1000)],
    classify: () => [sound(1, 2, 'beep')],
  });
  const execute = tools.run;
  let cuts = 0;
  tools.run = (command, ...args) => {
    if (command === config.ffmpeg && ++cuts === 2) throw new Error('cut failed');
    return execute(command, ...args);
  };
  const partial = await analyzeAudio(audio.path, audio.dir, 1_800_000, signal);
  assert.deepEqual(partial.evidence.map(cue => cue.startMs), [0, 1500]);
  assert.equal(partial.warnings.length, 2);
  assert.deepEqual(await readdir(audio.dir), ['soundtrack.wav']);
  const short = await analyzeAudio(audio.path, audio.dir, 600_000, signal);
  assert.deepEqual(short.evidence, partial.evidence);
  assert.deepEqual(short.warnings, []);
  assert.equal(cuts, 2);
});
