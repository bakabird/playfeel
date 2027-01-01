import { join, resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { mediaTool } from '../../scripts/media-tools.mjs';

export const root = resolve(import.meta.dirname, '../..');
const runtime = join(root, '.cache', 'runtime');
const brewWhisper = '/opt/homebrew/opt/whisper.cpp/bin/whisper-cli';
export const nativeClassifier = join(runtime, 'sound-analysis');

export const config = {
  ffmpeg: mediaTool('ffmpeg'),
  ffprobe: mediaTool('ffprobe'),
  omp: process.env.TOTOLOOK_OMP || 'omp',
  model: process.env.TOTOLOOK_MODEL || 'magpie/codex/gpt-6.2-sol',
  whisper: process.env.TOTOLOOK_WHISPER || (process.platform === 'darwin' && existsSync(brewWhisper) ? brewWhisper : 'whisper-cli'),
  whisperModel: join(runtime, 'ggml-small-q5_1.bin'),
  vadModel: join(runtime, 'ggml-silero-v5.1.2.bin'),
  soundClassifier: process.env.TOTOLOOK_SOUND_CLASSIFIER || nativeClassifier,
};
