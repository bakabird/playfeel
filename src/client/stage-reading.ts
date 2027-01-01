import type { PlanMaterial } from '../analysis-plans.js';
import { GAMEPLAY_BASES, GAMEPLAY_CATEGORIES, GAMEPLAY_KINDS, GAMEPLAY_STATUSES } from '../contracts.js';
import type { EvidenceMaterial, VideoSegment } from '../contracts.js';
import { eventSamplingNote, materialAdjustments, node, roleQuote, sampledPhases, timeLabel } from './dom.js';
import { behaviors, channels } from './home-plan.js';
import { message } from './i18n.js';
import type { LocalizedText } from './i18n.js';
import { renderText } from './report-reader.js';

function required(value: string) {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError();
  return value;
}

function integer(value: number) {
  if (!Number.isSafeInteger(value) || value < 0) throw new TypeError();
  return value;
}

function clock(value: number, scale = 1) {
  const ms = integer(value) / scale;
  const fraction = Math.floor(ms) % 1000;
  return timeLabel(ms) + (fraction ? '.' + String(fraction).padStart(3, '0') : '');
}

function entry(title: LocalizedText, meta: string, ...body: HTMLElement[]) {
  return node('article', 'stage-reading-entry', [
    node('h4', '', [node('span', '', title), node('small', 'stage-reading-meta', meta)]), ...body,
  ]);
}

function line(...parts: LocalizedText[]) {
  return node('li', '', () => parts.map(part => typeof part === 'function' ? part() : part).join(' · '));
}

function notes({ hypotheses = [], questions = [] }: { hypotheses?: string[]; questions?: string[] }) {
  return [...hypotheses.map(text => node('p', '', message('推测 · {text}', { text: required(text) }))),
    ...questions.map(text => node('p', '', message('未决问题 · {text}', { text: required(text) })))];
}

function segments(items: VideoSegment[]) {
  return items.map(({ title, summary, startMs, endMs }, i) => {
    if (endMs <= startMs) throw new TypeError();
    return entry(required(title), 'S' + (i + 1) + ' · ' + clock(startMs) + '–' + clock(endMs), node('p', '', required(summary)));
  });
}

function entries(data: EvidenceMaterial) {
  switch (data.type) {
    case 'elements':
    case 'interface':
      return data.entries.map(item => {
        const rows = item.observations.map(obs => {
          const parts: LocalizedText[] = [clock(obs.timeUs, 1000), required(obs.scene), required(obs.position), required(obs.state)];
          if (obs.text) parts.push('“' + required(obs.text) + '”');
          if (obs.teaching && obs.teaching !== '未知') parts.push(message('教学信息 · {text}', { text: required(obs.teaching) }));
          return line(...parts);
        });
        const body = entry(required(item.name), required(item.id), node('p', '', required(item.appearance)), node('ul', '', rows));
        if (item.role && item.role !== '未知') {
          required(item.role.quote);
          body.append(node('p', '', roleQuote(item.role)));
        }
        return body;
      });
    case 'events':
      return data.entries.map(item => {
        if (item.evidenceMode && item.evidenceMode !== 'sampled' && item.evidenceMode !== 'continuous') throw new TypeError();
        const phases = item.evidenceMode === 'sampled' ? sampledPhases : { before: '事件发生前', during: '事件发生时', after: '事件发生后' };
        return entry(required(item.title), required(item.id) + ' · ' + clock(item.timeUs, 1000),
          ...(item.evidenceMode ? [eventSamplingNote(item)] : []),
          node('ul', '', item.observations.map(obs => line(message(phases[obs.phase]), clock(obs.timeUs, 1000), required(obs.state)))),
          ...notes(item));
      });
    case 'gameplay':
      return data.entries.map(item => entry(required(item.claim), required(item.id),
        node('p', '', message('模型判断 · {status} · 未独立核实', { status: message(GAMEPLAY_STATUSES[item.status]) })),
        node('p', '', () => message(GAMEPLAY_CATEGORIES[item.category])() + ' · ' + message(GAMEPLAY_BASES[item.basis])()),
        node('p', '', message('适用范围 · {scope}', { scope: required(item.scope) })),
        node('p', '', message('模型判断依据 · {text}', { text: required(item.reason) })),
        node('ul', '', item.observations.map(obs => line(message(GAMEPLAY_KINDS[obs.kind]), clock(obs.timeUs, 1000), required(obs.state)))),
        node('p', '', message('复验 · {check}', { check: required(item.check) }))));
    case 'behavior':
      return data.entries.map(item => entry(message('模型归类 · {kind}', { kind: message(behaviors[item.kind]) }), required(item.id),
        node('p', '', message('独立观察片段 · {count}', { count: integer(item.observedCount) })),
        node('ul', '', item.occurrences.map(({ event, spanUs }) => line(required(event.id), clock(event.timeUs, 1000),
          message('首末采样相隔 {seconds} 秒', { seconds: integer(spanUs) / 1_000_000 })))), ...notes(item)));
    case 'feedback':
      return data.entries.map(item => {
        const rows = (Object.keys(channels) as (keyof typeof channels)[]).map(key => {
          const channel = item.channels[key];
          if (!['reported', 'insufficient', 'unconfirmed'].includes(channel.status)) throw new TypeError();
          const status = channel.status === 'reported'
            ? message('模型标注 · 帧 {first} → {last}', { first: integer(channel.frames[0]), last: integer(channel.frames[1]) })
            : message(channel.status === 'insufficient' ? '采样不足' : '采样画面中未确认变化');
          return line(message(channels[key]), status);
        });
        const cues = item.audio.cues.map(({ id }) => {
          const cue = data.audio.evidence.find(evidence => evidence.id === id);
          return cue ? line(clock(cue.startMs), required(cue.observation)) : line(required(id));
        });
        return entry(message('采样事件 · {id}', { id: required(item.event.id) }), required(item.id) + ' · ' + clock(item.event.timeUs, 1000),
          node('ul', '', rows), node('p', '', message('声音线索 · {count} 条，待核实', { count: cues.length })),
          ...(cues.length ? [node('ul', '', cues)] : []), ...notes(item));
      });
  }
}

export function stageReading({ type, text }: Pick<PlanMaterial, 'type' | 'text'>): HTMLElement {
  const empty = () => node('p', 'empty-copy', message('本阶段没有可展示的条目。'));
  if (!text.trim()) return empty();
  if (type === 'description') return renderText(text, 'auto');
  if (type === 'unknown') return renderText(text, 'plain');
  try {
    const value = JSON.parse(text);
    const section = node('section', 'stage-reading');
    if (type === 'segments') {
      const rows = segments(value.segments);
      section.append(...(rows.length ? rows : [empty()]));
      return section;
    }
    const data: EvidenceMaterial = value;
    if (data.type !== type) return renderText(text, 'plain');
    const rows = entries(data);
    section.append(node('p', 'settings-hint', message('物料为模型生成，描述未经独立确认。请对照录像区分直接观察与推论。')));
    if ('adjustments' in data) section.append(...materialAdjustments(data.adjustments));
    if (data.type === 'feedback') for (const warning of data.audio.warnings) section.append(node('p', 'settings-hint', message(warning)));
    section.append(...(rows.length ? rows : [empty()]));
    if ('questions' in data) section.append(...notes(data));
    return section;
  } catch {
    return renderText(text, 'plain');
  }
}
