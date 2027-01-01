import assert from 'node:assert/strict';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const arg = key => process.argv[process.argv.indexOf(key) + 1];
const [provider, ...model] = arg('--model').split('/');
const level = arg('--thinking');
const author = Boolean(process.env.TOTOLOOK_REVIEW_SESSION);
const deep = process.env.TOTOLOOK_PLAN_MOCK.startsWith('whole-game-');
const local = deep && author && !process.env.TOTOLOOK_WHOLE_GAME;
const wholeGame = deep && !local;
const uncheckedAddition = wholeGame && process.env.TOTOLOOK_PLAN_MOCK === 'whole-game-unchecked-addition';
const mode = uncheckedAddition ? 'element-position' : process.env.TOTOLOOK_PLAN_MOCK.replace(/^whole-game-/, '');
const quick = mode.startsWith('quick-');
const stage = JSON.parse(process.env.TOTOLOOK_OMP_STAGE ?? '{}');
const experiment = ['experiment', 'experiment-fail-behavior', 'experiment-fail-overall'].includes(mode);
const direct = local || quick || mode.startsWith('direct-') || (experiment && author);
const plainText = mode === 'segments' || mode === 'repair-description';
const position = mode === 'element-position' || mode === 'repair-position';
const visual = direct || plainText || position;
const uiText = mode === 'correct-source' ? 'F 拾取' : '模拟提示';
const ruleText = mode === 'correct-source' ? '拾取提示显示 F 键' : '模拟界面提示操作';
const dual = process.env.TOTOLOOK_REVIEW_PROTOCOL === 'problems';
const factAgent = dual ? 'totolook-fact-review' : 'totolook-video-review';
const video = process.env.TOTOLOOK_OMP_VIDEO;
const paths = JSON.parse(process.env.TOTOLOOK_OMP_MATERIAL_PATHS);
const system = await readFile(arg('--system-prompt'), 'utf8');
if (quick || local || stage.quick) assert.equal(JSON.parse(await readFile(arg('--config'), 'utf8')).compaction.supersedeReads, false);
const markdownProblems = system.includes('"id":"p1","title":');
const bullets = dual && system.includes('必须使用项目符号列表');
const sessionId = arg('--session-id');
const sessionFile = join(arg('--session-dir'), sessionId + '.jsonl');
await writeFile(sessionFile, JSON.stringify({ type: 'session', id: sessionId }) + '\n');
const send = event => process.stdout.write(JSON.stringify(event) + '\n');
const handlers = {};
const context = (id, agent, parentToolCallId) => ({ sessionManager: { getSessionId: () => id, getSessionFile: () => id + '.jsonl',
  getEntries: () => [{ type: 'session_init', agent, parentToolCallId }] } });
const parent = context(sessionId);
const tools = new Map();
let active = arg('--tools').split(',');
registerHooks({
  resolve(specifier, context, next) {
    if (specifier !== '@oh-my-pi/pi-coding-agent') return next(specifier, context);
    return { shortCircuit: true, url: 'data:text/javascript,export const createReadTool = () => ({})' };
  },
});
const { default: extension } = await import(pathToFileURL(arg('--extension')).href);
extension({
  registerTool(value) { tools.set(value.name, value); },
  getAllTools: () => [...tools.values()],
  setActiveTools(names) { active = names; },
  getActiveTools: () => active,
  on(name, handler) { handlers[name] = handler; },
});
await handlers.session_start({}, parent);

async function read(path, ctx = parent, page) {
  const toolCallId = crypto.randomUUID();
  const input = typeof path === 'string' ? { path, ...(page ? { page } : {}) } : path;
  const result = await tools.get('read').execute(toolCallId, input, new AbortController().signal, undefined, ctx);
  handlers.tool_result({ toolName: 'read', toolCallId, input, ...result }, ctx);
  return result;
}

async function materials(skip) {
  if (mode === 'unread' && author) return '';
  let index;
  for (const path of paths) {
    if (path === skip) continue;
    const first = await read(path);
    if (!index) index = first.content[0].text;
    for (let page = 2; page <= first.details.totolookMaterial.pages; page++) await read(path, parent, page);
  }
  return index;
}

