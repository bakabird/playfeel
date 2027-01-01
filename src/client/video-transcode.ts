import { MAX_UPLOAD_BYTES, MAX_VIDEO_SECONDS, VIDEO_SOFTWARE_TRANSCODER, VIDEO_THREADED_TRANSCODER } from '../contracts.js';
import { message } from './i18n.js';
import type { LocalizedText } from './i18n.js';

type Report = (text: LocalizedText) => void;
const conversionError = '浏览器无法压缩此视频。可换个文件，或选择「服务端处理」上传原片。';
const videoTargetBitrate = 2_500_000;

class VideoInputError extends Error {}

function videoBitrates(file: File, duration: number, hasAudio: boolean) {
  if (!Number.isFinite(duration) || duration <= 0) throw new VideoInputError(conversionError);
  if (duration > MAX_VIDEO_SECONDS) throw new VideoInputError('视频超过 10 分钟，请裁剪后重试。');
  const budget = Math.floor(file.size * 8 * .82 / duration);
  const audio = hasAudio ? Math.min(96_000, Math.max(24_000, Math.floor(budget * .18))) : 0;
  return { audio, video: videoTargetBitrate };
}

function progress(report: Report, ratio: number) {
  if (Number.isFinite(ratio)) {
    report(message('正在浏览器中压缩视频 · {percent}%', { percent: Math.round(Math.max(0, Math.min(.99, ratio)) * 100) }));
  }
}

async function encodeVideo(file: File, report: Report, threads: number) {
  report('正在加载浏览器转码组件…');
  const { FFmpeg, FFFSType } = await import(VIDEO_SOFTWARE_TRANSCODER + '/index.js') as typeof import('@ffmpeg/ffmpeg');
  const ffmpeg = new FFmpeg();
  const directory = threads > 1 ? VIDEO_THREADED_TRANSCODER : VIDEO_SOFTWARE_TRANSCODER;
  const asset = (path: string) => new URL(path, location.href).href;
  try {
    await ffmpeg.load({
      classWorkerURL: asset(VIDEO_SOFTWARE_TRANSCODER + '/worker.js'),
      coreURL: asset('/video-core.js' + (threads > 1 ? '?threaded=1' : '')),
      wasmURL: asset(directory + '/ffmpeg-core.wasm'),
      ...(threads > 1 ? { workerURL: asset(directory + '/ffmpeg-core.worker.js') } : {}),
    }, { signal: AbortSignal.timeout(600_000) });
    await ffmpeg.createDir('/input');
    if (!await ffmpeg.mount(FFFSType.WORKERFS, { blobs: [{ name: 'source', data: file }] }, '/input')) {
      throw new Error(conversionError);
    }
    const source = '/input/source';
    await ffmpeg.ffprobe([
      '-v', 'error', '-show_entries', 'format=duration:stream=codec_type:stream_disposition=attached_pic',
      '-of', 'json', source, '-o', '/info.json',
    ], 30_000);
    const info = JSON.parse(await ffmpeg.readFile('/info.json', 'utf8') as string) as {
      format?: { duration?: string };
      streams?: { codec_type: string; disposition?: { attached_pic?: number } }[];
    };
    if (!info.streams?.some(track => track.codec_type === 'video' && !track.disposition?.attached_pic)) {
      throw new VideoInputError(conversionError);
    }
    const bitrate = videoBitrates(file, Number(info.format?.duration), info.streams.some(track => track.codec_type === 'audio'));
    report('正在浏览器中压缩视频…');
    ffmpeg.on('progress', value => progress(report, value.progress));
    const scale = 'min(1,min(1280/max(iw,ih),720/min(iw,ih)))';
    const bounds = `scale=w='max(2,2*round(iw*${scale}/2))':h='max(2,2*round(ih*${scale}/2))'`;
    const parallel = threads > 1 ? ['-threads:v', String(threads)] : [];
    const result = await ffmpeg.exec([
      ...parallel, '-i', source, '-map', '0:V:0', '-map', '0:a:0?', '-map_metadata', '-1',
      ...(threads > 1 ? ['-filter_threads', '2'] : []), '-vf', bounds, '-fpsmax', '30',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', ...parallel,
      '-b:v', String(bitrate.video), '-maxrate', String(bitrate.video), '-bufsize', String(bitrate.video * 2),
      '-c:a', 'aac', '-b:a', String(bitrate.audio || 96_000), '-ac', '2', '-ar', '48000',
      '-movflags', '+faststart', '/video.mp4',
    ]);
    if (result !== 0) throw new Error(conversionError);
    const bytes = await ffmpeg.readFile('/video.mp4');
    if (typeof bytes === 'string' || !bytes.length) throw new Error(conversionError);
    return new Blob([new Uint8Array(bytes)], { type: 'video/mp4' });
  } finally {
    ffmpeg.terminate();
  }
}

export async function transcodeVideo(file: File, report: Report) {
  const memory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory;
  const threads = globalThis.crossOriginIsolated && typeof SharedArrayBuffer === 'function' && (memory ?? 8) >= 8
    ? Math.max(1, Math.min(4, Math.floor(navigator.hardwareConcurrency / 2))) : 1;
  const output = await encodeVideo(file, report, threads).catch(error => {
    if (error instanceof VideoInputError || threads === 1) throw error;
    return encodeVideo(file, report, 1);
  }).catch(error => {
    if (error instanceof VideoInputError) throw error;
    throw new Error(conversionError);
  });
  if (output.size > MAX_UPLOAD_BYTES) throw new VideoInputError('压缩后的视频超过 250 MiB。');
  return output;
}
