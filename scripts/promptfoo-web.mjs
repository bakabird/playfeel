import { readFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { extname } from 'node:path';
import { load } from 'js-yaml';
import { VIDEO_READING_TEST } from '../dist/contracts.js';
import { testbenchFlows } from '../dist/server/testbench-flows.js';
import { promptfooWorkbenchPath, readAppliedPromptfoo } from '../dist/tuning/promptfoo.js';

const host = '127.0.0.1';
const configPath = '/__totolook/revision';
const bridgePath = '/__totolook/setup.js';
const revisionHeader = 'x-totolook-promptfoo-revision';
const testHeader = 'x-totolook-promptfoo-test';
const upstreamHeaders = ['connection', 'keep-alive', 'proxy-connection', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade'];

function send(res, status, data, type = 'application/json; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(type.startsWith('application/json') ? JSON.stringify(data) : data);
}

function setupPage(path) {
  return path === '/setup' || path === '/setup/';
}

function readConfig(yaml) {
  const config = load(yaml, { maxAliases: 0 });
  if (!config || !Array.isArray(config.providers) || !Array.isArray(config.prompts) || !Array.isArray(config.tests)) {
    throw new Error('已应用的 YAML 缺少模型、提示词或用例。');
  }
  return config;
}

function safeHeaders(headers) {
  const connectionHeaders = (headers.connection ?? '').toLowerCase().split(',').map(header => header.trim());
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !upstreamHeaders.includes(name)
    && !connectionHeaders.includes(name) && !name.startsWith('access-control-') && name !== revisionHeader && name !== testHeader));
}

