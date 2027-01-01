import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join } from 'node:path';
import { MAX_VIDEO_SECONDS, type Evidence } from '../contracts.js';
import { config, nativeClassifier } from './config.js';
import { pcmSamples, volumeRises } from './audio-kernel.js';
import { record, run } from './process.js';

type Cue = Omit<Evidence, 'id'>;
type Score = { label: string; confidence: number };
type Window = { start: number; end: number; scores: Score[] };
type Detection = { startMs: number; endMs: number; instrument?: string; effect?: string };
type AudioPart = { path: string; dir: string; startMs: number; durationMs: number };
const windowMs = MAX_VIDEO_SECONDS * 1000;
const dialogueLimit = 100;

const effects = new Map(Object.entries({
  applause: '掌声', clapping: '拍手声', cheering: '欢呼声', crowd: '人群声', laughter: '笑声',
  gunshot_gunfire: '类似枪响的声音', boom: '低沉轰响', thump_thud: '闷响',
  glass_breaking: '类似玻璃碎裂的声音', door_slam: '重重关门般的声音',
  whoosh_swoosh_swish: '呼啸声', click: '咔哒声', bell: '铃声',
  telephone_bell_ringing: '类似电话铃的音效', ringtone: '铃声', beep: '短促的电子提示音',
  siren: '警笛般的声音', civil_defense_siren: '警报声', alarm_clock: '警报般的短响',
  whistle: '哨声', knocking: '敲击声', wind: '风声',
}));

const instruments = new Map(Object.entries({
  piano: '钢琴类音色', electric_piano: '电钢琴类音色', synthesizer: '合成器类音色',
  acoustic_guitar: '木吉他类音色', electric_guitar: '电吉他类音色', guitar: '吉他类音色',
  bowed_string_instrument: '弦乐类音色', drum_kit: '鼓组声', drum: '鼓声',
  snare_drum: '鼓声', bass_drum: '鼓声',
}));

function interval(start: number, end: number, durationMs: number) {
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > durationMs || end <= 0) return;
  const startMs = Math.max(0, Math.min(durationMs - 1, Math.round(start)));
  const endMs = Math.min(durationMs, Math.round(end));
  if (endMs > startMs) return { startMs, endMs };
}

function evenlySpread<T>(items: T[], limit: number) {
  if (items.length <= limit) return items;
  return Array.from({ length: limit }, (_, index) =>
    items[Math.round(index * (items.length - 1) / (limit - 1))]);
}

export function dialogueFromWhisper(value: unknown, durationMs: number, offsetMs = 0): Cue[] {
  const segments = record(value)?.transcription;
  if (!Array.isArray(segments)) throw new Error('Unexpected Whisper response.');
  const cues: Cue[] = [];
  for (const value of segments) {
    const segment = record(value);
    const offsets = record(segment?.offsets);
    if (typeof segment?.text !== 'string' || typeof offsets?.from !== 'number' || typeof offsets.to !== 'number') continue;
    const time = interval(offsets.from, offsets.to, durationMs);
    const text = segment.text.replace(/\s+/g, ' ').trim();
    if (!time || !text || /^(?:[\[({【][^)\]}】]+[\])}】]\s*)+$/.test(text)) continue;
    cues.push({ kind: 'dialogue', startMs: offsetMs + time.startMs, endMs: offsetMs + time.endMs,
      observation: '音轨对白转写：' + text.slice(0, 180) });
  }
  return evenlySpread(cues, dialogueLimit);
}

function detectSounds(windows: Window[], durationMs: number, offsetMs = 0) {
  const detections: Detection[] = [];
  for (const { start, end, scores } of windows) {
    const time = interval(start * 1000, end * 1000, durationMs);
    if (!time) continue;
    const instrument = scores.find(score => instruments.has(score.label) && score.confidence >= 0.55);
    const music = instrument || scores.some(score => score.label === 'music' && score.confidence >= 0.50);
    const effect = scores.find(score => effects.has(score.label) && score.confidence >= 0.58);
    if (!music && !effect) continue;
    detections.push({
      startMs: offsetMs + time.startMs, endMs: offsetMs + time.endMs,
      instrument: instrument ? instruments.get(instrument.label) : music ? '' : undefined,
      effect: effect && effects.get(effect.label),
    });
  }
  return detections;
}

export function cuesFromSound(windows: Window[], durationMs: number): Cue[] {
  return combineSounds(detectSounds(windows, durationMs));
}

function combineSounds(detections: Detection[]): Cue[] {
  const cues: Cue[] = [];
  const music: { startMs: number; endMs: number; firstEndMs: number; count: number; instrument: string }[] = [];
  const sounds: { startMs: number; endMs: number; firstEndMs: number; label: string }[] = [];

  for (const { instrument, effect, ...time } of detections) {
    if (instrument !== undefined) {
      const previous = music.at(-1);
      if (previous && time.startMs <= previous.endMs + 600 && (!previous.instrument || !instrument || previous.instrument === instrument)) {
        previous.endMs = Math.max(previous.endMs, time.endMs);
        previous.instrument ||= instrument;
        previous.count++;
      } else {
        music.push({ ...time, firstEndMs: time.endMs, count: 1, instrument });
      }
    }

    if (effect) {
      const previous = sounds.at(-1);
      if (previous?.label === effect && time.startMs <= previous.endMs + 500) {
        previous.endMs = Math.max(previous.endMs, time.endMs);
      } else {
        sounds.push({ ...time, firstEndMs: time.endMs, label: effect });
      }
    }
  }

  const sustained = music.filter(span => span.count >= 2 && span.endMs - span.startMs >= 1300);
  for (const [index, span] of sustained.entries()) {
    const hasPreviousMusic = index > 0 && sustained[index - 1].endMs + 1800 >= span.startMs;
    cues.push({
      kind: 'music',
      startMs: Math.round((span.startMs + span.firstEndMs) / 2),
      endMs: span.endMs,
      observation: (hasPreviousMusic ? '这段能听到配乐音色变化' : '这段能听到持续的音乐') +
        (span.instrument ? '，检测到' + span.instrument : ''),
    });
  }

  return [
    ...evenlySpread(cues, 24),
    ...evenlySpread(sounds, 36).map<Cue>(({ label, startMs, endMs, firstEndMs }) => ({
      kind: 'sound', startMs: Math.floor((startMs + firstEndMs) / 2),
      endMs, observation: '音轨中检测到' + label,
    })),
  ].sort((first, second) => first.startMs - second.startMs);
}

