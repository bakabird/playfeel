import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

async function loadReview(t) {
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier !== '@oh-my-pi/pi-coding-agent') return next(specifier, context);
      return { shortCircuit: true, url: 'data:text/javascript,export const createReadTool = () => ({})' };
    },
  });
  t.after(() => hooks.deregister());
  const { default: extension } = await import('../scripts/omp-commentary-review.mjs');
  return extension;
}

test('problem review dispatches only pending rows and limits the grammar agent to text and yield', async t => {
  const extension = await loadReview(t);
  const directory = mkdtempSync(join(tmpdir(), 'totolook-problem-tools-'));
  const { env, argv } = process;
  t.after(() => { process.env = env; process.argv = argv; rmSync(directory, { recursive: true, force: true }); });
  const video = join(directory, 'upload.mp4');
  process.env = { ...env, TOTOLOOK_REVIEW_SESSION: 'parent', TOTOLOOK_REVIEW_VIDEO: video, TOTOLOOK_OMP_VIDEO: video,
    TOTOLOOK_REVIEW_PROTOCOL: 'problems', TOTOLOOK_REVIEW_GUARD: directory, TOTOLOOK_OMP_MATERIAL_PATHS: '["INDEX.md"]' };
  process.argv = [...argv, 'rpc'];
  const events = [];
  const output = process.stdout.write.bind(process.stdout);
  t.mock.method(process.stdout, 'write', (line, ...args) => {
    if (typeof line !== 'string' || !line.startsWith('{"type":"totolook_review')) return output(line, ...args);
    const { type, event, id } = JSON.parse(line);
    if (type === 'totolook_review_guard') {
      const reply = event.draft ? { dispatch: { problems: event.draft.problems.slice(1) } } : { message: 'done' };
      writeFileSync(join(directory, id), JSON.stringify({ id, reply }));
    }
    events.push(event);
    return true;
  });
  const handlers = {};
  let read, tools;
  extension({
    registerTool(tool) { read = tool; },
    on(key, handler) { handlers[key] = handler; },
    setActiveTools(names) { tools = names; },
  });
  const fields = { title: '难辨的数字', type: '信息辨识', description: '**对比很弱。**\n\n- 数字接近场景颜色。' };
  const rows = [{ id: 'p1', ...fields }, { id: 'p2', ...fields, evidenceKind: 'visual', videoFrames: [2],
    citations: [{ quote: 'private' }], evidenceIds: [] }];
  const task = JSON.stringify({ problems: rows });
  const context = (id, agent) => ({ sessionManager: {
    getSessionId: () => id, getSessionFile: () => join(directory, id + '.jsonl'),
    getEntries: () => [{ type: 'session_init', agent, parentToolCallId: 'call-' + id }],
  } });
  const parent = context('parent');
  const invoke = (role, agent) => handlers.tool_call({ toolName: 'task', toolCallId: 'call-' + role, input: { agent, task } }, parent);
  assert.ok(invoke('unknown', 'totolook-video-review').block);
  for (const role of ['fact', 'grammar']) {
    const agent = 'totolook-' + role + '-review';
    const child = context(role, agent);
    const decision = await invoke(role, agent);
    assert.equal(decision.input.agent, agent);
    const expected = { problems: [role === 'fact' ? rows[1] : { id: 'p2', ...fields }] };
    assert.deepEqual(JSON.parse(decision.input.task), expected);
    assert.ok(invoke(role, agent).block);
    await handlers.session_start({}, child);
    assert.deepEqual(tools, role === 'fact' ? ['read', 'yield'] : ['yield']);
    assert.ok(handlers.tool_call({ toolName: 'task' }, child).block);
    assert.ok(handlers.tool_call({ toolName: 'read', input: { path: 'INDEX.md' } }, child).block);
    const input = { path: 'upload.mp4:2' };
    const check = handlers.tool_call({ toolName: 'read', input }, child);
    if (role === 'grammar') {
      assert.ok(check.block);
      await assert.rejects(read.execute('call', input, undefined, undefined, child), /无权/);
    } else assert.equal(check, undefined);
    await handlers.tool_result({ toolName: 'task', toolCallId: 'call-' + role, details: { results: [{
      id: role, agent, agentSource: 'project', exitCode: 0, resolvedModelIdentity: 'mock/same', resolvedThinkingLevel: 'off',
      structuredOutput: { status: 'valid', data: { findings: [], corrections: [] } },
    }] } }, parent);
    const sequence = events.filter(row => row.role === role);
    assert.deepEqual(sequence.map(row => row.kind), ['preflight', 'draft', 'child', 'verdict', 'decision']);
    assert.ok(sequence.every(row => row.call === 'call-' + role));
    assert.deepEqual(sequence[1].dispatch, expected);
    assert.equal(sequence[2].child, role);
    assert.equal(sequence[3].child, role);
    assert.deepEqual(sequence[3].findings, []);
  }
  const legacy = { problems: [{ id: 'p1' }, { id: 'p2', description: 'changed', importance: 'major', videoFrames: [2] }] };
  const old = await handlers.tool_call({ toolName: 'task', toolCallId: 'legacy',
    input: { agent: 'totolook-grammar-review', task: JSON.stringify(legacy) } }, parent);
  assert.deepEqual(JSON.parse(old.input.task), { problems: [{ id: 'p2', description: 'changed' }] });
});

