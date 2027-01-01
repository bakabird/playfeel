import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { ANALYSIS_JOB_ID, isProblemVersion, QUICK_ANALYSIS_TIER, TESTBENCH_MATERIALS } from '../contracts.js';
import type { AnalysisModel, Evidence, ProblemSummary, ProblemVersion, TestbenchWorkspace } from '../contracts.js';
import { reviewConfiguration } from '../tuning/review-configuration.js';
import { recordingDigest } from './archive.js';
import { CommentaryMaterials } from './commentary-materials.js';
import type { CommentaryStyle } from './commentary-style.js';
import { completedProblemReport, queuedSettings, readProgress, readResumeMaterials } from './history.js';
import { validatedStages } from './home-resume.js';
import { validateGraph } from './plan-scheduler.js';
import { renderRequestTemplate } from './prompt-templates.js';
import { overallMessage } from './whole-game-review.js';

const uuid = new RegExp('^' + ANALYSIS_JOB_ID + '$');
const unsupported = '仅支持已完成的新版体验问题报告。';
const snapshotError = '评价快照缺失或不一致。';
const archiveError = '评价会话归档缺失或不一致。';
const materialError = '研究物料缺失或校验失败。';
const videoError = '原始录像缺失或校验失败。';

export class RewindError extends Error {}

export interface RewindPass {
  wholeGame?: boolean;
  sessionId: string;
  retainFrameBatches: boolean;
  workspace: string;
  paths: string[];
  systemPrompt: string;
  definition: string;
  grammarDefinition: string;
}

export interface RewindEnvironment extends RewindPass {
  reviewVersion: ProblemVersion;
  style?: CommentaryStyle;
  local?: RewindPass;
  directory: string;
  video: string;
  model: AnalysisModel;
  factModel: AnalysisModel;
  grammarModel: AnalysisModel;
  evidence: Evidence[];
  message: string;
  materials: CommentaryMaterials;
  fileName: string;
  durationMs: number;
  plan: string;
  materialCount: number;
}

function requireMatch(value: unknown, reason: string): asserts value {
  if (!value) throw new RewindError(reason);
}