async function* audioParts(path: string, dir: string, durationMs: number, signal: AbortSignal) {
  if (durationMs <= windowMs) {
    yield { path, dir, startMs: 0, durationMs };
    return;
  }
  const { stdout } = await run(config.ffprobe, [
    '-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=duration', '-of', 'csv=p=0', path,
  ], signal, 20_000);
  const audioMs = Math.min(durationMs, Math.ceil(Number(stdout) * 1000));
  if (!(audioMs > 0)) throw new Error('音轨没有可读取的样本。');
  for (let startMs = 0; startMs < audioMs; startMs += windowMs) {
    signal.throwIfAborted();
    const length = Math.min(windowMs, audioMs - startMs);
    const folder = await mkdtemp(join(dir, 'audio-part-'));
    try {
      const part = join(folder, 'soundtrack.wav');
      await run(config.ffmpeg, [
        '-nostdin', '-v', 'error', '-ss', String(startMs / 1000), '-i', path,
        '-t', String(length / 1000), '-c:a', 'pcm_s16le', part,
      ], signal, 30_000);
      yield { path: part, dir: folder, startMs, durationMs: length };
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  }
}

async function transcribe({ path, dir, durationMs, startMs }: AudioPart, signal: AbortSignal) {
  await Promise.all([
    access(config.whisperModel, constants.R_OK),
    access(config.vadModel, constants.R_OK),
  ]);
  const output = join(dir, 'transcript');
  await run(config.whisper, [
    '-m', config.whisperModel, '-f', path, '-l', 'auto', '--vad', '-vm', config.vadModel,
    '-t', '4', '-oj', '-of', output,
  ], signal, 210_000);
  return dialogueFromWhisper(JSON.parse(await readFile(output + '.json', { encoding: 'utf8', signal })), durationMs, startMs);
}

async function classify({ path, durationMs, startMs }: AudioPart, signal: AbortSignal) {
  const { stdout } = await run(config.soundClassifier, [path], signal, 120_000);
  return detectSounds(JSON.parse(stdout), durationMs, startMs);
}

function analyzer<T>(read: (part: AudioPart, signal: AbortSignal) => Promise<T[]>) {
  const values: T[] = [];
  let consecutiveFailures = 0;
  return {
    values,
    succeeded: false,
    failed: false,
    stopped: false,
    async process(part: AudioPart, signal: AbortSignal) {
      if (this.stopped) return;
      try {
        values.push(...await read(part, signal));
        this.succeeded = true;
        consecutiveFailures = 0;
      } catch (error) {
        this.failed = true;
        consecutiveFailures++;
        const code = (error as NodeJS.ErrnoException).code;
        this.stopped = code === 'ENOENT' || code === 'EACCES' || consecutiveFailures >= 2;
      }
    },
  };
}

export async function analyzeAudio(path: string, dir: string, durationMs: number, signal: AbortSignal) {
  signal.throwIfAborted();
  const speech = analyzer(transcribe);
  let portable = config.soundClassifier === 'portable';
  const sound = analyzer(async (part, signal) => {
    if (!portable) {
      try {
        return await classify(part, signal);
      } catch (error) {
        if (config.soundClassifier !== nativeClassifier || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        portable = true;
      }
    }
    const samples = pcmSamples(await readFile(part.path, { signal }));
    return volumeRises(samples).filter(ms => ms < part.durationMs).map(ms => ({
      startMs: part.startMs + ms, endMs: part.startMs + Math.min(ms + 100, part.durationMs), effect: '音量突然增大',
    }));
  });
  try {
    for await (const part of audioParts(path, dir, durationMs, signal)) {
      await Promise.all([speech.process(part, signal), sound.process(part, signal)]);
      signal.throwIfAborted();
      if (speech.stopped && sound.stopped) break;
    }
  } catch (error) {
    signal.throwIfAborted();
    if (!speech.succeeded && !sound.succeeded) throw error;
    speech.failed = sound.failed = true;
  }
  signal.throwIfAborted();
  const warnings: string[] = [];
  if (speech.failed) warnings.push(speech.succeeded ? '部分时段的对白转写失败，已保留其余结果。'
    : '对白转写不可用。可运行 npm run setup:audio 并检查 whisper.cpp。');
  if (sound.failed) warnings.push(sound.succeeded ? '部分时段的配乐和音效识别失败，已保留其余结果。'
    : '声音分析不可用，请检查音轨和声音工具。');
  else if (portable) warnings.push('基础声音分析只定位音量突增，无法区分配乐和音效。');
  const cues = [
    ...evenlySpread(speech.values, dialogueLimit),
    ...combineSounds(sound.values),
  ].sort((first, second) => first.startMs - second.startMs);
  return {
    transcription: speech.failed ? 'failed' as const : 'complete' as const,
    classification: sound.failed ? 'failed' as const : portable ? 'skipped' as const : 'complete' as const,
    evidence: cues.map((cue, index): Evidence => ({ ...cue, id: 'A' + (index + 1) })),
    warnings,
  };
}