test('explicit reviewer effort is independent of the author only while a matching task is running', async t => {
  const extension = await loadReview(t);
  const { env, argv } = process;
  t.after(() => { process.env = env; process.argv = argv; });
  process.env = { ...env, TOTOLOOK_REVIEW_SESSION: 'author', TOTOLOOK_REVIEW_PROTOCOL: 'problems',
    TOTOLOOK_REVIEW_VIDEO: join(tmpdir(), 'upload.mp4') };
  delete process.env.TOTOLOOK_REVIEW_GUARD;
  const author = { sessionManager: { getSessionId: () => 'author' } };
  const child = { sessionManager: { getSessionId: () => 'reviewer' } };
  for (const [configured, effective, requested, role, cancelled] of [
    ['medium', 'medium', 'max', 'fact'],
    ['auto', 'high', 'max', 'fact'],
    ['auto', 'low', 'max', 'fact', true],
    ['low', 'low', 'high', 'grammar'],
    ['high', 'high', 'medium', 'fact'],
    ['medium', 'medium', 'medium', 'fact'],
    ['auto', 'high', 'auto', 'grammar'],
    ['off', 'off', 'max', 'fact'],
  ]) {
    process.argv = [...argv, '--thinking', configured];
    const handlers = {};
    const changes = [];
    extension({
      registerTool() {},
      on(key, handler) { handlers[key] = handler; },
      getThinkingLevel: () => changes.at(-1) ?? effective,
      setThinkingLevel(level) { changes.push(level); },
    });
    const agent = 'totolook-' + role + '-review';
    const task = JSON.stringify({ problems: [{ id: 'p1' }] });
    const event = { toolName: 'task', toolCallId: 'one', input: { agent, task } };
    const spawn = { agent, patterns: ['test/review:' + requested], parentToolCallId: 'one' };
    handlers.before_subagent_spawn(spawn, author);
    assert.equal(handlers.tool_call(event, author).input.agent, agent);
    handlers.before_subagent_spawn({ ...spawn, parentToolCallId: 'two' }, author);
    handlers.before_subagent_spawn({ ...spawn, agent: 'other' }, author);
    handlers.before_subagent_spawn(spawn, child);
    assert.deepEqual(changes, []);
    handlers.before_subagent_spawn(spawn, author);
    const raised = effective !== 'off' && (requested === 'max' || requested === 'high');
    assert.deepEqual(changes, raised ? [requested] : []);
    handlers.turn_end({}, child);
    handlers.agent_end({}, child);
    handlers.tool_result({ ...event, toolCallId: 'two' }, author);
    assert.deepEqual(changes, raised ? [requested] : []);
    if (!cancelled) handlers.tool_result({ ...event, isError: true }, author);
    else handlers.turn_end({}, author);
    assert.deepEqual(changes, raised ? [requested, effective] : []);
    handlers.turn_end({}, author);
    handlers.agent_end({}, author);
    assert.deepEqual(changes, raised ? [requested, effective, ...(configured === 'auto' ? ['auto'] : [])] : []);
  }
});

async function authorSession(t, quick, wholeGame = false) {
  const extension = await loadReview(t);
  const { env } = process;
  const directory = mkdtempSync(join(tmpdir(), 'playfeel-author-'));
  t.after(() => { process.env = env; rmSync(directory, { recursive: true, force: true }); });
  const video = join(directory, 'upload.mp4');
  process.env = { ...env, TOTOLOOK_REVIEW_SESSION: 'author', TOTOLOOK_REVIEW_PROTOCOL: 'problems',
    TOTOLOOK_REVIEW_VIDEO: video, TOTOLOOK_OMP_VIDEO: video };
  delete process.env.TOTOLOOK_REVIEW_GUARD;
  if (wholeGame) process.env.TOTOLOOK_WHOLE_GAME = '1';
  else delete process.env.TOTOLOOK_WHOLE_GAME;
  if (quick) process.env.TOTOLOOK_QUICK_REVIEW_TARGET = String(Date.now() + 400_000);
  else delete process.env.TOTOLOOK_QUICK_REVIEW_TARGET;
  const author = { sessionManager: { getSessionId: () => 'author' } };
  const handlers = {};
  let reader;
  extension({ registerTool(tool) { reader = tool; }, on(key, handler) { handlers[key] = handler; } });
  const read = (...frames) => ({
    toolName: 'read', content: frames.map(() => ({ type: 'image' })),
    details: { totolookFrames: { frames: frames.map(frame => ({ frame, timeUs: frame * 10, status: 'complete' })) } },
  });
  return { author, handlers, read, reader, video };
}

