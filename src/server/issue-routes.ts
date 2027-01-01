import { readFile } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import { join } from 'node:path';
import { ANALYSIS_JOB_ID } from '../contracts.js';
import type { IssueEditorData, SharedIssuePage } from '../contracts.js';
import type { VideoArchive } from './archive.js';
import { root } from './config.js';
import type { History } from './history.js';
import { isJson, jsonBody, notFound, reject, send } from './http.js';
import type { WebRequest } from './http.js';
import { issueImages, microseconds } from './issue-images.js';
import { invalidPage, type StoredPage } from './issue-pages.js';
import { issueHtml, issueMarkdown, offlinePolicy } from './issue-view.js';
import { respond } from './responses.js';

const imagePath = '/images/(p[1-9][0-9]*)/(0|[1-9][0-9]*)[.]jpg';
const editor = new RegExp('^/api/issue-pages/(' + ANALYSIS_JOB_ID + ')(?:' + imagePath + ')?$');
const shared = new RegExp('^/issues/(' + ANALYSIS_JOB_ID + ')(?:' + imagePath + '|[.](md|html))?$');
const stale = '问题页已更新或停止分享，请刷新后重试。';

export function shareEndpoint() {
  const value = process.env.TOTOLOOK_SHARE_ORIGIN;
  if (!value) return;
  const url = URL.parse(value);
  if (!url || url.protocol !== 'https:' || url.pathname !== '/' || url.search || url.hash || url.username || url.password) {
    throw new Error('TOTOLOOK_SHARE_ORIGIN 须为不含路径、参数或凭据的 HTTPS 地址。');
  }
  const port = process.env.TOTOLOOK_SHARE_PORT ?? '4381';
  if (!/^\d+$/.test(port) || Number(port) > 65_535) throw new Error('TOTOLOOK_SHARE_PORT 无效。');
  return { url, port: Number(port) };
}

export async function issueRoutes(history: History, videos: VideoArchive, signal: AbortSignal, origin?: string) {
  const pages = history.issuePages;
  const prepare = issueImages(history, videos, signal);
  const [css, logo] = await Promise.all([readFile(join(root, 'public/issue-view.css'), 'utf8'), readFile(join(root, 'public/brand/mark.svg'))]);
  const offline = { css, logo: 'data:image/svg+xml;base64,' + logo.toString('base64') };

  function picture(res: ServerResponse, page: StoredPage | undefined, id: string, index: string) {
    const ms = page?.items.find(item => item.id === id)?.times[Number(index)];
    const image = page && ms !== undefined && pages.image(page.token, microseconds(ms));
    if (!image) return notFound(res);
    respond(res, 'image/jpeg', image);
  }

  function illustrated(page: StoredPage, base: string, embed = false) {
    const positions = pages.positions(page.token);
    return page.items.map(({ times, ...item }) => {
      const images = times.flatMap((ms, index) => {
        const time = microseconds(ms);
        if (!positions.has(time)) return [];
        if (!embed) return [base + '/images/' + item.id + '/' + index + '.jpg'];
        const image = pages.image(page.token, time);
        return image ? ['data:image/jpeg;base64,' + image.toString('base64')] : [];
      });
      return { ...item, images, missingImages: times.length - images.length };
    });
  }

  async function view({ req, res, url }: WebRequest) {
    res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    if (req.method !== 'GET' && req.method !== 'HEAD') return notFound(res);
    const match = shared.exec(url.pathname);
    if (!match) return notFound(res);
    const [, token, problemId, index, format] = match;
    const initial = pages.shared(token);
    if (!initial) return notFound(res);
    if (problemId) return picture(res, initial, problemId, index);
    if (format !== 'md') await prepare(initial);
    const page = pages.shared(token);
    if (!page) return notFound(res);
    const path = '/issues/' + token;
    const download = format === 'html';
    const result: SharedIssuePage = { title: page.title, updatedAt: page.updatedAt, items: illustrated(page, path, download) };
    if (format === 'md') return respond(res, 'text/markdown; charset=utf-8', issueMarkdown(result));
    if (download) {
      res.setHeader('Content-Security-Policy', offlinePolicy + "; frame-ancestors 'none'");
      const name = encodeURIComponent('游感-' + page.title + '-问题页.html').replace(/['()*]/g, char => '%' + char.charCodeAt(0).toString(16));
      res.setHeader('Content-Disposition', `attachment; filename="Playfeel-issues.html"; filename*=UTF-8''${name}`);
    }
    respond(res, 'text/html; charset=utf-8', issueHtml(result, path, download ? offline : undefined));
  }

  async function manage({ req, res, url, sameOrigin }: WebRequest) {
    const match = editor.exec(url.pathname);
    if (!match) return notFound(res);
    const [, id, problemId, index] = match;
    if (problemId) {
      if (req.method !== 'GET' && req.method !== 'HEAD') return notFound(res);
      return picture(res, pages.current(id), problemId, index);
    }
    if (!['POST', 'PUT', 'DELETE'].includes(req.method ?? '')) return notFound(res);
    if (!sameOrigin || req.headers['sec-fetch-site'] === 'cross-site') reject(403, '请从游感页面管理问题页。');
    if (req.method !== 'POST' && !isJson(req)) reject(400, invalidPage);
    const body = req.method === 'POST' ? undefined : await jsonBody(req, 2 * 1024 * 1024, '问题页内容过大。', invalidPage);
    if (req.method === 'DELETE') {
      if (!pages.revoke(id, body)) reject(409, stale);
      return send(res, 200, { ok: true });
    }
    const page = req.method === 'POST' ? pages.open(id) : pages.update(id, body);
    if (!page) {
      if (req.method === 'POST') reject(404, '该请求没有可分享的体验问题。');
      reject(409, stale);
    }
    if (req.method === 'POST') await prepare(page);
    const current = pages.current(id);
    if (!current || current.revision !== page.revision) reject(409, stale);
    const link = new URL('/issues/' + page.token, origin ?? 'http://' + req.headers.host);
    send(res, 200, { revision: page.revision, title: page.title, items: illustrated(page, url.pathname), url: link.href } satisfies IssueEditorData);
  }

  return { view, manage };
}
