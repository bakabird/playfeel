import { DEFAULT_THINKING_LEVEL, isThinkingLevel, MODEL_SETTINGS_PATH, SETUP_CHECK_PATH, SETUP_MODELS_PATH } from '../contracts.js';
import type { MediaCheck, ModelDiscovery, ModelSettings, ThinkingLevel } from '../contracts.js';
import { element, option, renderThinkingOptions, showLine } from './dom.js';
import { ApiError, fetchJson, modelCapabilities } from './http.js';
import { message, setText } from './i18n.js';
import type { LocalizedText } from './i18n.js';

const instructions = {
  darwin: 'brew install ffmpeg',
  linux: 'sudo apt install ffmpeg',
  win32: 'winget install Gyan.FFmpeg',
  other: '',
};

function state(id: string, value: 'ok' | 'warn' | 'loading', text: LocalizedText) {
  const label = element(id);
  label.dataset.state = value;
  setText(label, text);
}

function showMedia({ platform, media }: MediaCheck) {
  const ready = media === 'ok';
  state('setup-media', ready ? 'ok' : 'warn', ready ? 'FFmpeg · ffprobe'
    : message(media === 'encoders' ? '缺少编码器' : '无法运行 {tool}', { tool: media }));
  showLine(element('setup-media-help'), ready ? '' : media === 'encoders'
    ? '请安装含 libx264 和 AAC 编码器的 FFmpeg。'
    : platform === 'linux' ? '以下安装命令适用于 Ubuntu。安装后重新检查。'
    : platform === 'darwin' ? '用 Homebrew 安装 FFmpeg，然后重新检查。'
    : '请安装 FFmpeg，重新打开终端并运行 npm start。');
  showLine(element('setup-command'), ready ? '' : instructions[platform]);
}

function showModels({ status: omp, models }: ModelDiscovery) {
  const found = models.length > 0;
  state('setup-omp', found ? 'ok' : 'warn', found ? message('{count} 个图文模型', { count: models.length })
    : message(omp === 'missing' ? '找不到 OMP' : omp === 'ok' ? '没有图文模型' : '无法读取模型列表'));
  showLine(element('setup-omp-help'), found ? '' : omp === 'missing'
    ? '安装 OMP 后运行 omp setup 连接模型。重新打开终端并运行 npm start。'
    : omp === 'ok' ? '在另一终端运行 omp setup，连接支持图文和工具调用的模型，然后重新检查。'
    : '请在终端运行 omp --version 检查安装。若版本不支持列出模型，可手动配置。');
  element('setup-install').hidden = found;
}

