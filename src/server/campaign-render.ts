import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rename, rm } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import type { CampaignDraft } from '../campaign.js';
import { config, root } from './config.js';
import { InputError } from './process.js';

interface RenderRequest {
  draft: CampaignDraft;
  video: string;
  directory: string;
  signal: AbortSignal;
  onProgress: (progress: number) => void;
}

const dependencies = '活动视频需要 Python 3、Pillow 和 NumPy。请在项目目录运行 npm run setup:campaign。';
const failures = new Map([
  [10, dependencies],
  [11, '无法合成中文旁白。请检查 Tingting 或 eSpeak NG 的普通话语音。'],
  [12, '找不到活动视频所需的中文字体。请安装中文字体或设置 TOTOLOOK_CAMPAIGN_FONT。'],
  [13, '无法读取所选原片。请检查录像和各问题的起止时间。'],
  [14, '视频导出需要 FFmpeg 和 FFprobe。请检查可执行文件路径。'],
  [15, '视频编码失败。请检查 FFmpeg 是否支持 libx264 和 AAC。'],
  [16, '文稿分行过多，请合并短句后重试。'],
]);

function executable(path: string) {
  return path.includes('/') || path.includes(sep) ? resolve(path) : path;
}

function wordsToKeep(draft: CampaignDraft) {
  const segmenter = new Intl.Segmenter('zh-CN', { granularity: 'word' });
  const fields = [draft.game, draft.headline, draft.overview, draft.shortReview,
    ...draft.problems.flatMap(item => [item.title, item.type, item.description])];
  const words = new Set<string>();
  for (const { segment, isWordLike } of segmenter.segment(fields.join('\n'))) {
    if (isWordLike && segment.length > 1) words.add(segment);
  }
  return [...words];
}

async function render({ draft, video, signal, onProgress }: RenderRequest, cwd: string) {
  const windows = process.platform === 'win32';
  const local = join(root, '.cache/runtime/campaign', windows ? 'Scripts/python.exe' : 'bin/python3');
  const python = process.env.TOTOLOOK_PYTHON || (existsSync(local) ? local : windows ? 'python' : 'python3');
  const env = { ...process.env };
  if (env.TOTOLOOK_CAMPAIGN_FONT) env.TOTOLOOK_CAMPAIGN_FONT = resolve(env.TOTOLOOK_CAMPAIGN_FONT);
  if (env.TOTOLOOK_ESPEAK) env.TOTOLOOK_ESPEAK = executable(env.TOTOLOOK_ESPEAK);
  const child = spawn(executable(python), ['-B', join(root, 'scripts/campaign/render.py')], {
    cwd, env, detached: !windows, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  });
  const abort = AbortSignal.any([signal, AbortSignal.timeout(30 * 60_000)]);
  const stop = () => {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
    if (windows) {
      const taskkill = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
      execFile(taskkill, ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, timeout: 5000 }, error => {
        if (error && child.exitCode === null && child.signalCode === null) child.kill();
      });
      return;
    }
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      child.kill('SIGKILL');
    }
  };
  abort.addEventListener('abort', stop, { once: true });
  let diagnostic = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { diagnostic = (diagnostic + chunk).slice(-2048); });
  child.stdin.on('error', () => {});
  createInterface({ input: child.stdout }).on('line', line => {
    const value = Number(line);
    if (!abort.aborted && Number.isInteger(value) && value > 0 && value < 100) onProgress(value);
  });
  try {
    const result = new Promise<number | null>((done, fail) => {
      child.once('error', () => fail(new InputError(dependencies)));
      child.once('close', done);
    });
    child.stdin.end(JSON.stringify({
      draft, words: wordsToKeep(draft), video: resolve(video),
      logo: join(root, 'public/brand/mark.png'), peek: join(root, 'public/brand/peek.png'),
      ffmpeg: executable(config.ffmpeg), ffprobe: executable(config.ffprobe),
    }));
    const code = await result;
    signal.throwIfAborted();
    if (abort.aborted) throw new InputError('视频导出超过 30 分钟，请缩短片段或减少问题数量后重试。');
    if (code !== 0) {
      console.error('活动视频生成失败', code, diagnostic);
      throw new InputError(failures.get(code ?? -1) || '无法生成视频，请检查本机存储空间和视频依赖。');
    }
  } finally {
    abort.removeEventListener('abort', stop);
  }
}

export async function renderCampaign(request: RenderRequest): Promise<void> {
  request.signal.throwIfAborted();
  const work = await mkdtemp(join(request.directory, 'work-'));
  try {
    request.signal.throwIfAborted();
    await render(request, work);
    request.signal.throwIfAborted();
    for (const file of ['subtitles.srt', 'video.mp4']) {
      await rename(join(work, file), join(request.directory, file));
    }
  } finally {
    await rm(work, { recursive: true, force: true, maxRetries: 3 });
  }
}
