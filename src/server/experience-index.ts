import type { PlanResult } from '../analysis-plans.js';
import type { EvidenceMaterial, VideoSegment } from '../contracts.js';
import { behaviorKinds } from '../research.js';

function spaced<T>(rows: T[], limit: number) {
  return rows.length <= limit ? rows : Array.from({ length: limit }, (_, i) => rows[Math.round(i * (rows.length - 1) / (limit - 1))]);
}

export function experienceIndex({ materials }: PlanResult): string {
  if (!materials.segments) return '';
  const segments: VideoSegment[] = JSON.parse(materials.segments.text).segments;
  const single = segments.length === 1;
  const labels = single ? ['S1 前段', 'S1 中段', 'S1 后段'] : segments.map((_, i) => 'S' + (i + 1));
  const coverage = labels.map(() => Infinity);
  const comparisons: string[] = [];
  const windows = new Map<string, { frame: number; timeUs: number; text: string }>();
  const patterns: string[] = [];
  const counters: string[] = [];
  for (const type of ['interface', 'elements', 'events', 'behavior', 'feedback', 'gameplay'] as const) {
    const material = materials[type];
    if (!material?.evidence.length) continue;
    const data: EvidenceMaterial = JSON.parse(material.text);
    if (data.type !== type) continue;
    if (data.type === 'behavior' || data.type === 'feedback') {
      const source = data.sources.events;
      if (!materials.events || source.materialId !== materials.events.id || source.version !== materials.events.version) continue;
    }
    const points = new Map<number, { segment: number; timeUs: number; text: string }>();
    for (const { frame, timeUs } of material.evidence) {
      if (!Number.isSafeInteger(frame) || frame < 0 || !Number.isSafeInteger(timeUs) || timeUs < 0) continue;
      const segment = single ? Math.floor(timeUs * 3 / (segments[0].endMs * 1000))
        : segments.findIndex(row => row.startMs * 1000 <= timeUs && timeUs < row.endMs * 1000);
      if (!labels[segment]) continue;
      coverage[segment] = Math.min(coverage[segment], frame);
      points.set(frame, { segment, timeUs, text: labels[segment] + ' #' + frame });
    }
    function point({ frame, timeUs }: { frame: number; timeUs: number }) {
      const hit = points.get(frame);
      return hit?.timeUs === timeUs ? hit : undefined;
    }
    if (data.type === 'elements' || data.type === 'interface') {
      const rows = [];
      for (const { id, observations } of data.entries) {
        if (typeof id !== 'string' || !(type === 'elements' ? /^E\d{2,3}$/ : /^UI\d{2,3}$/).test(id)) continue;
        const hits = observations.map(point).filter(hit => hit !== undefined).sort((a, b) => a.timeUs - b.timeUs);
        if (hits.length > 1 && hits[0].segment !== hits.at(-1)!.segment) {
          rows.push(id + ' ' + hits[0].text + ' ↔ ' + hits.at(-1)!.text);
        }
      }
      comparisons.push(...spaced(rows, 3));
    } else if (data.type === 'events') {
      for (const { id, observations } of data.entries) {
        if (typeof id !== 'string' || !/^EV\d{3}$/.test(id) || observations.length < 2 || !observations.every(point)) continue;
        const during = observations.find(item => item.phase === 'during');
        if (!during) continue;
        const text = id + ' ' + observations.map(item => item === during ? point(item)!.text : '#' + item.frame).join(' / ');
        windows.set(id, { frame: during.frame, timeUs: during.timeUs, text });
      }
    } else if (data.type === 'gameplay') {
      for (const { id, observations } of data.entries) {
        if (typeof id !== 'string' || !/^R\d{3}$/.test(id)) continue;
        const support = observations.find(item => item.kind === 'support' && point(item));
        const counter = observations.find(item => item.kind === 'counter' && point(item));
        if (support && counter) counters.push(id + ' 支持候选 ' + point(support)!.text + ' ↔ 反例候选 ' + point(counter)!.text);
      }
    } else if (data.type === 'behavior' || data.type === 'feedback') {
      for (const entry of data.entries) {
        if (typeof entry.id !== 'string') continue;
        const hits = entry.observations.filter(item => {
          const event = windows.get(item.eventId);
          return item.phase === 'during' && point(item) && event?.frame === item.frame && event.timeUs === item.timeUs;
        });
        if ('kind' in entry) {
          if (!/^B\d{3}$/.test(entry.id) || !Object.hasOwn(behaviorKinds, entry.kind) || hits.length < 2) continue;
          const pair = [hits[0], hits.at(-1)!];
          if (pair[0].eventId === pair[1].eventId) continue;
          patterns.push(entry.id + ' ' + behaviorKinds[entry.kind] + '候选 ' + pair.map(item => item.eventId + ' ' + point(item)!.text).join(' ↔ '));
        } else if (/^F\d{3}$/.test(entry.id) && hits.length === 1) {
          const event = windows.get(hits[0].eventId)!;
          event.text += ' 反馈记录 ' + entry.id;
        }
      }
    }
  }
  const covered = coverage.flatMap((frame, i) => Number.isFinite(frame) ? [labels[i] + ' #' + frame] : []);
  const missing = labels.filter((_, i) => !Number.isFinite(coverage[i]));
  if (covered.length < 2 && windows.size < 2 && !patterns.length && !counters.length) return '';
  const examples = [...comparisons, ...spaced(patterns, 3), ...spaced([...windows.values()], 4).map(event => event.text), ...spaced(counters, 2)];
  return [
    '', '## 跨段回看线索',
    '仅供定位，不可引用为证据。编号沿用上方对应物料。回看原片，比较选择、反馈与下一次机会，寻找相反实例。采样点不代表连续过程。',
    ...(single ? ['分段物料只有 S1。前、中、后段按录像时长三等分，仅供定位。'] : []),
    '- 分段取样　' + spaced(covered, 6).join('、'),
    ...(missing.length ? ['- 共 ' + missing.length + ' 段缺少结构化取帧。请优先补看 ' + spaced(missing, 6).join('、') + '。'] : []),
    ...examples.map(row => '- ' + row),
    '',
  ].join('\n');
}
