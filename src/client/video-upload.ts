import { isLongRecording, LIBRARY_VIDEO_ENCODING, LIBRARY_VIDEO_HEADER, MAX_LONG_UPLOAD_BYTES, MAX_LONG_VIDEO_SECONDS,
  VIDEO_HASHER, VIDEO_LIBRARY_PATH, VIDEO_TRANSFER_DIGEST_HEADER } from '../contracts.js';
import type { LibraryUploadStatus, LibraryVideo, VideoUploadMode } from '../contracts.js';
import { element, node, option } from './dom.js';
import { ApiError, fetchJson, isConnectionError, retryDelay } from './http.js';
import { message, setText } from './i18n.js';
import type { LocalizedText } from './i18n.js';
import { transcodeVideo } from './video-transcode.js';

const hashes = new WeakMap<File, Promise<string>>();
const prepared = new WeakMap<File, Promise<{ blob: Blob; digest: string }>>();
const uploadError = '上传未完成，请重试。';
const connectionError = '暂时连不上游感，请检查网络或服务后重试。';
const hashChunkBytes = 8 * 1024 * 1024;
const processingKey = 'playfeel.recordingProcessing';
type RecordingMode = 'short' | 'long';
const processingMs = { short: 130_000, 'short-source': 32 * 60_000, long: 122 * 60_000 };
const processingMessages = {
  short: '正在验证并保存视频…',
  'short-source': '服务端正在转码并保存短录像，请保持页面打开。',
  long: '服务端正在转码并保存长录像，请保持页面打开。',
};

export type RecordingSelection = Readonly<{ file: File; mode: RecordingMode; durationMs?: number }>;

function recordingMode(durationMs: number): RecordingMode {
  return isLongRecording(durationMs) ? 'long' : 'short';
}

export function uploadMode(mode: RecordingMode, preference: string, hostname = globalThis.location?.hostname): VideoUploadMode {
  if (mode === 'long') return 'long';
  const local = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
  return preference === 'server' || (preference !== 'browser' && local) ? 'short-source' : 'short';
}

export function processingPicker() {
  const select = node('select', '', [
    option(message('自动'), 'auto'), option(message('服务端处理'), 'server'), option(message('浏览器处理'), 'browser'),
  ], { id: 'recording-processing', autocomplete: 'off' });
  const label = node('label', '', message('录像处理'), { htmlFor: select.id });
  const hint = node('span', '', '', { id: 'recording-processing-hint', role: 'status' });
  select.setAttribute('aria-describedby', hint.id);
  function describe() {
    setText(hint, message(uploadMode('short', select.value) === 'short-source'
      ? '上传原片，由服务端压缩。原片最大 8 GiB。'
      : '浏览器先压缩再上传。超过 10 分钟的录像上传原片，由服务端处理。'));
  }
  function restore() {
    try {
      const saved = localStorage.getItem(processingKey);
      select.value = saved === 'server' || saved === 'browser' ? saved : 'auto';
    } catch {}
    describe();
  }
  restore();
  select.addEventListener('change', () => {
    describe();
    try {
      localStorage.setItem(processingKey, select.value);
    } catch {}
  });
  window.addEventListener('pageshow', event => { if (event.persisted) restore(); });
  window.addEventListener('storage', event => {
    if (!select.disabled && (event.key === processingKey || event.key === null)) restore();
  });
  return { select, control: node('div', 'recording-processing', [label, select, hint]) };
}

export function recordingIndicator(surface: 'home' | 'library') {
  const output = element<HTMLOutputElement>('recording-mode');
  const note = node('p', 'media-note recording-note', message(surface === 'home'
    ? '长录像按全片抽样分析，处理时间可能超过方案的目标用时。'
    : '长录像原文件最大 8 GiB。服务端处理期间，请保持页面打开。'),
    { id: 'recording-note', hidden: true, role: 'status' });
  function set(mode?: RecordingMode) {
    output.dataset.mode = mode ?? 'auto';
    setText(output, message(mode === 'long' ? '长录像' : mode === 'short' ? '短录像' : '自动识别时长'));
    note.hidden = mode !== 'long';
    if (note.hidden) output.removeAttribute('aria-describedby');
    else output.setAttribute('aria-describedby', note.id);
  }
  return { set, note, match(durationMs: number) { set(recordingMode(durationMs)); } };
}

