import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { dirname, join } from 'node:path';
import { isModelId, PUBLISHED_PLANS_PATH, TESTBENCH_PATH, VIDEO_LIBRARY_PATH } from '../contracts.js';
import { EXPERIMENTS_PATH } from '../experiments.js';
import { experimentRequest } from './experiment-routes.js';
import { openExperiments } from './experiment-runner.js';
import { openAnalysisQueue } from './analysis-queue.js';
import { renderCampaign } from './campaign-render.js';
import { campaignRoutes } from './campaign-routes.js';
import { config, root } from './config.js';
import { lockDataDirectory } from './data-lock.js';
import { History } from './history.js';
import { historyRoutes } from './history-routes.js';
import { homePlanChoices } from './home-plan.js';
import { notFound, send, sendError, webRequest } from './http.js';
import { issueRoutes, shareEndpoint } from './issue-routes.js';
import { jobRoutes } from './job-routes.js';
import { libraryRoutes } from './library-routes.js';
import { loadPages } from './pages.js';
import { publicReviewAngles } from './personas.js';
import { settingsRoutes } from './settings-routes.js';
import { prepareTailnet } from './tailnet.js';
import { PromptfooConfig } from './testbench-promptfoo.js';
import { testbenchRequest } from './testbench-routes.js';

const host = '127.0.0.1';
const portFlag = process.argv.indexOf('--port', 2);
const requestedPort = portFlag < 0 ? process.env.TOTOLOOK_PORT ?? '4380' : process.argv[portFlag + 1] ?? '';
if (!/^\d+$/.test(requestedPort) || Number(requestedPort) > 65_535) throw new Error('TOTOLOOK_PORT 无效。');
const port = Number(requestedPort);
const dev = process.argv.includes('--dev');
const launcher = process.env.PLAYFEEL_INSTANCE;
let autoPort = Boolean(launcher && !dev && process.env.PLAYFEEL_AUTO_PORT === '1');
if (dev && process.argv.includes('--tailnet')) throw new Error('调优模式仅支持本机访问。');
const promptfooPort = process.env.TOTOLOOK_PROMPTFOO_PORT ?? '15500';
if (dev && (!/^\d+$/.test(promptfooPort) || Number(promptfooPort) < 1 || Number(promptfooPort) > 65_535)) {
  throw new Error('TOTOLOOK_PROMPTFOO_PORT 必须是 1 到 65535 之间的端口。');
}
if (!isModelId(config.model)) throw new Error('TOTOLOOK_MODEL 必须是完整的模型 ID。');
const share = shareEndpoint();
const tailnet = process.argv.includes('--tailnet') ? await prepareTailnet() : undefined;
let serveProcess: ChildProcess | undefined;

const historyPath = process.env.TOTOLOOK_HISTORY_PATH || join(root, '.cache', 'history.sqlite');
lockDataDirectory(historyPath);
const history = new History(historyPath, dev);
const library = history.library;
const promptfoo = dev ? new PromptfooConfig(historyPath, library) : undefined;
const pages = await loadPages(history, `http://${host}:${promptfooPort}/setup`);
const shutdown = new AbortController();
await library.normalize(shutdown.signal);
await history.testbench?.recover();
const queue = await openAnalysisQueue(history, dirname(historyPath), shutdown.signal);
const experiments = dev ? await openExperiments(history, shutdown.signal) : undefined;
const jobs = jobRoutes(history, queue, shutdown.signal);
const records = historyRoutes(history, queue, shutdown.signal);
const issues = await issueRoutes(history, queue.videos, shutdown.signal, share?.url.origin ?? tailnet?.url.origin);
const campaign = campaignRoutes(history, queue.videos, shutdown.signal, renderCampaign);
const videos = libraryRoutes(library, shutdown.signal);
const settings = settingsRoutes(history);

function under(path: string, base: string) {
  return path === base || path.startsWith(base + '/');
}

