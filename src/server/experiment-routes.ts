import { randomUUID } from 'node:crypto';
import type { LibraryVideo } from '../contracts.js';
import { EXPERIMENTS_PATH } from '../experiments.js';
import type { ExperimentPairDetail, ExperimentState, ExperimentTrace } from '../experiments.js';
import { check, parseDraft, parseRevision, parseVote, strings } from './experiment-config.js';
import { anonymousReport } from './experiment-suggestions.js';
import { resumeOptions } from './experiment-resume.js';
import { fixedLocalSource } from './experiment-review.js';
import type { ExperimentRunner } from './experiment-runner.js';
import { publicDetail, publicVote, summary } from './experiment-store.js';
import type { Run } from './experiment-store.js';
import type { History } from './history.js';
import { HttpError, isJson, jsonBody, notFound, reject, send } from './http.js';
import type { WebRequest } from './http.js';

export { anonymousReport };

function trace(history: History, run: Run, trialId: string): ExperimentTrace {
  if (run.status !== 'sealed') throw new HttpError(409, '整批定稿后才能查看中间产物。');
  const trial = run.trials.find(item => item.id === trialId);
  if (!trial) throw new HttpError(404, '找不到该次运行。');
  const job = history.getJob(trialId);
  const steps: ExperimentTrace['steps'] = [];
  for (const stage of job?.planProgress?.stages ?? []) {
    const final = stage.materialId && history.stageFinal(stage.reusedFrom ?? trialId, stage.materialId, stage);
    steps.push({ label: stage.label, reused: !!(stage.reusedFrom || trial.reused), content: final ? final.text : stage.reason ?? '没有交稿。' });
  }
  function reviews(id: string, localOnly = false) {
    const reused = localOnly || !!trial?.reused;
    const item = id === trialId ? job : history.getJob(id);
    for (const session of item?.sessions ?? []) {
      if (session.stage !== 'synthesizing' || (localOnly && !session.label.includes('局部速评'))) continue;
      const detail = history.getSession(id, session.id);
      if (!detail) continue;
      const published = detail.videoReview?.published;
      steps.push({ label: session.label, reused, content: published ? JSON.stringify(published, null, 2)
        : detail.reply || detail.error || '没有交稿。' });
      for (const [index, round] of (detail.videoReview?.rounds ?? []).entries()) {
        const label = (round.role === 'grammar' ? '文法审查' : '事实审查') + ' · ' + (index + 1);
        const { draft, findings, grammarFindings, error, blocked } = round;
        steps.push({ label, reused, content: JSON.stringify({ draft, findings, grammarFindings, error, blocked }, null, 2) });
      }
    }
  }
  const localId = fixedLocalSource(history, trialId);
  if (localId) reviews(localId, true);
  reviews(trialId);
  if (trial.error) steps.push({ label: '运行失败', content: trial.error });
  return { steps };
}

function state(runner: ExperimentRunner): ExperimentState {
  const { history, store } = runner;
  const videos: LibraryVideo[] = [];
  for (let page = 1; ; page++) {
    const result = history.library.list(page, '');
    videos.push(...result.items);
    if (!result.hasNext) break;
  }
  const runs = store.list().map(run => run.status === 'running' ? summary(runner.read(run.id)) : run);
  return { videos, sets: store.sets(), runs, models: history.models.read() };
}

export async function experimentRequest({ req, res, url, sameOrigin }: WebRequest, runner: ExperimentRunner) {
  const { store, isolated } = runner;
  const route = url.pathname.slice(EXPERIMENTS_PATH.length);
  const match = route.match(/^\/runs\/([a-f0-9-]+)(?:\/([a-z]+)(?:\/([a-f0-9-]+))?)?$/);
  if (req.method === 'GET' || req.method === 'HEAD') {
    if (!route) return send(res, 200, state(runner));
    if (!match) return notFound(res);
    const [, id, action, key] = match;
    const run = runner.read(id);
    if (!action) return send(res, 200, publicDetail(run, run.status === 'ready' ? store.drafts(id) : undefined));
    if (action === 'resume' && !key) return send(res, 200, resumeOptions(run, store, isolated));
    if (action === 'trials') return send(res, 200, trace(isolated, run, key));
    const pair = run.tickets.find(ticket => ticket.id === key);
    if (!pair || (run.status !== 'ready' && run.status !== 'sealed')) return notFound(res);
    if (action === 'suggest') return send(res, 200, store.reviewState(id, pair.id).suggestion ?? null);
    if (action === 'video') {
      const video = run.set.videos.find(video => video.id === pair.videoId)!;
      const digest = isolated.sourceDigest(pair.leftId);
      if (!digest || digest !== isolated.sourceDigest(pair.rightId)
        || !await runner.source(run, pair.videoId).stream(req, res, 'upload', video.mime, digest)) {
        throw new HttpError(409, '无法核对评测时的原片版本。');
      }
      return;
    }
    if (action !== 'pairs') return notFound(res);
    const detail: ExperimentPairDetail = {
      id: pair.id, videoId: pair.videoId, vote: publicVote(pair.vote), ...store.reviewState(id, pair.id),
      ...(run.status === 'sealed' ? { leftId: pair.leftId, rightId: pair.rightId } : {}),
      left: anonymousReport(isolated.savedReport(pair.leftId)), right: anonymousReport(isolated.savedReport(pair.rightId)),
      videoUrl: EXPERIMENTS_PATH + '/runs/' + id + '/video/' + pair.id,
    };
    return send(res, 200, detail);
  }
  if (req.method !== 'POST') return notFound(res);
  if (!sameOrigin) reject(403, '请从本机测试台提交。');
  if (!isJson(req)) reject(415, '请提交 JSON。');
  const data = await jsonBody(req, 64 * 1024, '实验配置过大。', '无效的实验配置。');
  const count = (trialId: string) => anonymousReport(isolated.savedReport(trialId)).problems.length;
  if (route === '/sets') {
    check(typeof data?.name === 'string' && data.name.trim() && data.name.trim().length <= 60, '请输入 1 至 60 字的测试集名称。');
    const ids = strings(data.videoIds, 100, 128);
    check(ids.length, '请至少选择一段录像。');
    const videos: LibraryVideo[] = [];
    for (const id of ids) {
      const video = await runner.history.library.available(id);
      if (!video) throw new HttpError(404, '选中的录像不在资料库。');
      videos.push(video);
    }
    store.addSet({ id: randomUUID(), name: data.name.trim(), createdAt: Date.now(), videos });
  } else if (route === '/runs') await runner.submit(data);
  else if (match) {
    const [, id, action, key] = match;
    if (key) {
      if (action === 'draft') {
        const result = store.draft(id, key, parseRevision(data?.revision), parseDraft(data?.draft), count);
        return send(res, 200, result);
      }
      if (action === 'suggest') return send(res, 200, runner.suggestions.request(id, key));
      return notFound(res);
    }
    if (action === 'cancel') runner.cancel(id);
    else if (action === 'resume') {
      const ids = strings(data?.videoIds, 100, 128);
      check(ids.length, '请选择至少一段有失败项的录像。');
      await runner.resume(id, ids);
    } else if (action === 'vote') {
      store.review(id, parseVote(data), count, data?.revision === undefined ? undefined : parseRevision(data.revision));
    } else if (action === 'seal') store.review(id);
    else return notFound(res);
  } else return notFound(res);
  send(res, 200, state(runner));
}
