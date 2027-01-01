const reviewFrameLimit = 36;

function referenceFrames(task) {
  if (typeof task !== 'string') return;
  try {
    const { problems } = JSON.parse(task.slice(task.indexOf('{')));
    const references = problems.flatMap(row => [...row.videoFrames, ...row.citations.map(item => item.frame)]);
    if (references.length && references.every(frame => Number.isSafeInteger(frame) && frame >= 0)) {
      return [...new Set(references)].sort((a, b) => a - b);
    }
  } catch {}
}

export function timeLeft(target) {
  const seconds = Math.ceil((target - Date.now()) / 1000);
  return seconds > 0 ? '距整份报告目标约 ' + seconds + ' 秒。' : '已到整份报告目标时间。';
}

function reviewStatus({ remaining, seen, references, rechecks }, target) {
  const read = '已读帧号：' + ([...seen].join('、') || '无') + '。';
  const stop = '停止取帧，缺乏依据的项目标为 insufficient，现在用 yield 提交完整裁决。';
  if (!references) {
    return '本轮审查还可取 ' + remaining + ' / ' + reviewFrameLimit + ' 帧。' + read
      + (remaining ? '优先复用已有画面，证据充足时直接用 yield 交稿。' : stop);
  }
  const missing = references.filter(frame => !seen.has(frame));
  if (!target) {
    const coverage = missing.length ? '尚未读到的引用帧：' + missing.join('、') + '。' : '直接引用帧均已读到。';
    const next = missing.length ? '优先补齐能核实判断的引用帧。' : '核对必要的前后画面和反例，证据充足就用 yield 交稿。';
    return '本轮审查还可取 ' + remaining + ' / ' + reviewFrameLimit + ' 帧。' + read + coverage
      + (remaining ? (rechecks ? '已复看 ' + rechecks + ' 张画面，避免逐张重读。' : '') + next : stop);
  }
  const progress = timeLeft(target) + read + (missing.length ? '尚未读到的引用帧：' + missing.join('、') + '。' : '全部引用帧均已读到。');
  if (!remaining) return progress + stop;
  const limit = remaining < missing.length + 5 ? '本轮最多再取 ' + remaining + ' 帧。' : '';
  if (missing.length) return progress + '优先读缺少的引用帧，每组最多 5 帧。' + limit;
  const extra = seen.size - references.length;
  if (rechecks) return progress + '已复看 ' + rechecks + ' 张画面。停止逐张重读。没有能改变裁决的具体疑点时直接 yield。' + limit;
  if (extra) return progress + '另读过 ' + extra + ' 个不同帧位。请直接 yield，除非仍缺少能改变裁决的必要画面。' + limit;
  return progress + '请核对反例。只为具体疑点补查新帧。完成必要核对后直接 yield。' + limit;
}

export function createReviewReader(readFrames, target, wholeGame = false) {
  const rounds = new Map();
  return async (sessionId, targets, signal, task) => {
    const round = rounds.get(sessionId) ?? {
      remaining: reviewFrameLimit, seen: new Set(), references: (target || wholeGame) && referenceFrames(task), rechecks: 0,
    };
    const status = () => reviewStatus(round, target);
    if (targets.length > round.remaining) throw new Error('本批超出审查预算，未取帧。' + status());
    if (target && targets.length > 1 && targets.every(item => round.seen.has(item.frame))) {
      throw new Error('整批帧位重复，未取帧。看不清时请单独复查该帧或读相邻帧。' + status());
    }
    rounds.set(sessionId, round);
    round.remaining -= targets.length;
    const result = await readFrames(targets, signal);
    for (const item of result.details.totolookFrames.frames) {
      if (item.status !== 'complete') continue;
      if (round.seen.has(item.frame)) round.rechecks++;
      round.seen.add(item.frame);
    }
    result.content.push({ type: 'text', text: status() });
    return result;
  };
}
