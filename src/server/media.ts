import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { isLongRecording, MAX_LONG_VIDEO_SECONDS, MAX_UPLOAD_BYTES, MAX_VIDEO_SECONDS } from '../contracts.js';
import type { VideoUploadMode } from '../contracts.js';
import { config } from './config.js';
import { InputError, run } from './process.js';

export const MAX_LONG_LIBRARY_BYTES = 4 * 1024 ** 3;

export interface Media {
  durationMs: number;
  hasAudio: boolean;
  format: 'mp4' | 'webm' | 'mov';
}

type Stream = {
  codec_type: string; codec_name?: string; width?: number; height?: number; disposition?: { attached_pic?: number };
  start_time?: string; duration?: string; pix_fmt?: string; avg_frame_rate?: string; r_frame_rate?: string;
};

const allowedInputs = ['-protocol_whitelist', 'file,pipe', '-format_whitelist', 'mov,matroska,webm'];
const longDurationError = '长录像画面时长须超过 10 分钟且不超过 2 小时。';

async function packetDuration(path: string, signal: AbortSignal, error: string) {
  const child = spawn(config.ffprobe, [
    '-v', 'error', ...allowedInputs, '-select_streams', 'V:0', '-show_entries', 'packet=pts_time,duration_time',
    '-of', 'csv=p=0', path,
  ], { signal, timeout: 300_000, stdio: ['ignore', 'pipe', 'ignore'] });
  let start = Infinity;
  let end = -Infinity;
  const lines = createInterface({ input: child.stdout });
  lines.on('line', row => {
    const [pts, duration] = row.split(',').map(Number);
    if (!Number.isFinite(pts) || !row) return;
    start = Math.min(start, pts);
    end = Math.max(end, pts + (duration > 0 ? duration : 0));
  });
  const [code] = await once(child, 'close').catch(() => [null]);
  signal.throwIfAborted();
  if (code !== 0 || !(end > start)) throw new InputError(error);
  return Math.round((end - start) * 1_000_000) / 1_000_000;
}

function supportedRate(value: string | undefined, maximum: number) {
  const [numerator, denominator] = (value ?? '').split('/').map(Number);
  return numerator > 0 && denominator > 0 && numerator / denominator <= maximum;
}

async function inspect(path: string, signal: AbortSignal, mode?: VideoUploadMode) {
  let result;
  try {
    result = await run(config.ffprobe, [
      '-v', 'error', ...allowedInputs, '-show_entries',
      'format=duration,format_name,size,start_time:format_tags=major_brand:stream=codec_type,codec_name,width,height,'
        + 'start_time,duration,pix_fmt,avg_frame_rate,r_frame_rate:stream_disposition=attached_pic',
      '-of', 'json', path,
    ], signal, 20_000);
  } catch (error) {
    signal.throwIfAborted();
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new InputError('找不到 FFprobe，请检查本地安装。');
    throw new InputError('无法读取视频。请检查文件是否完整。');
  }

  const { format, streams = [] } = JSON.parse(result.stdout) as {
    format?: { format_name?: string; duration?: string; start_time?: string; size?: string; tags?: { major_brand?: string } };
    streams?: Stream[];
  };
  const video = streams.find(stream => stream.codec_type === 'video' && !stream.disposition?.attached_pic);
  const audio = streams.find(stream => stream.codec_type === 'audio');
  const names = format?.format_name?.split(',') ?? [];
  const isWebM = names.includes('webm');
  const brand = format?.tags?.major_brand?.trim();
  const isMp4 = names.includes('mp4') && Boolean(brand && !/^(qt|3g|mj2|mjp2|avif|hei[cf]|mif1)/i.test(brand));
  const isMov = names.includes('mov') && brand?.toLowerCase() === 'qt';
  const seconds = Number(format?.duration);
  const unknownDuration = !Number.isFinite(seconds) || seconds <= 0;
  if (!video || !video.width || !video.height || (!isMp4 && !isWebM && !isMov) || (unknownDuration && mode === 'short')) {
    throw new InputError('请选择有效的 MP4 或 WebM 视频。');
  }
  if (isWebM && !(await readFileHeader(path)).includes(Buffer.from('webm'))) {
    throw new InputError('请选择有效的 WebM 视频。');
  }
  const streamSeconds = Number(video.duration);
  const exceedsShort = seconds > MAX_VIDEO_SECONDS || streamSeconds > MAX_VIDEO_SECONDS;
  const long = mode === 'long' || (mode === undefined && (exceedsShort || unknownDuration));
  let duration = seconds;
  if (long || unknownDuration) {
    duration = streamSeconds > 0 ? streamSeconds : await packetDuration(path, signal,
      long ? longDurationError : '无法读取视频。请检查文件是否完整。');
  }
  if (long && !isLongRecording(duration * 1000)) throw new InputError(longDurationError);
  if (!long && (exceedsShort || duration > MAX_VIDEO_SECONDS)) {
    throw new InputError('视频超过 10 分钟，请裁剪后重试。');
  }

  const codecs = video.codec_name === 'h264' && (!audio || audio.codec_name === 'aac');
  if (!long && mode !== 'short-source' && isMov && !codecs) {
    throw new InputError('此 QuickTime 录像的编码无法直接封装为 MP4。请导出为 H.264 视频和 AAC 音频。');
  }
  const start = Math.max(0, (Number(video.start_time) || 0) - (Number(format?.start_time) || 0));
  const compatible = codecs && video.pix_fmt === 'yuv420p' && Math.max(video.width, video.height) <= 1280
    && Math.min(video.width, video.height) <= 720 && supportedRate(video.avg_frame_rate, 30.001) && supportedRate(video.r_frame_rate, 30)
    && Number(format?.size) <= MAX_LONG_LIBRARY_BYTES && streams.length === (audio ? 2 : 1)
    && start === 0 && Math.abs(seconds - duration) <= 0.25;
  const media: Media = {
    durationMs: Math.max(1, Math.round(duration * 1000)),
    hasAudio: Boolean(audio),
    format: isMov ? 'mov' : isWebM ? 'webm' : 'mp4',
  };
  return { media, long, compatible, start, duration };
}

