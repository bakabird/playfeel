import { existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { isModelId } from '../dist/contracts.js';
import { config } from '../dist/server/config.js';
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
for (const tool of ['ffmpeg', 'ffprobe']) {
  await check(tool, async () => {
    const { stdout } = await run(config[tool], ['-version'], { timeout: 8000 });
    return stdout.split(/\r?\n/)[0].split(' ').slice(0, 3).join(' ');
  });
}
await check('Blood · WebAssembly', async () => {
  const { peakEnergy } = await import('../dist/server/audio-kernel.js');
  if (peakEnergy(Buffer.of(1, 0), 1)?.energy !== 1) throw new Error('声音分析自检失败。');
});
const configured = { defaultModelId: config.model, defaultThinkingLevel: 'low' };
for (const primary of [true, false]) {
  await check(primary ? '初始评测模型' : '自动配对模型', async () => {
    const model = primary ? { modelId: config.model, thinkingLevel: 'low' } : matchModel(configured);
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
console.log('模型检查使用启动配置和本机 OMP 的能力声明。未读取历史设置，未发送录像或发起推理。');