function source(database: string, id: string) {
  requireMatch(uuid.test(id), unsupported);
  const db = new DatabaseSync(database, { readOnly: true, timeout: 5000 });
  try {
    db.exec('BEGIN');
    const job = db.prepare(`SELECT file_name, duration_ms, started_at, finished_at, parameters, settings, progress
      FROM analysis_history h JOIN analysis_inputs i ON i.job_id=h.id WHERE h.id=? AND h.status='complete'`).get(id);
    const report = completedProblemReport(db, id);
    requireMatch(job && report, unsupported);
    const settings = queuedSettings(String(job.settings));
    const progress = readProgress(job.progress);
    requireMatch(progress && settings && isProblemVersion(settings.reviewVersion) && settings.reviewVersion === report.version
      && settings.research && settings.commentaryModel
      && settings.factModel && settings.grammarModel && !settings.commentaryAB, snapshotError);
    const { research, commentaryModel: model, factModel, grammarModel } = settings;
    const { snapshot, video, sourceSha256, commentary } = research;
    const parameters = JSON.parse(String(job.parameters));
    requireMatch(commentary.grammarDefinition && model.modelId === report.model && video.durationMs === job.duration_ms
      && progress.planId === snapshot.planId && progress.version === snapshot.version && progress.name === snapshot.name
      && snapshot.stages.length === progress.stages.length && snapshot.stages.every(({ id, model }, i) =>
        /^[a-zA-Z0-9_-]+$/.test(id) && progress.stages[i].id === id && progress.stages[i].status === 'complete'
        && isDeepStrictEqual(progress.stages[i].model, model))
      && /^[a-f0-9]{64}$/.test(sourceSha256) && sourceSha256 === progress.sourceSha256 && sourceSha256 === video.sourceSha256
      && isDeepStrictEqual(parameters.commentaryModel, model) && isDeepStrictEqual(parameters.factModel, factModel)
      && isDeepStrictEqual(parameters.grammarModel, grammarModel), snapshotError);
    validateGraph(snapshot.stages, true);
    const evidence: Evidence[] = JSON.parse(String(report.evidence));
    requireMatch(Array.isArray(evidence), snapshotError);
    const message = renderRequestTemplate('commentary', settings.prompts.requests.commentary, {
      durationMs: video.durationMs, angles: commentary.angles, observation: '使用 read 读取 INDEX.md 与列出的研究物料。', evidence,
    });
    const authors = db.prepare(`SELECT id, model, thinking_level, system_prompt, message, native_video, status,
      json_remove(workspace, '$.reads') AS workspace FROM omp_sessions WHERE job_id=? AND stage='synthesizing'
      AND (? OR status='complete') ORDER BY rowid LIMIT 2`).all(id, Number(Boolean(commentary.local)));
    function verifiedWorkspace(author: typeof authors[number], prompt: string, request: string) {
      requireMatch(author && author.native_video === 1 && uuid.test(String(author.id))
        && author.model === model.modelId && author.thinking_level === model.thinkingLevel
        && author.system_prompt === prompt && author.message === request && ['complete', 'failed'].includes(String(author.status)), archiveError);
      const saved: TestbenchWorkspace = JSON.parse(String(author.workspace));
      requireMatch(saved?.sessionId === author.id && saved.files?.length === snapshot.stages.length && saved.index, archiveError);
      return saved;
    }
    const local = commentary.local && verifiedWorkspace(authors[0], commentary.local.author, message);
    let expected = message;
    if (local) {
      const row = db.prepare("SELECT json_extract(video_review, '$.published') AS result FROM omp_sessions WHERE id=?").get(local.sessionId);
      const result: ProblemSummary | undefined = row?.result ? JSON.parse(String(row.result)) : undefined;
      requireMatch(authors[0].status === 'complete'
        ? result?.status === 'complete' && result.version === report.version && result.modelId === model.modelId && Array.isArray(result.problems)
        : (!result || result.status === 'failed') && authors[1]?.status === 'complete', archiveError);
      expected = overallMessage(message, result);
    }
    const workspace = verifiedWorkspace(authors[local ? 1 : 0], commentary.author, expected);
    const summary = { fileName: String(job.file_name), durationMs: video.durationMs, model, factModel, grammarModel, reviewVersion: settings.reviewVersion,
      materialCount: snapshot.stages.length, plan: snapshot.name + ' v' + snapshot.version };
    return { summary, progress, research, workspace, local, evidence, systemPrompt: commentary.author, message,
      grammarDefinition: commentary.grammarDefinition, startedAt: Number(job.started_at), finishedAt: Number(job.finished_at),
      rows: readResumeMaterials(db, id) };
  } finally {
    db.close();
  }
}

async function regularFile(path: string) {
  requireMatch((await lstat(path)).isFile() && await realpath(path) === path, archiveError);
  return path;
}

