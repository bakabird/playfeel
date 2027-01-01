#!/usr/bin/env node
import assert from 'node:assert/strict';
import { appendFile, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';

if (process.env.TOTOLOOK_PLAN_MOCK && process.env.TOTOLOOK_OMP_MATERIAL_PATHS) {
  await import('./plan-omp.mjs');
  process.exit(0);
}

const mode = process.env.TOTOLOOK_TEST_OMP;
const args = process.argv.slice(2);
const argument = name => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
if (args[0] === '--export') {
  const contents = await readFile(args[1], 'utf8');
  assert.match(contents, /"type":"session"/);
  await writeFile(args[2], '<!doctype html><title>OMP native export</title>' + '<p>Exported by the OMP fixture</p>'.repeat(40));
  process.exit(0);
}
const sessionId = argument('--session-id');
const sessionFile = sessionId ? join(argument('--session-dir'), 'native_' + sessionId + '.jsonl') : undefined;
const sourcePrompt = argument('--system-prompt');
const systemPrompt = sessionFile ? await readFile(sourcePrompt, 'utf8') : sourcePrompt;
const commentary = systemPrompt?.includes('只返回 JSON 对象，结构为 {"overview":');
if (sessionFile) assert.equal(args.includes('--no-session'), false);
const modelId = process.argv[process.argv.indexOf('--model') + 1];
const thinkingLevel = process.argv[process.argv.indexOf('--thinking') + 1];
const separator = modelId.indexOf('/');
const provider = modelId.slice(0, separator);
const model = { provider, id: modelId.slice(separator + 1), input: provider === 'test-provider' ? ['text'] : ['image', 'text'] };
const output = message => process.stdout.write(JSON.stringify(message) + '\n');
if (mode !== 'experiment-reader-missing' && basename(argument('--extension') ?? '') === 'omp-experiment-video-read.mjs') {
  output({ type: 'totolook_frame_reader_ready' });
}
const reviewSession = Boolean(process.env.TOTOLOOK_REVIEW_SESSION);
const activeReview = reviewSession && mode === 'review-hard' && basename(argument('--cwd')) === process.env.TOTOLOOK_TEST_SLOW_JOB;
if (reviewSession) output({ type: 'totolook_review', event: { kind: 'ready' } });
let answer;
let promptCount = 0;
const video = process.env.TOTOLOOK_OMP_VIDEO;
const observation = process.env.TOTOLOOK_TEST_OBSERVATION ?? '画面正中是一块测试色板。';
async function verifyVideo() {
  if (mode === 'empty-segment-system' || systemPrompt.startsWith('只返回 JSON 对象 {"segments":')) {
    assert.match(systemPrompt, /^只返回 JSON 对象 \{"segments":\[\{"startMs":0/);
  } else assert.match(systemPrompt, /OMP 的 read/);
  assert.equal(argument('--tools'), reviewSession ? 'task,read' : 'read');
  assert.equal(argument('--only-mcp'), '<none>');
  assert.equal(args.includes('--no-tools'), false);
  assert.equal((await readFile(video)).subarray(4, 8).toString(), 'ftyp');
}
function sendImage(isError = false) {
  if (reviewSession && !isError) output({ type: 'totolook_review', event: { kind: 'authorImage' } });
  output({ type: 'tool_execution_end', toolName: 'read', isError, result: {
    content: [{ type: 'text', text: 'Video preview grid: upload.mp4' }, { type: 'image', data: 'eA==' }],
  } });
}
async function save(entry) {
  if (sessionFile) await appendFile(sessionFile, JSON.stringify(entry) + '\n');
}
async function readMaterials(message) {
  if (!process.env.TOTOLOOK_OMP_MATERIAL_PATHS || mode === 'skip-materials') return;
  const paths = JSON.parse(process.env.TOTOLOOK_OMP_MATERIAL_PATHS);
  assert.equal(paths[0], 'INDEX.md');
  if (paths.length === 1) return;
  assert.match(message, /INDEX\.md/);
  const workspace = argument('--cwd');
  assert.equal(workspace, dirname(video));
  let index;
  for (const [offset, path] of paths.entries()) {
    const callId = 'material-' + offset;
    const text = await readFile(join(workspace, path), 'utf8');
    if (!offset) index = text;
    else assert.ok(index.includes(path));
    const success = !(offset && mode === 'fail-material');
    await save({ type: 'message', message: { role: 'assistant', content: [
      { type: 'toolCall', id: callId, name: 'read', arguments: { path } },
    ] } });
    await save({ type: 'message', message: { role: 'toolResult', toolName: 'read', toolCallId: callId, isError: !success,
      content: [{ type: 'text', text: success ? text : '读取失败' }] } });
    output({ type: 'totolook_material_read', path, callId, success, ...(success ? { page: 1, pages: 1 } : {}) });
  }
}
for await (const line of createInterface({ input: process.stdin })) {
  const { id, type, message, images } = JSON.parse(line);
  assert.ok(['get_available_models', 'get_state', 'prompt', 'get_last_assistant_text', 'abort'].includes(type));
  const respond = data => output({ type: 'response', id, command: type, success: true, data });
  if (type === 'get_available_models') {
    assert.ok(args.includes('--offline') && !args.includes('--model'));
    respond({ models: [
      { provider: 'mock', id: 'default', input: ['text', 'image'] },
      { provider: 'mock', id: 'no-thinking', input: ['text', 'image'] },
      { provider: 'mock', id: 'text-only', input: ['text'] },
    ] });
    continue;
  }
  if (type === 'get_state') {
    if (mode !== 'hang') {
      const thinkingLevels = modelId.endsWith('/no-thinking') ? []
        : provider !== 'test-provider' ? ['off', 'auto', 'low', 'medium', 'high', 'xhigh', 'max']
        : modelId.endsWith('-v1') ? ['off', 'minimal', 'low', 'high'] : ['off', 'low', 'high'];
      const resolved = modelId.endsWith('/missing') ? { ...model, id: 'fallback' } : model;
      respond({ model: resolved, thinkingLevels, thinkingLevel: thinkingLevel === 'auto' ? 'medium' : thinkingLevel, sessionId, sessionFile });
    }
  }
  if (type === 'prompt') {
    if (++promptCount === 1) await save({ type: 'session', id: sessionId, version: 3, cwd: argument('--cwd') });
    await save({ type: 'message', message: { role: 'user', content: [{ type: 'text', text: message }] } });
    respond({ agentInvoked: true });
    if (mode === 'visual-wait') continue;
    if (mode === 'idle-progress') {
      const update = { type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: '核对画面' } };
      for (const emit of [() => output(update), () => sendImage(), () => output({ type: 'subagent_event', payload: { event: update } })]) {
        await new Promise(resolve => setTimeout(resolve, 450));
        emit();
      }
      const heartbeat = setInterval(() => output({ type: 'heartbeat' }), 100);
      heartbeat.unref();
      continue;
    }
    if (mode === 'queue-gated' && video) {
      const gate = join(process.env.TMPDIR, 'queue-gate-' + basename(dirname(video)));
      let action;
      while (!action) {
        action = await readFile(gate, 'utf8').catch(error => {
          if (error.code !== 'ENOENT') throw error;
        });
        if (!action) await new Promise(resolve => setTimeout(resolve, 25));
      }
      if (action === 'fail') {
        output({ type: 'prompt_result', id, status: 'error', error: { httpStatus: 429 } });
        continue;
      }
    }
    await new Promise(resolve => setTimeout(resolve, ['prompt-snapshot', 'request-templates'].includes(mode) && video ? 1000 : 35));
    if (mode === 'rate-limit') {
      output({ type: 'prompt_result', id, status: 'error', error: { httpStatus: 429 } });
      continue;
    }
    if (mode === 'gateway-timeout') {
      output({ type: 'prompt_result', id, status: 'error', error: {
        httpStatus: 502, message: '502 the reply broke off: HTTP/2 keepalive ping timed out after 20000ms',
      } });
      continue;
    }
    if (mode === 'websocket-loss') {
      output({ type: 'message_end', message: { role: 'assistant', stopReason: 'error',
        errorMessage: 'server_error: ChatGPT: connection lost mid-reply (codex websocket: the connection went silent (no pong))' } });
      output({ type: 'prompt_result', id, status: 'error', error: { message: 'token=PRIVATE_VALUE' } });
      continue;
    }
    assert.deepEqual(images, []);
    if (message.startsWith('当前角度：')) assert.doesNotMatch(systemPrompt, /320 字|两到四|标明依据|\[T1\]|返回 JSON/);
    if (video && !commentary) {
      if (id === 'repair-prompt') assert.match(message, /上次回复未通过校验/);
      else if (systemPrompt.includes('{"segments":[{"startMs":0')) assert.match(message, /分段/);
      else if (mode !== 'request-templates') assert.match(message, /^录像：upload\.mp4/);
      await verifyVideo();
      if (id !== 'repair-prompt') await readMaterials(message);
      if (mode === 'visual-exit') process.exit(23);
      if (mode !== 'native-unavailable') sendImage();
      answer = modelId === process.env.TOTOLOOK_TEST_INVALID_SEGMENT_MODEL ? '{"segments":[]}' : observation;
    } else if (systemPrompt?.includes('两份匿名点评')) {
      assert.equal(modelId, process.env.TOTOLOOK_MATCH_MODEL || (process.env.TOTOLOOK_PLAN_MOCK ? 'mock/default' : 'magpie/group/cheap-first'));
      assert.equal(thinkingLevel, 'low');
      assert.ok(args.includes('--no-tools'));
      assert.equal(video, undefined);
      assert.equal(reviewSession, false);
      const input = JSON.parse(message);
      assert.deepEqual(Object.keys(input).sort(), ['left', 'right']);
      const { left, right } = input;
      for (const side of [left, right]) {
        side.forEach((item, i) => {
          assert.deepEqual(Object.keys(item).sort(), ['description', 'id', 'title']);
          assert.equal(item.id, i + 1);
        });
      }
      const matches = [];
      for (const item of left) {
        const index = right.findIndex(other => item.title === other.title && item.description === other.description);
        if (index >= 0) matches.push([item.id, right.splice(index, 1)[0].id]);
      }
      answer = JSON.stringify({ matches });
    } else if (systemPrompt?.startsWith('你是测试台的打分器。')) {
      assert.ok(args.includes('--no-tools'));
      const { output: scoredOutput, questions } = JSON.parse(message);
      assert.equal(scoredOutput, process.env.TOTOLOOK_TEST_EXPECTED_SCORE_INPUT ?? observation);
      if (mode === 'score-wait') continue;
      if (mode === 'score-delay') await new Promise(resolve => setTimeout(resolve, 350));
      answer = JSON.stringify({
        score: modelId.endsWith('/bad-score') ? 101 : 87,
        reason: '按画面描述与标准综合评分。',
        questions: questions.map(question => ({
          id: question.id,
          criteria: [...question.required, ...question.optional].map(({ id }) => ({
            id, met: id.startsWith('m'), reason: id.startsWith('m') ? '描述包含该项。' : '描述没有体现该项。',
          })),
        })),
      });
    } else if (commentary) {
      const repair = id === 'repair-prompt';
      if (repair) {
        assert.equal(promptCount, 2);
        assert.ok(answer);
        assert.match(message, /请修正上一条评论回复/);
      } else if (mode !== 'request-templates' || /^\{\s*"durationMs":/.test(message)) {
        const input = JSON.parse(message);
        assert.equal(input.observation, observation);
        assert.equal(input.angles.length, 10);
        assert.ok(input.angles.every(({ angle, focus }) => angle && focus));
        assert.ok(Array.isArray(input.evidence));
      }
      if (video) {
        await verifyVideo();
        if (mode !== 'commentary-ab-skip' && (mode !== 'commentary-ab-repair' || repair)) {
          sendImage(mode === 'commentary-ab-read-error');
        }
        if (mode === 'commentary-ab-wait') continue;
      } else if (reviewSession) assert.equal(argument('--tools'), 'task');
      else assert.ok(args.includes('--no-tools'));
      if (mode === 'commentary-provider-fails' || mode === 'commentary-ab-both-fail'
        || mode === (video ? 'commentary-ab-b-fails' : 'commentary-ab-a-fails')) {
        output({ type: 'prompt_result', id, status: 'error', error: { httpStatus: 429 } });
        continue;
      }
      const recommendation = {
        current: '色板与背景形成强烈对比。', target: '玩家可以在画面切换时保留对目标的判断。',
        solution: '为目标添加稳定的形状标记。', tradeoff: '常驻标记会占用少量画面空间。',
        evidenceIds: ['T1', 'F1', 'T9999'],
      };
      const recommendations = mode === 'commentary-empty' ? [] : [
        { ...recommendation, tier: 'strong', title: '稳定目标提示' },
        { ...recommendation, tier: 'explore', title: '试做低饱和提示' },
        { ...recommendation, tier: 'low', title: '微调提示边缘' },
      ];
      if (mode === 'recommendation-fails') delete recommendations[0].tradeoff;
      const overview = mode === 'commentary-overlong' && !repair ? '甲'.repeat(268) : '先保证目标可辨识，再调整提示的视觉强度。';
      if (activeReview && !repair) await new Promise(resolve => setTimeout(resolve, 1200));
      const invalidJson = activeReview || mode === 'commentary-invalid-json' || (video && mode === 'commentary-ab-repair');
      answer = invalidJson && !repair ? '这是一段没有包在 JSON 里的评论。'
        : JSON.stringify({ overview: video ? '这是一份可直接读录像的评论。' : overview, recommendations });
      if (reviewSession && answer.startsWith('{')) {
        const config = JSON.parse(await readFile(argument('--config'), 'utf8'));
        const preset = config.task.agentModelOverrides['totolook-video-review'];
        const [model, level] = [preset.slice(0, preset.lastIndexOf(':')), preset.slice(preset.lastIndexOf(':') + 1)];
        const draft = { recommendations: JSON.parse(answer).recommendations };
        draft.recommendations.forEach((item, i) => { item.id = 'r' + (i + 1); });
        const call = 'test-' + promptCount;
        const event = data => output({ type: 'totolook_review', event: data });
        event({ kind: 'draft', call, draft });
        if (mode === 'review-wait') continue;
        if (activeReview) {
          const update = { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '核查' } };
          const progress = setInterval(() => output({ type: 'subagent_event', payload: { event: update } }), 50);
          progress.unref();
          setTimeout(() => output({ type: 'prompt_result', id, status: 'completed' }), 1600).unref();
          continue;
        }
        event({ kind: 'frames', child: 'reviewer', frames: [{ frame: 0, timeUs: 0 }] });
        event({ kind: 'verdict', call, child: 'reviewer', model, level,
          findings: draft.recommendations.map(({ id }) => ({
            id, verdict: 'supported', reason: '测试色板可见。', basis: 'frame', frames: [0], evidenceIds: [], issues: [],
          })) });
      }
    } else {
      assert.ok(args.includes('--no-tools'));
      assert.match(message, /画面观察：\n画面正中是一块测试色板/);
      const empty = mode === 'partial' && message.startsWith('当前角度：合作与社交\n');
      const onboarding = message.startsWith('当前角度：上手与引导\n');
      const reviewText = mode === 'natural-language' ? (onboarding
        ? '片段没有显示操作指引，暂时无法判断玩家如何得知下一步。'
        : '界面把 [T1] 写成提示文字。\n\n' + '画面中央的色板用鲜明的颜色抓住了视线。\n'.repeat(3_100))
        : '画面中央的色板用鲜明的颜色抓住了视线。\n镜头始终围绕色板，画面焦点很明确。';
      answer = empty ? ' ' : mode === 'model-routing' ? modelId : reviewText;
    }
    output({ type: 'prompt_result', id, status: 'completed' });
  }
  if (type === 'get_last_assistant_text') {
    respond({ text: answer });
    await save({ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: answer }] } });
  }
  if (type === 'abort') {
    if (activeReview) await writeFile(join(process.env.TMPDIR, 'review-aborted'), sessionId);
    respond({});
  }
}
