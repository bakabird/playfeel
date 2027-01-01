import { isDeepStrictEqual } from 'node:util';
import type { ProblemScope } from '../contracts.js';
import type { ExperimentVariant } from '../experiments.js';
import type { History } from './history.js';
import { resumeSources } from './experiment-sources.js';
import { InputError } from './process.js';

type Role = 'fact' | 'grammar';

export function evaluationPass(experiment: ExperimentVariant | undefined, scope: ProblemScope, deepLocal: boolean, targetAt?: number) {
  const minutes = scope === 'overall' ? 15 : deepLocal ? 5 : 8;
  const roles: Role[] = ['fact', 'grammar'];
  return {
    targetAt: experiment ? Date.now() + minutes * 60_000 : targetAt,
    skip: roles.filter(role => experiment?.skip.includes(scope + '.' + role)),
    author: experiment?.models[scope + '.author'],
    fact: experiment?.models[scope + '.fact'],
    grammar: experiment?.models[scope + '.grammar'],
  };
}

export function fixedAudio(history: History, sourceSha256: string, baselineId: string) {
  const report = history.savedReport(baselineId);
  if (history.sourceDigest(baselineId) !== sourceSha256 || report?.kind !== 'commentary' || report.commentary.status !== 'complete') {
    throw new InputError('基准组缺少同一录像的声音线索。');
  }
  return report.evidence;
}

const localLabel = '评论输出 · 局部速评';

function pinnedLocal(variant: ExperimentVariant) {
  return variant.kind === 'model' && variant.target.startsWith('overall.') ? variant.baselineId : undefined;
}

function localArchive(history: History, trialId: string, request?: string) {
  const settings = history.analysisSnapshot(trialId);
  const research = settings?.research;
  const variant = research?.experiment;
  if (!settings || !variant || !research?.commentary.local || variant.route === 'overall') return;
  const baselineId = pinnedLocal(variant);
  if (!baselineId && !variant.resumeId) return;
  if (history.getJob(trialId)?.sessions.some(item => item.label === localLabel)) return;
  const source = baselineId ? history.analysisSnapshot(baselineId)?.research : research;
  if (!source?.experiment || (baselineId && (source.experiment.baselineId || source.experiment.kind !== variant.kind
    || source.experiment.target !== variant.target || source.sourceSha256 !== research.sourceSha256
    || source.video.id !== research.video.id || !isDeepStrictEqual(source.commentary.local, research.commentary.local)))) {
    throw new InputError('本轮无法复用不同来源的基准局部终稿。');
  }
  const progress = history.planProgress(trialId);
  if (!progress || progress.stages.some(stage => stage.status !== 'stale' && stage.status !== 'complete')) return;
  const model = variant.models['local.author'] ?? settings.commentaryModel ?? settings.defaultModel;
  const skip = evaluationPass(variant, 'local', true).skip;
  const prompt = experimentalAuthor(research.commentary.local.author, skip, variant, false);
  const ids = [...(baselineId ? [baselineId] : []), ...resumeSources(history, source)];
  for (const id of ids) {
    const local = history.getJob(id)?.sessions.find(item => item.label === localLabel);
    if (!local) continue;
    if (local.status !== 'complete' || local.model !== model.modelId || local.thinkingLevel !== model.thinkingLevel) return;
    const prior = history.planProgress(id);
    if (!prior || prior.sourceSha256 !== progress.sourceSha256 || prior.stages.length !== progress.stages.length
      || progress.stages.some((stage, index) => {
        const old = prior.stages[index];
        return stage.id !== old.id || stage.status !== old.status || stage.materialId !== old.materialId;
      })) return;
    const detail = history.getSession(id, local.id);
    const summary = detail?.videoReview?.published;
    if (detail?.systemPrompt !== prompt || (request !== undefined && request !== detail.message)
      || summary?.status !== 'complete' || !('problems' in summary) || !Array.isArray(summary.problems)
      || summary.version !== settings.reviewVersion || summary.modelId !== model.modelId || !summary.overview) return;
    return { id, summary, readVideo: local.readVideo };
  }
}

export function fixedLocalSource(history: History, trialId: string) {
  return localArchive(history, trialId)?.id;
}

export function fixedLocalReview(history: History, trialId: string, variant: ExperimentVariant, request: string) {
  const archive = localArchive(history, trialId, request);
  if (!archive && pinnedLocal(variant)) throw new InputError('基准组缺少可复用的局部终稿。');
  return archive;
}

export function experimentalAuthor(author: string, skip: Role[], variant: ExperimentVariant | undefined, overall: boolean) {
  if (!variant) return author;
  const extra: string[] = [];
  if (variant.omitted.length) {
    author = author.replace('INDEX.md 和 materials/description.md', 'INDEX.md')
      .replace('对照关键事件、玩法说明书、玩家行为和视听反馈。', '对照目录中可用的材料。');
    extra.push('只使用 INDEX.md 列出的材料与原片。没有列出材料时，直接查看原片，citations 填 []。');
    if (variant.omitted.includes('gameplay')) extra.push('不使用 mechanic。仅描述有实际画面或声音依据的现象。');
    if (variant.omitted.includes('events')) extra.push('不引用行为与视听反馈条目。直接取帧核对相应现象。');
  }
  if (overall && variant.route !== 'linked') {
    author = author.replace(/^这是第二轮，负责整体深评。.*$/mu, '独立完成整体深评。')
      .replace('再对照局部线索。', '再对照原片。');
  }
  if (!overall && variant.route === 'local') {
    author = author.replace('这是深评的第一轮，先做局部速评。', '本轮只做局部速评。')
      .replace('跨阶段判断和改法交给下一轮。', '聚焦具体场景。')
      .replace('留出时间评价整体。', '无需评价整体。');
  }
  if (skip.length) {
    author = author.split('\n').filter(line => !/^(?:第一步，在当前会话调用 task|第二步，事实通过后|每次送审都传完整草稿|系统按证据量分批审查)/u.test(line)).join('\n')
      .replaceAll(/两种审查|两项审查|双审/gu, '本轮校验');
    extra.push('本轮仅执行以下校验流程，此处优先于上文。');
    if (skip.includes('fact')) {
      extra.push('作者须亲自查证原片，读完全部引用帧及所引事件的前后对照帧。空稿也须按帧号亲取画面。');
    }
    if (skip.length === 2) {
      extra.push('不调用 task。完成核对后直接交付含 overview 和 problems 的完整 JSON。');
    } else {
      const next = skip.includes('fact') ? 'totolook-grammar-review' : 'totolook-fact-review';
      extra.push('仅调用 task 的 ' + next + '。task 字段为只含 problems 的完整草稿 JSON 字符串。根据裁决修订或删除问题。收到继续指示时重交完整草稿。');
      extra.push(skip.includes('fact') ? '空稿直接提交最终 JSON。' : '空稿也须派发事实审查。');
    }
  }
  return [author, ...extra].join('\n');
}
