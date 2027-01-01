import { readFileSync } from 'node:fs';

interface AudioKernel {
  memory: WebAssembly.Memory;
  __wasm_call_ctors(): void;
  blood_alloc(size: number, alignment: number): number;
  blood_free(address: number, size: number): void;
  pcm_offset(input: number, headerBytes: number, fileBytes: number): number;
  peak(input: number, samples: number, width: number, output: number, count: number): number;
  rises(input: number, samples: number, output: number, count: number): number;
}

const binary = readFileSync(new URL('../../blood/audio.wasm', import.meta.url));
const audio = new WebAssembly.Instance(new WebAssembly.Module(binary)).exports as unknown as AudioKernel;
audio.__wasm_call_ctors();

function withBuffer<T>(pcm: Buffer, resultBytes: number, analyze: (ptr: number, output: number) => T): T {
  if (pcm.length % 2 || pcm.length > 20_000_000) throw new Error('音频片段超出采样范围。');
  const size = resultBytes + pcm.length;
  const output = audio.blood_alloc(size, 16) >>> 0;
  if (!output) throw new Error('音频分析缓冲区不足。');
  try {
    const ptr = output + resultBytes;
    new Uint8Array(audio.memory.buffer, ptr, pcm.length).set(pcm);
    return analyze(ptr, output);
  } finally {
    audio.blood_free(output, size);
  }
}

export function pcmSamples(wav: Buffer) {
  if (wav.length < 12 || wav.length > 0xffffffff) throw new Error('无效的音频文件长度。');
  const header = wav.subarray(0, 65536);
  const start = withBuffer(header, 0, ptr => audio.pcm_offset(ptr, header.length, wav.length));
  if (!start) throw new Error('需要 16 kHz 单声道 16 位 PCM WAV 音轨。');
  return wav.subarray(start, start + wav.readUInt32LE(start - 4));
}

export function peakEnergy(pcm: Buffer, window: number) {
  return withBuffer(pcm, 16, (ptr, output) => {
    if (!audio.peak(ptr, pcm.length / 2, window, output, 2)) return;
    const result = new BigUint64Array(audio.memory.buffer, output, 2);
    return { sample: Number(result[0]), energy: Number(result[1]) };
  });
}

export function volumeRises(pcm: Buffer) {
  const limit = Math.ceil(pcm.length / 64000);
  if (!limit) return [];
  return withBuffer(pcm, limit * 4, (ptr, output) => {
    const length = audio.rises(ptr, pcm.length / 2, output, limit);
    return Array.from(new Uint32Array(audio.memory.buffer, output, length));
  });
}
