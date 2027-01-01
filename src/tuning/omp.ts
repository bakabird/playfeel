import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve as resolvePath } from 'node:path';
import { createInterface } from 'node:readline';
import { DEFAULT_THINKING_LEVEL, isModelId, isThinkingLevel } from '../contracts.js';
import type { AnalysisModel, ModelCapabilities, ModelDiscovery, ResearchLimits, ThinkingLevel } from '../contracts.js';
import { reviewConfiguration } from './review-configuration.js';
import { promptFailure, type OmpFailure } from './omp-failure.js';
import { parseRecord, record } from './record.js';
import { ompCommand, terminalCommand } from './omp-command.js';

const [executable, ...entry] = ompCommand(process.env.TOTOLOOK_OMP || 'omp');
const root = resolvePath(import.meta.dirname, '../..');

const videoObservationTimeoutMs = 1_500_000;
const idleTimeoutMs = 10 * 60_000;

export class OmpError extends Error {
  constructor(message: string, readonly reply?: string, readonly failure?: OmpFailure) {
    super(message);
  }
}

type OmpSessionTarget = {
  id: string;
  workspace: string;
  sessionDirectory?: string;
  experimentFrames?: boolean;
  requireConfiguredLevel?: boolean;
  materialAccess?: OmpMaterialAccess;
  observedFrames?: Map<number, number>;
  review?: OmpReview;
  totalTimeout?: false;
  idleTimeout?: boolean;
  commentaryDeadline?: number;
  stage?: OmpStage;
};
export interface OmpStage {
  config: ResearchLimits & { id: string; label: string; durationMs: number; startedAt: number; quick?: boolean; quickReport?: boolean; budgeted?: boolean; sampleFrames?: number[] };
  reminders: { offset: number; message: string }[];
  onReminder(message: string): void;
  onDraft(content: string, observations?: string): void;
}
export interface OmpMaterialAccess {
  paths: string[];
  onRead(event: { path: string; success: boolean; callId: string; page?: number; pages?: number }): void;
}
export interface OmpReview {
  skip?: readonly ('fact' | 'grammar')[];
  wholeGame?: boolean;
  retainFrameBatches?: boolean;
  quickTargetAt?: number;
  recording?: string;
  definition?: string;
  model: AnalysisModel;
  grammar?: { model: AnalysisModel; definition: string };
  evidence: readonly unknown[];
  onEvent: (event: Record<string, unknown>) => void;
  guard?: (event: Record<string, unknown>) => { block?: string; message?: string; dispatch?: unknown };
}
export const reviewConfigFile = 'commentary-config.json';
export const ompPromptFile = 'system-prompt.txt';
export const commentaryDeadlineError = '评论输出已达到硬时限，已停止作者及录像审查。';

export function ompSessionDirectory(workspace: string, sessionId: string) {
  return join(workspace, 'sessions', sessionId);
}

function scopedArgs(video?: string, cwd?: string, experimentFrames = false, reviewConfig?: string, hasMaterials = false, stage = false) {
  return [
    '--no-extensions', '--no-skills', '--no-rules', '--no-context-files', '--offline', '--no-judge', '--no-spotlight',
    ...(reviewConfig ? [
      '--tools', video || hasMaterials ? 'task,read' : 'task', '--only-mcp', '<none>', '--no-lsp', '--approval-mode', 'yolo',
      '--extension', join(root, 'scripts', 'omp-commentary-review.mjs'), '--config', reviewConfig,
    ] : video ? [
      '--tools', stage ? 'read,save_draft,frame_history' : 'read', '--only-mcp', '<none>', '--no-lsp', '--approval-mode', 'yolo',
      '--extension', join(root, 'scripts', experimentFrames ? 'omp-experiment-video-read.mjs' : 'omp-video-read.mjs'),
    ] : ['--no-tools']),
    ...(cwd ? ['--cwd', cwd] : []),
  ];
}

function modelArgs(modelId: string, thinkingLevel: ThinkingLevel, systemPrompt?: string) {
  return ['--model', modelId, '--thinking', thinkingLevel,
    ...(systemPrompt === undefined ? [] : ['--system-prompt', systemPrompt])];
}

