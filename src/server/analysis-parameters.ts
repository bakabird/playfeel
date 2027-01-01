import { join } from 'node:path';
import { isModelId } from '../contracts.js';
import type { AnalysisHistoryDetail, AnalysisParameterPrefill, AnalysisParameters, OmpSessionItem, RecordedModel, Report } from '../contracts.js';
import { recordingDigest } from './archive.js';
import type { History } from './history.js';
import { reviewAngles } from './personas.js';

function inferredModel(sessions: OmpSessionItem[], reviewModels: string[] = []): RecordedModel | undefined {
  const models = new Set([...sessions.map(session => session.model), ...reviewModels]
    .filter(model => typeof model === 'string' && isModelId(model)));
  const levels = new Set(sessions.map(session => session.thinkingLevel ?? session.effectiveThinkingLevel).filter(level => level !== undefined));
  if (models.size !== 1 || levels.size > 1) return;
  const modelId = [...models][0];
  return { modelId, thinkingLevel: [...levels][0] };
}

function inferParameters(job: AnalysisHistoryDetail, report: Report | undefined, inputs: { message: string }[]): AnalysisParameters {
  const angleReport = report?.kind === 'angle' ? report : undefined;
  const other = angleReport?.angleComparison?.other;
  const reviews = [...(angleReport?.reviews ?? []), ...(other?.status === 'complete' ? other.reviews : [])];
  const chosen = new Set(reviews.map(review => review.personaId));
  const byLabel = new Map(reviewAngles.flatMap(angle => [[angle.name, angle.id], [angle.label, angle.id]]));
  for (const { message } of inputs) {
    const focus = /^录像：upload\.mp4[^\n]*\n关注：(.+)$/.exec(message)?.[1];
    if (!focus) continue;
    const ids = focus.split('、').map(label => byLabel.get(label));
    if (ids.every(id => id !== undefined)) for (const id of ids) chosen.add(id);
  }

  const angleSessions = new Map<string, OmpSessionItem[]>();
  for (const session of job.sessions) {
    if (session.stage !== 'reviewing') continue;
    const id = byLabel.get(session.label);
    if (!id) continue;
    chosen.add(id);
    const kept = angleSessions.get(id) ?? [];
    kept.push(session);
    angleSessions.set(id, kept);
  }
  const angles = [...chosen].map(id => ({
    id, model: inferredModel(angleSessions.get(id) ?? [], reviews.filter(review => review.personaId === id).map(review => review.modelId)),
  }));
  return {
    angles,
    observationModel: inferredModel(job.sessions.filter(session => session.stage === 'observing' && !session.parentSessionId)),
    commentaryModel: inferredModel(job.sessions.filter(session => session.stage === 'synthesizing' && !session.parentSessionId)),
    oneShot: Boolean(job.oneShotExperiment || angleReport?.oneShotRecommendation
      || job.sessions.some(session => session.stage === 'synthesizing' && session.label === 'One-shot 改动建议')),
  };
}

export async function analysisPrefill(history: History, id: string, archivedVideo: string): Promise<AnalysisParameterPrefill | undefined> {
  const snapshot = history.parameterSnapshot(id);
  if (snapshot === undefined) return;
  if (snapshot) {
    const { videoId, ...parameters } = snapshot;
    if (!parameters.commentaryModel) {
      const settings = history.analysisSnapshot(id);
      parameters.commentaryModel = settings?.commentaryModel ?? settings?.defaultModel;
    }
    if (parameters.plan && !parameters.factModel) parameters.factModel = parameters.observationModel;
    const video = parameters.plan
      ? await history.library.inspectRecording(videoId, async (path, item) =>
        history.sourceDigest(id) === await recordingDigest(path) ? item : undefined)
      : await history.library.available(videoId);
    return { ...parameters, inferred: false, video };
  }
  const job = history.getJob(id);
  if (!job) return;
  const parameters = inferParameters(job, history.savedReport(id), history.observationInputs(id));
  const video = await history.library.matchRecording([join(history.ompWorkspace(id), 'upload.mp4'), archivedVideo]);
  return { ...parameters, inferred: true, video };
}
