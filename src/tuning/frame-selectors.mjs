const limit = 12;

export function videoReadPath(path) {
  if (typeof path !== 'string') return;
  const match = /^(.*?\.mp4)(?::([^/]+))?$/.exec(path);
  if (match) return { file: match[1], selector: match[2] };
}

function batchCount({ frames, times, range }) {
  return [frames, times, range].filter(value => value !== undefined).length;
}

export function hasBatchSelectors(input) {
  return batchCount(input) > 0;
}

function timeTarget(selector) {
  const text = typeof selector === 'string' ? selector : '';
  const clock = /^(?:(\d{1,2}):)?(\d{1,2}):(\d{2}(?:\.\d+)?)$/.exec(text);
  const units = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?$/.exec(text);
  const parts = clock ?? units;
  const timeUs = text && parts && Math.round(((+parts[1] || 0) * 3600 + (+parts[2] || 0) * 60 + (+parts[3] || 0)) * 1_000_000);
  if (!Number.isSafeInteger(timeUs)) throw new Error('请输入带单位或时钟格式的录像时间，例如 2s 或 00:02。');
  return { timeUs };
}

export function frameTargets(selector, input) {
  const batches = batchCount(input);
  if (batches === 0) {
    if (selector === undefined || selector === 'transcript') return;
    if (!/^\d+$/.test(selector)) return [timeTarget(selector)];
    const frame = Number(selector);
    if (!Number.isSafeInteger(frame)) throw new Error('帧号超出可用范围。');
    return [{ frame }];
  }
  if (selector !== undefined || batches !== 1) {
    throw new Error('请只选择路径后缀、帧号列表、时间点列表或时间段中的一种读取方式。');
  }
  const { frames, times, range } = input;
  if (frames !== undefined) {
    if (!Array.isArray(frames) || frames.length < 1 || frames.length > limit) {
      throw new Error('每次请选择 1 到 12 个帧号。');
    }
    return Array.from(frames, frame => {
      if (!Number.isSafeInteger(frame) || frame < 0) throw new Error('帧号必须是非负安全整数。');
      return { frame };
    });
  }
  if (times !== undefined) {
    if (!Array.isArray(times) || times.length < 1 || times.length > limit) {
      throw new Error('每次请选择 1 到 12 个时间点。');
    }
    return times.map(timeTarget);
  }
  const start = timeTarget(range?.start).timeUs;
  const end = timeTarget(range?.end).timeUs;
  const step = timeTarget(range?.step).timeUs;
  if (start > end || step <= 0) throw new Error('时间段需要有效的起止时间和正数步长。');
  const count = Math.floor((end - start) / step) + 1;
  if (count > limit) throw new Error('每次最多可取 12 帧。请缩短时间段或增大步长。');
  return Array.from({ length: count }, (_, index) => ({ timeUs: start + index * step }));
}
