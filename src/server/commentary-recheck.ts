import { open } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { ANALYSIS_JOB_ID } from '../contracts.js';
import type { AnalysisHistoryDetail, CommentaryReport, OmpSessionDetail, VideoReviewRound } from '../contracts.js';
import { recordingDigest } from './archive.js';
import { CommentaryMaterials } from './commentary-materials.js';
import { CommentaryReview } from './commentary-review.js';
import type { History } from './history.js';
import { validatedStages } from './home-resume.js';
import { nativeOmpSessionFile } from './omp-export.js';
import { ompSessionDirectory } from './omp.js';
import { parseRecord, record } from './process.js';

export function recheckSource(history: History, item: AnalysisHistoryDetail) {
  const [author] = item.sessions;
  if (item.status !== 'failed' || !item.hasResult || item.sessions.length !== 1 || author.stage !== 'synthesizing'
    || author.status !== 'failed' || !new RegExp('^' + ANALYSIS_JOB_ID + '$').test(author.id)
    || !item.planProgress?.stages.length || item.planProgress.stages.some(stage => stage.status !== 'complete')) return;
  const settings = history.analysisSnapshot(item.id);
  const research = settings?.research;
  if (settings?.reviewVersion !== 1 || research?.commentary.evidenceVersion !== 2 || !research.commentary.authorVideo
    || research.sourceSha256 !== item.planProgress.sourceSha256 || research.video.sourceSha256 !== research.sourceSha256
    || research.snapshot.version !== item.planProgress.version || research.snapshot.planId !== item.planProgress.planId) return;
  const session = history.getSession(item.id, author.id);
  const review = session?.videoReview;
  const last = review?.rounds.at(-1);
  const commentaryModel = settings.commentaryModel ?? settings.defaultModel;
  if (!session?.reply || session.model !== commentaryModel.modelId
    || (session.thinkingLevel && session.thinkingLevel !== commentaryModel.thinkingLevel)
    || review?.published?.status !== 'failed' || !last?.findings || !last.child || !last.error
    || !last.error.split('\n').every(line => /^recommendations\[\d+\]\.citations\b/.test(line))) return;
  return { settings, research, session, review, last, plan: item.planProgress };
}

async function verifyDispatch(path: string, session: OmpSessionDetail, round: VideoReviewRound, review: CommentaryReview, signal: AbortSignal) {
  if (!session.finishedAt) return false;
  const finalTurn = session.turns?.at(-1)?.startedAt ?? session.startedAt;
  await using file = await open(path, 'r');
  let dispatched = false;
  let reviewed = false;
  let matches = false;
  for await (const line of file.readLines({ signal })) {
    const entry = parseRecord(line);
    const at = typeof entry?.timestamp === 'string' ? Date.parse(entry.timestamp) : NaN;
    if (at > session.finishedAt) break;
    if (entry?.type !== 'message' || !Number.isFinite(at) || at < session.startedAt) continue;
    const msg = record(entry.message);
    if (!msg) continue;
    if (reviewed) {
      matches = at >= finalTurn && msg.role === 'assistant' && msg.stopReason === 'stop' && Array.isArray(msg.content)
        && !msg.content.some(part => part?.type === 'toolCall')
        && msg.content.filter(part => part?.type === 'text').map(part => part.text).join('').trim() === session.reply;
      continue;
    }
    if (!dispatched && msg.role === 'assistant' && Array.isArray(msg.content)) {
      const call = msg.content.find(part => part?.type === 'toolCall' && part.name === 'task' && part.id === round.call);
      if (!call) continue;
      if (call.arguments?.agent !== 'totolook-video-review' || !isDeepStrictEqual(parseRecord(call.arguments.task), round.draft)) return false;
      dispatched = true;
      review.event({ kind: 'draft', call: round.call, draft: round.draft });
      continue;
    }
    if (msg.role !== 'toolResult' || msg.isError) continue;
    const details = record(msg.details);
    if (!dispatched && msg.toolName === 'read' && Array.isArray(msg.content)) {
      const read = session.videoReview?.authorReads?.find(item => item.call === msg.toolCallId);
      const frames = record(details?.totolookFrames)?.frames;
      if (!read || !Array.isArray(frames)) continue;
      const actual = frames.filter(f => f?.status === 'complete').map(({ frame, timeUs }) => ({ frame, timeUs }));
      if (actual.length !== msg.content.filter(part => part?.type === 'image').length || !isDeepStrictEqual(actual, read.frames)) return false;
      review.event({ kind: 'authorImage', call: read.call, frames: actual });
    }
    if (!dispatched || msg.toolName !== 'task' || msg.toolCallId !== round.call) continue;
    const result = Array.isArray(details?.results) && details.results.length === 1 && details.results[0];
    const output = result?.structuredOutput;
    if (result?.agent !== 'totolook-video-review' || result.agentSource !== 'project' || result.id !== round.child
      || result.exitCode !== 0 || result.aborted || result.resolvedModelIdentity !== round.model || result.resolvedThinkingLevel !== round.level
      || output?.status !== 'valid' || !isDeepStrictEqual(output.data?.findings, round.findings)
      || !isDeepStrictEqual(output.data?.corrections ?? [], round.corrections ?? [])) return false;
    review.event({ kind: 'frames', child: round.child, frames: round.frames });
    review.event({ kind: 'verdict', call: round.call, child: round.child, model: round.model, level: round.level,
      findings: round.findings, corrections: round.corrections });
    reviewed = true;
  }
  return matches;
}

export async function recheckedReport(history: History, item: AnalysisHistoryDetail, path: string, signal: AbortSignal): Promise<CommentaryReport | undefined> {
  const source = recheckSource(history, item);
  if (!source) return;
  const { settings, research, session, review: saved, last, plan } = source;
  const { snapshot, sourceSha256 } = research;
  const { id, startedAt, finishedAt } = item;
  const original = history.savedReport(id);
  if (!finishedAt || original?.kind !== 'commentary' || original.commentary.status !== 'failed' || original.comparison) return;
  const entry = history.nativeSession(id, session.id);
  const file = entry && await nativeOmpSessionFile(ompSessionDirectory(history.ompWorkspace(id), session.id), entry.fileName);
  if (!file || await recordingDigest(path, signal) !== sourceSha256) return;
  const video = { ...research.video, durationMs: item.durationMs ?? research.video.durationMs };
  const { stages, materials, timeline } = await validatedStages(history, id, plan, snapshot, video, path, signal);
  const bundle = new CommentaryMaterials({ id, startedAt, finishedAt, sourceSha256, snapshot, video, stages, materials }, timeline, 2);
  const review = new CommentaryReview(settings.observationModel, original.evidence, () => {}, bundle);
  review.rounds.push(...saved.rounds.slice(0, -1));
  if (!await verifyDispatch(file, session, last, review, signal)) return;
  const commentary = review.publish(session.reply, session.model);
  if (commentary.status !== 'complete' || review.changedAfterReview(session.reply!)) return;
  return { ...original, commentary: { ...commentary, readVideo: session.readVideo },
    reviewFrameTimesUs: bundle.frameTimes([commentary.recommendations]) };
}