export async function createPromptfooWeb(historyPath) {
  const [html, bridge] = await Promise.all([
    readFile(new URL('../node_modules/promptfoo/dist/src/app/index.html', import.meta.url), 'utf8'),
    readFile(new URL('./promptfoo-setup.js', import.meta.url), 'utf8'),
  ]);
  if (!/<script type="module"/.test(html)) throw new Error('当前 Promptfoo 版本的 Setup 页面结构已更改。');
  let upstream;
  const upgraded = new Set();

  function allowed(req, checkOrigin = true) {
    const port = server.address()?.port;
    return [host + ':' + port, 'localhost:' + port].includes(req.headers.host) && req.url?.startsWith('/')
      && !req.url.startsWith('//') && (!checkOrigin || (req.headers['sec-fetch-site'] !== 'cross-site'
        && (!req.headers.origin || req.headers.origin === 'http://' + req.headers.host)));
  }

  function relay(req, res, body) {
    const headers = safeHeaders(req.headers);
    if (body !== undefined) {
      req.resume();
      delete headers['content-encoding'];
      headers['content-type'] = 'application/json';
      headers['content-length'] = Buffer.byteLength(body);
    } else if (req.headers['transfer-encoding']) {
      headers['transfer-encoding'] = req.headers['transfer-encoding'];
    }
    const forward = request({ host, port: upstream, path: req.url, method: req.method, headers }, response => {
      res.writeHead(response.statusCode, safeHeaders(response.headers));
      response.on('error', error => res.destroy(error));
      response.pipe(res);
    });
    forward.on('error', () => {
      if (!res.headersSent) send(res, 502, { error: '无法连接项目的 Promptfoo 服务。' });
      else res.destroy();
    });
    res.on('close', () => { if (!res.writableFinished) forward.destroy(); });
    if (body !== undefined) forward.end(body);
    else req.pipe(forward);
  }

  async function serve(req, res) {
    if (!allowed(req, false)) return send(res, 403, { error: '请通过本机地址打开项目的 Promptfoo。' });
    const { pathname, searchParams } = new URL(req.url, 'http://' + req.headers.host);
    const get = req.method === 'GET';
    if ((!get || pathname.startsWith('/__totolook/')) && !allowed(req)) {
      return send(res, 403, { error: '请从项目的 Promptfoo 页面提交操作。' });
    }
    const setupRun = req.method === 'POST' && pathname.replace(/\/$/, '') === '/api/eval/job'
      && (req.headers[revisionHeader] !== undefined || (req.headers.referer
        && /^http:\/\/(?:localhost|127\.0\.0\.1):\d+\/setup(?:[/?#]|$)/.test(req.headers.referer)));
    const testId = (setupRun ? req.headers[testHeader] : searchParams.get('test')) ?? VIDEO_READING_TEST;
    const scoped = setupRun || get && (pathname === configPath || setupPage(pathname));
    if (scoped && !testbenchFlows.has(testId)) return send(res, 404, { error: '找不到该测试项。' });
    const applied = () => readAppliedPromptfoo(promptfooWorkbenchPath(historyPath, testId));
    if (get && pathname === configPath) {
      const { revision } = await applied();
      return send(res, 200, { revision });
    }
    if (get && pathname === bridgePath) return send(res, 200, bridge, 'application/javascript; charset=utf-8');
    if (!upstream) return send(res, 503, { error: '项目的 Promptfoo 正在启动。' });
    const navigation = !/^\/(?:api|assets|socket\.io)(?:\/|$)/.test(pathname)
      && !extname(pathname) && req.headers.accept?.includes('text/html');
    if (get && (setupPage(pathname) || navigation)) {
      let state = null;
      if (setupPage(pathname)) {
        state = { revision: null, config: null };
        try {
          const { revision, yaml } = await applied();
          state.revision = revision;
          if (revision) state.config = readConfig(yaml);
        } catch {
          state.error = '无法载入已应用的 YAML。请在测试台检查配置后重试。';
        }
      }
      const data = JSON.stringify(state).replaceAll('<', '\\u003c');
      const head = `<script type="application/json" id="totolook-promptfoo-setup">${data}</script>\n<script src="${bridgePath}"></script>\n`;
      res.setHeader('Content-Security-Policy', `connect-src 'self' ws://${req.headers.host}`);
      return send(res, 200, html.replace('<script type="module"', () => head + '<script type="module"'), 'text/html; charset=utf-8');
    }
    if (setupRun) {
      const { revision, yaml } = await applied();
      if (!revision || req.headers[revisionHeader] !== revision) {
        req.resume();
        return send(res, 409, { error: '测试台配置已更新，请加载最新版后再运行。' });
      }
      const config = readConfig(yaml);
      return relay(req, res, JSON.stringify({ ...config, sharing: false, evaluateOptions: { cache: false, maxConcurrency: 1 } }));
    }
    relay(req, res);
  }

  const server = createServer((req, res) => {
    void serve(req, res).catch(error => {
      console.error('Promptfoo 请求失败：' + error.message);
      if (!res.headersSent) send(res, 500, { error: '无法同步项目的 Promptfoo 配置。' });
      else res.destroy();
    });
  });

  server.on('upgrade', (req, socket, head) => {
    if (!upstream || !allowed(req) || !req.url.startsWith('/socket.io/')) {
      socket.destroy();
      return;
    }
    upgraded.add(socket);
    const forward = request({ host, port: upstream, path: req.url,
      headers: { ...safeHeaders(req.headers), connection: 'Upgrade', upgrade: req.headers.upgrade } });
    socket.on('error', () => socket.destroy());
    socket.on('close', () => { upgraded.delete(socket); forward.destroy(); });
    forward.on('error', () => socket.destroy());
    forward.on('response', response => { response.resume(); socket.destroy(); });
    forward.on('upgrade', (response, connection, upstreamHead) => {
      connection.on('error', () => socket.destroy());
      connection.on('close', () => socket.destroy());
      socket.on('close', () => connection.destroy());
      const headers = [];
      for (let i = 0; i < response.rawHeaders.length; i += 2) headers.push(response.rawHeaders[i] + ': ' + response.rawHeaders[i + 1]);
      socket.write(`HTTP/1.1 ${response.statusCode} ${response.statusMessage}\r\n${headers.join('\r\n')}\r\n\r\n`);
      if (upstreamHead.length) socket.write(upstreamHead);
      if (head.length) connection.write(head);
      socket.pipe(connection).pipe(socket);
    });
    forward.end();
  });

  return { server, connect(port) { upstream = port; }, close() {
    server.close();
    server.closeAllConnections();
    for (const socket of upgraded) socket.destroy();
  } };
}
