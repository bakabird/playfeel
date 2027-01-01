import type { EventEntry, EventMaterial, GameplayEvidence, GameplayMaterial } from '../contracts.js';

export type CandidateLink = {
  ruleId: string;
  supportFrame: number;
  eventId: string;
  eventFrame: number;
  kind: 'sameFrame' | 'interval' | 'nearby';
  distanceUs: number;
};

const priority = { sameFrame: 0, interval: 1, nearby: 2 };

function compare(a: CandidateLink, b: CandidateLink) {
  return priority[a.kind] - priority[b.kind] || a.distanceUs - b.distanceUs || a.supportFrame - b.supportFrame;
}

function sharedSubject(support: GameplayEvidence, event: EventEntry) {
  if (!support.segment || !event.segments?.some(s => s.index === support.segment.index && s.title === support.segment.title)
    || !Array.isArray(support.elements) || !Array.isArray(event.elements) || !Array.isArray(support.interface) || !Array.isArray(event.interface)) return false;
  const elements = support.elements.filter(a => event.elements.some(b => a.id === b.id && a.name === b.name));
  if (support.elements.length && !elements.length) return false;
  const sameInterface = support.interface.some(a => event.interface.some(b => a.id === b.id && a.name === b.name));
  if (sameInterface) return true;
  if (!support.interface.length || !event.interface.length) return elements.length > 0;
  return elements.some(element => support.interface.some(ui => ui.name === element.name));
}

function locate(ruleId: string, support: GameplayEvidence, event: EventEntry): CandidateLink | undefined {
  const frames = event.observations;
  if (frames.length < 2 || !sharedSubject(support, event)) return;
  let nearest = frames[0];
  for (const sample of frames) {
    const delta = sample.timeUs - support.timeUs;
    if (Math.sign(sample.frame - support.frame) !== Math.sign(delta)) return;
    if (Math.abs(delta) < Math.abs(nearest.timeUs - support.timeUs)) nearest = sample;
  }
  const distanceUs = Math.abs(nearest.timeUs - support.timeUs);
  const kind = distanceUs === 0 ? 'sameFrame'
    : support.timeUs > frames[0].timeUs && support.timeUs < frames.at(-1)!.timeUs ? 'interval' : 'nearby';
  if (kind === 'nearby' && distanceUs > 500_000) return;
  return { ruleId, supportFrame: support.frame, eventId: event.id, eventFrame: nearest.frame, kind, distanceUs };
}

export function candidateLinks(manual: GameplayMaterial, events: EventMaterial, eventMaterialId: string, eventVersion: number): CandidateLink[] {
  const source = manual.sources?.events;
  if (!source || source.materialId !== eventMaterialId || source.version !== eventVersion
    || !manual.sourceSha256 || manual.sourceSha256 !== events.sourceSha256
    || manual.videoId !== events.videoId || manual.durationMs !== events.durationMs) return [];
  for (const key of ['elements', 'segments', 'interface'] as const) {
    const ref = events.sources?.[key];
    if (key === 'interface' && !ref && events.entries.every(event => !event.interface?.length)) continue;
    if (!ref || ref.materialId !== manual.sources[key]?.materialId || ref.version !== manual.sources[key].version) return [];
  }
  const result: CandidateLink[] = [];
  for (const rule of manual.entries) {
    if (rule.status !== 'confirmed' || !(rule.basis === 'text' && rule.evidenceCheck === 'same-frame-quotes'
      || rule.basis === 'pattern' && rule.evidenceCheck === 'separate-events')) continue;
    const supports = rule.observations.filter(obs => obs.kind === 'support');
    const linked = new Set(supports.flatMap(obs => obs.events.map(ref => ref.id)));
    for (const event of events.entries) {
      if (linked.has(event.id)) continue;
      let best: CandidateLink | undefined;
      for (const support of supports) {
        if (support.events.length) continue;
        const match = locate(rule.id, support, event);
        if (match && (!best || compare(match, best) < 0)) best = match;
      }
      if (best) result.push(best);
    }
  }
  return result.sort(compare).slice(0, 12);
}
