import { availableThinkingLevels, COMMENTARY_MODEL_HEADER, FACT_MODEL_HEADER, GRAMMAR_MODEL_HEADER, HOME_ANALYSIS_TIERS,
  isThinkingLevel, MODEL_SETTINGS_PATH, OBSERVATION_MODEL_HEADER, tierModelChoice } from '../contracts.js';
import type { AnalysisParameterPrefill, ModelAlias, ModelOption, ModelSettings, RecordedModel, TierModelRole } from '../contracts.js';
import { element, option, renderThinkingOptions, showLine } from './dom.js';
import { fetchJson } from './http.js';
import { message } from './i18n.js';

type Preset = ModelOption | ModelAlias;
type Follow = { label: string; source?: RecordedModel };

function modelPicker(role: TierModelRole, update: () => void) {
  const select = element<HTMLSelectElement>(role + '-model');
  const thinking = element<HTMLSelectElement>(role + '-thinking');
  const note = element(role + '-model-note');
  let selected: RecordedModel | undefined;
  let overridden = false;
  let models: Preset[] = [];
  let follow: Follow | undefined;
  let preset: Preset | undefined;
  let stale = false;

  function render() {
    const active = selected ?? follow?.source;
    const level = active?.thinkingLevel;
    const matches = models.filter(model => model.modelId === active?.modelId);
    preset = !active ? (follow ? undefined : models[0]) : active.id === undefined
      ? matches.find(model => level && availableThinkingLevels(model).includes(level)) ?? matches[0]
      : matches.find(model => model.id === active.id);
    const levels = preset ? availableThinkingLevels(preset) : [];
    stale = Boolean(preset && level && !levels.includes(level));
    select.replaceChildren(...models.map(model => model.id ? new Option(model.alias, model.id)
      : option(message('默认模型 · {model}', { model: model.modelId }), '')));
    if (follow) {
      const source = follow.source;
      const model = source?.id ? models.find(item => item.id === source.id)?.alias : source?.modelId;
      select.prepend(option(message(follow.label, { model: model ?? message('不可用') }), 'follow'));
    }
    if (selected && !preset) {
      const missing = option(selected.modelId ? message('{model}（不可用）', { model: selected.modelId }) : message('不可用'), 'unavailable');
      missing.disabled = true;
      select.add(missing);
      select.setAttribute('aria-invalid', 'true');
    } else select.removeAttribute('aria-invalid');
    select.value = follow && !selected ? 'follow' : preset?.id ?? 'unavailable';
    select.title = active?.modelId ?? preset?.modelId ?? '';
    renderThinkingOptions(thinking, levels, level ?? preset?.thinkingLevel);
    showLine(note, selected && !preset ? '所选模型已更改或删除，请重新选择。'
      : stale && level ? message('原档位 {level} 已停用，请重新选择。', { level }) : '');
  }

  function choose(value?: RecordedModel) {
    selected = value;
    overridden = true;
  }

  select.onchange = () => {
    const model = models.find(item => item.id === select.value);
    choose(model && (follow || model.id)
      ? { id: model.id, modelId: model.modelId, thinkingLevel: model.thinkingLevel } : undefined);
    render();
    update();
  };
  thinking.onchange = () => {
    const level = thinking.value;
    if (!preset || !isThinkingLevel(level) || !availableThinkingLevels(preset).includes(level)) return;
    choose({ id: preset.id, modelId: preset.modelId, thinkingLevel: level });
    render();
    update();
  };

  return {
    setModels(next: Preset[], parent?: Follow) { models = next; follow = parent; render(); },
    choose,
    useDefault(settings: ModelSettings, planId: string, switched: boolean) {
      if (overridden && !switched) return;
      overridden = false;
      const entry = settings.tierDefaults?.[planId]?.[role];
      selected = entry ? tierModelChoice(settings, planId, role) ?? { id: entry.id, modelId: '' } : undefined;
    },
    setBusy(busy: boolean) {
      select.disabled = busy || !models.length;
      thinking.disabled = busy || !preset || (!stale && availableThinkingLevels(preset).length < 2);
    },
    get choice() {
      if (!preset || stale) return;
      return { id: preset.id, modelId: preset.modelId, thinkingLevel: (selected ?? follow?.source)?.thinkingLevel ?? preset.thinkingLevel };
    },
    apply(headers: Headers, name: string) {
      const choice = this.choice;
      headers.set(name, JSON.stringify(follow && !selected ? { ...choice, follow: true } : choice));
    },
  };
}

