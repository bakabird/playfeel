import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { pcmSamples, peakEnergy, volumeRises } from '../dist/server/audio-kernel.js';
import { analyzeAudio } from '../dist/server/audio.js';
import { config } from '../dist/server/config.js';
import { run } from '../dist/server/process.js';

test('the Blood kernel preserves sample-accurate peaks and the first tied window', () => {
  for (const length of [320, 321, 999, 8000]) {
    const samples = new Int16Array(length);
    for (let i = 0; i < length; i++) samples[i] = i * 83 - i ** 2;
    const pcm = Buffer.from(samples.buffer);
    const expected = { sample: 0, energy: 0 };
    for (let i = 0; i <= length - 320; i++) {
      let energy = 0;
      for (let j = i; j < i + 320; j++) energy += samples[j] ** 2;
      if (energy > expected.energy) Object.assign(expected, { sample: i, energy });
    }
    assert.deepEqual(peakEnergy(pcm, 320), expected);
  }
  assert.deepEqual(peakEnergy(Buffer.alloc(16000, 255), 320), { sample: 0, energy: 320 });
  assert.equal(peakEnergy(Buffer.alloc(640), 320), undefined);
  assert.throws(() => peakEnergy(Buffer.alloc(639), 320));
});

test('the portable backend handles a ten-minute section and reuses WebAssembly memory', () => {
  const pcm = Buffer.alloc(600 * 32000);
  pcm.fill(32, 599 * 32000);
  for (let i = 0; i < 3; i++) assert.deepEqual(volumeRises(pcm), [599000]);
  assert.deepEqual(volumeRises(Buffer.alloc(32_000)), []);
});

test('portable audio marks volume changes without attributing them to an instrument or game event', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'playfeel-audio-'));
  const previous = { ...config };
  t.after(async () => {
    Object.assign(config, previous);
    await rm(dir, { recursive: true, force: true });
  });
  config.soundClassifier = 'portable';
  config.whisperModel = join(dir, 'missing');
  const signal = AbortSignal.timeout(10_000);
  const path = join(dir, 'signal.wav');
  await run(config.ffmpeg, ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i',
    "aevalsrc='if(between(t,0.5,0.8),0.4,0)':s=16000:d=1", '-c:a', 'pcm_s16le', path], signal, 5000);
  const result = await analyzeAudio(path, dir, 1000, signal);
  assert.equal(result.classification, 'skipped');
  assert.equal(result.transcription, 'failed');
  assert.deepEqual(result.evidence, [{ id: 'A1', kind: 'sound', startMs: 550, endMs: 600, observation: '音轨中检测到音量突然增大' }]);
  assert.match(result.warnings.join(' '), /无法区分配乐和音效/);
});

test('the Blood WAV reader rejects mismatched channel counts, sample rates and truncated inputs', () => {
  const wave = Buffer.from('524946462600000057415645666d74201000000001000100803e0000007d00000200100064617461020000003412', 'hex');
  assert.deepEqual(pcmSamples(wave), Buffer.of(0x34, 0x12));
  assert.throws(() => pcmSamples(wave.subarray(0, -2)));
  for (const field of [0, 8, 20, 22, 24, 34, 40]) {
    const altered = Buffer.from(wave);
    altered[field] ^= 1;
    assert.throws(() => pcmSamples(altered));
  }
});
