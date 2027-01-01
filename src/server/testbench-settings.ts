import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { scoringSystemPrompt } from '../tuning/engine.js';
import { promptScoringSystemPrompt } from '../tuning/prompt-scoring.js';
import { isModelId, isThinkingLevel, matchingQuestions, LIBRARY_SHELF, LIBRARY_VIDEO_ID, MAX_MODEL_OPTIONS,
  TESTBENCH_BUILTIN_PROMPT_SCORERS, TESTBENCH_MANUAL_MODEL, TESTBENCH_MATERIALS, VIDEO_READING_TEST } from '../contracts.js';
import type { ModelAlias, ModelOption, TestbenchConfig, TestbenchShelf, TestbenchVideo } from '../contracts.js';
import type { VideoLibrary } from './library.js';
import type { ModelCatalog } from './models.js';
import { selectedThinkingLevel } from './models.js';
import { ompModelCapabilities, OmpError } from './omp.js';
import { InputError, record } from './process.js';
import { testbenchFlows } from './testbench-flows.js';
import type { TestbenchFlow } from './testbench-flows.js';
import { inputShelves } from './testbench-materials.js';
import { defaultPromptScorers, manualModel, manualThinkingLevel, readPromptScorers, readScorers, scoringModel } from './testbench-scoring.js';

const videoId = new RegExp('^' + LIBRARY_VIDEO_ID + '$');

export class TestbenchSettings {
  constructor(private readonly db: DatabaseSync, private readonly library: VideoLibrary,
    private readonly models: ModelCatalog, private readonly defaultShelves: ReadonlyMap<string, string>) {}

  shelves(): TestbenchShelf[] {
    return [{ id: LIBRARY_SHELF, name: '资料库', fixed: true },
      ...this.db.prepare('SELECT id, name FROM testbench_shelves ORDER BY rowid').all() as unknown as TestbenchShelf[]];
  }

  state() {
    return {
      shelves: this.shelves(),
      scoringSystemPrompt,
      promptScoringSystemPrompt,
      scoringObjects: this.library.videoResources(),
      tests: [...testbenchFlows.values()].map(({ run, validateMaterials, ...definition }) => ({
        ...definition, config: this.savedConfig(definition),
      })),
    };
  }

  createShelf(value: unknown): TestbenchShelf {
    const name = typeof value === 'string' ? value.trim().normalize('NFC') : '';
    if (!name || [...name].length > 60 || /[\p{Cc}]/u.test(name)) throw new InputError('请输入 1 到 60 个字符的货架名称。');
    if (this.shelves().some(shelf => shelf.name.toLowerCase() === name.toLowerCase())) throw new InputError('已有同名货架。');
    const id = randomUUID();
    this.db.prepare('INSERT INTO testbench_shelves (id, name) VALUES (?, ?)').run(id, name);
    return { id, name };
  }

  shelfExists(id: string) {
    return id === LIBRARY_SHELF || Boolean(this.db.prepare('SELECT 1 FROM testbench_shelves WHERE id = ?').get(id));
  }

  private writableShelf(id: string) {
    if (id === LIBRARY_SHELF || !this.shelfExists(id)) throw new InputError('请选择自建货架作为写入目标。');
  }

  videos(id: string): TestbenchVideo[] | undefined {
    if (!this.shelfExists(id)) return;
    if (id === LIBRARY_SHELF) return this.library.videoResources();
    const refs = this.db.prepare('SELECT video_id AS id FROM testbench_video_refs WHERE shelf_id = ?')
      .all(id) as { id: string }[];
    return this.library.videoResources(new Set(refs.map(ref => ref.id)));
  }

  changeVideo(shelfId: string, id: string, add: boolean) {
    this.writableShelf(shelfId);
    if (!videoId.test(id)) throw new InputError('视频标识无效。');
    if (add) {
      const exists = this.db.prepare('SELECT 1 FROM library_videos WHERE id = ?').get(id);
      if (!exists) throw new InputError('找不到资料库中的视频。');
      this.db.prepare('INSERT OR IGNORE INTO testbench_video_refs (shelf_id, video_id) VALUES (?, ?)').run(shelfId, id);
    } else {
      this.db.prepare('DELETE FROM testbench_video_refs WHERE shelf_id = ? AND video_id = ?').run(shelfId, id);
    }
  }