async function restore(database: string, id: string, signal: AbortSignal, directory?: string) {
  signal.throwIfAborted();
  const archive = join(await realpath(dirname(resolve(database))), 'omp-sessions');
  const { summary, progress, research, workspace, local, evidence, systemPrompt, message, grammarDefinition,
    startedAt, finishedAt, rows } = source(database, id);
  const { snapshot, sourceSha256 } = research;
  const ompWorkspace = (job: string) => join(archive, job);
  const input = join(ompWorkspace(id), 'upload.mp4');
  const video = directory ? join(directory, 'upload.mp4') : input;
  if (directory && (await readdir(directory)).length) throw new RewindError('回溯需要独立的空目录。');
  let reason = videoError;
  try {
    await regularFile(input);
    if (directory) await copyFile(input, video, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL);
    requireMatch(await recordingDigest(video, signal) === sourceSha256, videoError);
    reason = materialError;
    const { stages, materials: data, timeline } = await validatedStages({
      ompWorkspace, resumeMaterials: () => rows,
    }, id, progress, snapshot, research.video, video, signal);
    const materials = new CommentaryMaterials({
      id, snapshot, sourceSha256, video: research.video, stages, materials: data, startedAt, finishedAt,
    }, timeline, 2);
    async function restorePass(saved: TestbenchWorkspace, pass: { author: string; definition: string; grammarDefinition: string },
      targetRoot?: string, wholeGame?: boolean): Promise<RewindPass> {
      const original = join(ompWorkspace(id), 'sessions', saved.sessionId);
      reason = materialError;
      const files = new Map<string, string>([['workspace/INDEX.md', saved.index]]);
      const paths = ['INDEX.md'];
      for (const [i, stage] of snapshot.stages.entries()) {
        const material = data[stage.id];
        const path = 'materials/' + stage.id + TESTBENCH_MATERIALS[stage.outputType].extension;
        const file = saved.files[i];
        requireMatch(file.key === stage.id && file.path === path && file.version === material.version
          && file.materialId === material.id && saved.index.includes('`' + material.id + '`'), materialError);
        paths.push(path);
        files.set('workspace/' + path, material.text);
      }
      reason = archiveError;
      const definition = pass.definition + materials.reviewLocations();
      files.set('system-prompt.txt', pass.author);
      let retainFrameBatches = research.commentary.wholeGame === true;
      const originalConfig = JSON.stringify(reviewConfiguration(summary.factModel, summary.grammarModel, retainFrameBatches));
      files.set('commentary-config.json', originalConfig);
      files.set('workspace/.omp/agents/totolook-fact-review.md', definition + '\n本次声音线索：' + JSON.stringify(evidence));
      files.set('workspace/.omp/agents/totolook-grammar-review.md', pass.grammarDefinition);
      for (const [path, text] of files) {
        signal.throwIfAborted();
        reason = path.startsWith('workspace/materials/') || path === 'workspace/INDEX.md' ? materialError : archiveError;
        const bytes = await readFile(await regularFile(join(original, path)));
        if (path === 'commentary-config.json' && snapshot.planId === QUICK_ANALYSIS_TIER.planId && !bytes.equals(Buffer.from(text))) {
          const quickConfig = reviewConfiguration(summary.factModel, summary.grammarModel, true);
          requireMatch(bytes.equals(Buffer.from(JSON.stringify(quickConfig))), reason);
          retainFrameBatches = true;
        } else requireMatch(bytes.equals(Buffer.from(text)), reason);
        if (targetRoot) {
          const target = join(targetRoot, path);
          await mkdir(dirname(target), { recursive: true, mode: 0o700 });
          await writeFile(target, bytes, { flag: 'wx', mode: path.startsWith('workspace/.omp/') ? 0o600 : 0o400 });
        }
      }
      return { sessionId: randomUUID(), workspace: join(targetRoot ?? original, 'workspace'), paths, wholeGame,
        retainFrameBatches, systemPrompt: pass.author, definition, grammarDefinition: pass.grammarDefinition };
    }
    const first = local && research.commentary.local
      ? await restorePass(local, research.commentary.local, directory && join(directory, 'local')) : undefined;
    const main = await restorePass(workspace, { author: systemPrompt, definition: research.commentary.definition, grammarDefinition },
      directory, research.commentary.wholeGame);
    return { ...summary, ...main, local: first, style: research.commentary.style, materials, evidence, message, video };
  } catch (error) {
    signal.throwIfAborted();
    throw new RewindError(reason, { cause: error });
  }
}

export async function inspectRewind(database: string, id: string, signal: AbortSignal) {
  const { fileName, durationMs, plan, materialCount, model } = await restore(database, id, signal);
  return { fileName, durationMs, plan, materialCount, model };
}

export async function prepareRewind(database: string, id: string, directory: string, signal: AbortSignal): Promise<RewindEnvironment> {
  const inputs = await restore(database, id, signal, directory);
  const sessions = join(directory, 'sessions');
  await mkdir(sessions, { mode: 0o700 });
  return { ...inputs, directory };
}
