import { ANALYSIS_JOB_ID, LIBRARY_VIDEO_ID, TESTBENCH_PATH, VIDEO_READING_TEST } from '../contracts.js';
import { isJson, jsonBody, pageNumber, reject, send } from './http.js';
import type { WebRequest } from './http.js';
import type { VideoLibrary } from './library.js';
import { serveOmpExport } from './omp-export.js';
import { InputError } from './process.js';
import { respond } from './responses.js';
import type { Testbench } from './testbench.js';
import { testbenchFlows } from './testbench-flows.js';
import type { PromptfooConfig } from './testbench-promptfoo.js';
import { exportExperiment } from './tuning-export.js';

const idPattern = ANALYSIS_JOB_ID;
const validId = new RegExp('^' + idPattern + '$');
const testbenchImagePath = new RegExp('^' + TESTBENCH_PATH + '/materials/(' + idPattern + ')/images/(' + LIBRARY_VIDEO_ID + ')/(0|[1-9][0-9]*)\\.jpg$');
const testbenchExportPath = new RegExp('^' + TESTBENCH_PATH + '/runs/(' + idPattern + ')/sessions/(' + idPattern + ')/export$');

export async function testbenchRequest({ req, res, url, sameOrigin }: WebRequest, store: Testbench,
  promptfoo: PromptfooConfig, library: VideoLibrary, signal: AbortSignal) {
  const [group, id, resource, item, extra] = url.pathname.slice(TESTBENCH_PATH.length + 1).split('/');
  const method = req.method;
  const promptfooTest = group === 'promptfoo' && !resource && !item && !extra ? id || VIDEO_READING_TEST : undefined;
  if (promptfooTest && !testbenchFlows.has(promptfooTest)) return send(res, 404, { error: '找不到该测试项。' });
  if (method === 'GET') {
    let result: unknown;
    if (!group) result = store.state();
    if (promptfooTest) result = await promptfoo.read(promptfooTest);
    if (group === 'runs' && !resource) result = id ? await store.run(id) : store.runs();
    const imagePath = url.pathname.match(testbenchImagePath);
    if (imagePath) {
      const image = await store.image(imagePath[1], imagePath[2], Number(imagePath[3]));
      if (!image) return send(res, 404, { error: '找不到本次录像的证据截图。' });
      return respond(res, 'image/jpeg', image);
    }
    const session = url.pathname.match(testbenchExportPath);
    if (session) {
      const file = await store.sessionFile(session[1], session[2]);
      if (!file) return send(res, 404, { error: '找不到 OMP 原生会话记录。' });
      return await serveOmpExport(res, file, signal);
    }
    if (group === 'plans' && !id) result = store.plans.versions();
    if (group === 'plans' && id && resource && !item) result = store.plans.snapshot(id, Number(resource));
    if (group === 'plans' && id && resource && item === 'runs' && !extra) result = store.plans.runs(id, Number(resource));
    if (group === 'plan-runs' && id && !resource) result = store.plans.run(id);
    if ((group === 'descriptions' || group === 'materials') && id && !resource) result = await store.description(id);
    if (group === 'descriptions' && id && resource === 'rescore' && !item) result = store.rescoreOptions(id);
    if (group === 'shelves' && id && !item) {
      if (resource === 'videos') result = store.videos(id);
      if (resource === 'material-videos') result = store.materialVideos(id);
      if (resource === 'descriptions' || resource === 'materials') {
        const page = pageNumber(url);
        const raw = url.searchParams.get('snapshot');
        if (raw !== null && (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)))) throw new InputError('物料列表快照无效。');
        result = store.descriptions(id, page, url.searchParams.get('videoId'), url.searchParams.get('type'),
          raw === null ? undefined : Number(raw));
      }
    }
    return send(res, result === undefined ? 404 : 200, result ?? { error: '找不到测试台资源。' });
  }

  if (!sameOrigin) reject(403, '请从游感页面提交测试台操作。');
  if (promptfooTest && (method === 'POST' || method === 'PUT')) {
    if (!isJson(req)) reject(415, '测试台请求必须使用 JSON。');
    const body = await jsonBody(req, 2_000_000, '实验配置过大。', '实验配置无效。');
    return send(res, 200, await promptfoo.prepare(store, promptfooTest, body, method === 'PUT'));
  }
  if (group === 'shelves' && id && resource === 'videos' && item && !extra && (method === 'PUT' || method === 'DELETE')) {
    store.changeVideo(id, item, method === 'PUT');
    return send(res, 200, { saved: true });
  }
  if (group === 'experiment' && !id && method === 'POST' && isJson(req)) {
    return exportExperiment(res, store, library, await jsonBody(req, 1_000_000, '实验配置过大。', '实验配置无效。'));
  }
  const savePlan = group === 'plans' && !id && method === 'POST';
  const publishPlan = group === 'plans' && id === 'publish' && !resource && method === 'POST';
  const planRun = group === 'plan-runs' && id && validId.test(id) && !resource && method === 'PUT';
  const retryStage = group === 'plan-runs' && id && validId.test(id) && resource === 'retry' && !item && method === 'POST';
  if (savePlan || publishPlan || planRun || retryStage) {
    if (!isJson(req)) reject(415, '测试台请求必须使用 JSON。');
    const body = await jsonBody(req, savePlan ? 4_000_000 : 2048, '方案数据过长。', '方案数据无效。');
    if (savePlan) return send(res, 201, await store.plans.save(body));
    if (publishPlan) return send(res, 200, store.plans.publish(body));
    if (planRun) return send(res, 202, store.plans.start(id, body, signal));
    return send(res, 202, store.plans.retry(id, body, signal));
  }
  const createShelf = group === 'shelves' && !id && method === 'POST';
  const saveConfig = group === 'tests' && id && resource === 'config' && !item && method === 'PUT';
  const startRun = group === 'runs' && id && validId.test(id) && !resource && method === 'PUT';
  const retryRun = group === 'runs' && id && validId.test(id) && resource === 'retry'
    && item && validId.test(item) && extra && validId.test(extra) && method === 'PUT';
  const rescore = group === 'descriptions' && id && validId.test(id) && resource === 'rescore'
    && item && validId.test(item) && !extra && method === 'PUT';
  const review = group === 'materials' && id && validId.test(id) && (resource === 'revisions' || resource === 'cases')
    && item && validId.test(item) && extra === undefined && method === 'PUT';
  if (!review && !createShelf && !saveConfig && !startRun && !retryRun && !rescore) return send(res, 404, { error: '找不到测试台资源。' });
  if (!isJson(req)) reject(415, '测试台请求必须使用 JSON。');
  const body = await jsonBody(req, startRun ? 1_000_000 : 160_000, '测试台请求数据过长。', '测试台请求数据无效。');
  if (review) return send(res, 200, resource === 'revisions'
    ? await store.revise(id, item, body) : store.addGameplayCase(id, item, body));
  if (createShelf) return send(res, 201, store.createShelf(body?.name));
  if (startRun) return send(res, 202, await store.start(id, body, signal));
  if (retryRun) {
    const retry = store.retry(id, item, extra, signal);
    return send(res, retry ? 202 : 404, retry ?? { error: '找不到该测试结果。' });
  }
  if (rescore) {
    const batch = store.rescore(id, item, body, signal);
    return send(res, batch ? 202 : 404, batch ?? { error: '找不到测试台资源。' });
  }
  const saved = await store.saveConfig(id, body);
  return send(res, saved ? 200 : 404, saved ?? { error: '找不到该测试项。' });
}