async function generate(repair, message) {
  assert.equal(arg('--tools'), 'read,save_draft,frame_history');
  if (stage.quick) {
    assert.match(system, /研究简报/);
    if (repair) {
      if (mode === 'quick-missing') {
        assert.match(message, /缺少 0/);
        await read('upload.mp4:0');
      } else assert.match(message, /只可引用实读帧/);
    } else {
      const inputs = message.split('\n').filter(line => line.startsWith('{"path":"upload.mp4","frames":')).map(line => JSON.parse(line));
      assert.deepEqual(inputs.flatMap(input => input.frames), stage.sampleFrames);
      if (quick) assert.deepEqual(inputs.map(input => input.frames.length), [6, 6, 6, 6]);
      assert.equal(tools.get('read').parameters.properties.observation.type, 'string');
      assert.equal(inputs[0].frames[0], 0);
      assert.equal(inputs.at(-1).frames.at(-1), 29);
      if (mode === 'quick-missing') inputs[0].frames.shift();
      for (const input of inputs) await read(input);
    }
    if (mode === 'quick-invalid') return '模拟说明 #0–88';
    return '模拟说明 #0 与 #29';
  }
  if (mode.startsWith('draft-') && system.includes('"segments"')) {
    await tools.get('save_draft').execute('v1', { content: '无法解析的草稿', observations: '待核对' });
    await tools.get('save_draft').execute('v2', { content: '{"segments":[]}' });
    if (mode === 'draft-hard') setInterval(() => send({ type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', delta: 'x' } }), 200).unref();
    return;
  }
  const missingFile = mode !== 'repair' ? undefined : system.includes('category') ? 'materials/events.json'
    : system.includes('"events"') ? 'materials/elements.json' : undefined;
  if (!repair) await materials(missingFile);
  else if (missingFile) await read(missingFile);
  if (mode === 'wait' && system.includes('"segments"')) return;
  if (mode === 'slow') await delay(250);
  const noImage = mode === 'repair' && system.includes('teaching');
  if (noImage ? repair : !repair) await read('upload.mp4:0');
  if (system.includes('"segments"')) return { segments: [{ startMs: 0, title: '模拟片段', summary: '模拟观察' }] };
  if (system.includes('elementIds') && system.includes('before')) {
    if (mode === 'fail') return repair ? { events: null } : { events: [{ title: '无效' }] };
    const last = mode === 'repair' ? 3 : 2;
    if (repair) {
      const input = JSON.parse(message.split('\n').find(line => line.startsWith('{"path":"upload.mp4","frames":')));
      assert.deepEqual(input, { path: 'upload.mp4', frames: [2] });
      assert.equal(tools.get('read').parameters.properties.frames.maxItems, 12);
      await read(input);
    } else {
      await read('upload.mp4:1');
      await read('upload.mp4:' + last);
    }
    return { events: [{ title: '模拟提示切换', elementIds: ['E01'], interfaceIds: experiment && !paths.includes('materials/interface.json') ? [] : ['UI01'],
      before: { frame: 0, state: '之前' }, during: { frame: 1, state: '切换' }, after: { frame: last, state: '之后' },
      hypotheses: [], questions: [] }] };
  }
  if (system.includes('occurrences') || system.includes('"changes"')) {
    for (const frame of [1, 2, 3]) await read('upload.mp4:' + frame);
    const sample = { eventId: 'EV001', observations: [0, 1, 2, 3].map(frame => ({ frame })) };
    if (mode === 'experiment-fail-behavior' && stage.id === 'behavior') sample.observations.push({ frame: 17 });
    const entry = system.includes('occurrences')
      ? { kind: 'attempt', occurrences: [sample], hypotheses: ['模拟推测'], questions: ['input'] }
      : { ...sample, changes: { interface: [0, 1] }, questions: [] };
    return { entries: [entry], questions: ['coverage'] };
  }
  if (system.includes('阅读游戏录像')) return '模拟说明'.repeat(4000);
  if (system.includes('category')) {
    const entries = ['controls', 'goals', 'interactions', 'loop'].map((category, i) => ({
      category, scope: '模拟片段', claim: i ? '待确认 ' + i : ruleText,
      status: i ? 'unknown' : 'confirmed', basis: i ? 'inference' : 'text', reason: '模拟依据', check: '回看原片',
      observations: i ? [] : [{ frame: 0, kind: 'support', state: uiText, eventIds: direct ? [] : ['EV001'], elementIds: ['E01'], interfaceIds: ['UI01'] }],
    }));
    if (mode === 'partial-gameplay') {
      entries.push({ ...entries[0], claim: '只有一份样本', basis: 'pattern', reason: repair ? '补证后仍不足' : '等待补证' });
    }
    return { entries };
  }
  const ui = system.includes('teaching');
  const representativeFrame = mode === 'repair' && !ui && !repair ? 7 : 0;
  if (representativeFrame) await read('upload.mp4:7');
  const observations = [{ frame: 0, state: '模拟观察', scene: '模拟', position: '上方', ...(ui ? { text: uiText, teaching: '未知' } : {}) }];
  if (wholeGame && !ui) {
    await read('upload.mp4:29');
    observations.push({ ...observations[0], frame: 29 });
  }
  return { entries: [{ name: ui ? '提示' : '标记', appearance: '模拟方块', role: '未知', representativeFrame, observations }] };
}

function reviewText(text) {
  if (!bullets) return text;
  return text.split(/\n+/).map(line => '- ' + line + (line.endsWith('。') ? '' : '。')).join('\n');
}

function rows(recommendations) {
  return dual ? { problems: recommendations.map(({ current, evidenceKind, evidenceIds, videoFrames, citations }, index) => ({
    id: 'p' + (index + 1),
    ...(markdownProblems ? { title: local ? '右下角的图标难辨认' : index ? '标记与背景相近' : '上方提示不易辨认', type: index ? '画面层次' : '信息辨识' }
      : { importance: index ? 'minor' : 'major' }),
    description: reviewText(current), evidenceKind, evidenceIds, videoFrames, citations,
  })) } : { recommendations };
}

async function review(repair, message) {
  if (experiment) {
    const skip = new Set(process.env.TOTOLOOK_REVIEW_SKIP?.split(','));
    if (mode === 'experiment-fail-overall' && process.env.TOTOLOOK_WHOLE_GAME && skip.has('grammar')) return {};
    assert.deepEqual(active, skip.size === 2 ? ['read'] : ['task', 'read']);
    await materials();
    await read('upload.mp4:8');
    const previous = system.split('\n补充核验阶段。上一稿如下：\n')[1];
    if (previous) return JSON.parse(previous.split('\n')[0]);
    const current = process.env.TOTOLOOK_WHOLE_GAME ? '后段的提示仍然很淡' : '标记和底色相近';
    const recommendations = [{ current, evidenceKind: 'visual', evidenceIds: [], videoFrames: [8], citations: [] }];
    if (skip.size < 2) {
      const verdict = await dispatch(false, recommendations, false, skip.has('fact'));
      assert.equal(verdict.block, undefined, verdict.reason);
      assert.match(verdict.content.at(-1).text, /问题均已通过/);
    }
    return { overview: reviewText('画面中的提示不易辨认。'), ...rows(recommendations) };
  }
  if (local && mode === 'stop-local') await delay(30_000);
  const reviewer = context('reviewer');
  const wrongCitations = mode === 'repair-citations' && !repair;
  if (!dual && mode === 'repair-citations' && repair) {
    assert.match(message, /evidenceIds/);
    assert.match(message, /citations/);
    assert.match(message, /重新用 task/);
  }
  assert.deepEqual(active, ['task', 'read']);
  assert.equal(arg('--tools'), 'task,read');
  assert.match(system, /citations/);
  await assert.rejects(read('../upload.mp4:0'));
  await assert.rejects(read('materials/other.json'));
  await assert.rejects(read('INDEX.md', reviewer));
  if (mode === 'failed-author-read') assert.equal((await read('upload.mp4:999')).isError, true);
  else if (video && mode !== 'skip-author-read' && mode !== 'direct-late') {
    const frame = position || (plainText && (mode === 'segments' || repair)) ? 0 : direct && mode !== 'direct-author-gap' ? 8 : 2;
    await read('upload.mp4:' + frame);
  }
  if (!video) await assert.rejects(read('upload.mp4:0'));
  const index = await materials();
  if (wholeGame) {
    assert.equal(process.env.TOTOLOOK_WHOLE_GAME, '1');
    assert.match(index, /跨段回看线索/);
    const previous = system.split('\n补充核验阶段。上一稿如下：\n')[1];
    if (previous) {
      const reply = JSON.parse(previous.split('\n')[0]);
      if (uncheckedAddition) {
        if (repair) assert.match(message, /未经双审的问题 p12/);
        reply.problems.push({ ...reply.problems[0], id: 'p12' });
      }
      return reply;
    }
  }
  const citation = (label, entryId, quote) => {
    const line = index.split('\n').find(line => line.includes(label));
    const [, version, materialId] = line?.match(/ · v(\d+) .*物料 ID `([^`]+)`/) ?? ['', '1', 'unknown'];
    return { materialId, version: Number(version), entryId, frame: 0, quote };
  };
  const receipts = mode === 'segments' ? [citation('视频分段信息', 'S1', '模拟观察')]
    : mode === 'repair-description' ? [citation('画面描述', 'description', '模拟说明')]
    : mode === 'element-position' ? [citation('游戏元素图鉴', 'E01', '上方')]
    : mode === 'repair-position' ? [citation('界面与教学信息', 'UI01', repair ? '上方' : uiText)]
    : [citation('玩法说明书', 'R001', ruleText), citation('关键事件记录', 'EV001', '模拟提示切换')];
  if (quick || local) {
    if (quick) assert.match(system, /本次为速评/);
    assert.match(system, /引用能说明同局仍有操作机会的后续帧/);
    assert.match(index, /materials\/description.md/);
    const definition = await readFile(join(arg('--cwd'), '.omp', 'agents', factAgent + '.md'), 'utf8');
    assert.match(definition, /速评审查/);
    assert.match(definition, /独立核对动作结果/);
  } else if (!plainText && !position && mode !== 'unread') {
    const definition = await readFile(join(arg('--cwd'), '.omp', 'agents', factAgent + '.md'), 'utf8');
    assert.ok(definition.includes(receipts[1].materialId));
    assert.ok(definition.includes('"before":0,"during":1,"after":' + (mode === 'repair' ? 3 : 2)));
    receipts[1].frame = 1;
    if (mode === 'repair-citations') {
      assert.ok(index.includes(JSON.stringify(receipts)));
      assert.match(definition, /物料编号或帧号填入 evidenceIds/);
    }
  }
  const item = { tier: 'explore', title: '模拟建议', current: '模拟提示切换', target: '便于辨认', solution: '保留提示',
    tradeoff: '占用空间', citations: receipts, evidenceIds: [] };
  if (mode === 'correct-source') item.current = ruleText;
  if (system.includes('evidenceKind')) {
    item.evidenceKind = visual ? 'visual' : 'mechanic';
    item.videoFrames = direct ? [8] : [];
    if (plainText || position) item.current = mode === 'element-position' ? '画面上方有标记' : '画面上方有提示';
    if (direct) {
      item.current = local ? '右下角的图标和按钮底色相近' : '上方有一处模拟标记';
      item.citations = [];
    }
  }
  const recommendations = ['empty', 'unread', 'no-child'].includes(mode) ? [] : [item];
  if (local && mode === 'local-empty') recommendations.length = 0;
  if (wholeGame) {
    for (let i = 2; i <= 11; i++) recommendations.push({ ...item, current: '模拟观察 ' + i + '。\n建议对照下一次操作。' });
  }
  if ((local && mode === 'local-failed') || (wholeGame && mode === 'overall-failed')) {
    item.current = '未经核验的内容';
    return { overview: reviewText('未经核验的概述。'), ...rows(recommendations) };
  }
  if (mode === 'direct-grammar') recommendations.push({ ...item, current: '标记让不易分辨。' });
  if (mode === 'full') {
    if (markdownProblems) item.current = '**上方提示**与背景颜色相近。\n\n同时观察场地时，字形可能难以分辨。';
    item.citations = [...receipts, citation('玩家行为记录', 'B001', '之前')];
    recommendations.push({ ...item, title: '模拟反馈', current: '模拟视听反馈', citations: [...receipts, citation('视听反馈记录', 'F001', '之前')] });
  }
  if (mode === 'bullets-repair') {
    if (repair) {
      assert.match(message, /overview.*项目符号/);
      return { overview: reviewText('画面上方有提示。\n提示标明当前操作。'), ...rows(recommendations) };
    }
    const draft = rows(recommendations);
    draft.problems[0].description = item.current;
    const input = { agent: factAgent, task: JSON.stringify(draft) };
    const blocked = await handlers.tool_call({ toolName: 'task', input, toolCallId: crypto.randomUUID() }, parent);
    assert.match(blocked.reason, /description.*项目符号/);
    await dispatch(false, recommendations, false);
    return { overview: '画面上方有提示。提示标明当前操作。', ...rows(recommendations) };
  }
  if (mode === 'overview-leak' && repair) {
    assert.match(message, /overview|概述/);
    return { overview: reviewText('画面上方的提示标明当前操作。'), ...rows(recommendations) };
  }
  if (mode === 'repair-edited' && repair) {
    assert.match(message, dual ? /未经双审/ : /最后通过的建议/);
    return { overview: reviewText('画面上有操作提示。'), ...rows(recommendations) };
  }
  if (mode === 'repair-missed-dispatch' && !repair) return { overview: reviewText('画面上有操作提示。'), ...rows(recommendations) };
  if (mode === 'repair-contradiction' && repair) recommendations.length = 0;
  if (wrongCitations) {
    const blocked = await dispatch(false, [{ ...item, citations: receipts.slice(1) }], false);
    assert.match(blocked.reason, /mechanic/);
  }
  if (mode === 'direct-partial' || mode === 'direct-fixed' || mode === 'direct-empty') {
    const incompatible = { ...item, title: '未核实的操作', current: '玩家可以拖动角色',
      citations: [citation('界面与教学信息', 'UI01', uiText), citation('玩法说明书', 'R001', ruleText)] };
    if (mode === 'direct-empty') recommendations.length = 0;
    const result = await dispatch(false, [...recommendations, incompatible], false);
    assert.match(result.reason, /citations\[0\]\.quote.*UI01/);
    assert.match(result.reason, /citations\[1\]\.entryId.*visual.*R001/);
    if (mode === 'direct-fixed') recommendations.push({ ...item, title: '第二条修正后的建议', current: '另一处模拟标记' });
  }
  const verdict = await dispatch(repair, recommendations, wrongCitations);
  if (mode === 'direct-grammar') {
    assert.match(verdict.content.at(-1).text, /p2.*缺少宾语/);
    recommendations[1].current = '标记与背景相近，可能不易分辨。';
    await dispatch(true, recommendations, false);
  }
  if (mode === 'direct-duplicate') {
    const stop = dual ? /问题均已通过.*停止派发 task/ : /已通过审查.*停止调用 task/;
    assert.match(verdict.content.at(-1).text, stop);
    const duplicate = await dispatch(true, recommendations, false);
    assert.match(duplicate.reason, stop);
  }
  if (mode === 'direct-late' && !repair) await read('upload.mp4:8');
  if (mode === 'correct-source') {
    recommendations.length = 0;
    await dispatch(true, recommendations, false);
  }
  if (mode === 'tamper') receipts.reverse();
  if (mode === 'repair-edited') item[dual ? 'current' : 'solution'] = '新加入的未经审查的说法';
  const overview = local ? '右下角的图标不易分辨。'
    : mode === 'overview-leak' ? 'R001 是 confirmed 规则，support 帧已关联 EV001。'
    : !dual && mode === 'direct-partial' ? '错误沿用玩家可以拖动角色。'
      : mode === 'full' && bullets ? '上方提示难以辨认。\n提示和背景颜色相近。' : '模拟评测，仅供流程验证。';
  return { overview: reviewText(overview), ...rows(recommendations) };
}

async function dispatch(revision, recommendations, wrongCitations, grammar = false, offset = 0) {
  const child = (revision ? 'revision-' : 'child-') + crypto.randomUUID();
  const agent = grammar ? 'totolook-grammar-review' : factAgent;
  const call = crypto.randomUUID();
  const reviewer = context(child, agent, call);
  const draft = dual ? rows(recommendations)
    : { recommendations: recommendations.map((row, index) => ({ id: 'r' + (index + 1), ...row })) };
  const config = JSON.parse(await readFile(arg('--config'), 'utf8'));
  const preset = config.task.agentModelOverrides[agent];
  const input = { agent, task: JSON.stringify(draft), solutionSpace: '核验录像草稿' };
  const decision = await handlers.tool_call({ toolName: 'task', input, toolCallId: call }, parent);
  if (decision.block) return decision;
  assert.equal(decision.input.agent, input.agent);
  if (dual) {
    const folder = join(arg('--session-dir'), sessionId);
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, child + '.jsonl'), JSON.stringify({ type: 'session', id: child }) + '\n');
    await handlers.session_start({}, reviewer);
    assert.deepEqual(active, grammar ? ['yield'] : ['read', 'yield']);
    active = ['task', 'read'];
  }
  const sent = JSON.parse(decision.input.task);
  const batch = wholeGame ? draft.problems.slice(offset, offset + 9) : draft.problems;
  if (wholeGame && !grammar) assert.deepEqual(sent.problems, batch);
  async function respond(findings, corrections) {
    const result = await handlers.tool_result({ toolName: 'task', toolCallId: call, content: [{ type: 'text', text: '审查结果' }], details: { results: [{
      id: child, exitCode: 0, agent, agentSource: 'project',
      resolvedModelIdentity: preset.slice(0, preset.lastIndexOf(':')), resolvedThinkingLevel: preset.split(':').at(-1),
      structuredOutput: { status: 'valid', data: { findings, corrections } },
    }] } }, parent);
    if (wholeGame && offset === 0) {
      assert.match(result.content.at(-1).text, /本批通过，还有 2 条待审/);
      assert.ok(result.content.at(-1).text.includes(agent));
      return dispatch(revision, recommendations, wrongCitations, grammar, 9);
    }
    return result;
  }
  if (grammar) {
    assert.ok(sent.problems.length);
    const expected = mode === 'direct-grammar' && revision ? draft.problems.slice(1) : batch;
    assert.deepEqual(sent.problems, expected.map(({ id, title, type, description }) =>
      markdownProblems ? { id, title, type, description } : { id, description }));
    await assert.rejects(read('upload.mp4:0', reviewer), /无权/);
    return respond(sent.problems.map(({ id }) => ({ id, issues: mode === 'direct-grammar' && !revision
      ? [{ kind: 'grammar', severity: id === 'p1' ? 'minor' : 'moderate', reason: id === 'p1' ? '缺标点' : '缺少宾语' }] : [] })));
  }
  const frame = direct && mode !== 'direct-review-gap' ? 8 : 0;
  if (mode !== 'no-child') await read('upload.mp4:' + frame, reviewer);
  const sequence = !visual && recommendations.length > 0;
  if (sequence) await read('upload.mp4:1', reviewer);
  const corrections = [];
  if (mode === 'correct-source' && !revision) {
    const { materialId, version, entryId, frame } = recommendations[0].citations[0];
    corrections.push({ materialId, version, entryId, frame, reason: '原片显示 E，说明书误记为 F。' });
  }
  const rejected = mode === 'reject' || (mode === 'repair-contradiction' && !revision) || corrections.length > 0;
  const findings = (dual ? sent.problems : sent.recommendations).map(({ id }) => ({ id, basis: sequence ? 'sequence' : 'frame',
    frames: sequence ? [0, 1] : [frame], evidenceIds: wrongCitations ? ['UI01', 'EV001'] : [],
    verdict: rejected ? 'contradicted' : 'supported', reason: '模拟复核',
    issues: rejected ? [{ kind: 'fact', severity: 'major', reason: '与原片不符' }] : [] }));
  const result = await respond(findings, corrections);
  if (dual && result.content.at(-1).text.includes('totolook-grammar-review')) return dispatch(revision, recommendations, false, true);
  return result;
}

const wrongLevel = !author && (mode === 'wrong-level' || (mode === 'wrong-event-level' && system.includes('elementIds') && system.includes('before')));
let text;
for await (const line of createInterface({ input: process.stdin })) {
  const { id, type, message } = JSON.parse(line);
  const respond = data => send({ type: 'response', id, success: true, data });
  if (type === 'steer') {
    await appendFile(join(process.env.TMPDIR, 'steer.jsonl'), JSON.stringify({ id, sessionId, message }) + '\n');
    respond({});
  }
  if (type === 'get_state') respond({ model: { provider, id: model.join('/'), input: ['text', 'image'] },
    thinkingLevel: wrongLevel || (!author && mode === 'auto-level') ? 'medium' : level,
    thinkingLevels: ['low', 'medium'], sessionId, sessionFile });
  if (type === 'prompt') {
    if (wrongLevel) await writeFile(join(process.env.TMPDIR, 'unexpected-prompt'), id);
    if (author && process.env.TOTOLOOK_REWIND_PROMPTS) {
      await appendFile(process.env.TOTOLOOK_REWIND_PROMPTS, JSON.stringify({ id, sessionId, message }) + '\n');
    }
    if (!author && (mode === 'repair' || mode === 'fail')) {
      await appendFile(join(process.env.TMPDIR, 'research-prompts.jsonl'), JSON.stringify({ sessionId, pid: process.pid, id, message }) + '\n');
    }
    respond({ agentInvoked: true });
    text = JSON.stringify(await (author ? review(id === 'repair-prompt', message) : generate(id === 'repair-prompt', message)));
    if (text) send({ type: 'prompt_result', id, status: 'completed' });
  }
  if (type === 'get_last_assistant_text') respond({ text });
}
