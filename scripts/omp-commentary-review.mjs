import { createReadTool } from '@oh-my-pi/pi-coding-agent';
import { createMaterialReader } from './testbench-material-reader.mjs';
import { randomUUID } from 'node:crypto';
import { readFile, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { THINKING_LEVELS } from '../dist/contracts.js';
import { frameTargets, videoReadPath } from '../src/tuning/frame-selectors.mjs';
import { createFrameReader } from './experiment-video-frames.mjs';
import { createTextReader } from './frame-text.mjs';
import { createReviewReader, timeLeft } from './review-frame-reader.mjs';

const agents = new Map([['totolook-fact-review', 'fact'], ['totolook-grammar-review', 'grammar']]);

function sessionInit(ctx) {
  return ctx.sessionManager.getEntries?.().find(entry => entry.type === 'session_init');
}

function reviewDispatch(role, draft, dispatch) {
  if (!Array.isArray(dispatch?.problems)) return;
  const selected = new Set(dispatch.problems.map(row => row?.id));
  const problems = draft.problems.filter(row => selected.has(row.id));
  if (problems.length !== dispatch.problems.length || (!problems.length && (role === 'grammar' || draft.problems.length))) return;
  return { problems: role === 'grammar' ? problems.map(({ id, title, type, description }) =>
    title === undefined ? { id, description } : { id, title, type, description }) : problems };
}

async function checkReview(directory, event) {
  const id = randomUUID();
  const path = join(directory, id);
  const until = Date.now() + 5000;
  try {
    process.stdout.write(JSON.stringify({ type: 'totolook_review_guard', id, event }) + '\n');
    while (Date.now() < until) {
      let raw;
      try {
        raw = await readFile(path, 'utf8');
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        await delay(20);
        continue;
      }
      await unlink(path);
      const result = JSON.parse(raw);
      const reply = result.reply;
      if (result.id !== id || !reply || typeof reply !== 'object' || Array.isArray(reply)
        || (reply.block !== undefined && typeof reply.block !== 'string')
        || (reply.message !== undefined && typeof reply.message !== 'string')) break;
      return reply;
    }
  } catch {}
  return { block: '未收到有效的录像审查校验结果，请稍后重试。' };
}

export default function commentaryReview(omp) {
  const root = process.env.TOTOLOOK_REVIEW_SESSION;
  const video = process.env.TOTOLOOK_REVIEW_VIDEO;
  const guard = process.env.TOTOLOOK_REVIEW_GUARD;
  const dual = process.env.TOTOLOOK_REVIEW_PROTOCOL === 'problems';
  const wholeGame = dual && process.env.TOTOLOOK_WHOLE_GAME === '1';
  const skip = new Set(dual && guard ? process.env.TOTOLOOK_REVIEW_SKIP?.split(',') : []);
  const directOnly = skip.has('fact') && skip.has('grammar');
  const submitHint = directOnly ? '请直接提交完整 JSON。' : skip.has('fact') ? '请将问题稿交给 totolook-grammar-review。' : undefined;
  if (!root || !video) throw new Error('录像审查配置缺失。');
  const direct = Boolean(process.env.TOTOLOOK_OMP_VIDEO);
  const isParent = ctx => ctx.sessionManager.getSessionId() === root;
  const emit = event => {
    if (process.argv.includes('rpc')) process.stdout.write(JSON.stringify({ type: 'totolook_review', event }) + '\n');
  };
  const builtin = createReadTool(dirname(video));
  const target = Number(process.env.TOTOLOOK_QUICK_REVIEW_TARGET);
  const quickTarget = dual && Number.isSafeInteger(target) && target > 0 ? target : undefined;
  const frames = createFrameReader(video, quickTarget ? createTextReader() : undefined);
  const reviewFrames = createReviewReader(frames, quickTarget, wholeGame);
  const materials = createMaterialReader(process.env.TOTOLOOK_REVIEW_WORKSPACE ?? dirname(video), process.env.TOTOLOOK_OMP_MATERIAL_PATHS);
  const canReadVideo = ctx => isParent(ctx) ? direct : !dual || agents.get(sessionInit(ctx)?.agent) === 'fact';
  const tools = ctx => isParent(ctx) ? (directOnly ? ['read'] : direct || materials ? ['task', 'read'] : ['task'])
    : canReadVideo(ctx) ? ['read', 'yield'] : ['yield'];
  let pending;
  let originalIds;
  let restoreAuto = false;
  const authorFrames = new Set();
  let repeatedBatches = 0;
  let authorBatches = 0;
  let authorImages = 0;
  let focusedBatches;
  let submitted = false;
  const firstDraftTarget = Date.now() + 120_000;
  function focusHint() {
    const stage = wholeGame && originalIds ? '本轮修订' : '首稿前';
    if (focusedBatches) return stage + '还可针对具体疑点补查 ' + focusedBatches + ' 批，每批最多 5 帧。';
    return stage + '取帧结束。' + (submitHint ?? (wholeGame && originalIds
      ? '按审查意见修改或删除有争议的条目，保留已通过的内容。用 task 提交完整草稿，按需补审。'
      : '请立即调用 totolook-fact-review 提交草稿，送审后可按需补证。'));
  }

  function restoreAuthor() {
    if (!pending?.authorLevel) return;
    omp.setThinkingLevel(pending.authorLevel);
    delete pending.authorLevel;
  }

  omp.on('before_subagent_spawn', (event, ctx) => {
    if (!isParent(ctx) || !pending || pending.call !== event.parentToolCallId || pending.agent !== event.agent
      || pending.authorLevel || event.patterns?.length !== 1) return;
    const requested = event.patterns[0].split(':').at(-1);
    const current = omp.getThinkingLevel();
    if (requested === 'auto' || THINKING_LEVELS.indexOf(current) <= 0
      || THINKING_LEVELS.indexOf(requested) <= THINKING_LEVELS.indexOf(current)) return;
    pending.authorLevel = current;
    restoreAuto = process.argv.includes('--thinking') && process.argv[process.argv.indexOf('--thinking') + 1] === 'auto';
    omp.setThinkingLevel(requested);
  });
  omp.on('turn_end', (_event, ctx) => {
    if (isParent(ctx)) restoreAuthor();
  });
  omp.on('agent_end', (_event, ctx) => {
    if (!isParent(ctx)) return;
    restoreAuthor();
    if (restoreAuto) omp.setThinkingLevel('auto');
    restoreAuto = false;
  });

  const description = (materials ? '评论作者可按相对路径读取 INDEX.md 及列出的物料，用 page 续读。只有获得录像权限的作者和独立审查代理可以取帧。' : '')
    + '读取本次录像。单帧使用 upload.mp4:16 或 upload.mp4:106.5s。批量用 path="upload.mp4" 和 frames 帧号列表或 times 时间列表。'
    + '路径后缀、frames、times 三选一，每批最多 12 帧，按请求顺序返回实际帧号和图片。';
  omp.registerTool({
    ...builtin, name: 'read', description,
    parameters: { type: 'object', required: ['path'], properties: {
      path: { type: 'string' }, page: { type: 'integer', minimum: 1 },
      frames: { type: 'array', minItems: 1, maxItems: 12, items: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
        description: '从 0 开始的帧号列表，例如 [15,16,17]。' },
      times: { type: 'array', minItems: 1, maxItems: 12, items: { type: 'string' } },
    } },
    async execute(id, input, signal, update, ctx) {
      if (isParent(ctx) && materials?.has(input.path)) return materials.read(input, signal);
      if (!canReadVideo(ctx)) throw new Error(isParent(ctx) ? '本评论作者无权读取原录像。' : '此审查员无权读取录像或物料。');
      if (input.page !== undefined) throw new Error('录像不支持分页。');
      const path = videoReadPath(input.path);
      if (path?.file !== 'upload.mp4') throw new Error('只能读取 upload.mp4。');
      const targets = frameTargets(path.selector, input);
      if (targets) {
        if (!isParent(ctx)) return reviewFrames(ctx.sessionManager.getSessionId(), targets, signal, sessionInit(ctx)?.task);
        if (!submitted && focusedBatches !== undefined && (!focusedBatches || targets.length > 5)) {
          throw new Error('本批未取帧。' + focusHint() + (wholeGame ? '已读帧号：' + [...authorFrames].join('、') : ''));
        }
        if (quickTarget && !originalIds && repeatedBatches >= 2 && targets.length > 1 && targets.every(item => authorFrames.has(item.frame))) {
          throw new Error('整批帧位重复，未取帧。' + (submitHint ?? '请用现有证据调用 totolook-fact-review。') + '若文字不清，只复查该单帧或相邻帧。');
        }
        return frames(targets, signal);
      }
      if (!isParent(ctx)) throw new Error('请指定具体录像时间点取证。');
      return builtin.execute(id, { path: video + (path.selector ? ':' + path.selector : '') }, signal, update, ctx);
    },
  });
  omp.on('session_start', async (_event, ctx) => {
    await omp.setActiveTools(tools(ctx));
    if (dual && !isParent(ctx)) {
      const init = sessionInit(ctx);
      const role = agents.get(init?.agent);
      const file = ctx.sessionManager.getSessionFile();
      if (role && init.parentToolCallId && file) {
        emit({ kind: 'child', role, call: init.parentToolCallId, child: basename(file, '.jsonl') });
      }
      return;
    }
    if (materials && !omp.getAllTools().some(tool => tool.name === 'read' && tool.description === description)) return;
    if (isParent(ctx) && omp.getActiveTools().length === tools(ctx).length && tools(ctx).every(name => omp.getActiveTools().includes(name))) {
      emit({ kind: 'ready', guarded: Boolean(guard) });
    }
  });
  omp.on('tool_call', (event, ctx) => {
    if (!tools(ctx).includes(event.toolName)) return { block: true, reason: '此会话不提供该工具。' };
    if (event.toolName === 'read') {
      const path = event.input?.path;
      if (isParent(ctx) && materials?.has(path)) return;
      if ((isParent(ctx) && !direct) || videoReadPath(path)?.file !== 'upload.mp4') {
        return { block: true, reason: '请只读取本会话授权的资料。' };
      }
      return;
    }
    if (event.toolName !== 'task') return;
    const input = event.input;
    const role = dual ? agents.get(input?.agent) : undefined;
    if (skip.has(role)) return { block: true, reason: submitHint ?? '本轮只调用 totolook-fact-review。' };
    if (pending || !event.toolCallId || (dual ? !role : input?.agent !== 'totolook-video-review')
      || Object.keys(input).some(key => !['task', 'agent', 'name', 'solutionSpace'].includes(key))) {
      return { block: true, reason: dual ? '请等待当轮结果，依次调用专用事实审查员和文法审查员。' : '请等待当轮结果，并调用专用录像审查代理复核。' };
    }
    const task = input.task;
    let draft;
    if (typeof task === 'string' && task.length <= (wholeGame ? 256000 : dual ? 48000 : 24000)) {
      try { draft = JSON.parse(task); } catch {}
    }
    const rows = dual ? draft?.problems : draft?.recommendations;
    const ids = Array.isArray(rows) ? rows.map(item => item?.id) : undefined;
    const validId = wholeGame ? /^p[1-9]\d*$/ : dual ? /^p[1-9]$/ : /^r[1-9]$/;
    if (!ids || (!wholeGame && ids.length > 9) || !ids.every(id => typeof id === 'string' && validId.test(id)) || new Set(ids).size !== ids.length
      || (!dual && originalIds && ids.some(id => !originalIds.includes(id)))) {
      return { block: true, reason: wholeGame ? '用完整的 problems 数组提交 JSON，编号须为 p 加正整数且不重复。单次 task 最多 256000 字符。'
        : dual ? 'task 填含 problems 的完整 JSON 字符串，使用稳定编号 p1 至 p9。'
        : 'task 填含 recommendations 的 JSON 字符串，建议使用稳定编号 r1 至 r9。' };
    }
    const call = event.toolCallId;
    if (wholeGame) {
      authorFrames.clear();
      authorBatches = authorImages = repeatedBatches = 0;
      focusedBatches = undefined;
    } else if (role === 'fact' || skip.has('fact')) submitted = true;
    pending = { call, role, agent: input.agent };
    const dispatch = ({ block, dispatch: subset } = {}) => {
      const sent = dual && !block ? reviewDispatch(role, draft, guard ? subset : draft) : undefined;
      if (block || (dual && !sent)) {
        pending = undefined;
        return { block: true, reason: block || '未收到有效的待审问题列表。' };
      }
      originalIds ??= ids;
      emit({ kind: 'draft', call, role, draft, dispatch: sent });
      return { input: { agent: input.agent, task: sent ? JSON.stringify(sent) : task,
        solutionSpace: role === 'grammar' ? '核对问题文法' : '核验录像草稿' } };
    };
    return guard ? checkReview(guard, { kind: 'preflight', call, role, draft }).then(dispatch) : dispatch();
  });
  omp.on('tool_result', (event, ctx) => {
    const read = isParent(ctx) && materials?.result(event);
    if (read) {
      if (process.argv.includes('rpc')) process.stdout.write(JSON.stringify(read) + '\n');
      return;
    }
    if (isParent(ctx) && direct && event.toolName === 'read' && !event.isError && event.content.some(part => part.type === 'image')) {
      const actual = event.details?.totolookFrames?.frames?.filter(item => item.status === 'complete')
        .map(({ frame, timeUs }) => ({ frame, timeUs }));
      emit({ kind: 'authorImage', call: event.toolCallId, frames: actual ?? [] });
      if (dual && (wholeGame || !originalIds) && actual?.length) {
        const previous = authorFrames.size;
        for (const { frame } of actual) authorFrames.add(frame);
        repeatedBatches = authorFrames.size === previous ? repeatedBatches + 1 : 0;
        authorBatches++;
        authorImages += actual.length;
        if ((quickTarget || wholeGame) && !submitted) {
          if (focusedBatches !== undefined) focusedBatches = Math.max(0, focusedBatches - 1);
          else if (quickTarget ? authorImages >= 48 || (authorBatches >= 8 && authorImages >= 24)
            : authorImages >= 48 && authorFrames.size * 2 <= authorImages) focusedBatches = 2;
          if (focusedBatches !== undefined) {
            const text = (quickTarget ? timeLeft(quickTarget) : '此前反复查看相同画面。先提交有依据的判断，之后仍可新增问题。')
              + '已读帧号：' + [...authorFrames].join('、') + '。' + focusHint();
            return { content: [...event.content, { type: 'text', text }], details: event.details };
          }
          if (wholeGame && (authorBatches % 5 === 0 || repeatedBatches >= 2)) {
            const text = '本次已读 ' + authorFrames.size + ' 个不同帧位，复看 ' + (authorImages - authorFrames.size) + ' 张。'
              + (originalIds ? '只补查会改变判断的疑点。按意见修订有争议的条目，保留其他已通过的原文。请提交完整稿件。'
                : '把能支持和推翻判断的场景放在同一批对照。能说明核心矛盾就提交完整草稿，不必反复通览。只为具体疑点补查，后续仍能新增问题。');
            return { content: [...event.content, { type: 'text', text }], details: event.details };
          }
        }
        if (quickTarget && (authorBatches >= 4 || repeatedBatches >= 2 || Date.now() >= firstDraftTarget || quickTarget - Date.now() <= 360_000)) {
          const text = timeLeft(quickTarget) + '已亲查 ' + authorFrames.size + ' 个帧位。'
            + (submitHint ?? '请合并有充分依据的问题，检查措辞后立即调用 totolook-fact-review。') + '只为具体疑点补查必要证据，不重复浏览。';
          return { content: [...event.content, { type: 'text', text }], details: event.details };
        }
        if (repeatedBatches >= 5) {
          const text = '连续 ' + repeatedBatches + ' 批没有新增帧位。共核对过 ' + authorFrames.size + ' 个帧位。'
            + (submitHint ?? '请用现有画面起草问题，调用 totolook-fact-review 送审。') + '若仍缺关键证据，只补查能消除疑问的新帧位。';
          return { content: [...event.content, { type: 'text', text }], details: event.details };
        }
      }
    }
    if (!isParent(ctx) && canReadVideo(ctx) && event.toolName === 'read' && !event.isError && event.content.some(part => part.type === 'image')) {
      const actual = event.details?.totolookFrames?.frames?.filter(item => item.status === 'complete')
        .map(({ frame, timeUs }) => ({ frame, timeUs }));
      const file = ctx.sessionManager.getSessionFile();
      if (file && actual?.length) emit({ kind: 'frames', child: basename(file, '.jsonl'), frames: actual });
    }
    if (!isParent(ctx) || event.toolName !== 'task' || !pending || event.toolCallId !== pending.call) return;
    restoreAuthor();
    const { call, role, agent } = pending;
    const result = event.details?.results?.[0];
    const ok = !event.isError && event.details?.results?.length === 1 && result?.exitCode === 0 && !result.aborted && result.agent === agent && result.agentSource === 'project'
      && result.structuredOutput?.status === 'valid';
    emit({ kind: 'verdict', call, role, child: result?.id, model: result?.resolvedModelIdentity,
      level: result?.resolvedThinkingLevel, findings: ok ? result.structuredOutput.data?.findings : undefined,
      corrections: ok && role !== 'grammar' ? result.structuredOutput.data?.corrections : undefined,
      error: ok ? undefined : result?.error || '审查代理未返回有效裁决。' });
    if (!guard) {
      pending = undefined;
      return;
    }
    return checkReview(guard, { kind: 'decision', call, role }).then(({ message, block }) => {
      pending = undefined;
      const text = block || message;
      if (text) return { content: [...(event.content ?? []), { type: 'text', text }], details: event.details, isError: Boolean(block || event.isError) };
    });
  });
}
