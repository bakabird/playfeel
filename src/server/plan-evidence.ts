import type { PlanMaterial } from '../analysis-plans.js';
import type { EvidenceMaterial } from '../contracts.js';
import { hasFrameEvidence } from './testbench-recognition.js';

export function matchesRecording(material: PlanMaterial, digest?: string, timeline?: (number | undefined)[]) {
  if (!digest || !/^[a-f0-9]{64}$/.test(digest) || material.sourceSha256 !== digest || material.video.sourceSha256 !== digest
    || material.origin !== 'model' || material.independentlyVerified !== false || !Array.isArray(material.evidence)) return false;
  if (!hasFrameEvidence(material.type)) return !material.evidence.length && !material.hashes;
  const data: EvidenceMaterial = JSON.parse(material.text);
  if (data.type !== material.type || data.videoId !== material.video.id || data.durationMs !== material.video.durationMs
    || data.sourceSha256 !== digest || !material.hashes || !Array.isArray(data.entries)) return false;
  if (data.type === 'behavior' || data.type === 'feedback') {
    if (data.schemaVersion !== 2 || data.evidenceScope !== 'sampledFrames' || data.modelAssessment !== 'unverified') return false;
  } else if (data.schemaVersion !== 1) return false;
  if (data.type === 'events' && data.entries.some(entry => entry.titleStatus !== 'unverified_model_text'
    || entry.verification?.frameTimes !== 'checked' || entry.verification.referenceIds !== 'checked'
    || entry.verification.input !== 'unknown' || entry.verification.causality !== 'unknown' || entry.verification.outcome !== 'unknown'
    || entry.observations.some(obs => obs.stateStatus !== 'unverified_model_text'))) return false;
  if (data.type === 'gameplay' && (data.revision || data.entries.some(entry => entry.origin?.kind !== 'model'
    || entry.origin.independentlyVerified !== false || entry.observations.some(obs => obs.stateOrigin !== 'model'
      || obs.events.some(event => event.titleStatus !== 'unverified_model_text'))))) return false;
  const times = new Map<number, number>();
  for (const { frame, timeUs, sha256 } of material.evidence) {
    if (!Number.isSafeInteger(frame) || frame < 0 || times.has(frame) || !Number.isSafeInteger(timeUs)
      || timeUs < 0 || timeUs >= data.durationMs * 1000 || (timeline && timeline[frame] !== timeUs)
      || !/^[a-f0-9]{64}$/.test(sha256) || material.hashes[frame] !== sha256) return false;
    times.set(frame, timeUs);
  }
  const frames = new Set<number>();
  const ids = new Set<string>();
  for (const entry of data.entries) {
    if (!entry.id || ids.has(entry.id)) return false;
    ids.add(entry.id);
    for (const { frame, timeUs } of entry.observations) {
      if (!times.has(frame) || times.get(frame) !== timeUs) return false;
      frames.add(frame);
    }
  }
  return frames.size === times.size && times.size === Object.keys(material.hashes).length;
}