async function answerGuard(directory: string, frame: Record<string, unknown>, check: NonNullable<OmpReview['guard']>) {
  const event = record(frame.event);
  if (typeof frame.id !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(frame.id)
    || !event || (event.kind !== 'preflight' && event.kind !== 'decision') || typeof event.call !== 'string' || !event.call) {
    throw new OmpError('录像审查校验请求无效。');
  }
  const path = join(directory, frame.id);
  const reply = check(event);
  await writeFile(path + '.tmp', JSON.stringify({ id: frame.id, reply }), { mode: 0o600, flag: 'wx' });
  await rename(path + '.tmp', path);
}

function startOmp(modelId: string, thinkingLevel: ThinkingLevel, systemPrompt?: string, video?: string,
  archive?: { id: string; directory: string; workspace: string }, experimentFrames = false, review?: OmpReview, materials?: OmpMaterialAccess,
  stage?: OmpStage, guardDirectory?: string) {
  const cwd = archive?.workspace ?? (video ? dirname(video) : undefined);
  const persistence = archive ? ['--session-dir', archive.directory, '--session-id', archive.id] : ['--no-session'];
  const configFile = review && archive ? join(archive.directory, reviewConfigFile) : undefined;
  return spawn(executable, [
    ...entry,
    '--mode', 'rpc', '--no-ui', ...persistence, ...scopedArgs(video, cwd, experimentFrames, configFile, Boolean(materials), Boolean(stage)),
    ...(stage?.config.quick ? ['--config', join(root, 'scripts', 'omp-quick.json')] : []),
    ...modelArgs(modelId, thinkingLevel, systemPrompt),
  ], {
    stdio: ['pipe', 'pipe', 'ignore'],
    env: { ...process.env, TOTOLOOK_OMP_VIDEO: video,
      TOTOLOOK_REVIEW_GUARD: guardDirectory,
      TOTOLOOK_QUICK_REVIEW_TARGET: review?.quickTargetAt?.toString(),
      TOTOLOOK_WHOLE_GAME: review?.wholeGame ? '1' : undefined,
      TOTOLOOK_REVIEW_PROTOCOL: review?.grammar ? 'problems' : undefined,
      TOTOLOOK_REVIEW_SKIP: review?.guard && review.grammar ? review.skip?.join(',') : undefined,
      TOTOLOOK_OMP_STAGE: stage && JSON.stringify(stage.config),
      TOTOLOOK_OMP_MATERIAL_PATHS: materials ? JSON.stringify(materials.paths) : undefined, ...(review && archive ? {
      TOTOLOOK_REVIEW_SESSION: archive.id, TOTOLOOK_REVIEW_VIDEO: review.recording ?? join(archive.workspace, 'upload.mp4'),
      TOTOLOOK_REVIEW_WORKSPACE: archive.workspace,
    } : {}) },
  });
}

export function ompResumeCommand(file: string, workspace: string, model: AnalysisModel, video?: string, reviewId?: string, paths?: string[], recording?: string, problems = false, wholeGame = false) {
  const directory = dirname(file);
  const env: Record<string, string> = {};
  if (paths && (video || reviewId)) env.TOTOLOOK_OMP_MATERIAL_PATHS = JSON.stringify(paths);
  if (video) env.TOTOLOOK_OMP_VIDEO = video;
  if (reviewId) {
    env.TOTOLOOK_REVIEW_SESSION = reviewId;
    env.TOTOLOOK_REVIEW_WORKSPACE = workspace;
    if (problems) env.TOTOLOOK_REVIEW_PROTOCOL = 'problems';
    if (wholeGame) env.TOTOLOOK_WHOLE_GAME = '1';
    env.TOTOLOOK_REVIEW_VIDEO = recording ?? join(workspace, 'upload.mp4');
  }
  return terminalCommand([executable, ...entry,
    '--session-dir', directory, '--resume', file,
    ...scopedArgs(video, workspace, false, reviewId && join(directory, reviewConfigFile), Boolean(paths)), ...modelArgs(model.modelId, model.thinkingLevel, join(directory, ompPromptFile)),
  ], env);
}

