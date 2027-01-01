import { existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { isModelId } from '../dist/contracts.js';
import { config, root } from '../dist/server/config.js';
import { checkMedia } from '../dist/server/setup-check.js';
import { ompModelCapabilities } from '../dist/server/omp.js';
import { matchModel } from '../dist/server/experiment-matcher.js';
import { textBackend } from './frame-text.mjs';

const run = promisify(execFile);
const check = async (label, verify) => {
  try {
    const detail = await verify();
    console.log('通过  ' + label + (detail ? ' · ' + detail : ''));
  } catch (error) {
    process.exitCode = 1;
    console.error('失败  ' + label + ' · ' + (error.code === 'ENOENT' ? '找不到可执行文件' : error.message));
  }
};

console.log('Playfeel · ' + process.platform + ' ' + process.arch + ' · Node.js ' + process.versions.node);
await check('FFmpeg · ffprobe', async () => {
  const media = await checkMedia();
  if (media === 'encoders') throw new Error('请安装支持 libx264 和 AAC 的 FFmpeg。');
  if (media !== 'ok') throw new Error('请检查 ' + media + ' 是否在终端可用。');
  return 'libx264 · AAC';
});
await check('Blood · WebAssembly', async () => {
  const { peakEnergy } = await import('../dist/server/audio-kernel.js');
  if (peakEnergy(Buffer.of(1, 0), 1)?.energy !== 1) throw new Error('声音分析自检失败。');
});
const configured = { defaultModelId: config.model, defaultThinkingLevel: 'low' };
const history = process.env.TOTOLOOK_HISTORY_PATH || join(root, '.cache', 'history.sqlite');
if (existsSync(history)) {
  let db;
  try {
    db = new DatabaseSync(history, { readOnly: true });
    const row = db.prepare('SELECT default_model_id, default_thinking_level FROM model_settings WHERE id = 1').get();
    configured.defaultModelId = row?.default_model_id ?? config.model;
    configured.defaultThinkingLevel = row?.default_thinking_level ?? 'low';
  } catch {
    process.exitCode = 1;
    console.error('未能读取保存的模型设置。将检查启动配置。');
  } finally {
    db?.close();
  }
}
for (const primary of [true, false]) {
  await check(primary ? '默认评测模型' : '自动配对模型', async () => {
    const model = primary ? { modelId: configured.defaultModelId, thinkingLevel: configured.defaultThinkingLevel } : matchModel(configured);
    if (!isModelId(model.modelId)) throw new Error('请填写 provider/model-id。');
    const { input, thinkingLevels } = await ompModelCapabilities(model.modelId);
    if (!input.includes('text') || (primary && !input.includes('image'))) throw new Error('输入类型不符合要求。');
    if (!(thinkingLevels.length ? thinkingLevels : ['off']).includes(model.thinkingLevel)) throw new Error('不支持所选思考档位。');
    return model.modelId + ' · ' + model.thinkingLevel;
  });
}
const hasSpeech = existsSync(config.whisperModel) && existsSync(config.vadModel)
  && await run(config.whisper, ['--help'], { timeout: 5000 }).then(() => true, () => false);
console.log('可选  对白转写 · ' + (hasSpeech ? '已安装' : '安装 whisper.cpp 后运行 npm run setup:audio'));
console.log('可选  文字识别 · ' + (textBackend()?.name ?? '未检测到 Apple Vision 或 Tesseract'));
console.log('声音  ' + (existsSync(config.soundClassifier) ? '原生分类器' : 'Blood 基础声音分析'));
console.log('模型检查使用全局默认设置和本机 OMP 的能力声明。未发送录像或发起推理。');
if (process.exitCode) console.log('运行 npm start，在首页点击「评测设置」查看安装提示并选择模型。');
