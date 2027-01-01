import type { ProblemSummary } from '../contracts.js';
import { reviewBridge } from './analysis.js';
import { recordingDigest } from './archive.js';
import { askOmp, OmpError, ompSessionDirectory } from './omp.js';
import { ProblemReview } from './problem-review.js';
import { InputError } from './process.js';
import type { RewindEnvironment, RewindPass } from './rewind.js';
import { trackEventReads } from './testbench-events.js';
import { combineReviews, overallMessage } from './whole-game-review.js';

async function evaluate(input: RewindEnvironment, pass: RewindPass, message: string, signal: AbortSignal) {
  const { directory, video, model, materials } = input;
  const { sessionId, workspace, definition } = pass;
  const materialAccess = trackEventReads({
    paths: pass.paths,
    onRead({ path, success, page }) {
      if (success && page === 1) console.log('作者读取 ' + path);
    },
  }, '评论物料读取记录');
  const review = new ProblemReview(input.factModel, input.evidence, (round, reviewing, role) => {
    console.log('第 ' + round + ' 轮' + (role === 'grammar' ? '文法审查' : '事实审查') + (reviewing ? '开始。' : '结束，返回作者。'));
  }, materials, definition, { model: input.grammarModel, definition: pass.grammarDefinition }, input.reviewVersion, input.style, pass.wholeGame);
  let checks = 0;
  const bridge = reviewBridge(review, {
    recording: video, definition, verifyReads: materialAccess.verify,
    update() {
      if (checks < review.checks.length) {
        checks = review.checks.length;
        console.log('送审前校验拦截了一次派发，已向作者反馈原因。');
      }
    },
  });
  const reply = await askOmp(pass.systemPrompt, message, signal, model, () => {
    console.log('向评论作者发送原始评价请求。');
  }, video, {
    id: sessionId, workspace, sessionDirectory: ompSessionDirectory(directory, sessionId),
    materialAccess, idleTimeout: true, review: { ...bridge, retainFrameBatches: pass.retainFrameBatches },
  }, text => {
    const repair = review.repair(text);
    if (repair) console.log('交稿校验未通过，正在原会话修正一次。');
    return repair?.message;
  }, { required: false, onImage: () => console.log('作者已读到录像画面。') });
  signal.throwIfAborted();
  const result = review.publish(reply, model.modelId);
  if (result.status !== 'complete' && !input.local) throw new InputError(review.outcome);
  console.log(review.outcome);
  return result;
}

export async function runOriginalReview(input: RewindEnvironment, signal: AbortSignal): Promise<void> {
  async function run(pass: RewindPass, message: string): Promise<ProblemSummary> {
    if (input.local) console.log(pass.wholeGame ? '开始整体深评。' : '开始局部速评。');
    const summary = await evaluate(input, pass, message, signal).catch(error => {
      if (!input.local || signal.aborted || !(error instanceof OmpError)) throw error;
      console.log('当前评价会话未能交稿。');
      return { version: input.reviewVersion, status: 'failed' } as const;
    });
    signal.throwIfAborted();
    if (await recordingDigest(input.video, signal) !== input.materials.result.sourceSha256) throw new InputError('评价期间录像内容已改变。');
    return summary;
  }
  const local = input.local && await run(input.local, input.message);
  const overall = await run(input, local ? overallMessage(input.message, local) : input.message);
  const result = local ? combineReviews(local, overall) : overall;
  if (result.status !== 'complete') throw new InputError('未能完成评价。');
  console.log(JSON.stringify({ overview: result.overview, problems: result.problems }, null, 2));
}