function readState(frame: Record<string, unknown>, modelId: string) {
  const payload = record(frame.data);
  const model = record(payload?.model);
  if (frame.success !== true || typeof model?.provider !== 'string' || typeof model.id !== 'string'
    || model.provider + '/' + model.id !== modelId || !Array.isArray(model.input)) return;
  return { input: model.input.filter((value): value is string => typeof value === 'string'), payload };
}

const capabilityTimeout = 6_000;
const capabilityTtl = 60_000;
const capabilityCache = new Map<string, { expiresAt: number; capabilities: Promise<ModelCapabilities> }>();
let lastProbe = Promise.resolve();

function visualModels(items: unknown[]) {
  const models = new Set<string>();
  for (const item of items) {
    const model = record(item);
    if (typeof model?.provider !== 'string' || typeof model.id !== 'string' || model.provider.includes('/')
      || !Array.isArray(model.input) || !model.input.includes('image') || !model.input.includes('text')) continue;
    const id = model.provider + '/' + model.id;
    if (isModelId(id) && !id.split('/').some(part => !part || part === '.' || part === '..')) models.add(id);
  }
  return [...models];
}

export async function discoverModels(omp: string, timeout = 25_000): Promise<ModelDiscovery> {
  if (!omp.trim()) return { status: 'missing', models: [] };
  const [binary, ...args] = ompCommand(omp);
  return new Promise<ModelDiscovery>(resolve => {
    const child = spawn(binary, [
      ...args, '--mode', 'rpc', '--no-ui', '--no-session', ...scopedArgs(), '--only-mcp', '<none>', '--no-lsp', '--no-title',
    ], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    let settled = false;
    let bytes = 0;
    let pending = '';
    const timer = setTimeout(() => finish('unavailable'), timeout);
    function finish(status: ModelDiscovery['status'], models: string[] = []) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdin.destroy();
      child.stdout.destroy();
      child.kill('SIGKILL');
      resolve({ status, models });
    }
    child.once('error', error => finish((error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unavailable'));
    child.once('close', () => finish('unavailable'));
    child.stdin.on('error', () => finish('unavailable'));
    child.stdout.on('error', () => finish('unavailable'));
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      bytes += Buffer.byteLength(chunk);
      if (bytes > 8 * 1024 * 1024) return finish('unavailable');
      const lines = (pending + chunk).split('\n');
      pending = lines.pop()!;
      for (const line of lines) {
        const frame = parseRecord(line);
        if (frame?.type !== 'response' || frame.id !== 'discover') continue;
        const models = record(frame.data)?.models;
        if (frame.success !== true || !Array.isArray(models)) return finish('unavailable');
        return finish('ok', visualModels(models));
      }
    });
    child.once('spawn', () => child.stdin.write(JSON.stringify({ id: 'discover', type: 'get_available_models' }) + '\n'));
  }).catch((): ModelDiscovery => ({ status: 'unavailable', models: [] }));
}

export function ompModelCapabilities(modelId: string): Promise<ModelCapabilities> {
  const cached = capabilityCache.get(modelId);
  if (cached && cached.expiresAt > Date.now()) return cached.capabilities;
  if (capabilityCache.size >= 64) capabilityCache.delete(capabilityCache.keys().next().value!);
  const entry = {
    expiresAt: Infinity,
    capabilities: lastProbe.then(() => readModelCapabilities(modelId)),
  };
  lastProbe = entry.capabilities.then(
    () => { entry.expiresAt = Date.now() + capabilityTtl; },
    () => { if (capabilityCache.get(modelId) === entry) capabilityCache.delete(modelId); },
  );
  capabilityCache.set(modelId, entry);
  return entry.capabilities;
}

async function readModelCapabilities(modelId: string): Promise<ModelCapabilities> {
  const child = startOmp(modelId, DEFAULT_THINKING_LEVEL);
  const lines = createInterface({ input: child.stdout });
  const timer = setTimeout(() => child.kill('SIGKILL'), capabilityTimeout);
  child.on('error', () => lines.close());
  child.stdin.on('error', () => lines.close());
  child.stdin.write(JSON.stringify({ id: 'thinking-state', type: 'get_state' }) + '\n');
  try {
    for await (const line of lines) {
      const frame = parseRecord(line);
      if (frame?.type !== 'response' || frame.id !== 'thinking-state') continue;
      const state = readState(frame, modelId);
      const levels = state?.payload?.thinkingLevels;
      if (state && Array.isArray(levels)) {
        const thinkingLevels = [...new Set(levels.filter(isThinkingLevel))];
        if (thinkingLevels.length || !levels.length) return { thinkingLevels, input: state.input };
      }
      break;
    }
  } finally {
    clearTimeout(timer);
    lines.close();
    child.stdin.destroy();
    child.kill('SIGKILL');
  }
  throw new OmpError('OMP 无法读取此模型的能力。请检查模型 ID 和 OMP 配置。');
}

function promptFrame(id: string, message: string) {
  const frame = JSON.stringify({ id, type: 'prompt', message, images: [] });
  if (Buffer.byteLength(frame) > 850_000) throw new OmpError('OMP 请求内容过大。');
  return frame + '\n';
}

function hasProgress(frame: Record<string, unknown>) {
  const event = frame.type === 'subagent_event' ? record(record(frame.payload)?.event) : frame;
  if (event?.type === 'message_update') {
    const update = record(event.assistantMessageEvent);
    return typeof update?.delta === 'string' && update.delta.length > 0
      && (update.type === 'text_delta' || update.type === 'thinking_delta' || update.type === 'toolcall_delta');
  }
  if (event?.type === 'tool_execution_end') return event.isError !== true && event.result !== undefined;
  if (event?.type === 'totolook_review') {
    const kind = record(event.event)?.kind;
    return kind === 'draft' || kind === 'frames' || kind === 'verdict' || kind === 'authorImage';
  }
  return false;
}

export async function askOmp(
  systemPrompt: string, message: string, signal: AbortSignal, model: AnalysisModel,
  beforePrompt: (effectiveThinkingLevel?: ThinkingLevel, nativeFile?: string) => void, video?: string,
  target?: OmpSessionTarget, repairReply?: (reply: string, issue?: string) => string | undefined,
  videoRead?: { required: boolean; onImage: () => void },
): Promise<string> {
  signal.throwIfAborted();
  let promptId = 'prompt';
  let answerId = 'answer';
  const prompt = promptFrame(promptId, message);
  const promptText = systemPrompt;
  let archive: { id: string; directory: string; workspace: string } | undefined;
  if (target) {
    const directory = target.sessionDirectory ?? ompSessionDirectory(target.workspace, target.id);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    archive = { id: target.id, directory: await realpath(directory), workspace: await realpath(target.workspace) };
    systemPrompt = join(archive.directory, ompPromptFile);
    await writeFile(systemPrompt, promptText, { mode: 0o600, flag: 'wx' });
    if (video) video = target.review?.recording ?? join(archive.workspace, basename(video));
  } else if (video) video = resolvePath(video);
  signal.throwIfAborted();
  const experimentFrames = target?.experimentFrames === true;
  const review = target?.review;
  if (review && archive) {
    const agents = join(archive.workspace, '.omp', 'agents');
    await mkdir(agents, { recursive: true });
    const reviewer = review.grammar ? 'totolook-fact-review' : 'totolook-video-review';
    const definition = review.definition ?? await readFile(join(root, 'scripts', review.grammar ? 'problem-fact-review.md' : 'video-review-agent.md'), 'utf8');
    if (review.grammar && !review.skip?.includes('grammar')) {
      await writeFile(join(agents, 'totolook-grammar-review.md'), review.grammar.definition, { mode: 0o600 });
    }
    const config = reviewConfiguration(review.model, review.grammar?.model, review.retainFrameBatches);
    await writeFile(join(archive.directory, reviewConfigFile), JSON.stringify(config), { mode: 0o600 });
    if (!review.skip?.includes('fact')) {
      await writeFile(join(agents, reviewer + '.md'), definition + '\n本次声音线索：' + JSON.stringify(review.evidence), { mode: 0o600 });
    }
  }
  signal.throwIfAborted();
  const materials = review || video && experimentFrames ? target?.materialAccess : undefined;
  const stage = target?.stage;
  const deadline = !stage ? target?.commentaryDeadline
    : stage.config.hardMs === null ? undefined : stage.config.startedAt + stage.config.hardMs;
  const expired = () => deadline !== undefined && Date.now() >= deadline;
  const deadlineError = () => new OmpError(stage ? '研究阶段已达到硬时限，已停止。' : commentaryDeadlineError,
    undefined, { kind: 'timeout' });
  if (expired()) throw deadlineError();
  const guardDirectory = review?.guard && archive ? await mkdtemp(join(archive.directory, '.review-')) : undefined;
  if (guardDirectory && (signal.aborted || expired())) {
    await rm(guardDirectory, { recursive: true, force: true });
    signal.throwIfAborted();
    throw deadlineError();
  }
  const child = startOmp(model.modelId, model.thinkingLevel, systemPrompt, video, archive, experimentFrames, review, materials, stage, guardDirectory);
  const exited = new Promise<void>(resolve => child.once('close', () => resolve())).then(() => {
    if (guardDirectory) return rm(guardDirectory, { recursive: true, force: true }).catch(() => {});
  });
  const lines = createInterface({ input: child.stdout });
  let sawVideo = false;
  let readerReady = !experimentFrames && !review;
  let finished = false;
  return new Promise<string>((resolve, reject) => {
    const idle = Boolean(stage || target?.idleTimeout);
    const timeoutMs = stage?.config.idleMs ?? (idle ? idleTimeoutMs : video ? videoObservationTimeoutMs : 95_000);
    const timeoutMessage = stage ? '研究阶段连续无进展，已停止。' : idle ? 'OMP 会话连续 10 分钟无进展，已停止。' : 'OMP 请求超时。';
    const timer = target?.totalTimeout === false ? undefined
      : setTimeout(() => finish(new OmpError(timeoutMessage, undefined, { kind: 'timeout' }), '', true), timeoutMs);
    const hard = deadline === undefined ? undefined : setTimeout(() => finish(deadlineError(), '', true), Math.max(0, deadline - Date.now()));
    let streaming = false;
    let lastAssistantError: string | undefined;
    const notices: NodeJS.Timeout[] = [];
    const pending = new Map<string, string>();

    function scheduleReminders() {
      if (!stage || stage.config.softMs === null) return;
      const elapsed = Date.now() - stage.config.startedAt;
      for (const [i, { offset, message }] of stage.reminders.entries()) {
        if ((stage.reminders[i + 1]?.offset ?? Infinity) <= elapsed) continue;
        notices.push(setTimeout(() => {
          if (!streaming || promptId !== 'prompt' || finished || !child.stdin.writable) return;
          const id = 'stage-reminder-' + i;
          pending.set(id, message);
          child.stdin.write(JSON.stringify({ id, type: 'steer', message, images: [] }) + '\n');
        }, Math.max(0, offset - elapsed)));
      }
    }

    function finish(error?: OmpError, answer = '', cancel = false) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      clearTimeout(hard);
      for (const notice of notices) clearTimeout(notice);
      signal.removeEventListener('abort', abort);
      lines.close();
      const settle = () => error ? reject(error) : resolve(answer);
      if (!archive) {
        child.stdin.destroy();
        child.kill('SIGKILL');
        settle();
        return;
      }
      child.stdout.resume();
      if (child.stdin.writable) {
        if (cancel) child.stdin.write(JSON.stringify({ id: 'abort', type: 'abort' }) + '\n');
        child.stdin.end();
      }
      const grace = setTimeout(() => child.kill('SIGKILL'), 2500);
      void exited.then(() => {
        clearTimeout(grace);
        settle();
      });
    }

    function abort() {
      finish(new OmpError('OMP 请求已取消。', undefined, { kind: 'cancelled' }), '', true);
    }

    signal.addEventListener('abort', abort, { once: true });
    child.once('error', () => finish(new OmpError('无法启动 OMP，请检查本机安装。')));
    child.once('exit', () => finish(new OmpError('OMP 提前退出，请查看会话记录后重试。')));
    child.stdin.on('error', () => finish(new OmpError('无法写入 OMP，请检查模型提供方和模型设置。')));
    lines.on('line', line => {
      if (finished || line.length > 4_000_000) return;
      if (expired()) return finish(deadlineError(), '', true);
      const frame = parseRecord(line);
      if (!frame) return;
      if (idle && hasProgress(frame)) timer?.refresh();
      if (streaming && frame.type === 'message_end') {
        const message = record(frame.message);
        if (message?.role === 'assistant') {
          lastAssistantError = typeof message.errorMessage === 'string' ? message.errorMessage.slice(0, 2048) : undefined;
        }
      }
      if (stage && frame.type === 'response' && typeof frame.id === 'string' && pending.has(frame.id)) {
        const text = pending.get(frame.id)!;
        pending.delete(frame.id);
        if (frame.success === true) {
          try { stage.onReminder(text); }
          catch { return finish(new OmpError('无法保存阶段提醒记录。'), '', true); }
        }
        return;
      }
      if (stage && frame.type === 'totolook_stage_draft') {
        const { content, observations } = frame;
        if (typeof content !== 'string' || !content.trim() || (observations !== undefined && typeof observations !== 'string')
          || Buffer.byteLength(content) + Buffer.byteLength(observations ?? '') > 262144) {
          return finish(new OmpError('阶段草稿无效。'), '', true);
        }
        try {
          stage.onDraft(content, observations);
          timer?.refresh();
        } catch { return finish(new OmpError('无法保存阶段草稿。'), '', true); }
        return;
      }
      if (materials && frame.type === 'totolook_material_read') {
        const { path, success, callId, page, pages } = frame;
        if (typeof path !== 'string' || !materials.paths.includes(path) || typeof success !== 'boolean'
          || typeof callId !== 'string' || !callId) return;
        try {
          const paginated = typeof page === 'number' && Number.isSafeInteger(page) && page > 0
            && typeof pages === 'number' && Number.isSafeInteger(pages) && pages >= page;
          materials.onRead({ path, success, callId, ...(paginated ? { page, pages } : {}) });
        } catch {
          return finish(new OmpError('无法保存物料读取记录。'), '', true);
        }
      }
      if (review?.guard && guardDirectory && frame.type === 'totolook_review_guard') {
        void answerGuard(guardDirectory, frame, review.guard).catch(() => finish(new OmpError('无法校验录像审查。'), '', true));
        return;
      }
      if (review && frame.type === 'totolook_review') {
        const event = record(frame.event);
        if (event) {
          try {
            if (event.kind === 'ready') readerReady = !review.guard || event.guarded === true;
            else if (event.kind === 'authorImage') {
              if (video && !sawVideo) { sawVideo = true; videoRead?.onImage(); }
              if (video && materials) review.onEvent(event);
            } else review.onEvent(event);
          } catch { return finish(new OmpError('无法记录录像审查。'), '', true); }
        }
      }
      if (experimentFrames && readerReady && target?.observedFrames && frame.type === 'totolook_frame_positions'
        && Array.isArray(frame.frames) && frame.frames.length <= 12) {
        for (const value of frame.frames) {
          const position = record(value);
          const index = position?.frame;
          const timeUs = position?.timeUs;
          if (typeof index === 'number' && Number.isSafeInteger(index) && index >= 0
            && typeof timeUs === 'number' && Number.isSafeInteger(timeUs) && timeUs >= 0) {
            target.observedFrames.set(index, timeUs);
          }
        }
      }
      if (experimentFrames && frame.type === 'totolook_frame_reader_ready') readerReady = true;
      if (experimentFrames && readerReady && frame.type === 'totolook_frame_reader_image') sawVideo = true;
      if ((video || review) && frame.type === 'extension_error') {
        return finish(new OmpError('无法初始化 OMP 的录像读取会话。'));
      }
      if (video && !review && !sawVideo && frame.type === 'tool_execution_end' && frame.toolName === 'read' && frame.isError !== true) {
        const content = record(frame.result)?.content;
        if (Array.isArray(content) && content.some(item => record(item)?.type === 'image')) {
          sawVideo = true;
          try {
            videoRead?.onImage();
          } catch {
            return finish(new OmpError('无法保存录像读取记录。'), '', true);
          }
        }
      }
      if (frame.type === 'response' && frame.id === 'state') {
        if (!readerReady) return finish(new OmpError('无法初始化 OMP 的录像读取会话。'));
        const state = readState(frame, model.modelId);
        if (!state || !state.input.includes(video ? 'image' : 'text')) {
          return finish(new OmpError(video ? '画面观察模型须支持图像输入。' : 'OMP 未能选中指定模型。', undefined,
            { kind: 'configuration' }));
        }
        const level = state.payload?.thinkingLevel;
        if ((target?.requireConfiguredLevel || (materials && review))
          && (!isThinkingLevel(level) || (model.thinkingLevel !== 'auto' && level !== model.thinkingLevel))) {
          const reason = review ? '评论模型未使用提交时的档位。' : '研究模型未使用发布方案指定的档位。';
          return finish(new OmpError(reason, undefined, { kind: 'configuration' }));
        }
        try {
          const file = state.payload?.sessionFile;
          const nativeFile = archive && state.payload?.sessionId === archive.id && typeof file === 'string'
            && dirname(resolvePath(file)) === archive.directory && extname(file) === '.jsonl' ? basename(file) : undefined;
          beforePrompt(isThinkingLevel(level) ? level : undefined, nativeFile);
          if (idle) timer?.refresh();
          child.stdin.write(prompt);
          streaming = true;
          scheduleReminders();
        } catch {
          finish(new OmpError('无法记录或发送 OMP 请求。'));
        }
      }
      if (frame.type === 'response' && frame.id === promptId && (frame.success !== true || record(frame.data)?.agentInvoked === false)) {
        return finish(new OmpError('OMP 未接收分析请求。'));
      }
      if (frame.type === 'prompt_result' && frame.id === promptId) {
        streaming = false;
        if (frame.status === 'completed') {
          child.stdin.write(JSON.stringify({ id: answerId, type: 'get_last_assistant_text' }) + '\n');
        } else {
          const { message, failure } = promptFailure(frame, lastAssistantError);
          finish(new OmpError(message, undefined, failure));
        }
      }
      if (frame.type === 'response' && frame.id === answerId) {
        const text = record(frame.data)?.text;
        const answer = experimentFrames && repairReply && text == null ? '' : text;
        if (frame.success !== true || typeof answer !== 'string') {
          return finish(new OmpError('OMP 未返回可用的分析文本。', typeof answer === 'string' ? answer : undefined,
            { kind: 'invalid-output' }));
        }
        const issue = video && !sawVideo && videoRead?.required !== false ? 'OMP 没有读取到可用的录像画面。'
          : !answer.trim() ? 'OMP 未返回可用的分析文本。' : undefined;
        if (repairReply && promptId === 'prompt' && (!issue || experimentFrames)) {
          if (signal.aborted) return abort();
          try {
            const repair = repairReply(answer, issue);
            if (repair !== undefined) {
              if (expired()) return finish(deadlineError(), answer, true);
              promptId = 'repair-prompt';
              answerId = 'repair-answer';
              lastAssistantError = undefined;
              if (idle || (!review && videoRead?.required !== false)) timer?.refresh();
              child.stdin.write(promptFrame(promptId, repair));
              streaming = true;
              return;
            }
          } catch (error) {
            return finish(new OmpError(error instanceof OmpError ? error.message : '无法记录或发送 OMP 请求。', answer));
          }
        }
        if (issue) return finish(new OmpError(issue, answer, { kind: 'invalid-output' }));
        finish(undefined, answer);
      }
    });
    child.stdin.write(JSON.stringify({ id: 'state', type: 'get_state' }) + '\n');
  });
}

export function parseAnswer(text: string): unknown {
  const fenced = text.trim().match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  try {
    return JSON.parse(fenced ? fenced[1] : text);
  } catch {
    throw new Error('Invalid model JSON.');
  }
}
