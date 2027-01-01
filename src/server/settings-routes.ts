import type { ServerResponse } from 'node:http';
import { ANALYSIS_JOB_ID, isModelId, MODEL_SETTINGS_PATH, MODEL_THINKING_LEVELS_PATH, PROMPT_TEMPLATES_PATH, SETUP_CHECK_PATH, SETUP_MODELS_PATH } from '../contracts.js';
import type { PersonaTemplateSelection } from '../contracts.js';
import type { History } from './history.js';
import { HttpError, isJson, jsonBody, reject, send } from './http.js';
import type { WebRequest } from './http.js';
import { modelCatalog, readModelChoice, requireImageInput, requireModel } from './model-selection.js';
import { ompModelCapabilities } from './omp.js';
import { selectReviewAngles } from './personas.js';
import { InputError, record } from './process.js';
import { checkModels, checkSetup } from './setup-check.js';

const templatePath = '/api/persona-templates';
const templateItemPath = new RegExp('^' + templatePath + '/(' + ANALYSIS_JOB_ID + ')$');

function validRevision(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

async function settingsRequest({ req, res, sameOrigin }: WebRequest, options: {
  label: string; limit: number; tooLarge: string; invalid: string;
  read: () => unknown;
  save: (revision: number, input: Record<string, unknown>) => unknown;
}) {
  const { label, limit, tooLarge, invalid, read } = options;
  if (req.method === 'GET') return send(res, 200, read());
  if (req.method !== 'PUT') reject(405, `${label}操作不受支持。`);
  if (!sameOrigin) reject(403, `请从游感页面提交${label}。`);
  if (!isJson(req)) reject(415, `${label}请求必须使用 JSON。`);
  const input = await jsonBody(req, limit, tooLarge, invalid);
  if (!validRevision(input?.revision)) throw new InputError(invalid);
  const saved = await options.save(input.revision, input);
  if (!saved) throw new HttpError(409, `其他窗口已更新${label}，请刷新后再修改。`);
  send(res, 200, saved);
}

async function modelThinkingLevels(res: ServerResponse, url: URL) {
  const modelId = url.searchParams.get('modelId') ?? '';
  if (!isModelId(modelId)) return send(res, 400, { error: '请输入完整的模型 ID，格式为 provider/model-id。' });
  return send(res, 200, await ompModelCapabilities(modelId));
}

export function settingsRoutes(history: History) {
  const modelSettings = {
    label: '模型设置', limit: 32_768, tooLarge: '模型设置数据过长。', invalid: '模型设置数据无效。',
    read: () => history.models.read(),
    save(revision: number, { models, defaultThinkingLevel, defaultModelId, tierDefaults }: Record<string, unknown>) {
      return history.models.save(revision, models, defaultThinkingLevel, defaultModelId, tierDefaults);
    },
  };

  const promptSettings = {
    label: '提示词模板', limit: 192_000, tooLarge: '提示词模板过长。', invalid: '提示词模板数据无效。',
    read: () => history.prompts.read(),
    save(revision: number, { templates, requests }: Record<string, unknown>) {
      return history.prompts.save(revision, templates, requests);
    },
  };

  async function modelImageInputs(res: ServerResponse) {
    const ids = [...new Set(history.models.read().models.map(({ modelId }) => modelId))];
    const capabilities = await Promise.allSettled(ids.map(id => ompModelCapabilities(id)));
    const models = ids.filter((_, index) => {
      const result = capabilities[index];
      return result.status === 'fulfilled' && result.value.input.includes('image');
    });
    send(res, 200, { models, incomplete: capabilities.some(result => result.status === 'rejected') });
  }

  async function templateRequest({ req, res, url, sameOrigin }: WebRequest, id?: string) {
    const store = history.templates;
    const method = req.method;
    if (!id && method === 'GET') return send(res, 200, store.list());
    if ((id && method !== 'PUT' && method !== 'DELETE') || (!id && method !== 'POST')) {
      reject(405, '模板操作不受支持。');
    }

    if (!sameOrigin) {
      reject(403, '请从游感页面提交模板操作。');
    }
    const sendConflict = (templateId: string) => {
      const current = store.get(templateId);
      if (!current) return send(res, 404, { error: '这个模板已被删除。' });
      return send(res, 409, { error: '模板已被修改，请确认当前版本。', template: current });
    };

    if (id && method === 'DELETE') {
      const revision = Number(url.searchParams.get('revision'));
      if (!validRevision(revision)) return send(res, 400, { error: '请确认要删除的模板版本。' });
      if (!store.remove(id, revision)) return sendConflict(id);
      return send(res, 200, { deleted: true });
    }

    if (!isJson(req)) {
      reject(415, '模板请求必须使用 JSON。');
    }
    const input = await jsonBody(req, 8192, '模板数据过长。', '模板请求格式无效。');
    const ids = input?.personaIds;
    const panel = Array.isArray(ids) && ids.every((item): item is string => typeof item === 'string')
      ? selectReviewAngles(ids) : undefined;
    if (!panel) return send(res, 400, { error: '请选择至少一种有效的分析角度。' });
    const selection: PersonaTemplateSelection = { personaIds: panel.map(angle => angle.id) };
    if (input?.modelIds !== undefined) {
      const catalog = modelCatalog(history.models.read());
      const available = new Set(Array.from(catalog.values(), model => model.modelId));
      const invalid = '模板的评测模型无效。';
      const stale = '所选模型已更改或删除，请重新选择。';
      const modelIds = record(input.modelIds);
      const selected = new Set(selection.personaIds);
      if (!modelIds || Object.keys(modelIds).length !== selected.size) throw new InputError(invalid);
      for (const [id, modelId] of Object.entries(modelIds)) {
        if (!selected.has(id) || typeof modelId !== 'string' || !modelId) throw new InputError(invalid);
        if (!available.has(modelId)) throw new HttpError(409, stale);
      }
      selection.modelIds = modelIds as Record<string, string>;
      if (input.modelOptionIds !== undefined) {
        const optionIds = record(input.modelOptionIds);
        if (!optionIds || Object.keys(optionIds).length !== selected.size) throw new InputError(invalid);
        for (const [personaId, modelId] of Object.entries(selection.modelIds)) {
          const id = optionIds[personaId];
          if (typeof id !== 'string') throw new InputError(invalid);
          requireModel(catalog, { id, modelId }, stale);
        }
        selection.modelOptionIds = optionIds as Record<string, string>;
      }
    }
    if (input?.observationModel !== undefined) {
      const choice = readModelChoice(input.observationModel);
      if (!choice || !selection.modelIds) throw new InputError('画面观察模型选择无效。');
      requireModel(modelCatalog(history.models.read()), choice, '画面观察模型已更改或删除，请重新选择。');
      if (choice.id) await requireImageInput(choice.modelId);
      selection.observationModel = choice;
    }

    if (id) {
      const revision = input?.revision;
      if (!validRevision(revision)) return send(res, 400, { error: '请确认要覆盖的模板版本。' });
      const saved = store.overwrite(id, revision, selection);
      return saved ? send(res, 200, saved) : sendConflict(id);
    }
    const name = typeof input?.name === 'string' ? input.name.trim().normalize('NFC') : '';
    if (!name || [...name].length > 60 || /[\u0000-\u001f\u007f]/.test(name)) {
      return send(res, 400, { error: '请输入 1 到 60 个字符的模板名称。' });
    }
    const result = store.create(name, selection);
    if (result.saved) return send(res, 201, result.saved);
    return send(res, 409, { error: '已有同名模板。', template: result.conflict });
  }

  return function settings(request: WebRequest): Promise<void> | undefined {
    const { req, res, url } = request;
    if (url.pathname === SETUP_CHECK_PATH || url.pathname === SETUP_MODELS_PATH) {
      if (req.method !== 'POST') reject(405, '请使用 POST。');
      if (!request.sameOrigin || !isJson(req)) reject(403, '请从游感页面检查环境。');
      const pending = url.pathname === SETUP_CHECK_PATH ? checkSetup() : checkModels();
      return pending.then(result => send(res, 200, result));
    }
    if (url.pathname === MODEL_SETTINGS_PATH) return settingsRequest(request, modelSettings);
    if (url.pathname === PROMPT_TEMPLATES_PATH) return settingsRequest(request, promptSettings);
    if (req.method === 'GET' && url.pathname === MODEL_THINKING_LEVELS_PATH) return modelThinkingLevels(res, url);
    if (req.method === 'GET' && url.pathname === '/api/model-image-inputs') return modelImageInputs(res);
    const templateMatch = url.pathname.match(templateItemPath);
    if (url.pathname === templatePath || templateMatch) return templateRequest(request, templateMatch?.[1]);
  };
}
