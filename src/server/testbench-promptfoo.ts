import { randomUUID } from 'node:crypto';
import { mkdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { dump, load } from 'js-yaml';
import { isModelId, isThinkingLevel, MAX_MODEL_OPTIONS } from '../contracts.js';
import type { PromptfooPrompt, PromptfooSelection, PromptfooWorkbench } from '../contracts.js';
import { promptfooAssertion, promptfooProvider, promptfooRevision, promptfooWorkbenchPath, readAppliedPromptfoo } from '../tuning/promptfoo.js';
import type { VideoLibrary } from './library.js';
import { InputError, record } from './process.js';
import type { Testbench } from './testbench.js';

const parseYaml = (yaml: string) => record(load(yaml, { maxAliases: 0 }));
const promptFile = /[*/\\]|\.(?:cjs|cts|j2|js|jsonl?|md|mjs|mts|py|ts|txt|ya?ml)(?:$|:[^:]*)|\..{2,3}$/;

function readPrompt(value: unknown): PromptfooPrompt {
  const prompt = record(value);
  if (typeof prompt?.label !== 'string' || prompt.label.length > 120 || prompt.label.includes('\0')
    || typeof prompt.raw !== 'string' || prompt.raw.length > 20_000 || prompt.raw.includes('\0')
    || typeof prompt.enabled !== 'boolean' || (prompt.enabled && (!prompt.label.trim() || !prompt.raw.trim()))) {
    throw new InputError('启用的提示词须填写名称和正文。名称最多 120 字，正文最多 20,000 字。');
  }
  if (prompt.enabled && (prompt.raw.startsWith('exec:') || (!prompt.raw.includes('\n') && promptFile.test(prompt.raw)))) {
    throw new InputError('请输入提示词正文。正文包含路径时，请使用多行文字。');
  }
  return { label: prompt.label.trim(), raw: prompt.raw, enabled: prompt.enabled };
}

function readDescription(value: unknown) {
  if (typeof value !== 'string' || !value.trim() || value.length > 200 || value.includes('\0')) {
    throw new InputError('实验名称须填写，且最多 200 字。');
  }
  return value;
}

function readSelection(value: unknown): PromptfooSelection {
  const input = record(value);
  const { prompts, generators, videoIds, scorers, promptScorers, promptCase, threshold, description } = input ?? {};
  const stringList = (items: unknown): items is string[] => Array.isArray(items)
    && items.every(item => typeof item === 'string') && new Set(items).size === items.length;
  if (!Array.isArray(prompts) || prompts.length > 20 || !Array.isArray(generators) || generators.length > MAX_MODEL_OPTIONS + 1
    || !stringList(videoIds) || !stringList(scorers) || !stringList(promptScorers) || typeof promptCase !== 'boolean'
    || typeof threshold !== 'number' || !Number.isInteger(threshold) || threshold < 0 || threshold > 99) {
    throw new InputError('Promptfoo 配置无效。');
  }
  return { prompts: prompts.map(readPrompt), generators: generators.map(value => {
    const model = record(value);
    if (typeof model?.id !== 'string' || model.id.length > 80 || typeof model.modelId !== 'string'
      || !isModelId(model.modelId) || (model.thinkingLevel !== undefined && !isThinkingLevel(model.thinkingLevel))) {
      throw new InputError('请至少选择一个有效的生成模型。');
    }
    return { id: model.id, modelId: model.modelId,
      ...(model.thinkingLevel === undefined ? {} : { thinkingLevel: model.thinkingLevel }) };
  }), videoIds, scorers, promptScorers, promptCase, threshold, description: readDescription(description) };
}

export class PromptfooConfig {
  private readonly saving = new Map<string, Promise<void>>();

  constructor(private readonly historyPath: string, private readonly library: VideoLibrary) {}

  async read(testId: string): Promise<PromptfooWorkbench> {
    const path = promptfooWorkbenchPath(this.historyPath, testId);
    const result = { path, ...await readAppliedPromptfoo(path) };
    if (result.revision === null) return result;
    try {
      const config = parseYaml(result.yaml);
      return { ...result, selection: readSelection(record(config?.metadata)?.totolook) };
    } catch {
      return result;
    }
  }

  async prepare(store: Testbench, testId: string, input: Record<string, unknown> | undefined, apply: boolean) {
    const selection = readSelection(input?.selection);
    const selectedPrompts = selection.prompts.filter(prompt => prompt.enabled);
    const labels = new Set(selectedPrompts.map(prompt => prompt.label));
    if (!labels.size || labels.size !== selectedPrompts.length) throw new InputError('请至少启用一个提示词，且使用不同的名称。');
    const experiment = await store.experiment({ testId, config: input?.config, generators: selection.generators,
      videoIds: selection.videoIds, scorers: input?.activeScorers,
      promptScorers: selection.promptCase ? selection.promptScorers : [], threshold: selection.threshold }, true);
    if (experiment.version !== 4) throw new InputError('Promptfoo 配置无效。');

    const path = promptfooWorkbenchPath(this.historyPath, testId);
    const directory = dirname(path);
    const sessions = join(directory, 'sessions');
    const providers: unknown[] = experiment.generators.map(({ id, model }) => ({
      ...promptfooProvider(id, model, experiment.system, sessions, { testId, values: experiment.values }),
      label: `${model.modelId} · ${model.thinkingLevel}`,
    }));
    const tests: unknown[] = [];
    const promptAssertions = experiment.promptScorers.map(scorer => promptfooAssertion(scorer, experiment.threshold, sessions));
    if (selection.promptCase && !promptAssertions.length) throw new InputError('请选择至少一个提示词打分器。');
    if (promptAssertions.length) {
      providers.unshift('echo');
      tests.push({ description: '起始提示词', providers: ['echo'], assert: promptAssertions });
    }
    const materials = experiment.materials.map(({ video, scores }) => {
      const folder = join(directory, 'materials', video.id);
      const path = join(folder, 'upload.mp4');
      tests.push({ description: video.alias || video.fileName || video.id, providers: experiment.generators.map(model => model.id),
        vars: { material: video.id }, metadata: { video: path, materialVideo: { ...video } }, assert: scores.map(match => {
          const scorer = experiment.scorers.find(scorer => scorer.name === match.scorer)!;
          return promptfooAssertion({ ...scorer, questions: match.questions }, experiment.threshold, sessions);
        }) });
      return { id: video.id, folder, path };
    });
    const promptValues = () => selectedPrompts.map(({ label, raw }) => ({ label, raw }));
    const fixed = { providers, tests, sharing: false, env: { PROMPTFOO_DISABLE_TEMPLATING: 'true' },
      metadata: { testId, totolook: selection } };
    if (apply && input?.yaml !== undefined) {
      let edited;
      try {
        edited = typeof input.yaml === 'string' ? parseYaml(input.yaml) : undefined;
      } catch {
        throw new InputError('YAML 格式无效。');
      }
      const { description, prompts, ...rest } = edited ?? {};
      if (!Array.isArray(prompts) || prompts.length !== selectedPrompts.length || !isDeepStrictEqual(rest, fixed)) {
        throw new InputError('YAML 中可修改实验名称和提示词。请在表单中修改模型、用例和打分器。');
      }
      selection.description = readDescription(description);
      const names = new Set<string>();
      for (const [index, prompt] of prompts.entries()) {
        const value = record(prompt);
        if (!value || Object.keys(value).some(key => key !== 'label' && key !== 'raw')) {
          throw new InputError('YAML 中可修改实验名称和提示词。请在表单中修改模型、用例和打分器。');
        }
        const updated = readPrompt({ ...value, enabled: true });
        if (names.has(updated.label)) throw new InputError('请至少启用一个提示词，且使用不同的名称。');
        names.add(updated.label);
        Object.assign(selectedPrompts[index], updated);
      }
    }
    const yaml = dump({ description: selection.description, prompts: promptValues(), ...fixed }, { noRefs: true, lineWidth: -1 });
    if (!apply) return { yaml, path };

    const save = (this.saving.get(testId) ?? Promise.resolve()).then(async () => {
      if ((await this.read(testId)).revision !== input?.revision) {
        throw new InputError('Promptfoo 配置已在其他位置更新，请刷新页面后重试。');
      }
      await mkdir(directory, { recursive: true, mode: 0o700 });
      for (const { id, folder, path } of materials) {
        const ready = await stat(path).then(file => file.isFile() && file.size > 0, () => false);
        if (!ready && !await this.library.stage(id, folder)) throw new InputError('无法读取录像。');
      }
      const temporary = join(directory, randomUUID() + '.yaml');
      try {
        await writeFile(temporary, yaml, { mode: 0o600, flag: 'wx' });
        await rename(temporary, path);
      } finally {
        await rm(temporary, { force: true });
      }
      return { yaml, revision: promptfooRevision(yaml), path, selection };
    });
    const settled = save.then(() => {}, () => {});
    this.saving.set(testId, settled);
    try {
      return await save;
    } finally {
      if (this.saving.get(testId) === settled) this.saving.delete(testId);
    }
  }
}