  async configureStage(flow: TestbenchFlow, item: Record<string, unknown>) {
    const outputShelf = item.outputShelf;
    if (typeof outputShelf !== 'string') throw new InputError('请选择阶段输出货架。');
    this.writableShelf(outputShelf);
    const values = this.promptValues(flow, item.values);
    const model = await this.generationModel(item.model, record(item.model)?.thinkingLevel);
    return { model, values, outputShelf };
  }

  savedConfig({ id, fields, inputs }: Pick<TestbenchFlow, 'id' | 'fields' | 'inputs'>): TestbenchConfig {
    const row = this.db.prepare('SELECT config FROM testbench_configs WHERE test_id = ?').get(id);
    if (row) {
      const config = JSON.parse(row.config as string) as TestbenchConfig;
      const promptScorers = config.promptScorers?.filter(scorer => scorer.kind === 'model'
        || TESTBENCH_BUILTIN_PROMPT_SCORERS.some(definition => definition.kind === scorer.kind)) ?? defaultPromptScorers();
      return { ...config, promptScorers,
        ...(promptScorers.length || config.promptScoringSystemPrompt
          ? { promptScoringSystemPrompt: config.promptScoringSystemPrompt ?? promptScoringSystemPrompt } : {}) };
    }
    const { defaultModelId, defaultThinkingLevel } = this.models.read();
    const ports = inputs.filter(port => port.type !== 'video');
    const inputShelves = ports.some(port => port.required) ? Object.fromEntries(ports.map(port =>
      [port.key, this.defaultShelves.get(TESTBENCH_MATERIALS[port.type].test)!])) : undefined;
    return { inputShelf: LIBRARY_SHELF, outputShelf: this.defaultShelves.get(id) ?? TESTBENCH_MATERIALS.description.shelf,
      ...(inputShelves ? { inputShelves } : {}),
      model: { id: '', alias: '默认模型', modelId: defaultModelId, thinkingLevel: defaultThinkingLevel },
      values: Object.fromEntries(fields.filter(field => field.kind === 'text').map(field => [field.key, field.defaultValue ?? ''])),
      promptScorers: defaultPromptScorers(), promptScoringSystemPrompt,
    };
  }

  async validateConfig(flow: TestbenchFlow, value: unknown): Promise<TestbenchConfig> {
    const config = this.readConfig(flow, value);
    const input = record(value);
    const choices = input?.models === undefined ? [input?.model] : input.models;
    if (!Array.isArray(choices) || !choices.length || choices.length > MAX_MODEL_OPTIONS + 1) {
      throw new InputError('请选择有效的生成模型列表。');
    }
    const models = choices.length === 1 ? [await this.generationModel(choices[0])] : await this.generationModels(choices);
    if (models.length !== choices.length) throw new InputError('同一模型和 Thinking Level 只能选择一次。');
    return { ...config, model: models[0], ...(models.length > 1 ? { models } : {}) };
  }

  private readConfig(flow: TestbenchFlow, value: unknown): Omit<TestbenchConfig, 'model'> {
    const input = record(value);
    const shelves = inputShelves(flow, input, id => this.shelfExists(id));
    const outputShelf = input?.outputShelf;
    if (typeof outputShelf !== 'string') throw new InputError('请选择输出货架。');
    this.writableShelf(outputShelf);
    const values = this.promptValues(flow, input?.values);
    const scorers = readScorers(input?.scorers, input?.scorers === undefined ? [] : this.library.videoResources(),
      value => this.configuredModel(value));
    const promptScorers = readPromptScorers(input?.promptScorers, value => this.configuredModel(value));
    return { ...shelves, outputShelf, values,
      ...(scorers.length ? { scorers, scoringSystemPrompt } : {}),
      ...(promptScorers.length ? { promptScorers, promptScoringSystemPrompt } : {}) };
  }

  private promptValues(flow: TestbenchFlow, value: unknown) {
    const values: Record<string, string> = {};
    const supplied = record(value);
    for (const field of flow.fields) {
      if (field.kind !== 'text') continue;
      const text = supplied?.[field.key];
      if (typeof text !== 'string' || text.length > 20_000 || text.includes('\0')) {
        throw new InputError('提示词最多 20,000 字，且不能含有空字符。');
      }
      if (!field.optional && !text.trim()) throw new InputError('请填写起始提示词。');
      values[field.key] = text;
    }
    return values;
  }

