import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { mkdir, readFile, rename, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const root = resolve(import.meta.dirname, '..');
const runtime = join(root, '.cache', 'runtime');

const models = [
  {
    name: 'ggml-small-q5_1.bin',
    repo: 'ggerganov/whisper.cpp',
    sha256: 'ae85e4a935d7a567bd102fe55afc16bb595bdb618e11b2fc7591bc08120411bb',
  },
  {
    name: 'ggml-silero-v5.1.2.bin',
    repo: 'ggml-org/whisper-vad',
    sha256: '29940d98d42b91fbd05ce489f3ecf7c72f0a42f027e4875919a28fb4c04ea2cf',
  },
];

async function hash(path) {
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  return digest.digest('hex');
}

async function writeAtomically(target, write) {
  const temporary = `${target}.${randomUUID()}.part`;
  try {
    await write(temporary);
    await rename(temporary, target);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function download(model) {
  const target = join(runtime, model.name);
  if (await hash(target).catch(() => null) === model.sha256) return;
  await writeAtomically(target, async temporary => {
    console.log(`下载 ${model.name}…`);
    const response = await fetch(`https://huggingface.co/${model.repo}/resolve/main/${model.name}`, {
      signal: AbortSignal.timeout(300_000),
    });
    if (!response.ok || !response.body) throw new Error(`${model.name} 下载失败，HTTP ${response.status}`);
    await pipeline(response.body, createWriteStream(temporary, { flags: 'wx' }));
    if (await hash(temporary) !== model.sha256) throw new Error(`${model.name} 校验失败。`);
  });
}

async function setupCampaign() {
  const windows = process.platform === 'win32';
  const target = join(runtime, 'campaign');
  const python = process.env.TOTOLOOK_PYTHON || (windows ? 'python' : 'python3');
  await run(python, ['-m', 'venv', target]);
  await run(join(target, windows ? 'Scripts/python.exe' : 'bin/python3'),
    ['-m', 'pip', 'install', '--only-binary=:all:', '-r', join(root, 'scripts/campaign/requirements.txt')]);
}

async function setup(task) {
  await mkdir(runtime, { recursive: true, mode: 0o700 });
  if (task === 'campaign') return setupCampaign();
  if (task === 'audio') {
    for (const model of models) await download(model);
    return;
  }
  if (task === 'apple') {
    if (process.platform !== 'darwin') throw new Error('Apple 原生识别工具仅用于 macOS。其他系统可以使用基础声音分析和 Tesseract。');
    for (const name of ['sound-analysis', 'frame-text']) {
      await writeAtomically(join(runtime, name), temporary =>
        run('swiftc', ['-O', join(root, 'scripts', name + '.swift'), '-o', temporary]));
    }
    return;
  }
  if (task) throw new Error('初始化选项无效。');
  if (Number(process.versions.node.split('.')[0]) < 24) throw new Error('请使用 Node.js 24 或更高版本。');
  const { stdout } = await run(process.env.TOTOLOOK_FFMPEG || 'ffmpeg', ['-hide_banner', '-encoders']);
  if (!/\blibx264\b/.test(stdout) || !/\baac\b/.test(stdout)) throw new Error('FFmpeg 需要支持 libx264 和 AAC。');
  await run(process.env.TOTOLOOK_FFPROBE || 'ffprobe', ['-version']);
  const { instance } = await WebAssembly.instantiate(await readFile(join(root, 'blood/audio.wasm')));
  if (!instance.exports.peak || !instance.exports.rises || !instance.exports.pcm_offset) throw new Error('缺少 Blood 声音分析模块。');
  console.log('基础依赖可用。运行 npm run doctor 检查 OMP 与模型。');
}

try {
  await setup(process.argv[2]);
  if (process.argv[2]) console.log('可选工具准备完成。');
} catch (error) {
  console.error(error.stderr || error.message, error.cause?.message ?? '');
  process.exitCode = 1;
}
