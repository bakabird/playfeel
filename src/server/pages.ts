import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { ANALYSIS_JOB_ID, VIDEO_HASHER, VIDEO_SOFTWARE_TRANSCODER, VIDEO_THREADED_TRANSCODER } from '../contracts.js';
import { root } from './config.js';
import type { History } from './history.js';
import { homePlanChoices } from './home-plan.js';
import { notFound } from './http.js';
import type { WebRequest } from './http.js';
import { publicReviewAngles } from './personas.js';
import { loadAssets, respond, serveWasm } from './responses.js';

const historyDetailPage = new RegExp('^/history/' + ANALYSIS_JOB_ID + '$');
const clientModules = [
  'app', 'campaign', 'debug', 'dom', 'en', 'history', 'history-reader', 'history-usage', 'home-models', 'home-plan', 'http', 'i18n', 'issues',
  'library', 'recommendations', 'report-reader', 'rewind', 'settings', 'settings-form', 'setup-guide', 'stage-reading', 'tier-models',
  'video-core', 'video-thumbnails', 'video-transcode', 'video-upload',
];
const testbenchModules = [
  'experiments-alignment', 'experiments-comparison', 'experiments-draft', 'experiments-player',
  'experiments-app', 'experiments-ui', 'experiments-config', 'experiments-review', 'experiments-scoring',
  'testbench', 'testbench-api', 'testbench-experiment', 'testbench-gameplay', 'testbench-materials',
  'testbench-plans', 'testbench-promptfoo', 'testbench-research', 'testbench-results', 'testbench-runs', 'testbench-scorers',
];
type Page = { name: string; script: string; title: string };

