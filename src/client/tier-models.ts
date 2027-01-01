import { HOME_ANALYSIS_TIERS, isThinkingLevel, TIER_MODEL_ROLES } from '../contracts.js';
import type { ThinkingLevel, TierModelDefaults, TierModelRole } from '../contracts.js';
import { element, node, option, showLine } from './dom.js';
import { message, setText } from './i18n.js';

type Model = {
  id: string;
  alias: string;
  modelId: string;
  thinkingLevel?: ThinkingLevel;
  levels: ThinkingLevel[];
  input?: string[];
};

const labels = { observation: '研究模型', commentary: '评论作者', fact: '事实审查员', grammar: '文法审查员' };

export function tierModelFields(update: () => void) {
  const group = element<HTMLFieldSetElement>('tier-models');
  const error = element('tier-error');
  let defaults: TierModelDefaults = {};
  const fields = HOME_ANALYSIS_TIERS.flatMap(({ name, planId, targetMinutes }) => {
    const heading = node('h3', '', [node('span', '', message(name)),
      node('span', 'tier-minutes', message('{minutes} 分钟', { minutes: targetMinutes! }))]);
    const column = node('section', 'tier-model-column', [heading]);
    group.append(column);
    return TIER_MODEL_ROLES.map(role => {
      const parent = role === 'fact' ? 'observation' : role === 'grammar' ? 'commentary' : undefined;
      const model = node('select', 'tier-model', '', { id: 'tier-' + targetMinutes + '-' + role, autocomplete: 'off' });
      const thinking = node('select', 'tier-thinking', '', { id: model.id + '-thinking', autocomplete: 'off' });
      const title = message('{name} · {role}', { name: message(name), role: message(labels[role]) });
      setText(model, title, 'aria-label');
      setText(thinking, message('{role} · 思考档位', { role: title }), 'aria-label');
      const label = node('label', '', message(labels[role]), { htmlFor: model.id });
      column.append(node('div', 'tier-model-field', [label, thinking, model]));

      function change() {
        const choices = defaults[planId] ??= {};
        if (model.value === 'follow' || (!parent && !model.value)) delete choices[role];
        else {
          const level = thinking.value;
          choices[role] = isThinkingLevel(level) ? { id: model.value, thinkingLevel: level } : { id: model.value };
        }
        if (!Object.keys(choices).length) delete defaults[planId];
        update();
      }
      model.onchange = () => {
        thinking.value = '';
        change();
      };
      thinking.onchange = change;
      return { planId, role, parent, model, thinking } as const;
    });
  });

  function render(global: Model, models: Model[], disabled: boolean) {
    group.disabled = disabled;
    let invalid = false;
    for (const { planId, role, parent, model, thinking } of fields) {
      const selected = defaults[planId]?.[role];
      const available = models.filter(item => item.alias && item.modelId &&
        (!item.input || item.input.includes(role === 'grammar' ? 'text' : 'image')));
      const find = (key: TierModelRole) => {
        const id = defaults[planId]?.[key]?.id;
        return id ? available.find(item => item.id === id) : global;
      };
      const source = parent && !selected ? parent : role;
      const active = find(source);
      const missing = !!selected && !active;
      const levels = selected?.id && active ? active.levels : [];
      const stale = !!selected?.thinkingLevel && !!active && !levels.includes(selected.thinkingLevel);
      model.replaceChildren(option(message('全局默认 · {model}', { model: global.alias }), ''),
        ...available.map(item => new Option(item.alias, item.id)));
      if (parent) {
        const label = parent === 'observation' ? '跟随研究 · {model}' : '跟随作者 · {model}';
        model.prepend(option(message(label, { model: find(parent)?.alias ?? message('不可用') }), 'follow'));
      }
      if (missing) {
        const unavailable = option(message('不可用'), selected.id);
        unavailable.disabled = true;
        model.add(unavailable);
      }
      model.value = selected?.id ?? (parent ? 'follow' : '');
      model.title = active?.modelId ?? '';
      model.setAttribute('aria-invalid', String(missing));

      const level = active?.thinkingLevel ?? '—';
      const inherited = parent && !selected ? defaults[planId]?.[parent]?.thinkingLevel : undefined;
      thinking.replaceChildren(option(levels.length > 1 || stale ? message('默认 · {level}', { level }) : inherited ?? level, ''),
        ...levels.map(value => new Option(value, value)));
      if (stale) {
        const previous = option(message('{level}（已停用）', { level: selected.thinkingLevel! }), selected.thinkingLevel!);
        previous.disabled = true;
        thinking.add(previous);
      }
      thinking.value = selected?.thinkingLevel ?? '';
      thinking.disabled = missing || (levels.length < 2 && !selected?.thinkingLevel);
      thinking.setAttribute('aria-invalid', String(stale));
      invalid ||= missing || stale;
    }
    showLine(error, invalid ? '请重新选择标红的模型或思考档位。' : '');
    return !invalid;
  }

  return {
    load(value?: TierModelDefaults) { defaults = value ?? {}; },
    get value() { return defaults; },
    render,
  };
}