test('whole-game authors see a soft comparison reminder without losing images or later IDs', async t => {
  const { author, handlers, read } = await authorSession(t, false, true);
  const result = (...frames) => handlers.tool_result(read(...frames), author);
  for (let i = 0; i < 4; i++) assert.equal(result(i), undefined);
  const reminder = result(1, 5);
  assert.equal(reminder.content.filter(part => part.type === 'image').length, 2);
  assert.match(reminder.content.at(-1).text, /5 个不同帧位，复看 1 张.*同一批对照/);
  assert.equal(result(6), undefined);
  const draft = { problems: Array.from({ length: 12 }, (_, i) => ({ id: 'p' + (i + 1) })) };
  const submit = problems => handlers.tool_call({ toolName: 'task', toolCallId: 'check',
    input: { agent: 'totolook-fact-review', task: JSON.stringify({ problems }) } }, author);
  assert.equal(submit([{ id: 'p01' }]).block, true);
  assert.deepEqual(JSON.parse(submit(draft.problems).input.task), draft);
  assert.equal(result(1), undefined);
  assert.equal(result(1), undefined);
  assert.match(result(1).content.at(-1).text, /修订有争议的条目/);
});

test('whole-game authors keep exploring new scenes and reset the repeated scan counter on each review', async t => {
  const { author, handlers, read, reader, video } = await authorSession(t, false, true);
  execFileSync(process.env.TOTOLOOK_FFMPEG || 'ffmpeg', [
    '-v', 'error', '-f', 'lavfi', '-i', 'color=s=64x64:r=4:d=2', '-c:v', 'mpeg4', video,
  ]);
  const record = i => handlers.tool_result(read(...Array.from({ length: 12 }, (_, n) => i * 12 + n)), author);
  const execute = frames => reader.execute('batch', { path: 'upload.mp4', frames }, undefined, undefined, author);
  for (let i = 0; i < 9; i++) assert.doesNotMatch(record(i % 5)?.content.at(-1).text ?? '', /补查 2 批/);
  assert.match(record(4).content.at(-1).text, /之后仍可新增问题.*补查 2 批/);
  await assert.rejects(execute([0, 1, 2, 3, 4, 5]), /每批最多 5 帧/);
  assert.match(handlers.tool_result(read(61), author).content.at(-1).text, /补查 1 批/);
  assert.match(handlers.tool_result(read(62), author).content.at(-1).text, /取帧结束/);
  await assert.rejects(execute([1]), /请立即调用 totolook-fact-review.*已读帧号.*61、62/);
  const task = { toolName: 'task', toolCallId: 'check',
    input: { agent: 'totolook-fact-review', task: '{"problems":[{"id":"p11"}]}' } };
  assert.equal(handlers.tool_call(task, author).input.agent, task.input.agent);
  handlers.tool_result({ ...task, isError: true }, author);
  assert.equal((await execute([0, 1, 2, 3, 4, 5])).details.totolookFrames.frames.length, 6);
  for (let i = 0; i < 3; i++) assert.doesNotMatch(record(0)?.content.at(-1).text ?? '', /补查 2 批/);
  assert.match(record(0).content.at(-1).text, /本轮修订还可针对具体疑点补查 2 批/);
  assert.match(handlers.tool_result(read(1), author).content.at(-1).text, /补查 1 批/);
  assert.match(handlers.tool_result(read(2), author).content.at(-1).text, /本轮修订取帧结束.*完整草稿/);
  await assert.rejects(execute([1]), /本轮修订取帧结束/);
  assert.equal(handlers.tool_call({ ...task, toolCallId: 'revision' }, author).input.agent, task.input.agent);
  assert.equal((await execute([1])).details.totolookFrames.frames.length, 1);
});

test('only repeated author batches before the first review receive a reminder and keep their evidence', async t => {
  const { author, handlers, read } = await authorSession(t, false);
  const batch = read(1, 2);
  assert.equal(handlers.tool_result(batch, author), undefined);
  for (let i = 0; i < 4; i++) assert.equal(handlers.tool_result(read(2), author), undefined);
  const reminder = handlers.tool_result(batch, author);
  assert.deepEqual(reminder.content.slice(0, -1), batch.content);
  assert.equal(reminder.details, batch.details);
  assert.match(reminder.content.at(-1).text, /连续 5 批.*2 个帧位.*totolook-fact-review/);
  assert.equal(handlers.tool_result(read(2, 3), author), undefined);
  assert.equal(handlers.tool_result(batch, author), undefined);
  handlers.tool_call({ toolName: 'task', toolCallId: 'check',
    input: { agent: 'totolook-fact-review', task: '{"problems":[]}' } }, author);
  for (let i = 0; i < 6; i++) assert.equal(handlers.tool_result(batch, author), undefined);
});