export async function loadPages(history: History, promptfooSetup: string) {
  const dev = Boolean(history.testbench);
  const pages = {
    '/': { name: 'index', script: 'app', title: 'AI 游戏体验评测工具' },
    '/history': { name: 'history', script: 'history', title: '请求记录' },
    '/library': { name: 'library', script: 'library', title: '资料库' },
    '/campaign': { name: 'campaign', script: 'campaign', title: '活动视频' },
    '/issues': { name: 'issues', script: 'issues', title: '问题页' },
    '/settings': { name: 'settings', script: 'settings', title: '设置' },
    ...(dev ? {
      '/testbench': { name: 'experiments', script: 'experiments-app', title: '测试台' },
      '/testbench/advanced': { name: 'testbench', script: 'testbench', title: '测试台高级工具' },
    } : {}),
    '/debug': { name: 'debug', script: 'debug', title: '调试' },
  } satisfies Record<string, Page>;
  const [layout, pageContent] = await Promise.all([
    readFile(join(root, 'public', 'layout.html'), 'utf8'),
    Promise.all(Object.values(pages).map(async ({ name }) =>
      [name, await readFile(join(root, 'public', name + '.html'), 'utf8')] as const)).then(entries => new Map(entries)),
  ]);
  const jsType = 'application/javascript; charset=utf-8';
  const ffmpegCoreDirectory = 'node_modules/@ffmpeg/core/dist/esm/';
  const threadedCoreDirectory = 'node_modules/@ffmpeg/core-mt/dist/esm/';
  const ffmpegDirectories = [
    [VIDEO_SOFTWARE_TRANSCODER, ffmpegCoreDirectory],
    [VIDEO_THREADED_TRANSCODER, threadedCoreDirectory],
  ] as const;
  const ffmpegWasm = new Map(await Promise.all(ffmpegDirectories.map(async ([url, directory]) => {
    const file = join(root, directory, 'ffmpeg-core.wasm');
    return [url + '/ffmpeg-core.wasm', { file, size: (await stat(file)).size }] as const;
  })));
  const assets = await loadAssets(root, new Map([
    ...(dev ? [...clientModules, ...testbenchModules] : clientModules)
      .map(name => [`/${name}.js`, { file: `dist/client/${name}.js`, type: jsType }] as const),
    ...['sha2', '_md', '_u64', 'utils'].map(name => [
      `${VIDEO_HASHER}/${name}.js`,
      { file: `node_modules/@noble/hashes/${name}.js`, type: jsType, vendor: true },
    ] as const),
    ...['index', 'classes', 'const', 'errors', 'types', 'utils', 'worker'].map(name => [
      `${VIDEO_SOFTWARE_TRANSCODER}/${name}.js`,
      { file: `node_modules/@ffmpeg/ffmpeg/dist/esm/${name}.js`, type: jsType, vendor: true },
    ] as const),
    ...ffmpegDirectories.map(([url, directory]) => [
      url + '/ffmpeg-core.js', { file: directory + 'ffmpeg-core.js', type: jsType, vendor: true },
    ] as const),
    [VIDEO_THREADED_TRANSCODER + '/ffmpeg-core.worker.js',
      { file: threadedCoreDirectory + 'ffmpeg-core.worker.js', type: jsType, vendor: true }],
    ...(dev ? [
      ['/research.js', { file: 'dist/research.js', type: jsType }] as const,
      ['/experiments.js', { file: 'dist/experiments.js', type: jsType }] as const,
      ['/experiment-ratings.js', { file: 'dist/experiment-ratings.js', type: jsType }] as const,
      ['/experiments-player.css', { file: 'public/experiments-player.css', type: 'text/css; charset=utf-8' }] as const,
      ['/experiments.css', { file: 'public/experiments.css', type: 'text/css; charset=utf-8' }] as const,
    ] : []),
    ['/contracts.js', { file: 'dist/contracts.js', type: jsType }],
    ['/markdown-it.js', { file: 'node_modules/markdown-it/dist/browser/markdown-it.esm.min.mjs', type: jsType, vendor: true }],
    ['/issue-view.css', { file: 'public/issue-view.css', type: 'text/css; charset=utf-8' }],
    ['/styles.css', { file: 'public/styles.css', type: 'text/css; charset=utf-8' }],
    ...['mark', 'peek'].map(name => [`/brand/${name}.svg`, { file: `public/brand/${name}.svg`, type: 'image/svg+xml' }] as const),
    ...['dodo', 'favicon', 'logo'].map(name => [`/brand/${name}.png`, { file: `public/brand/${name}.png`, type: 'image/png' }] as const),
    ...['dodo', 'logo'].map(name => [`/brand/${name}.webp`, { file: `public/brand/${name}.webp`, type: 'image/webp' }] as const),
  ]));

  function renderPage({ name, script, title }: Page) {
    const template = pageContent.get(name)!;
    const content = name === 'testbench' ? template.replace('{{promptfooSetup}}', promptfooSetup) : template;
    const current = ' aria-current="page"';
    const entry = '/' + script + '.js';
    const initialization = name === 'index' ? JSON.stringify({
      personas: publicReviewAngles, models: history.models.read(), plans: homePlanChoices(history),
    }).replaceAll('<', '\\u003c') : '';
    const values: Record<string, string> = {
      title: '游感 · ' + title, script: entry,
      content: initialization ? content + `  <script id="workbench-data" type="application/json">${initialization}</script>\n` : content,
      homeCurrent: name === 'index' ? current : '',
      historyCurrent: name === 'history' ? current : '', settingsCurrent: name === 'settings' ? current : '',
      campaignCurrent: name === 'campaign' ? current : '',
      testbenchNavigation: dev
        ? `<a class="nav-link" href="/testbench"${name === 'testbench' || name === 'experiments' ? current : ''} data-i18n>测试台</a>` : '',
      libraryCurrent: name === 'library' ? current : '', debugCurrent: name === 'debug' ? current : '',
    };
    return assets.markup(layout.replace(/\{\{(\w+)\}\}/g, (_, key: string) => values[key]), entry);
  }

  return async function servePage({ req, res, url }: WebRequest) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return notFound(res);
    const wasm = ffmpegWasm.get(url.pathname);
    if (wasm) return serveWasm(res, wasm.file, wasm.size);
    if (req.method === 'GET') {
      const page = Object.hasOwn(pages, url.pathname) ? pages[url.pathname as keyof typeof pages]
        : historyDetailPage.test(url.pathname) ? pages['/history'] : undefined;
      if (page) return respond(res, 'text/html; charset=utf-8', renderPage(page));
    }
    if (!assets.serve(res, url)) notFound(res);
  };
}