export function videoFileError(file: File, mode?: VideoUploadMode) {
  if (!/\.(mp4|webm|mov)$/i.test(file.name)) return '请选择 MP4、WebM 或 MOV 文件。';
  if (!file.size) return '请选择非空的视频文件。';
  if (mode === 'long' && file.size > MAX_LONG_UPLOAD_BYTES) return '长录像原文件超过 8 GiB。';
  if (mode === 'short-source' && file.size > MAX_LONG_UPLOAD_BYTES) return '短录像原文件超过 8 GiB。';
}

async function localDuration(file: File) {
  const probe = document.createElement('video');
  const url = URL.createObjectURL(file);
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise<number>(resolve => {
      timeout = setTimeout(() => resolve(NaN), 5000);
      probe.onloadedmetadata = probe.onerror = () => resolve(probe.duration);
      probe.preload = 'metadata';
      probe.src = url;
    });
  } finally {
    clearTimeout(timeout);
    probe.onloadedmetadata = probe.onerror = null;
    probe.removeAttribute('src');
    probe.load();
    URL.revokeObjectURL(url);
  }
}

async function askRecordingMode(file: File): Promise<RecordingMode | undefined> {
  const title = node('h2', '', message('无法自动识别录像时长'), { id: 'recording-choice-title' });
  const submit = (label: string, value: string) => node('button', 'button button-quiet', message(label), { type: 'submit', value });
  const actions = node('div', 'recording-choice-actions', [
    submit('短录像 · 10 分钟以内', 'short'), submit('长录像 · 超过 10 分钟且不超过 2 小时', 'long'), submit('取消', ''),
  ]);
  const form = node('form', '', [
    title, node('p', 'file-name', file.name),
    node('p', 'settings-hint', message('请选择这段录像的时长，继续上传。')), actions,
  ], { method: 'dialog' });
  const dialog = node('dialog', 'library-dialog recording-choice', [form]);
  dialog.setAttribute('aria-labelledby', title.id);
  document.body.append(dialog);
  try {
    await new Promise<void>(resolve => {
      dialog.addEventListener('close', () => resolve(), { once: true });
      dialog.showModal();
    });
    const mode = dialog.returnValue;
    return mode === 'short' || mode === 'long' ? mode : undefined;
  } finally {
    dialog.remove();
  }
}

export async function checkRecording(file: File): Promise<RecordingSelection | undefined> {
  const invalid = videoFileError(file);
  if (invalid) throw new Error(invalid);
  const seconds = await localDuration(file);
  if (Number.isFinite(seconds) && seconds > MAX_LONG_VIDEO_SECONDS) throw new Error('录像超过 2 小时，请裁剪后重试。');
  const durationMs = Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : undefined;
  const mode = durationMs ? recordingMode(durationMs) : await askRecordingMode(file);
  if (!mode) return;
  const error = videoFileError(file, mode);
  if (error) throw new Error(error);
  return { file, mode, durationMs };
}

export function libraryHeaders(id: string) {
  return new Headers({ 'Content-Type': 'application/octet-stream', [LIBRARY_VIDEO_HEADER]: id });
}

export function libraryVideoUrl(video: LibraryVideo) {
  return VIDEO_LIBRARY_PATH + '/' + video.id + '/video' + (video.encoding ? '?encoding=' + video.encoding : '');
}

async function sha256(blob: Blob, report?: (text: LocalizedText) => void, long = false) {
  let bytes: Uint8Array;
  if (blob.size <= hashChunkBytes && globalThis.crypto?.subtle) {
    bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()));
  } else {
    const { sha256: incrementalSha256 } = await import(VIDEO_HASHER + '/sha2.js') as typeof import('@noble/hashes/sha2.js');
    const hash = incrementalSha256.create();
    let previous = -1;
    for (let offset = 0; offset < blob.size; offset += hashChunkBytes) {
      const chunk = blob.slice(offset, offset + hashChunkBytes);
      hash.update(new Uint8Array(await chunk.arrayBuffer()));
      const percent = Math.floor((offset + chunk.size) * 100 / blob.size);
      if (report && percent !== previous) report(message(long ? '正在校验长录像 · {percent}%' : '正在校验短录像 · {percent}%', { percent }));
      previous = percent;
    }
    bytes = hash.digest();
  }
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

function encodedVideo(file: File, report: (text: LocalizedText) => void) {
  let result = prepared.get(file);
  if (!result) {
    result = transcodeVideo(file, report).then(async blob => ({ blob, digest: await sha256(blob) })).catch(error => {
      prepared.delete(file);
      throw error;
    });
    prepared.set(file, result);
  }
  return result;
}

