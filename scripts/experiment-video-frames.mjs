import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';

const run = promisify(execFile);
const scale = size => "scale=w='min(iw," + size + ")':h='min(ih," + size + ")':force_original_aspect_ratio=decrease";

export function citedFrames(text) {
  return [...text.matchAll(/#(\d+)(?:\s*[-–—~～至]\s*#?(\d+))?/g)].flatMap(([, start, end]) =>
    end === undefined ? [Number(start)] : [Number(start), Number(end)]);
}

function number(value) {
  if (value === null || value === undefined || value === '') return NaN;
  return Number(value);
}

const probeArgs = ['-v', 'error', '-protocol_whitelist', 'file,pipe', '-format_whitelist', 'mov', '-select_streams', 'V:0'];
const longDecodeMs = 15 * 60_000;
const frameLimit = 250_000;
const h264ReorderLimit = 16;

async function scanRows(video, signal, packets, timeout, read) {
  const child = spawn(process.env.TOTOLOOK_FFPROBE || 'ffprobe', [
    ...probeArgs, packets ? '-show_packets' : '-show_frames', '-show_entries',
    packets ? 'packet=pts,dts,duration,size,flags:packet_side_data=' : 'frame=best_effort_timestamp,duration,pkt_duration:frame_side_data=',
    '-of', 'compact', video,
  ], { signal, timeout, stdio: ['ignore', 'pipe', 'pipe'] });
  const rows = createInterface({ input: child.stdout });
  let failed = false;
  let count = 0;
  child.stderr.on('data', () => { if (packets) failed = true; });
  rows.on('line', row => {
    if (!row || failed) return;
    if (++count > frameLimit || !read(row)) {
      failed = true;
      child.kill();
    }
  });
  const [code] = await once(child, 'close');
  signal?.throwIfAborted();
  if (code !== 0 || failed) throw new Error('无法读取录像的时间轴。');
}

async function packetFrames(video, signal, stream, format, timeUs) {
  const count = number(stream.nb_frames);
  const start = number(stream.start_pts);
  const duration = number(stream.duration_ts);
  if (stream.codec_name !== 'h264' || stream.codec_tag_string !== 'avc1' || stream.is_avc !== 'true'
    || stream.field_order !== 'progressive' || !/^(?:isom|iso[2-9]|avc1|mp4[12]|dash)$/.test(format?.tags?.major_brand)
    || !Number.isSafeInteger(count) || count < 1 || count > frameLimit || !Number.isSafeInteger(start)
    || !Number.isSafeInteger(duration) || duration <= 0 || !Number.isSafeInteger(start + duration)) return;

  const frames = [];
  let nextDts;
  let total = 0;
  await scanRows(video, signal, true, 90_000, row => {
    const packet = /^packet\|pts=(-?\d+)\|dts=(-?\d+)\|duration=(\d+)\|size=[1-9]\d*\|flags=([K_]_{1,2})$/.exec(row);
    if (!packet || frames.length >= count) return false;
    const pts = number(packet[1]);
    const dts = number(packet[2]);
    const length = number(packet[3]);
    if (!Number.isSafeInteger(pts) || pts < start || pts >= start + duration
      || !Number.isSafeInteger(dts) || dts > pts || !Number.isSafeInteger(length) || length <= 0) return false;
    if (frames.length ? dts !== nextDts : pts !== start || !packet[4].startsWith('K')) return false;
    nextDts = dts + length;
    total += length;
    frames.push({ frame: frames.length, pts, timeUs: timeUs(pts), duration: length });
    return true;
  });
  if (frames.length !== count || total !== duration) return;
  frames.sort((a, b) => a.pts - b.pts);
  for (const [index, item] of frames.entries()) {
    if (Math.abs(item.frame - index) > h264ReorderLimit || !Number.isSafeInteger(item.timeUs) || item.timeUs < 0
      || (index > 0 && item.timeUs <= frames[index - 1].timeUs)) return;
    item.frame = index;
  }
  const last = frames.at(-1);
  if (Math.abs(last.pts + last.duration - start - duration) >= last.duration) return;
  return frames;
}

async function videoTimeline(video, signal) {
  const { stdout } = await run(process.env.TOTOLOOK_FFPROBE || 'ffprobe', [
    ...probeArgs, '-show_entries',
    'stream=index,time_base,start_pts,duration_ts,codec_name,codec_tag_string,is_avc,field_order,nb_frames:format=start_time,duration:format_tags=major_brand',
    '-of', 'json', video,
  ], { signal, timeout: 20_000, maxBuffer: 1024 * 1024 });
  const { streams, format } = JSON.parse(stdout);
  const stream = streams?.[0];
  const [numerator, denominator] = (stream?.time_base ?? '').split('/').map(Number);
  const timeBase = numerator / denominator;
  if (!Number.isSafeInteger(stream?.index) || !(timeBase > 0 && Number.isFinite(timeBase))) {
    throw new Error('录像没有可定位的画面。');
  }
  const origin = number(format?.start_time);
  const start = Number.isFinite(origin) ? origin : (number(stream.start_pts) || 0) * timeBase;
  const timeUs = pts => Math.round((pts * timeBase - start) * 1_000_000);
  const durationSeconds = number(stream.duration_ts) * timeBase;
  const long = durationSeconds >= 1800 || number(format?.duration) >= 1800;
  const indexed = durationSeconds >= 1800 && durationSeconds <= 7200
    && await packetFrames(video, signal, stream, format, timeUs).catch(() => signal?.throwIfAborted());
  const ptsCounts = indexed ? undefined : new Map();
  const byIndex = indexed || [];
  if (!indexed) {
    const scanTimeout = long ? longDecodeMs : durationSeconds > 600 || number(format?.duration) > 600 ? 180_000 : 60_000;
    await scanRows(video, signal, false, scanTimeout, row => {
      if (row !== 'frame' && !row.startsWith('frame|')) return false;
      const pts = number(row.match(/\|best_effort_timestamp=(-?\d+)/)?.[1]);
      if (!Number.isSafeInteger(pts)) {
        byIndex.push(undefined);
        return true;
      }
      const duration = number(row.match(/\|duration=(\d+)/)?.[1] ?? row.match(/\|pkt_duration=(\d+)/)?.[1]);
      ptsCounts.set(pts, (ptsCounts.get(pts) ?? 0) + 1);
      byIndex.push({ frame: byIndex.length, pts, timeUs: timeUs(pts), duration });
      return true;
    });
  }
  const byTime = indexed || byIndex.filter(Boolean).sort((a, b) => a.timeUs - b.timeUs || a.frame - b.frame);
  const last = byTime.at(-1);
  if (!last) throw new Error('录像没有可定位的画面。');
  const streamEnd = timeUs(number(stream.start_pts) + number(stream.duration_ts));
  const formatEnd = Math.round(number(format?.duration) * 1_000_000);
  const endUs = last.duration > 0 ? timeUs(last.pts + last.duration)
    : streamEnd > last.timeUs ? streamEnd : formatEnd > last.timeUs ? formatEnd : last.timeUs + 1;
  return { stream: stream.index, byIndex, byTime, ptsCounts, endUs, long };
}

export async function videoFrameTimes(video, signal) {
  const timeline = await videoTimeline(video, signal);
  return timeline.byIndex.map(item => item?.timeUs);
}

function locate(timeline, target) {
  if ('frame' in target) return timeline.byIndex[target.frame];
  if (target.timeUs >= timeline.endUs) return;
  let start = 0;
  let end = timeline.byTime.length;
  while (start < end) {
    const middle = Math.floor((start + end) / 2);
    if (timeline.byTime[middle].timeUs <= target.timeUs) start = middle + 1;
    else end = middle;
  }
  return timeline.byTime[start - 1];
}

async function decodeFrame(video, timeline, frame, signal, detailed) {
  async function extract(seek, filter) {
    const { stdout } = await run(process.env.TOTOLOOK_FFMPEG || 'ffmpeg', [
      '-nostdin', '-v', 'error', '-protocol_whitelist', 'file,pipe', '-format_whitelist', 'mov',
      ...seek, '-i', video, '-map', '0:' + timeline.stream, '-filter_threads', '1',
      '-vf', filter + ',' + scale(detailed ? 1280 : 960), '-frames:v', '1', '-fps_mode', 'passthrough',
      '-an', '-sn', '-dn', '-c:v', 'mjpeg', '-q:v', '5', '-threads:v', '1', '-f', 'image2pipe', 'pipe:1',
    ], { signal, timeout: timeline.long && !seek.length ? longDecodeMs : 45_000, maxBuffer: detailed ? 1_400_000 : 750_000, encoding: 'buffer' });
    return stdout;
  }
  if (!timeline.ptsCounts || timeline.ptsCounts.get(frame.pts) === 1) {
    const seconds = frame.timeUs / 1_000_000;
    const seek = seconds > 1 ? ['-ss', (seconds - 1).toFixed(6)] : [];
    const image = await extract(['-copyts', ...seek], 'select=eq(pts\\,' + frame.pts + ')');
    if (image.length) return image;
  }
  return extract([], 'select=eq(n\\,' + frame.frame + ')');
}

function seconds(timeUs) {
  return (timeUs / 1_000_000).toFixed(6).replace(/0{1,3}$/, '') + 's';
}

export function createFrameReader(video, readText) {
  let pendingTimeline;
  return async function readFrames(targets, signal) {
    const content = [];
    const frames = [];
    let timeline;
    try {
      pendingTimeline ??= videoTimeline(video, signal).catch(error => {
        pendingTimeline = undefined;
        throw error;
      });
      timeline = await pendingTimeline;
    } catch {
      signal?.throwIfAborted();
    }
    const captured = new Map();
    const labels = [];
    for (const target of targets) {
      signal?.throwIfAborted();
      const name = 'frame' in target ? '帧号 ' + target.frame : seconds(target.timeUs);
      const item = timeline && locate(timeline, target);
      let image;
      if (item) {
        try {
          if (!captured.has(item.frame)) captured.set(item.frame, decodeFrame(video, timeline, item, signal, Boolean(readText)));
          image = await captured.get(item.frame);
        } catch {
          signal?.throwIfAborted();
        }
      }
      if (!image?.length) {
        const error = !timeline ? '无法读取录像的时间轴。' : item ? '该帧解码失败。' : '该位置没有可用画面。';
        content.push({ type: 'text', text: name + ' · ' + error });
        frames.push({ status: 'failed', target, error });
        continue;
      }
      const { frame, timeUs } = item;
      content.push({ type: 'text', text: name + ' → 帧号 ' + frame + ' · ' + seconds(timeUs) },
        { type: 'image', mimeType: 'image/jpeg', data: image.toString('base64') });
      if (readText) labels.push({ label: content.at(-2), image, frame });
      frames.push({ status: 'complete', target, frame, timeUs });
    }
    async function annotate() {
      while (labels.length) {
        signal?.throwIfAborted();
        const { label, image, frame } = labels.shift();
        try {
          const text = await readText(image, frame, signal);
          if (text) label.text += '\n' + text;
        } catch {
          signal?.throwIfAborted();
        }
      }
    }
    if (labels.length) await Promise.all([annotate(), annotate()]);
    return { content, details: { totolookFrames: { version: 1, frames } },
      isError: frames.every(frame => frame.status === 'failed') };
  };
}
