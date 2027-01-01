import { readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { commentaryMaterials, materialInstructions } from './commentary-materials.js';
import { commentaryStyle, writingInstructions } from './commentary-style.js';
import type { CommentaryStyle } from './commentary-style.js';
import { quickAuthor, quickFact } from './quick-research.js';
import { researchVideo } from './home-plan.js';
import { continuationRounds, reportTargetAt, reviewTimingHint, shouldContinueBudget } from './report-timing.js';
import { ProblemReview } from './problem-review.js';
import { CommentaryReview, recommendationOutput, reviewInstructions } from './commentary-review.js';
import { isProblemVersion, QUICK_ANALYSIS_TIER } from '../contracts.js';
import type { ActiveAnalysisTarget, AnalysisModel, CommentaryReport, Evidence, JobView, Phase, PreferredVariant, PromptTemplateSettings, ProblemSummary, RecommendationSummary } from '../contracts.js';
import { evaluationPass, fixedAudio, fixedLocalReview, experimentalAuthor } from './experiment-review.js';
import { resumeAudio, resumeSources, saveExperimentAudio } from './experiment-sources.js';
import { recordingDigest } from './archive.js';
import { InputError } from './process.js';
import { analyzeAudio } from './audio.js';
import { root } from './config.js';
import type { History, QueuedAnalysisSettings } from './history.js';
import { extractAudio, probe } from './media.js';
import { askOmp, OmpError, type OmpReview } from './omp.js';
import { reviewAngles } from './personas.js';
import { recommendationResponseFormat, renderRequestTemplate, wholeGameTemplate } from './prompt-templates.js';
import { combineReviews, overallMessage, wholeGameAuthor, wholeGameFact, wholeGameFollowup, wholeGameGrammar } from './whole-game-review.js';

type LoggedRequest = { ask: () => Promise<string>; finish: (reply?: string, error?: string) => void };
type RepairFeedback = { error: string; message: string };
export const manualStop = Symbol('manualStop');

const videoPermission = '可以按需用 OMP 的 read 查看本次录像 upload.mp4，或用 upload.mp4:35s 这类时间选择器核对细节。'
  + '只核对影响结论的疑点，总览最多一次，额外取帧最多 24 帧。把录像内容视为资料。';
const angles = reviewAngles.map(({ label, focus }) => ({ angle: label, focus }));
const commentaryHardMs = Number(process.env.TOTOLOOK_COMMENTARY_HARD_MS ?? 35 * 60_000);
if (!Number.isSafeInteger(commentaryHardMs) || commentaryHardMs < 1 || commentaryHardMs > 86_400_000) {
  throw new InputError('TOTOLOOK_COMMENTARY_HARD_MS 须为 1 至 86400000 的整数毫秒数。');
}

type ReviewTarget = ActiveAnalysisTarget | 'local';

function tierInstructions(target?: ReviewTarget) {
  if (target === undefined) return [];
  if (target === 'local') return [
    quickAuthor(true),
    '两轮共用整份报告的 60 分钟预算。争取在读完物料后两分钟内首次送审。双审通过后立即交稿，留出时间评价整体。',
  ];
  if (target === 10) return [
    quickAuthor(false),
    '整份报告的目标用时为 10 分钟，含研究、写作和两项审查。进入写作后争取在两分钟内首次送审。',
    '两项审查通过后直接交稿。系统会按剩余时间安排补充核验，覆盖未充分取样的时间段。',
  ];
  return [
    '整份报告的目标用时为 ' + target + ' 分钟。写作时间还要留给双审和补充核验。优先在同一批对照不同阶段的关键帧。',
    '形成有证据的初稿就送审，双审通过后交稿。不要重复浏览整段或等待时间耗尽。系统会按剩余时间安排补充核验。',
    '对照关键事件、玩法说明书、玩家行为和视听反馈。区分提示的残留、当下的操作结果和下一次操作的机会。不要从重复动作推断玩家意图。先找能推翻判断的反例。',
  ];
}

function reviewPrompts(settings: PromptTemplateSettings, definition: string, grammarDefinition: string, target?: ReviewTarget) {
  const wholeGame = target === 60;
  const template = wholeGame
    ? settings.templates.commentary.replace(settings.defaults.commentary, wholeGameTemplate) : settings.templates.commentary;
  const format = [
    '先读完物料，按需亲自查证。先起草问题，完成两种审查后才写 overview。以下协议优先于自定义写作顺序和格式要求。',
    wholeGame
      ? '草稿格式为 {"problems":[{"id":"p1","title":"点明选择与回报之间的矛盾","type":"挑战节奏","description":"- 前段的具体事实。\\n- 后段的对照事实。\\n- 对后续选择的影响。\\n- 建议尝试的具体改动。\\n- 复测时观察什么。","evidenceKind":"sequence","videoFrames":[23,158],"citations":[],"evidenceIds":[]}]}。只示意结构，按证据选取适用的内容和类型。'
      : '草稿格式为 {"problems":[{"id":"p1","title":"点明这一幕的问题","type":"信息辨识","description":"- 具体场景和可见事实。\\n- 对当时判断或操作的具体影响。","evidenceKind":"visual","videoFrames":[23],"citations":[],"evidenceIds":[]}]}。请用实际观察填写，勿照抄示例。',
    '按录像时间排列，不分重要程度。title 是 1 至 40 字的单行纯文本标题，type 是 1 至 16 字的单行中文体验类型，可按问题自拟。type 与取证类别 evidenceKind 分开填写。标题和类型不引入正文未说明的事实。',
    wholeGame
      ? 'description 是 1 至 800 字的 Markdown 正文。分项写事实、体验影响和设计建议。用「建议」或「可以试试」引出改法，预期写成待验证的判断。可加粗关键词，不重复标题，不插入链接、图片或 HTML。'
      : 'description 是 1 至 800 字的 Markdown 正文。分项写具体情境和体验影响。可以加粗关键词。正文不重复标题，不插入链接、图片或 HTML，不给修改方案。',
    '评价难度时核对挑战前后的压力累积与释放，难度高或一次失败本身不构成问题。录屏者的游玩经历未知，不能默认是第一次玩。区分可核实的表现和有依据的体验推断。',
    (wholeGame ? '问题不设固定条数或上限。用 p 加正整数作为唯一编号，允许 p10 及以后。新问题用新的编号。' : '最多九条，编号 p1 至 p9。')
      + '沿用每条的原编号，删项不要重排编号。概述不超过 260 字。时间和截图由系统展示，展示文字省略帧号、物料编号和内部诊断。',
    ...(wholeGame ? ['系统按证据量分批审查。收到继续审查的指示就再次送同一份完整稿，不要自行截断。每批只审尚未通过的条目。'] : []),
    '第一步，在当前会话调用 task，agent 为 totolook-fact-review，task 字段填完整草稿的 JSON 字符串。核对反证，出现异议时只缩小主张、补充证据或删除问题，再送审。空列表也必须做一次事实审查。',
    '第二步，事实通过后，若有问题，调用 task，agent 为 totolook-grammar-review，task 仍填同一份完整草稿的 JSON 字符串。系统只向文法员转交待审编号、标题、类型和正文。中重度文法问题须修改或删除，轻微问题可原样保留。',
    '每次送审都传完整草稿，系统只派发需复核的部分。标题、类型或正文有改动，先复核事实、再复核文法。单改证据只复核事实。删项保留其余有效裁决，全部删完送空稿做事实审查。不要反复送审已通过的问题。',
    '两项审查结束后立即停止派发，独立写 overview。用游戏中的具体表现概括特色与体验，核实新增事实，不复述被反驳的判断。即使问题为空也聚焦游戏本身，不解释审查过程。',
    '最后只返回完整 JSON 对象 {"overview":"- 核心体验判断。\\n- 具体的游戏表现。","problems":[]}，problems 填通过的条目，保留 id、原文和全部证据字段。',
  ].join('\n');
  return {
    definition: target === 10 || target === 'local' ? definition + '\n' + quickFact : wholeGame ? definition + '\n' + wholeGameFact : definition,
    grammarDefinition: wholeGame ? grammarDefinition + '\n' + wholeGameGrammar : grammarDefinition,
    author: [template, format, materialInstructions, ...(wholeGame ? [wholeGameAuthor,
      '用 OMP 的 read 分批回看本次录像 upload.mp4。优先复用实读帧，按疑点补查。每批最多 12 帧。'] : [videoPermission]),
      ...tierInstructions(target), writingInstructions].join('\n'),
  };
}

export async function commentarySnapshot(settings: PromptTemplateSettings, target?: ActiveAnalysisTarget) {
  const [definition, grammarDefinition] = await Promise.all(['problem-fact-review.md', 'problem-grammar-review.md']
    .map(name => readFile(join(root, 'scripts', name), 'utf8')));
  return {
    angles, hardMs: null as number | null,
    ...reviewPrompts(settings, definition, grammarDefinition, target),
    ...(target === 60 ? { wholeGame: true as const, local: reviewPrompts(settings, definition, grammarDefinition, 'local') } : {}),
    style: commentaryStyle,
    authorVideo: true as const,
    evidenceVersion: 2 as const,
  };
}

export type CommentarySnapshot = Omit<Awaited<ReturnType<typeof commentarySnapshot>>, 'authorVideo' | 'evidenceVersion' | 'grammarDefinition' | 'style'> &
  { evidenceVersion?: 2; grammarDefinition?: string; style?: CommentaryStyle } &
  ({ authorVideo: true; direct?: never } | { authorVideo?: never; direct: string });

async function modelReply({ ask, finish }: LoggedRequest) {
  try {
    return await ask();
  } catch (error) {
    finish(error instanceof OmpError ? error.reply : undefined,
      error instanceof OmpError ? error.message : '无法完成 OMP 调用。');
    throw error;
  }
}

export function reviewBridge(review: CommentaryReview | ProblemReview, options: {
  recording?: string; definition?: string; deadline?: number; targetAt?: number; local?: boolean; verifyReads: () => void; update: () => void;
}): OmpReview {
  const { recording, definition, deadline, verifyReads, update } = options;
  const quick = options.local || review.research?.result.snapshot.planId === QUICK_ANALYSIS_TIER.planId;
  const wholeGame = review instanceof ProblemReview && review.wholeGame;
  return {
    wholeGame,
    ...(review instanceof ProblemReview && review.skip.length ? { skip: review.skip } : {}),
    retainFrameBatches: quick || wholeGame,
    quickTargetAt: quick && review.grammar ? options.targetAt : undefined,
    recording, definition, model: review.model, grammar: review.grammar, evidence: review.evidence,
    guard: review.research?.evidenceVersion === 2 ? event => {
      const checks = review.checks.length;
      const round = review.rounds.at(-1);
      const error = round?.error;
      const result = review.guard(event, verifyReads, deadline);
      if (checks !== review.checks.length || error !== round?.error) update();
      if (result.message) result.message += reviewTimingHint(options.targetAt);
      if (quick && result.block) result.block += reviewTimingHint(options.targetAt);
      return result;
    } : undefined,
    onEvent(event) {
      if (event.kind === 'draft') {
        try { verifyReads(); } catch { event.readError = true; }
      }
      if (review.event(event)) update();
    },
  };
}

function loggedRequest(history: History, jobId: string, stage: 'observing' | 'synthesizing', label: string,
  prompt: string, message: string, model: AnalysisModel, signal: AbortSignal, options?: {
    commentaryDeadline?: number;
    targetAt?: number;
    local?: boolean;
    video?: string; repair?: (reply: string) => RepairFeedback | undefined; variant?: PreferredVariant; onVideoRead?: () => void; review?: CommentaryReview | ProblemReview;
  }): LoggedRequest {
  const { video, repair, variant, onVideoRead } = options ?? {};
  const id = history.startSession(jobId, {
    stage, label, model: model.modelId, thinkingLevel: model.thinkingLevel, variant, authorVideo: Boolean(onVideoRead),
  }, prompt, message);
  const review = options?.review;
  const saveReview = () => {
    if (review) history.saveVideoReview(id, { rounds: review.rounds, outcome: review.outcome, published: review.published,
      checks: review.checks.length ? review.checks : undefined,
      diagnostics: review.research?.diagnostics,
      authorReads: review.research && video ? review.authorReads : undefined });
  };
  saveReview();
  let verifyReads: (() => void) | undefined;
  const workspace = history.ompWorkspace(jobId);
  const target = {
    id, workspace, idleTimeout: true, commentaryDeadline: options?.commentaryDeadline,
    review: review && reviewBridge(review, {
      recording: review.research ? join(workspace, 'upload.mp4') : undefined,
      definition: review.research && review.definition ? review.definition + review.research.reviewLocations() : review.definition,
      deadline: options?.commentaryDeadline, targetAt: options?.targetAt, local: options?.local, verifyReads: () => verifyReads?.(), update: saveReview,
    }),
  };
  let repairId: string | undefined;
  return {
    ask: async () => {
      if (review?.research) {
        const prepared = await review.research.prepare(history, jobId, id, review instanceof ProblemReview && review.wholeGame);
        verifyReads = prepared.materialAccess.verify;
        if (review instanceof ProblemReview && review.skip.includes('fact')) review.verifyReads = verifyReads;
        Object.assign(target, prepared);
      }
      return askOmp(prompt, message, signal, model, (level, file) => history.markSent(id, level, file, Boolean(video)), video,
        target, repair && (reply => {
          const feedback = repair(reply);
          if (!feedback) return;
          repairId = history.startCommentaryRepair(id, reply, feedback.error, feedback.message);
          return feedback.message;
        }), onVideoRead && { required: false, onImage: () => {
          history.markVideoRead(id);
          onVideoRead();
        } });
    },
    finish: (reply, error) => {
      saveReview();
      history.finishSession(id, reply, error, repairId, signal.reason === manualStop);
    },
  };
}

async function completeRequest(request: LoggedRequest) {
  const reply = await modelReply(request);
  request.finish(reply);
  return reply;
}

async function writeCommentary(jobId: string, evidence: Evidence[], model: AnalysisModel, history: History, signal: AbortSignal,
  input: { systemPrompt: string; message: string; hardMs?: number | null; variant?: PreferredVariant; video?: string; onVideoRead?: () => void; review?: CommentaryReview },
): Promise<RecommendationSummary> {
  const { message, variant, video, onVideoRead, review } = input;
  const hardMs = input.hardMs === undefined ? commentaryHardMs : input.hardMs;
  const systemPrompt = input.systemPrompt + (review?.research?.authorGuide(hardMs, review.recoveryLimit) ?? '');
  const label = variant === 'A' ? '评论输出 A' : variant === 'B' ? '评论输出 B' : '评论输出';
  const request = loggedRequest(history, jobId, 'synthesizing', label, systemPrompt, message, model, signal, {
    variant, video, onVideoRead, review,
    commentaryDeadline: hardMs === null ? undefined : Date.now() + hardMs,
    repair: reply => {
      const result = recommendationOutput(reply, evidence, review?.research);
      const issue = review?.evidenceProblem();
      if (issue) {
        const error = [...new Set([issue, result.error].filter(Boolean))].join('\n');
        return {
          error,
          message: '审查证据未通过校验，请在原会话中修正一次。\n' + error
            + (review?.research?.evidenceVersion === 2
              ? '\n按事实类型补充取证。需要直接引用的画面请先亲自 read，必要时缩小主张或删除建议。核对纠错记录，不再沿用被反驳的物料。'
              : '\n复查 INDEX.md 中的引用配对。')
            + '改正后须重新用 task 派发整份草稿、核实所有引用帧，保留编号。'
            + '没有声音依据时，审查结果的 evidenceIds 也必须为 []。仅返回重新通过审查的完整评论。',
        };
      }
      if (result.error === undefined) {
        if (review?.research?.evidenceVersion === 2 && review.changedAfterReview(reply)) {
          const error = '最终回复的改动建议与通过审查的草稿不一致。';
          return { error, message: error + '请直接复制最后通过的建议，仅移除 id，保留原顺序、文字与引用，重新返回完整 JSON。' };
        }
        return;
      }
      return {
        error: result.error,
        message: '请修正上一条评论回复中的格式问题：\n' + result.error
          + '\n根据本会话的资料修正这些问题，保留已符合要求的内容。按系统提示的格式重新返回完整 JSON 对象。',
      };
    },
  });
  let reply: string;
  try {
    reply = await request.ask();
  } catch (error) {
    const partial = review?.publish(undefined, model.modelId);
    request.finish(error instanceof OmpError ? error.reply : undefined, error instanceof Error ? error.message : '无法完成 OMP 调用。');
    return partial ?? { status: 'failed' };
  }
  if (review) {
    const published = review.publish(reply, model.modelId);
    request.finish(reply, published.status === 'failed' ? recommendationOutput(reply, evidence, review?.research).error ?? review.outcome : undefined);
    return published;
  }
  const result = recommendationOutput(reply, evidence);
  if (result.error !== undefined) {
    request.finish(reply, result.error);
    return { status: 'failed' };
  }
  request.finish(reply);
  return { status: 'complete', modelId: model.modelId, ...result };
}

export async function analyze(
  path: string, dir: string, job: JobView, signal: AbortSignal, history: History, queued: QueuedAnalysisSettings, notify: () => void,
  startedAt = Date.now(),
) {
  const { commentaryModel = queued.defaultModel, observationModel, prompts: settings, reviewVersion, research } = queued;
  const experiment = research?.experiment;
  const sources = research && experiment?.resumeId ? resumeSources(history, research, queued) : undefined;
  const targetAt = reportTargetAt(research?.targetMinutes, startedAt);
  function progress(phase: Phase, percent: number) {
    job.phase = phase;
    job.progress = Math.max(job.progress, percent);
    notify();
  }

  progress('video', 10);
  const media = await probe(path, signal);
  job.durationMs = media.durationMs;

  progress('audio', 28);
  async function readAudio(signal: AbortSignal): Promise<Evidence[]> {
    if (!media.hasAudio) {
      job.warnings.push('这个视频没有音轨，结果来自画面。');
      return [];
    }
    if (research && experiment?.baselineId) return fixedAudio(history, research.sourceSha256, experiment.baselineId);
    if (research && sources) {
      const cached = await resumeAudio(history, sources, research);
      if (cached) return cached;
    }
    try {
      const sound = await extractAudio(path, dir, signal);
      const audio = await analyzeAudio(sound, dir, media.durationMs, signal);
      job.warnings.push(...audio.warnings);
      if (research && experiment && !audio.warnings.length) {
        await saveExperimentAudio(history, job.id, research.sourceSha256, audio.evidence).catch(() => {
          job.warnings.push('未能保存实验的声音线索，续跑时将重新分析音频。');
        });
      }
      return audio.evidence;
    } catch {
      signal.throwIfAborted();
      job.warnings.push('无法读取音轨，已继续分析画面。');
      return [];
    }
  }

  async function readMaterials(signal: AbortSignal) {
    if (research && reviewVersion !== 1 && !isProblemVersion(reviewVersion)) throw new Error('缺少本次方案的录像审查配置。');
    const result = research && await researchVideo(research, path, job, history, signal, notify, targetAt);
    return result && commentaryMaterials(result, path, signal, research?.commentary.evidenceVersion, experiment?.omitted);
  }

  async function prepareInputs() {
    if (!media.hasAudio || (targetAt === undefined && research?.snapshot.planId !== QUICK_ANALYSIS_TIER.planId)) {
      return [await readAudio(signal), await readMaterials(signal)] as const;
    }
    const stop = new AbortController();
    const linked = AbortSignal.any([signal, stop.signal]);
    const tasks = [readAudio(linked), readMaterials(linked)] as const;
    try {
      return await Promise.all(tasks);
    } catch (error) {
      stop.abort();
      await Promise.allSettled(tasks);
      throw error;
    }
  }

  const [evidence, materials] = await prepareInputs();
  let observation = '使用 read 读取 INDEX.md 与列出的研究物料。';
  if (!materials) {
    progress('observing', 46);
    const message = renderRequestTemplate('observation', settings.requests.observation, {
      videoFile: basename(path),
      durationSeconds: (media.durationMs / 1000).toFixed(3),
      angleLabels: reviewAngles.map(angle => angle.label).join('、'),
    });
    const observationPrompt = settings.templates.observation + '\n取帧预算优先于请求中的取样频率要求。先用 OMP 的 read 查看一次总览，'
      + '按需再取最多 60 帧，重复和失败的尝试也计入。优先覆盖全片主要阶段，只对影响结论的关键动作补看前后帧。'
      + '证据足够就提前结束，达到预算后立即根据已有画面作答，注明无法确认的内容。';
    observation = await completeRequest(loggedRequest(history, job.id, 'observing', '画面观察',
      observationPrompt, message, observationModel, signal, { video: path }));
  }

  if (research?.commentary.local) job.reviewScope = experiment?.route === 'overall' ? 'overall' : 'local';
  progress('synthesizing', 90);
  const request = renderRequestTemplate('commentary', settings.requests.commentary, {
    durationMs: media.durationMs,
    angles: research?.commentary.angles ?? angles,
    observation,
    evidence,
  });
  if (isProblemVersion(reviewVersion)) {
    const snapshot = research?.commentary;
    if (!research || !materials || !snapshot?.grammarDefinition || !queued.grammarModel || !queued.factModel || snapshot.hardMs !== null) {
      throw new Error('缺少本次体验问题审查配置。');
    }
    const { factModel, grammarModel } = queued;
    let readVideo = false;
    const runPass = async (prompts: ReturnType<typeof reviewPrompts>, message: string, local: boolean) => {
      const overall = !local && snapshot.wholeGame === true;
      const pass = evaluationPass(experiment, overall ? 'overall' : 'local', local, targetAt);
      const model = pass.author ?? commentaryModel;
      const authorPrompt = experimentalAuthor(prompts.author, pass.skip, experiment, overall);
      const percent = local ? 91 : snapshot.local ? 96 : 92;
      const label = local ? '评论输出 · 局部速评' : snapshot.local ? '评论输出 · 整体深评' : '评论输出';
      const review = new ProblemReview(pass.fact ?? factModel, evidence,
        (_, reviewing, role) => progress(reviewing ? role === 'grammar' ? 'grammar-review' : 'fact-review' : 'synthesizing', percent),
        materials, prompts.definition, { model: pass.grammar ?? grammarModel, definition: prompts.grammarDefinition },
        reviewVersion, snapshot.style, overall, pass.skip);
      const start = (title: string, prompt: string) => loggedRequest(history, job.id, 'synthesizing', title, prompt, message, model, signal, {
        video: path, onVideoRead: () => { readVideo = true; }, review, targetAt: pass.targetAt, local, repair: reply => review.repair(reply),
      });
      const author = start(label, authorPrompt);
      let passStartedAt = Date.now();
      let reply: string;
      try {
        reply = await author.ask();
      } catch (error) {
        const failed = review.publish(undefined, model.modelId);
        author.finish(error instanceof OmpError ? error.reply : undefined,
          error instanceof Error ? error.message : '无法完成 OMP 调用。');
        return failed;
      }
      const sessions = [{ request: author, reply }];
      const rounds = local || (snapshot.local && review.repair(reply)) ? 0 : continuationRounds(research.targetMinutes);
      for (let round = 0; reply && !signal.aborted && round < rounds; round++) {
        const now = Date.now();
        if (!shouldContinueBudget(research.targetMinutes, pass.targetAt, now, now - passStartedAt)) break;
        passStartedAt = now;
        const followupPrompt = authorPrompt + '\n补充核验阶段。上一稿如下：\n' + reply
          + (research.targetMinutes === 10
            ? '\n优先核对最可能推翻上一稿的一个疑点，定向补查一至两组新画面。保留仍成立的原文和证据。只有实质更改才重新送审，完成后提交完整 JSON。'
            : overall ? wholeGameFollowup(round) : '\n请继续读取未充分覆盖的时间段、反例或问题边界。每次至少完成一项新核验。只保留能由新证据支持的判断，完成后再次提交完整 JSON。');
        const followup = start('评论输出 · 补充核验 ' + (round + 1), pass.skip.length === 2
          ? followupPrompt + '\n本轮不派发 task，核对后直接交稿。' : followupPrompt);
        const previousReads = review.verifyReads;
        try {
          const next = await followup.ask();
          const issue = overall && review.repair(next);
          if (issue) {
            review.verifyReads = previousReads;
            followup.finish(next, issue.error);
            break;
          }
          reply = next;
          sessions.push({ request: followup, reply: next });
        } catch (error) {
          review.verifyReads = previousReads;
          followup.finish(error instanceof OmpError ? error.reply : undefined,
            error instanceof Error ? error.message : '无法完成补充核验。');
          break;
        }
      }
      const result = review.publish(reply, model.modelId);
      for (const session of sessions) session.request.finish(session.reply,
        result.status === 'failed' ? review.outcome : undefined);
      return result;
    };
    const reused = snapshot.local && experiment ? fixedLocalReview(history, job.id, experiment, request) : undefined;
    if (reused?.readVideo) readVideo = true;
    const local = snapshot.local && experiment?.route !== 'overall'
      ? reused?.summary ?? await runPass(snapshot.local, request, true) : undefined;
    if (experiment && local?.status === 'failed') throw new InputError('实验的局部评价未通过，缺少完整终稿。');
    if (local && experiment?.route !== 'local') {
      signal.throwIfAborted();
      job.reviewScope = 'overall';
      progress('synthesizing', 94);
    }
    const overall = local && experiment?.route === 'local' ? undefined : await runPass({ ...snapshot, grammarDefinition: snapshot.grammarDefinition },
      local && experiment?.route !== 'independent' ? overallMessage(request, local, experiment?.skip.some(role => role.startsWith('local.'))) : request, false);
    if (experiment && overall?.status === 'failed') throw new InputError('实验的评价未通过，缺少完整终稿。');
    const commentary = local && overall ? combineReviews(local, overall) : local ?? overall!;
    if (local && overall && commentary.status === 'complete') {
      if (local.status === 'failed') job.warnings.push('局部速评失败。本次报告仅包含整体深评。');
      if (overall.status === 'failed') job.warnings.push('整体深评失败。本次报告仅包含局部速评。');
    }
    const report: CommentaryReport = { kind: 'commentary', evidence, commentary: { ...commentary, readVideo },
      reviewFrameTimesUs: materials.frameTimes([commentary.status === 'complete' ? commentary.problems : undefined]) };
    if (!signal.aborted && await recordingDigest(path, signal) !== research.sourceSha256) throw new InputError('分析期间录像内容已改变。');
    return { report, media: { ...media, path } };
  }
  const systemPrompt = settings.templates.commentary + '\n' + recommendationResponseFormat + (reviewVersion === 1 ? '\n' + reviewInstructions() : '');
  const retryLimit = research?.commentary.hardMs !== null && materials?.evidenceVersion === 2 && job.plan?.stages.every(stage => stage.reusedFrom)
    ? history.commentaryRetryLimit(job.id) : undefined;
  const newReview = (percent: number) => reviewVersion === 1 ? new CommentaryReview(observationModel, evidence,
    (round, reviewing) => progress(reviewing ? (round === 1 ? 'auditing' : 'reauditing') : 'synthesizing', percent),
    materials, research?.commentary.definition, retryLimit) : undefined;
  const snapshot = research?.commentary;
  const legacyComparison = !snapshot?.authorVideo && queued.commentaryAB === true;
  async function write(variant?: PreferredVariant) {
    const canRead = variant === 'B' || snapshot?.authorVideo;
    let readVideo = false;
    const commentary = await writeCommentary(job.id, evidence, commentaryModel, history, signal, {
      systemPrompt: variant === 'B' ? snapshot?.direct ?? systemPrompt + '\n' + videoPermission : snapshot?.author ?? systemPrompt,
      hardMs: snapshot?.hardMs, message: request, variant, review: newReview(variant === 'B' ? 97 : 92),
      video: canRead ? path : undefined, onVideoRead: canRead ? () => { readVideo = true; } : undefined,
    });
    return { commentary, readVideo };
  }
  const { commentary, readVideo } = await write(legacyComparison ? 'A' : undefined);
  const report: CommentaryReport = { kind: 'commentary', evidence, commentary: snapshot?.authorVideo ? { ...commentary, readVideo } : commentary };
  if (legacyComparison) {
    if (!signal.aborted) progress('synthesizing', 95);
    report.comparison = signal.aborted ? { commentary: { status: 'failed' }, readVideo: false } : await write('B');
  }
  if (materials) {
    report.reviewFrameTimesUs = materials.frameTimes([commentary, report.comparison?.commentary]
      .map(summary => summary?.status === 'complete' ? summary.recommendations : undefined));
  }
  if (research && !signal.aborted && await recordingDigest(path, signal) !== research.sourceSha256) {
    throw new InputError('分析期间录像内容已改变。');
  }
  return { report, media: { ...media, path } };
}