async function serve(req: IncomingMessage, res: ServerResponse, readOnly: boolean) {
  try {
    const request = webRequest(req, res, host, readOnly ? share?.url : tailnet?.url);
    const path = request.url.pathname;
    if (path.startsWith('/issues/')) return await issues.view(request);
    if (readOnly) {
      if (path === '/issue-view.css' || path === '/brand/mark.svg') return await pages(request);
      return notFound(res);
    }
    if (path === '/api/launcher' && req.method === 'HEAD' && launcher && /^[a-f0-9-]{36}$/.test(launcher)) {
      res.writeHead(204, { 'X-Playfeel-Instance': launcher });
      res.end();
      return;
    }
    if (under(path, '/api/issue-pages')) return await issues.manage(request);
    if (!path.startsWith('/api/')) return await pages(request);
    if (under(path, VIDEO_LIBRARY_PATH)) return await videos(request);
    if (under(path, '/api/jobs')) return await jobs(request);
    if (under(path, '/api/history')) return await records(request);
    if (under(path, '/api/campaign')) return await campaign(request);
    if (experiments && under(path, EXPERIMENTS_PATH)) return await experimentRequest(request, experiments);
    if (history.testbench && promptfoo && under(path, TESTBENCH_PATH)) {
      return await testbenchRequest(request, history.testbench, promptfoo, library, shutdown.signal);
    }
    if (req.method === 'GET' && path === PUBLISHED_PLANS_PATH) return send(res, 200, homePlanChoices(history));
    if (req.method === 'GET' && path === '/api/personas') return send(res, 200, publicReviewAngles);
    const handler = settings(request);
    if (handler) return await handler;
    return notFound(res);
  } catch (error) {
    sendError(req, res, error);
  }
}

const server = createServer({ requestTimeout: 30 * 60_000 }, (req, res) => serve(req, res, false));
const shares = share && createServer((req, res) => serve(req, res, true));

function listenFailed(error: NodeJS.ErrnoException) {
  if (error.code === 'EADDRINUSE' && !server.listening && autoPort) {
    autoPort = false;
    server.listen(0, host);
    return;
  }
  console.error(error.code === 'EADDRINUSE' && !server.listening && !dev
    ? `端口 ${port} 正在使用。请运行 npm start -- --port 0 自动选择空闲端口。`
    : error.message);
  process.exitCode = 1;
  close();
}

server.on('error', listenFailed);
shares?.on('error', listenFailed);
if (process.platform === 'win32' && !dev) {
  const { listenForStop } = await import('./windows-runtime.js');
  listenForStop(root, close);
}

server.listen(port, host, () => {
  const address = server.address();
  if (!address || typeof address === 'string') return;
  if (share && shares) {
    shares.listen(share.port, host, () => {
      const endpoint = shares.address();
      if (endpoint && typeof endpoint !== 'string') console.log('Playfeel 问题页  http://' + host + ':' + endpoint.port);
    });
  }
  const localUrl = 'http://' + host + ':' + address.port;
  console.log('Playfeel 游感  ' + localUrl);
  if (!dev) console.log('打开上方地址，点「评测设置」检查环境，或先看评测示例。按 Ctrl+C 停止服务。');
  process.send?.({ service: 'totolook', port: address.port });
  queue.start();
  experiments?.start();
  if (!tailnet) return;
  serveProcess = spawn(tailnet.command, ['serve', `--https=${tailnet.port}`, localUrl], { stdio: 'inherit' });
  serveProcess.once('error', error => serveFailed(error.message));
  serveProcess.once('exit', (code, signal) => serveFailed(String(signal ?? code)));
});

function serveFailed(detail: string) {
  if (shutdown.signal.aborted) return;
  console.error(`Tailscale Serve 已退出（${detail}）。`);
  process.exitCode = 1;
  close();
}

function close() {
  if (shutdown.signal.aborted) return;
  shutdown.abort();
  serveProcess?.kill();
  shares?.close();
  shares?.closeAllConnections();
  server.close();
  server.closeAllConnections();
}

process.once('SIGINT', close);
process.once('SIGTERM', close);
if (process.send) {
  process.once('disconnect', close);
  process.channel?.unref();
}