export function homeModels(update: () => void) {
  const observation = modelPicker('observation', refreshFollowers);
  const commentary = modelPicker('commentary', refreshFollowers);
  const fact = modelPicker('fact', update);
  const grammar = modelPicker('grammar', update);
  const pickers = [observation, commentary, fact, grammar];
  const notice = element('model-notice');
  const status = element('model-status');
  let settings: ModelSettings | undefined;
  let request = 0;
  let loading = false;
  let failed = false;
  let checkedAt = 0;
  let images = new Set<string>();
  let visual: Preset[] = [];
  let locked = false;
  let tier = '';
  let tierChanged = false;

  function showFollowers() {
    if (!settings) return;
    fact.setModels(visual, locked
      ? { label: '跟随默认 · {model}', source: visual[0] }
      : { label: '跟随研究 · {model}', source: observation.choice });
    grammar.setModels([visual[0], ...settings.models], { label: '跟随作者 · {model}', source: commentary.choice });
  }

  function refreshFollowers() {
    showFollowers();
    update();
  }

  function render() {
    if (!settings || loading) return;
    const reset = tierChanged && !!Object.keys(settings.tierDefaults ?? {}).length;
    for (const picker of pickers) picker.useDefault(settings, tier, reset);
    tierChanged = false;
    visual = [{ id: '', alias: '默认模型', modelId: settings.defaultModelId, thinkingLevel: settings.defaultThinkingLevel },
      ...settings.models.filter(model => images.has(model.modelId))];
    observation.setModels(visual);
    commentary.setModels(visual);
    showFollowers();
  }

  async function refresh(initial?: ModelSettings) {
    const id = ++request;
    loading = true;
    update();
    try {
      const next = initial ?? await fetchJson<ModelSettings>(MODEL_SETTINGS_PATH, '无法读取模型设置，请刷新后重试。');
      if (id !== request) return;
      if (next.revision !== settings?.revision || next.defaultModelId !== settings.defaultModelId) checkedAt = 0;
      settings = next;
      failed = false;
      if (Date.now() - checkedAt < 60_000) return;
      if (!settings.models.length) {
        images.clear();
        checkedAt = Date.now();
        showLine(status);
        return;
      }
      showLine(status, '正在读取模型的图像输入能力…');
      const error = '部分模型的图像输入能力无法读取。';
      try {
        const capabilities = await fetchJson<{ models: string[]; incomplete: boolean }>('/api/model-image-inputs', error);
        if (id !== request) return;
        images = new Set(capabilities.models);
        showLine(status, capabilities.incomplete ? error : '');
        if (!capabilities.incomplete) checkedAt = Date.now();
      } catch {
        if (id === request) showLine(status, error);
      }
    } catch {
      if (id === request) failed = true;
    } finally {
      if (id === request) {
        loading = false;
        showLine(notice, failed ? '无法读取模型设置，请刷新后重试。' : '');
        render();
        update();
      }
    }
  }

  return {
    refresh,
    setPlan(planId: string, fixed: boolean) {
      const next = !fixed && HOME_ANALYSIS_TIERS.some(item => item.planId === planId) ? planId : '';
      if (next === tier && fixed === locked) return;
      tierChanged ||= next !== tier;
      tier = next;
      locked = fixed;
      render();
    },
    prefill(data: AnalysisParameterPrefill) {
      tierChanged = false;
      observation.choose(locked ? undefined : data.observationModel);
      commentary.choose(data.commentaryModel);
      const changed = locked && (data.factModel?.modelId !== settings?.defaultModelId
        || data.factModel?.thinkingLevel !== settings?.defaultThinkingLevel);
      fact.choose(data.factFollow && !changed ? undefined : data.factModel);
      grammar.choose(data.grammarFollow ? undefined : data.grammarModel);
      render();
    },
    setBusy(busy: boolean) {
      for (const picker of pickers) picker.setBusy(loading || busy || (picker === observation && locked));
    },
    get invalid() { return loading || failed || (!locked && !observation.choice) || !commentary.choice || !fact.choice || !grammar.choice; },
    apply(headers: Headers) {
      if (!locked) observation.apply(headers, OBSERVATION_MODEL_HEADER);
      commentary.apply(headers, COMMENTARY_MODEL_HEADER);
      fact.apply(headers, FACT_MODEL_HEADER);
      grammar.apply(headers, GRAMMAR_MODEL_HEADER);
    },
  };
}