function sendRemaining(file: Blob, name: string, digest: string, endpoint: string, offset: number, report: (text: LocalizedText) => void, mode: VideoUploadMode) {
  return new Promise<LibraryUploadStatus>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    let idle: ReturnType<typeof setTimeout>;
    const resetIdle = (timeout: number) => {
      clearTimeout(idle);
      idle = setTimeout(() => xhr.abort(), timeout);
    };
    xhr.open('PUT', endpoint + '&' + new URLSearchParams({ offset: String(offset), size: String(file.size) }));
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.setRequestHeader(VIDEO_TRANSFER_DIGEST_HEADER, digest);
    xhr.setRequestHeader('X-TotoLook-Filename', encodeURIComponent([...name].slice(0, 180).join('')));
    xhr.responseType = 'json';
    xhr.upload.onprogress = event => {
      resetIdle(60_000);
      report(message('正在上传到资料库 · {percent}%', { percent: Math.floor((offset + event.loaded) * 100 / file.size) }));
    };
    xhr.upload.onload = () => {
      resetIdle(processingMs[mode]);
      report(processingMessages[mode]);
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300 && xhr.response?.video) {
        resolve(xhr.response as LibraryUploadStatus);
      } else {
        reject(new ApiError(xhr.response?.error || uploadError, xhr.status));
      }
    };
    xhr.onerror = xhr.onabort = () => reject(new TypeError(connectionError));
    xhr.onloadend = () => clearTimeout(idle);
    resetIdle(60_000);
    xhr.send(offset ? file.slice(offset) : file);
  });
}

export async function uploadLibraryVideo({ file, mode }: RecordingSelection, report: (text: LocalizedText) => void, preference = 'auto') {
  const transfer = uploadMode(mode, preference);
  const original = transfer !== 'short';
  const invalid = videoFileError(file, transfer);
  if (invalid) throw new Error(invalid);
  report('正在比对资料库…');
  let fingerprint = hashes.get(file);
  if (!fingerprint) {
    fingerprint = sha256(file, report, mode === 'long').catch(error => {
      hashes.delete(file);
      throw error;
    });
    hashes.set(file, fingerprint);
  }
  const id = await fingerprint;
  const endpoint = VIDEO_LIBRARY_PATH + '/' + id + '/upload?encoding=' + LIBRARY_VIDEO_ENCODING + (original ? '&mode=' + transfer : '');
  let failures = 0;
  let waitingSince: number | undefined;
  let confirmed = 0;
  let triedUpload = false;
  let encoded: Awaited<ReturnType<typeof encodedVideo>> | undefined = original ? { blob: file, digest: id } : undefined;
  while (true) {
    try {
      const status = await fetchJson<LibraryUploadStatus>(endpoint, uploadError, {
        signal: AbortSignal.timeout(15_000),
      }).catch(error => {
        if (!(error instanceof ApiError && error.status === 410)) throw error;
        return undefined;
      });
      if (status?.video?.id === id) return { video: status.video, reused: !triedUpload };
      encoded ??= await encodedVideo(file, report);
      const { blob, digest } = encoded;
      const offset = status?.digest === digest ? status.offset : 0;
      if (!Number.isSafeInteger(offset) || offset < 0 || offset >= blob.size
        || (status?.digest === digest && status.size !== blob.size)) throw new Error(uploadError);
      if (offset > confirmed) {
        failures = 0;
        waitingSince = undefined;
      }
      confirmed = offset;
      triedUpload = true;
      const uploaded = await sendRemaining(blob, file.name, digest, endpoint, offset, report, transfer);
      if (uploaded.video?.id !== id) throw new Error(uploadError);
      return { video: uploaded.video, reused: uploaded.offset !== blob.size };
    } catch (error) {
      if (original && error instanceof ApiError && error.status === 409) {
        waitingSince ??= Date.now();
        if (Date.now() - waitingSince >= processingMs[transfer]) throw new Error('视频正在上传，请稍后重试。');
        report('服务端正在接收或处理录像，请保持页面打开。');
        failures = 0;
        await retryDelay(5);
        continue;
      }
      const conflict = error instanceof ApiError && [409, 410].includes(error.status);
      if (!isConnectionError(error) && !conflict) throw error;
      report(conflict ? '正在等待资料库接收视频…' : '连接不稳，正在准备续传…');
      if (++failures >= 8) throw new Error(conflict ? '视频正在上传，请稍后重试。' : connectionError);
      await retryDelay(failures);
    }
  }
}