export async function probe(path: string, signal: AbortSignal): Promise<Media> {
  return (await inspect(path, signal)).media;
}

async function readFileHeader(path: string) {
  await using file = await open(path, 'r');
  const buffer = Buffer.alloc(256);
  const { bytesRead } = await file.read(buffer);
  return buffer.subarray(0, bytesRead);
}

const ffmpegInput = ['-hide_banner', '-nostdin', ...allowedInputs];
const scale = 'min(1,min(1280/max(iw,ih),720/min(iw,ih)))';
const bounds = `scale=w='max(2,2*round(iw*${scale}/2))':h='max(2,2*round(ih*${scale}/2))'`;
const nativeEncoding = [
  '-filter_threads', '2', '-vf', bounds, '-fpsmax', '30', '-fps_mode', 'cfr',
  '-c:v', 'libx264', '-threads:v', '4', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
  '-b:v', '2500k', '-maxrate', '2500k', '-bufsize', '5000k', '-c:a', 'aac', '-b:a', '96k', '-ac', '2', '-ar', '48000',
];
const webmEncoding = [
  '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '18',
  '-vf', 'scale=ceil(iw/2)*2:ceil(ih/2)*2', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k',
];

type PreparedVideo = Media & { path: string; format: 'mp4' };

export async function prepareVideo(path: string, dir: string, signal: AbortSignal, mode?: VideoUploadMode): Promise<PreparedVideo> {
  const { media, long, compatible, start, duration } = await inspect(path, signal, mode);
  const native = long || mode === 'short-source';
  const copy = long ? compatible : !native && media.format === 'mov';
  if (media.format === 'mp4' && (!native || copy)) return { ...media, path, format: media.format };

  const converted = join(dir, 'normalized.mp4');
  const limit = long ? MAX_LONG_LIBRARY_BYTES : MAX_UPLOAD_BYTES;
  try {
    await run(config.ffmpeg, [
      ...ffmpegInput, '-loglevel', 'error', '-y', ...(native ? ['-threads:v', '4'] : []),
      ...(long && start ? ['-ss', String(start)] : []), '-i', path,
      '-map', '0:V:0', '-map', '0:a:0?',
      ...(copy ? ['-c', 'copy'] : native ? nativeEncoding : webmEncoding),
      ...(native ? ['-t', String(duration), '-map_metadata', '-1', '-map_chapters', '-1', '-fs', String(limit)] : []),
      '-movflags', '+faststart', converted,
    ], signal, long ? 115 * 60_000 : native ? 25 * 60_000 : 100_000);
  } catch (error) {
    signal.throwIfAborted();
    const issue = error as NodeJS.ErrnoException & { stderr?: string };
    if (issue.code === 'ENOENT' || /Unknown encoder|Encoder .* not found/i.test(issue.stderr ?? '')) {
      throw new InputError('请安装含 libx264 和 AAC 编码器的 FFmpeg。');
    }
    throw new InputError('无法将录像转为 MP4，请检查录像文件和本机磁盘空间。');
  }
  const { media: output, compatible: ready } = await inspect(converted, signal, long ? 'long' : 'short');
  if (output.format !== 'mp4' || (native && (!ready || media.hasAudio !== output.hasAudio || Math.abs(output.durationMs - media.durationMs) > 250))) {
    throw new InputError('无法生成可播放的 MP4 录像。');
  }
  return { ...output, path: converted, format: output.format };
}

export async function extractAudio(path: string, dir: string, signal: AbortSignal) {
  const target = join(dir, 'soundtrack.wav');
  await run(config.ffmpeg, [
    ...ffmpegInput, '-loglevel', 'error', '-y', '-copyts', '-start_at_zero', '-i', path,
    '-map', '0:a:0', '-vn', '-af', 'aresample=16000:async=1:first_pts=0',
    '-ac', '1', '-c:a', 'pcm_s16le', '-t', String(MAX_LONG_VIDEO_SECONDS), target,
  ], signal, 10 * 60_000);
  return target;
}
