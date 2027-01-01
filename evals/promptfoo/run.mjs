import { randomUUID } from 'node:crypto';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { LIBRARY_VIDEO_ID } from '../../dist/contracts.js';
import { testbenchFlows } from '../../dist/server/testbench-flows.js';
import { promptfooAssertion, promptfooWorkbenchPath } from '../../dist/tuning/promptfoo.js';

import { evaluate, historyPath, videoAssertion, videoCase, videoProvider } from './project.mjs';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    test: { type: 'string' },
    mode: { type: 'string' }, prompt: { type: 'string', multiple: true }, material: { type: 'string' },
    model: { type: 'string' }, scorer: { type: 'string' }, output: { type: 'string' },
  },
});
if (!positionals.length && Object.keys(values).every(key => key === 'test')) {
  if (values.test !== undefined && !testbenchFlows.has(values.test)) throw Error('找不到该测试项。');
  const filename = promptfooWorkbenchPath(historyPath, values.test);
  await access(filename).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    throw Error('请先在测试台的 Promptfoo 页面应用配置。');
  });
  process.exit((await evaluate(filename)).code ?? 1);
}
const mode = values.mode ?? 'all';
if (positionals.length !== 1 || values.test !== undefined || !['all', 'prompt', 'video', 'replay'].includes(mode)) {
  throw Error('用法：npm run eval:video -- [--test 测试项]，或指定实验包目录 [--mode all|prompt|video|replay] [--prompt 文件] [--material ID] [--model g1] [--scorer 名称] [--output 文件]');
}
if (mode === 'replay' && (!values.output || !values.material || values.prompt || values.model)) {
  throw Error('复评需要 --output 和 --material，只可附加 --scorer。');
}
if (values.output && mode !== 'replay' || mode === 'prompt' && (values.material || values.model)) throw Error('筛选参数与模式不匹配。');

const root = resolve(positionals[0]);
const config = JSON.parse(await readFile(join(root, 'experiment.json'), 'utf8'));
if (![1, 2, 3, 4].includes(config.version)) throw Error('实验包版本无效。');
const legacy = config.version === 1;
const materials = legacy ? [{ video: config.video, scores: [{ scorer: config.scorer.name, questions: config.scorer.questions }] }] : config.materials;
const scorers = legacy ? [config.scorer] : config.scorers;
const generators = config.generators ?? [{ id: 'g1', model: config.generator }];
const tests = [];
const providers = [];
const directory = resolve(import.meta.dirname, '../../.cache/promptfoo', randomUUID());
const selected = name => !values.scorer || name === values.scorer;
const assertion = scorer => promptfooAssertion(scorer, config.threshold, directory);
const prompts = [];
if (mode === 'replay') prompts.push({ label: values.output, raw: await readFile(values.output, 'utf8') });
else if (values.prompt?.length) {
  for (const file of values.prompt) prompts.push({ label: file, raw: await readFile(file, 'utf8') });
} else prompts.push({ label: '基线', raw: config.baseline });
if (prompts.some(prompt => typeof prompt.raw !== 'string' || !prompt.raw.trim())) throw Error('输入文本为空。');

if (mode === 'prompt' || mode === 'all') {
  const assertions = (config.promptScorers ?? []).filter(scorer => selected(scorer.name)).map(assertion);
  if (assertions.length) {
    providers.push('echo');
    tests.push({ description: '起始提示词', providers: ['echo'], assert: assertions });
  }
}
if (mode !== 'prompt') {
  const models = generators.filter(generator => !values.model || values.model === generator.id);
  if (!models.length) throw Error('没有匹配的生成模型。');
  const cases = [];
  for (const { video, scores } of materials) {
    if (values.material && video.id !== values.material) continue;
    if (!new RegExp('^' + LIBRARY_VIDEO_ID + '$').test(video.id)) throw Error('实验包含无效的录像标识。');
    const assertions = scores.filter(match => selected(match.scorer))
      .map(match => videoAssertion(scorers, match, config.threshold, directory));
    if (assertions.length) cases.push(videoCase(video,
      legacy ? join(root, 'upload.mp4') : join(root, 'materials', video.id, 'upload.mp4'),
      mode === 'replay' ? ['echo'] : models.map(generator => generator.id), assertions));
  }
  if (!cases.length && (mode !== 'all' || values.model || values.material)) throw Error('没有匹配的录像评分项。');
  if (cases.length) {
    if (mode === 'replay') providers.push('echo');
    else for (const model of models) providers.push(videoProvider(model, config, directory));
    tests.push(...cases);
  }
}
if (!tests.length) throw Error('没有匹配的打分器。');
await mkdir(directory, { recursive: true });
const filename = join(directory, 'promptfooconfig.json');
await writeFile(filename, JSON.stringify({
  description: 'Playfeel · ' + mode,
  prompts,
  providers, tests,
}));
process.exitCode = (await evaluate(filename)).code ?? 1;