  private async generationModel(value: unknown, manualLevel?: unknown) {
    const model = this.configuredModel(value);
    const { input, thinkingLevels } = await ompModelCapabilities(model.modelId);
    if (!input.includes('image')) throw new InputError('生成模型须支持图像输入。');
    if (model.id !== TESTBENCH_MANUAL_MODEL) return model;
    if (manualLevel === undefined) return manualModel(model.modelId, manualThinkingLevel(thinkingLevels));
    if (!isThinkingLevel(manualLevel) || !(thinkingLevels.length ? thinkingLevels : ['off']).includes(manualLevel)) {
      throw new InputError('所选模型不支持此 Thinking Level。');
    }
    return manualModel(model.modelId, manualLevel);
  }

  private async generationModels(choices: unknown[]) {
    const models = new Map<string, ModelOption>();
    for (const [index, choice] of choices.entries()) {
      const model = await this.generationModel(choice).catch(error => {
        if (!(error instanceof InputError || error instanceof OmpError)) throw error;
        const id = record(choice)?.modelId;
        const label = typeof id === 'string' && id.trim() ? id.trim().slice(0, 160) : '';
        throw new InputError(`第 ${index + 1} 个生成模型${label ? `（${label}）` : ''}：${error.message}`);
      });
      const key = JSON.stringify([model.modelId, model.thinkingLevel]);
      if (!models.has(key)) models.set(key, model);
    }
    return [...models.values()];
  }

  configuredModel(value: unknown): ModelOption {
    const choice = record(value);
    if (choice?.id === TESTBENCH_MANUAL_MODEL) {
      const modelId = typeof choice.modelId === 'string' ? choice.modelId.trim() : '';
      if (!isModelId(modelId)) throw new InputError('请输入完整的模型 ID，格式为 provider/model-id。');
      return manualModel(modelId);
    }
    const { defaultModelId, defaultThinkingLevel, models } = this.models.read();
    const model: ModelOption | ModelAlias | undefined = choice?.id === ''
      ? { id: '', alias: '默认模型', modelId: defaultModelId, thinkingLevel: defaultThinkingLevel }
      : models.find(option => option.id === choice?.id);
    if (!model || model.modelId !== choice?.modelId) {
      throw new InputError('模型配置已更改，请刷新页面后重新选择。');
    }
    const thinkingLevel = selectedThinkingLevel(model, choice.thinkingLevel);
    if (!thinkingLevel) throw new InputError('所选 Thinking Level 已停用，请重新选择。');
    return { id: model.id, alias: model.alias, modelId: model.modelId, thinkingLevel };
  }

