import { access, mkdir } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const transientStatuses = new Set([429, 500, 502, 503, 504]);
export const retryLimit = 2;

export async function withRoundLock(directory, action) {
  await access(directory);
  const locks = join(dirname(directory), '.locks');
  await mkdir(locks, { recursive: true, mode: 0o700 });
  const lock = new DatabaseSync(join(locks, basename(directory) + '.sqlite'));
  try {
    try {
      lock.exec('PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE');
    } catch (error) {
      if (error.errcode === 5 || error.errcode === 6) throw Error('原轮正在执行补跑、复评或恢复，请等待完成。');
      throw error;
    }
    return await action();
  } finally {
    lock.close();
  }
}

export function hasOutput(generation) {
  return !generation?.error && typeof generation?.output === 'string' && Boolean(generation.output.trim());
}

function canRetry({ error, generationFailure } = {}) {
  if (!error) return false;
  if (generationFailure) return generationFailure.kind === 'timeout'
    || (generationFailure.kind === 'http' && transientStatuses.has(generationFailure.httpStatus));
  return ['OMP 请求超时。', '模型请求受限，请稍后重试。', '模型网关返回 HTTP 502，请稍后重试。',
    '模型连接保活超时（HTTP 502），请稍后重试。'].includes(error);
}

const key = (videoId, model) => videoId + ':' + model;

export function combinations(row) {
  const attempts = new Map();
  for (const batch of row.retries) {
    for (const generation of batch.generations) {
      if (!generation.generationStarted) continue;
      const id = key(generation.videoId, generation.model);
      if (!attempts.has(id)) attempts.set(id, []);
      attempts.get(id).push({ batchId: batch.id, generation });
    }
  }
  return row.materials.flatMap(material => (material.generations ?? [material]).map(original => {
    const videoId = material.video.id;
    const model = original.model ?? 'g1';
    const history = attempts.get(key(videoId, model)) ?? [];
    const repair = hasOutput(original) ? undefined : history.find(item => hasOutput(item.generation));
    return { videoId, model, original, history, repair };
  }));
}

export function retryReason({ original, history, repair }) {
  if (hasOutput(original) || repair) return 'has-output';
  if (history.length >= retryLimit) return 'retry-limit';
  const latest = history.at(-1)?.generation ?? original;
  return canRetry(latest) ? undefined : 'failure-not-retryable';
}

function validScore(rating) {
  return !rating?.error && Number.isInteger(rating?.score) && rating.score >= 0 && rating.score <= 100;
}

function scoreStatus(ratings, threshold) {
  if (!ratings.every(validScore)) return 'incomplete';
  return ratings.every(rating => rating.score > threshold) ? 'passed' : 'failed';
}

export function completion(row, threshold) {
  const replays = row.rescores.flatMap(batch => (batch.ratings ?? []).filter(rating => rating.sourceRetryId && validScore(rating))
    .map(rating => ({ ...rating, sourceBatchId: batch.id })));
  const items = combinations(row).map(({ videoId, model, original, history, repair }) => {
    const output = repair?.generation ?? original;
    const generated = hasOutput(output);
    const initialStatus = hasOutput(original) ? scoreStatus(original.ratings, threshold) : 'incomplete';
    const ratings = output.ratings.map(rating => {
      if (generated && validScore(rating)) return { scorer: rating.scorer, score: rating.score, sourceBatchId: repair?.batchId };
      const replay = repair && replays.find(item => item.videoId === videoId && item.model === model
        && item.sourceRetryId === repair.batchId && item.scorer === rating.scorer);
      return { scorer: rating.scorer, score: replay ? replay.score : null, sourceBatchId: replay ? replay.sourceBatchId : repair?.batchId };
    });
    return { videoId, model, generated, initialStatus, status: generated ? scoreStatus(ratings, threshold) : 'incomplete',
      retryAttempts: history.length, generationBatchId: repair?.batchId, ratings,
      retryBlocked: retryReason({ original, history, repair }) };
  });
  const promptStatus = scoreStatus(row.promptRatings ?? [], threshold);
  const initial = { status: row.status, completed: items.filter(item => item.initialStatus !== 'incomplete').length, total: items.length };
  const completed = items.filter(item => item.status !== 'incomplete').length;
  const repaired = items.some(item => item.generationBatchId);
  let status = initial.status;
  if (repaired) {
    if (completed < items.length || promptStatus === 'incomplete') status = 'incomplete';
    else status = promptStatus === 'passed' && items.every(item => item.status === 'passed') ? 'passed' : 'failed';
  }
  return { initial, effective: { status, completed, total: items.length }, combinations: items,
    retryGenerationCalls: items.reduce((total, item) => total + item.retryAttempts, 0),
    pendingRetryIds: row.retries.filter(batch => !batch.importedAt).map(batch => batch.id) };
}

export function verification(row, progress, historicalSource) {
  const source = row.verificationSource ?? historicalSource;
  const passed = progress.initial.status === 'passed';
  const qualified = row.operation === 'verify' && source?.eligible === true;
  const accepted = qualified && passed && source.firstPass;
  return { eligible: progress.effective.status === 'passed', sourceEligible: row.operation === 'verify' ? qualified : undefined,
    status: row.operation !== 'verify' ? 'not-run' : qualified ? row.status : 'diagnostic',
    cleanPasses: passed ? accepted ? 2 : 1 : 0, accepted: Boolean(accepted) };
}
