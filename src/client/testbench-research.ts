import type { TestbenchMaterial, TestbenchMaterialSummary } from '../contracts.js';
import type { BehaviorEntry, FeedbackEntry, ResearchAudio, ResearchMaterial } from '../research.js';
import { behaviorKinds, visualChannels } from '../research.js';
import { node } from './dom.js';
import { message } from './i18n.js';
import { eventClip, evidencePreview, evidenceTime, searchableEntries } from './testbench-materials.js';

function notes(label: string, values: string[]) {
  return node('div', 'bench-event-note', [node('strong', '', message(label)),
    ...(values.length ? values.map(value => node('p', '', value)) : [node('span', 'settings-hint', message('未提出'))])]);
}

function samples(result: TestbenchMaterial, items: BehaviorEntry['observations'], event: FeedbackEntry['event'], reset?: number) {
  const source = result.eventDescriptions;
  const reference = source?.entries.find(entry => entry.id === event.id);
  const labels = { before: '发生前', during: '发生时', after: '发生后', supplemental: '补充采样' };
  return node('ol', 'bench-event-images', items.map(item => {
    const { preview, heading } = evidencePreview(result, event.id, item);
    const note = reference?.observations.find(row => row.frame === item.frame && row.timeUs === item.timeUs);
    heading.append(node('strong', '', message(labels[item.phase ?? note?.phase ?? 'supplemental'])));
    if (item.frame === reset) heading.append(node('strong', '', message('疑似重置')));
    return node('li', '', [preview, heading, ...(note ? [
      node('small', 'settings-hint', message('事件模型描述 · 未独立核实')), node('p', '', note.state),
    ] : [])]);
  }));
}

function soundView(entry: FeedbackEntry, audio: ResearchAudio, current: boolean) {
  const box = node('div', 'bench-event-note', [node('strong', '', message('音轨核对'))]);
  const offset = (us: number) => (us > 0 ? '+' : '') + (us / 1000).toFixed(3) + ' ms';
  const peak = current ? entry.audio.loudest : undefined;
  if (peak) box.append(node('p', '', message('附近最响的 20 毫秒 · {time} · {offset} · {level} dBFS', {
    time: evidenceTime(peak.startUs) + ' – ' + evidenceTime(peak.endUs), offset: offset(peak.startOffsetUs), level: peak.rmsDbfs,
  })));
  if (peak) box.append(node('small', 'settings-hint', message('时差按测量窗口起点计算，声音实际起点未知。')));
  if (entry.audio.cues.length) box.append(node('small', 'settings-hint', message('声音识别线索 · 未独立核实')));
  for (const match of entry.audio.cues) {
    const cue = audio.evidence.find(item => item.id === match.id)!;
    box.append(node('p', '', cue.id + ' · ' + evidenceTime(cue.startMs * 1000) + ' – ' + evidenceTime(cue.endMs * 1000)
      + ' · ' + offset(match.startOffsetUs) + ' · ' + cue.observation));
  }
  if (!entry.audio.cues.length) box.append(node('p', 'settings-hint', message('此窗口未匹配到声音线索。')));
  return box;
}

function feedbackCard(result: TestbenchMaterial, entry: FeedbackEntry, audio: ResearchAudio) {
  const card = node('article', 'bench-recognition-entry bench-event');
  card.append(node('h3', '', [node('code', '', entry.id), node('span', '', evidenceTime(entry.event.timeUs)),
    node('span', '', entry.event.id)]));
  const channels = node('dl', 'testbench-prompt-metrics');
  for (const name of Object.keys(visualChannels) as (keyof typeof visualChannels)[]) {
    const item = entry.channels[name];
    const label = 'frames' in item ? message('模型标注 · 帧 {first} → {last}', { first: item.frames[0], last: item.frames[1] })
      : message(item.status === 'insufficient' ? '采样不足' : '采样画面中未确认变化');
    channels.append(node('dt', '', message(visualChannels[name])), node('dd', '', label));
  }
  card.append(samples(result, entry.observations, entry.event), channels, soundView(entry, audio, result.feedback?.schemaVersion === 2));
  return card;
}

function behaviorCard(result: TestbenchMaterial, entry: BehaviorEntry) {
  const card = node('article', 'bench-recognition-entry bench-event', [
    node('h3', '', [node('code', '', entry.id), node('span', '', message('模型归类 · {kind}', { kind: message(behaviorKinds[entry.kind]) })),
      node('span', 'settings-hint', message('独立观察片段 · {count}', { count: entry.observedCount }))]),
  ]);
  if (entry.kind === 'retry') card.append(node('p', 'settings-hint',
    message('首段为初次尝试，后续片段展示重置后的重试线索。')));
  for (const { frames, event, spanUs, resetFrame } of entry.occurrences) {
    card.append(node('h4', '', event.id + ' · ' + evidenceTime(event.timeUs)),
      node('p', 'settings-hint', message('首末采样相隔 {seconds} 秒', { seconds: (spanUs / 1_000_000).toFixed(6) })),
      samples(result, entry.observations.filter(sample => frames.includes(sample.frame)), event, resetFrame));
  }
  card.append(notes('解释与心理推测', entry.hypotheses));
  return card;
}

export function researchView(result: TestbenchMaterial, material: ResearchMaterial, open: (item: TestbenchMaterialSummary) => void) {
  const view = node('section', '', [
    node('strong', '', message('本次取到 {count} 个不同帧', { count: material.sampledFrames })),
    node('p', 'settings-hint', message(material.type === 'behavior'
      ? '行为类别是对画面线索的归纳。片段数不能证明输入次数、持续停留或玩家感受。'
      : '仅列采样画面中的变化。声音时差按线索起点相对事件计算，窗口重叠与音量变化不能证明触发关系或输入延迟。')),
  ]);
  if (material.schemaVersion !== 2 || !material.sourceSha256) view.append(node('p', 'bench-event-note',
    message('此版研究记录缺少录像摘要或未分离模型描述与证据。请重新生成后再选用。')));
  if (material.type === 'feedback') {
    for (const warning of material.audio.warnings) view.append(node('p', 'bench-event-note', message(warning)));
  }
  if (material.schemaVersion === 2 && material.questions.length) view.append(notes('未决问题', material.questions));
  const source = result.dependencies?.find(input => input.material.id === material.sources.events.materialId);
  function cardFor(entry: BehaviorEntry | FeedbackEntry, card: HTMLElement) {
    if (material.schemaVersion === 2 && entry.questions.length) card.append(notes('未决问题', entry.questions));
    if (result.videoAvailable) card.append(eventClip(result, entry));
    if (source) {
      const link = node('button', 'button button-quiet', message('查看关键事件记录 · v{version}', {
        version: source.material.version,
      }), { type: 'button' });
      link.addEventListener('click', () => open(source.material));
      card.append(link);
    }
    return card;
  }
  const cards = material.type === 'behavior'
    ? material.entries.map(entry => cardFor(entry, behaviorCard(result, entry)))
    : material.entries.map(entry => cardFor(entry, feedbackCard(result, entry, material.audio)));
  if (cards.length) view.append(searchableEntries(result, cards));
  return view;
}