  async experiment(value: unknown, promptfoo = false) {
    const input = record(value);
    const testId = input?.testId === undefined ? VIDEO_READING_TEST : input.testId;
    const flow = typeof testId === 'string' ? testbenchFlows.get(testId) : undefined;
    if (!flow) throw new InputError('找不到该测试项。');
    const draft = record(input?.config);
    const legacy = input?.videoIds === undefined && input?.scorers === undefined;
    const videoIds = legacy ? [input?.videoId] : input?.videoIds;
    const scorerNames = legacy ? [input?.scorer] : input?.scorers;
    const promptScorerNames = input?.promptScorers;
    const threshold = input?.threshold;
    const validSelection = (items: unknown): items is string[] => Array.isArray(items)
      && (promptfoo || items.length > 0) && items.every(item => typeof item === 'string') && new Set(items).size === items.length;
    if (!validSelection(videoIds) || !validSelection(scorerNames)
      || (promptfoo && (!Array.isArray(promptScorerNames) || !(videoIds.length || promptScorerNames.length)))
      || typeof threshold !== 'number' || !Number.isInteger(threshold) || threshold < 0 || threshold >= 100) {
      throw new InputError('请选择录像、打分器和 0 到 99 的整数门槛。');
    }
    if (promptScorerNames !== undefined && (!Array.isArray(promptScorerNames)
      || promptScorerNames.some(name => typeof name !== 'string') || new Set(promptScorerNames).size !== promptScorerNames.length)) {
      throw new InputError('提示词打分器选择无效。');
    }
    const selected = Array.isArray(draft?.scorers) ? draft.scorers.filter(value => {
      const name = record(value)?.name;
      return typeof name === 'string' && scorerNames.includes(name.trim().normalize('NFC'));
    }) : [];
    const selectedPrompt = Array.isArray(draft?.promptScorers) ? draft.promptScorers.filter(value => {
      const name = record(value)?.name;
      return typeof name === 'string' && Array.isArray(promptScorerNames)
        && promptScorerNames.includes(name.trim().normalize('NFC'));
    }).map(value => ({ ...record(value), enabled: true })) : [];
    if (promptScorerNames !== undefined && selectedPrompt.length !== promptScorerNames.length) {
      throw new InputError('请选择有效的提示词打分器。');
    }
    const config = this.readConfig(flow, { ...draft, scorers: selected,
      ...(promptScorerNames === undefined ? {} : { promptScorers: selectedPrompt }) });
    const shelf = new Map(this.videos(config.inputShelf)?.map(item => [item.id, item]));
    const videos = videoIds.map(id => {
      const video = shelf.get(id);
      if (!video) throw new InputError('有视频已移出当前货架，请重新选择。');
      return video;
    });
    const scorers = scorerNames.map(name => {
      const scorer = config.scorers?.find(item => item.name === name);
      if (!scorer) throw new InputError('请选择有效的打分器。');
      return scorer;
    });
    const matches = videos.map(video => ({
      video,
      scores: scorers.flatMap(scorer => {
        const questions = matchingQuestions(scorer.questions, video.id);
        return questions.length ? [{ scorer: scorer.name, questions }] : [];
      }),
    }));
    const uncovered = matches.filter(material => !material.scores.length);
    if (uncovered.length) throw new InputError('以下录像没有命中题目：' + uncovered.map(({ video }) => video.alias || video.fileName).join('、'));
    if (scorers.some(scorer => !matches.some(material => material.scores.some(score => score.scorer === scorer.name)))) {
      throw new InputError('有打分器未命中所选录像。');
    }
    const choices = input?.generators;
    if (choices !== undefined && (!Array.isArray(choices) || (!choices.length && !(promptfoo && !videos.length)))) {
      throw new InputError('请至少选择一个生成模型。');
    }
    const generatorChoices = promptfoo && !videos.length ? []
      : promptScorerNames !== undefined && !Array.isArray(choices) ? [draft?.model] : choices;
    const generators = Array.isArray(generatorChoices) ? (await this.generationModels(generatorChoices))
      .map((model, index) => ({ id: 'g' + (index + 1), model })) : [];
    const resolved = await Promise.all(scorers.map(async scorer => {
      const model = await scoringModel(scorer.model);
      return { name: scorer.name, model, system: scoringSystemPrompt };
    }));
    const promptScorers = await Promise.all((config.promptScorers ?? []).map(async scorer => {
      if (scorer.kind !== 'model') return { ...scorer, ruleVersion: 1 };
      const model = await scoringModel(scorer.model);
      return { ...scorer, model, system: promptScoringSystemPrompt, ruleVersion: 1 };
    }));
    const fixed = { testId: flow.id, values: config.values, system: config.values.systemPrompt,
      baseline: config.values[flow.promptField], threshold };
    if (promptScorerNames !== undefined) {
      return { version: 4 as const, ...fixed, generators, promptScorers, materials: matches, scorers: resolved };
    }
    if (generators.length) return { version: 3 as const, ...fixed, generators, materials: matches, scorers: resolved };
    const generator = await this.generationModel(draft?.model);
    if (legacy) return { version: 1 as const, generator, ...fixed, video: videos[0],
      scorer: { ...resolved[0], questions: matches[0].scores[0].questions } };
    return { version: 2 as const, generator, ...fixed, materials: matches, scorers: resolved };
  }

  async saveConfig(id: string, value: unknown) {
    const flow = testbenchFlows.get(id);
    if (!flow) return;
    const config = await this.validateConfig(flow, value);
    this.db.prepare('INSERT INTO testbench_configs VALUES (?, ?) ON CONFLICT(test_id) DO UPDATE SET config = excluded.config')
      .run(id, JSON.stringify(config));
    return config;
  }
}