test('the fourth successful quick author batch prompts a fact review without replacing evidence', async t => {
  const { author, handlers, read } = await authorSession(t, true);
  const result = event => handlers.tool_result(event, author);
  assert.equal(result({ ...read(0), isError: true }), undefined);
  assert.equal(result(read()), undefined);
  for (let i = 1; i <= 3; i++) assert.equal(result(read(i)), undefined);
  const fourth = read(4, 5);
  const reminder = result(fourth);
  assert.deepEqual(reminder.content.slice(0, -1), fourth.content);
  assert.equal(reminder.details, fourth.details);
  assert.match(reminder.content.at(-1).text, /totolook-fact-review/);
});

for (const quick of [false, true]) {
  const name = quick ? 'quick authors can repeat entire batches again after submitting a draft'
    : 'standard authors can repeat entire batches before and after submitting a draft';
  test(name, async t => {
    const { author, handlers, read, reader, video } = await authorSession(t, quick);
    execFileSync(process.env.TOTOLOOK_FFMPEG || 'ffmpeg', [
      '-v', 'error', '-f', 'lavfi', '-i', 'color=s=64x64:r=2:d=2', '-c:v', 'mpeg4', video,
    ]);
    const execute = (...frames) => reader.execute('batch', { path: 'upload.mp4', frames }, undefined, undefined, author);
    const check = async (...frames) => {
      const result = await execute(...frames);
      assert.deepEqual(result.details.totolookFrames.frames.map(item => item.frame), frames);
    };
    const batch = read(1, 2);
    const record = () => handlers.tool_result(batch, author);
    assert.equal(record(), undefined);
    assert.equal(record(), undefined);
    await check(2, 1);
    const repeated = record();
    if (quick) {
      assert.match(repeated.content.at(-1).text, /totolook-fact-review/);
      await assert.rejects(execute(2, 1), /重复/);
      await check(1);
      await check(1, 3);
    } else {
      assert.equal(repeated, undefined);
      await check(2, 1);
    }
    const task = { toolName: 'task', toolCallId: 'check',
      input: { agent: 'totolook-fact-review', task: '{"problems":[]}' } };
    assert.equal(handlers.tool_call(task, author).input.agent, task.input.agent);
    handlers.tool_result({ ...task, isError: true }, author);
    assert.equal(record(), undefined);
    await check(2, 1);
  });
}

for (const [batches, size] of [[8, 3], [4, 12]]) {
  test('quick authors switch from scanning to two focused checks before dispatch after ' + batches + ' batches of ' + size, async t => {
    const { author, handlers, read, reader, video } = await authorSession(t, true);
    execFileSync(process.env.TOTOLOOK_FFMPEG || 'ffmpeg', [
      '-v', 'error', '-f', 'lavfi', '-i', 'color=s=64x64:r=4:d=2', '-c:v', 'mpeg4', video,
    ]);
    const record = frames => handlers.tool_result(read(...frames), author);
    const execute = input => reader.execute('batch', { path: 'upload.mp4', ...input }, undefined, undefined, author);
    for (let i = 0; i < batches; i++) {
      const result = record(Array.from({ length: size }, (_, n) => i * size + n));
      if (i === batches - 1) assert.match(result.content.at(-1).text, /补查 2 批/);
      else assert.doesNotMatch(result?.content.at(-1).text ?? '', /补查 2 批/);
    }
    await assert.rejects(execute({ times: ['0s', '0.1s', '0.2s', '0.3s', '0.4s', '0.5s'] }), /每批最多 5 帧/);
    assert.equal((await execute({ frames: [1, 2] })).details.totolookFrames.frames.length, 2);
    assert.match(record([1, 2]).content.at(-1).text, /补查 1 批/);
    assert.match(record([51, 52]).content.at(-1).text, /取帧结束.*totolook-fact-review/);
    await assert.rejects(execute({ frames: [2] }), /取帧结束/);
    await assert.rejects(execute({ times: ['1s'] }), /取帧结束/);
    const task = { toolName: 'task', toolCallId: 'check',
      input: { agent: 'totolook-fact-review', task: '{"problems":[]}' } };
    assert.equal(handlers.tool_call(task, author).input.agent, task.input.agent);
    handlers.tool_result({ ...task, isError: true }, author);
    assert.equal((await execute({ frames: [1, 2, 3, 4, 5, 6] })).details.totolookFrames.frames.length, 6);
  });
}