export function setupGuide(refresh: (settings: ModelSettings) => Promise<void>) {
  const dialog = element<HTMLDialogElement>('setup-guide');
  const retry = element<HTMLButtonElement>('setup-retry');
  const close = element<HTMLButtonElement>('setup-close');
  const save = element<HTMLButtonElement>('setup-save');
  const model = element<HTMLSelectElement>('setup-model');
  const level = element<HTMLSelectElement>('setup-level');
  const options = element('setup-options');
  const error = element('setup-error');
  let revision = 0;
  let choice = 0;
  let settings: ModelSettings;
  let mediaReady = false;
  let saving = false;

  async function selectModel() {
    const token = ++choice;
    const id = model.value;
    save.disabled = level.disabled = true;
    level.replaceChildren();
    showLine(error);
    if (!id) return;
    level.add(option(message('检查中…'), ''));
    try {
      const caps = await modelCapabilities(id, AbortSignal.timeout(15_000));
      if (token !== choice) return;
      if (!caps.input.includes('image') || !caps.input.includes('text')) throw new Error();
      const levels: ThinkingLevel[] = caps.thinkingLevels.length ? caps.thinkingLevels : ['off'];
      const preferred = id === settings.defaultModelId ? settings.defaultThinkingLevel : DEFAULT_THINKING_LEVEL;
      renderThinkingOptions(level, levels, levels.includes(preferred) ? preferred
        : levels.includes(DEFAULT_THINKING_LEVEL) ? DEFAULT_THINKING_LEVEL : levels[0]);
      level.disabled = levels.length < 2;
      save.disabled = false;
    } catch {
      if (token !== choice) return;
      level.replaceChildren();
      showLine(error, '无法确认模型的输入能力和思考档位。请换一个模型或重新检查。');
    }
  }

  async function check() {
    const token = ++revision;
    choice++;
    retry.disabled = save.disabled = save.hidden = options.hidden = true;
    model.replaceChildren();
    for (const name of ['media', 'omp']) {
      state('setup-' + name, 'loading', message('检查中…'));
      showLine(element('setup-' + name + '-help'));
    }
    element('setup-install').hidden = element('setup-command').hidden = true;
    showLine(error);
    const timer = window.setTimeout(() => {
      if (token === revision) state('setup-omp', 'loading', message('OMP 正在刷新列表，可能需要约 20 秒…'));
    }, 2300);
    try {
      const signal = AbortSignal.timeout(30_000);
      const post = { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal };
      const [result, current] = await Promise.all([
        fetchJson<ModelDiscovery>(SETUP_MODELS_PATH, '', post).then(value => {
          window.clearTimeout(timer);
          if (token === revision) showModels(value);
          return value;
        }),
        fetchJson<ModelSettings>(MODEL_SETTINGS_PATH, '', { signal }),
        fetchJson<MediaCheck>(SETUP_CHECK_PATH, '', post).then(value => {
          if (token !== revision) return;
          mediaReady = value.media === 'ok';
          showMedia(value);
        }),
      ]);
      if (token !== revision) return;
      settings = current;
      if (!result.models.length) return;
      save.hidden = false;
      const active = result.models.includes(current.defaultModelId) ? current.defaultModelId
        : result.models.length === 1 ? result.models[0] : '';
      if (!active) model.add(option(message('请选择图文模型'), ''));
      for (const id of result.models) model.add(new Option(id, id));
      model.value = active;
      options.hidden = false;
      void selectModel();
    } catch {
      if (token !== revision) return;
      for (const name of ['media', 'omp']) state('setup-' + name, 'warn', message('未确认'));
      showLine(error, '检查失败。请确认游感正在运行，然后重新检查。');
    } finally {
      window.clearTimeout(timer);
      if (token === revision) retry.disabled = false;
    }
  }

  async function apply() {
    if (saving || save.disabled || !isThinkingLevel(level.value)) return;
    saving = save.disabled = model.disabled = level.disabled = retry.disabled = close.disabled = true;
    showLine(error);
    try {
      const next = await fetchJson<ModelSettings>(MODEL_SETTINGS_PATH, '无法保存模型设置。', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(20_000),
        body: JSON.stringify({ revision: settings.revision, models: settings.models,
          defaultModelId: model.value, defaultThinkingLevel: level.value }),
      });
      await refresh(next);
      showLine(element('setup-success'), mediaReady ? '评测设置保存成功。请选择视频，再点「开始分析」。'
        : '模型设置保存成功。开始评测前，请按「评测设置」中的提示安装视频工具。');
      dialog.close();
    } catch (cause) {
      showLine(error, cause instanceof ApiError && cause.status === 409
        ? '其他窗口修改了模型设置。请重新检查后再保存。' : '无法保存模型设置。请重新检查，或前往设置页查看各档配置。');
    } finally {
      saving = model.disabled = retry.disabled = close.disabled = false;
      level.disabled = level.length < 2;
    }
  }

  element('show-setup').onclick = () => { element('setup-success').hidden = true; dialog.showModal(); void check(); };
  close.onclick = () => dialog.close();
  dialog.oncancel = event => { if (saving) event.preventDefault(); };
  dialog.onclose = () => { revision++; choice++; };
  model.onchange = () => { void selectModel(); };
  retry.onclick = () => { void check(); };
  save.onclick = () => { void apply(); };
}
