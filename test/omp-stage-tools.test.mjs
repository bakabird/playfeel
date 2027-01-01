import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { createStageTools } from '../scripts/omp-stage-tools.mjs';

const config = {
  id: 'segments', label: '视频分段', durationMs: 190949,
  startedAt: Date.now(), softMs: 1_500_000, hardMs: 2_100_000, idleMs: 600_000,
};
const stage = JSON.stringify(config);

function events(t) {
  const output = [];
  t.mock.method(process.stdout, 'write', line => {
    assert.equal(line.indexOf('\n'), line.length - 1);
    output.push(JSON.parse(line));
    return true;
  });
  return output;
}

test('stage draft saves only validated inputs, preserves observations and paginates the latest draft without splitting Unicode', async t => {
  const output = events(t);
  const { tools: [save, history] } = createStageTools(stage);
  const read = async (view, page) => (await history.execute('id', { view, page })).content;
  assert.match((await read('draft'))[0].text, /尚无草稿/);
  const first = { content: '尚未完成\n第一个分段', observations: '1s 菜单有「开始」按钮。' };
  const second = { content: '稿'.repeat(4999) + '🍮后续文本' };
  const one = await save.execute('id-1', first);
  assert.match(one.content[0].text, /第 1 版草稿。未经校验/);
  assert.match(one.content.at(-1).text, /交稿目标/);
  await save.execute('id-2', second);
  for (const invalid of [{ content: '  ' }, { content: null }, { content: 'x', observations: true },
    { content: 'a'.repeat(262142), observations: '稿' }]) {
    await assert.rejects(save.execute('id-3', invalid), /草稿|笔记/);
  }
  await assert.rejects(save.execute('id-4', second, AbortSignal.abort()), { name: 'AbortError' });
  assert.deepEqual(output, [{ type: 'totolook_stage_draft', ...first }, { type: 'totolook_stage_draft', ...second }]);
  const p1 = await read('draft', 1);
  assert.match(p1[1].text, /"page": 2/);
  assert.ok(p1[0].text.endsWith('🍮'));
  assert.equal(p1[0].text + (await read('draft', 2))[0].text, second.content);
  assert.match((await read('observations'))[0].text, /第 1 版观察：1s 菜单/);
  assert.match((await read())[0].text, /草稿 2 版，观察笔记 1 条/);
  await assert.rejects(read('draft', 3), /页码/);
  await assert.rejects(read('draft', 1.5), /页码/);
  await assert.rejects(read('different-session'), /请选择/);
  const other = createStageTools(stage);
  assert.match((await other.tools[1].execute('id', { view: 'draft' })).content[0].text, /尚无草稿/);
  await save.execute('id-5', { content: 'a'.repeat(262141), observations: '稿' });
  assert.equal(output.length, 3);
});

test('stage tools report milestones and soft and hard time remaining without restricting review', async t => {
  const { tools: [, history] } = createStageTools(stage);
  const now = t.mock.method(Date, 'now');
  for (const [ms, hint] of [
    [1_500_000, /25分0秒，距强制停止 35分0秒/], [600_000, /检查覆盖/], [300_000, /完整草稿/],
    [120_000, /收敛/], [30_000, /停止继续取证/], [-10_000, /已到交稿目标/],
  ]) {
    now.mock.mockImplementation(() => config.startedAt + config.softMs - ms);
    const { content } = await history.execute('id', {});
    assert.match(content.at(-1).text, hint);
  }
});

test('Max keeps the stage tools available without countdowns and requires a complete pair of null deadlines', async () => {
  const limits = { ...config, startedAt: Date.now() - 3_600_000, softMs: null, hardMs: null };
  const { tools: [, history] } = createStageTools(JSON.stringify(limits));
  const { content } = await history.execute('id', {});
  assert.match(content.at(-1).text, /save_draft.*frame_history/);
  assert.doesNotMatch(content.at(-1).text, /交稿目标|强制停止|秒|立即/);
  await assert.rejects(history.execute('id', { view: 'other' }), error => {
    assert.match(error.message, /请选择/);
    assert.doesNotMatch(error.message, /交稿目标|强制停止/);
    return true;
  });
  for (const bad of [{ softMs: 5 }, { hardMs: 8 }, { softMs: undefined }, { idleMs: 0 }, { softMs: 5, hardMs: 4 }]) {
    assert.throws(() => createStageTools(JSON.stringify({ ...limits, ...bad })), /配置无效/);
  }
});

test('research RPC exposes stage tools only when configured, keeps read telemetry and counts successful frames alone', async t => {
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier !== '@oh-my-pi/pi-coding-agent') return next(specifier, context);
      const source = 'export const createReadTool = () => ({execute: () => ({content: [{type:"text", text:"概览"}]})})';
      return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(source) };
    },
  });
  t.after(() => hooks.deregister());
  const { default: extension } = await import('../scripts/omp-experiment-video-read.mjs');
  const { env, argv } = process;
  t.after(() => { process.env = env; process.argv = argv; });
  process.argv = [...argv, 'rpc'];
  process.env = { ...env, TOTOLOOK_OMP_VIDEO: '/tmp/upload.mp4' };
  delete process.env.TOTOLOOK_OMP_MATERIAL_PATHS;
  delete process.env.TOTOLOOK_OMP_STAGE;
  const output = events(t);
  const tools = new Map();
  const listeners = {};
  const omp = {
    registerTool: tool => tools.set(tool.name, tool),
    getAllTools: () => [...tools.values()],
    getActiveTools: () => [...tools.keys()],
    on(name, handler) { listeners[name] = handler; },
  };
  extension(omp);
  assert.deepEqual([...tools.keys()], ['read']);
  assert.equal((await tools.get('read').execute('id', { path: 'upload.mp4' })).content.length, 1);
  process.env.TOTOLOOK_OMP_STAGE = stage;
  extension(omp);
  listeners.session_start();
  const read = tools.get('read');
  assert.deepEqual(tools.get('save_draft').parameters.required, ['content']);
  assert.deepEqual(tools.get('frame_history').parameters.properties.view.enum, ['summary', 'frames', 'draft', 'observations']);
  assert.match((await read.execute('id', { path: 'upload.mp4' })).content.at(-1).text, /距交稿目标/);
  await assert.rejects(read.execute('id', { path: '../other.mp4' }), /距交稿目标/);
  const item = { frame: 60, timeUs: 2_000_000 };
  const other = { frame: 300, timeUs: 10_000_000 };
  const image = { type: 'image' };
  const event = {
    toolName: 'read', content: [image, image, image],
    details: { totolookFrames: { version: 1, frames: [
      { status: 'complete', ...item }, { status: 'failed' }, { status: 'complete', ...other }, { status: 'complete', ...item },
    ] } },
  };
  listeners.tool_result({ toolName: 'read', content: [image] });
  listeners.tool_result({ ...event, isError: true });
  listeners.tool_result({ ...event, content: [image] });
  listeners.tool_result(event);
  assert.deepEqual(output, [
    { type: 'totolook_frame_reader_ready' }, { type: 'totolook_frame_reader_image' },
    { type: 'totolook_frame_positions', frames: [item, other, item] },
  ]);
  const history = async view => (await tools.get('frame_history').execute('id', { view })).content[0].text;
  const summary = await history('summary');
  assert.match(summary, /成功取帧 3 次，2 个不同帧位，重复 1 次/);
  assert.match(summary, /已取样窗口：0–5s、10–15s/);
  assert.match(summary, /未取样窗口：5–10s、15–190.949s/);
  assert.match(summary, /最近重复位置.*#60 @ 2s × 2/);
  assert.equal(await history('frames'), '#60 @ 2s × 2\n#300 @ 10s × 1');
});

test('only quick research stops repeating images after every sample has been returned', async () => {
  for (const quick of [true, false]) {
    const runtime = createStageTools(JSON.stringify({ ...config, quick, sampleFrames: [0, 1] }));
    let calls = 0;
    const reader = runtime.wrap({ name: 'read', execute() {
      calls++;
      return { content: [{ type: 'image' }] };
    } });
    runtime.record([{ frame: 0, timeUs: 0 }, { frame: 0, timeUs: 0 }]);
    assert.equal((await reader.execute('a', {})).content[0].type, 'image');
    runtime.record([{ frame: 1, timeUs: 33000 }]);
    const result = await reader.execute('b', {});
    assert.equal(calls, quick ? 1 : 2);
    if (quick) {
      assert.match(result.content[0].text, /清单.*全部成功返回/);
      assert.equal(result.details, undefined);
      await assert.rejects(reader.execute('c', {}, AbortSignal.abort()), { name: 'AbortError' });
    }
  }
});

test('budgeted quick research can inspect additional frames after the sample list', async t => {
  const runtime = createStageTools(JSON.stringify({ ...config, quick: true, budgeted: true, sampleFrames: [0, 1] }));
  let calls = 0;
  const reader = runtime.wrap({ name: 'read', execute() {
    calls++;
    return { content: [{ type: 'image' }] };
  } });
  runtime.record([{ frame: 0, timeUs: 0 }, { frame: 1, timeUs: 33000 }]);
  const result = await reader.execute('a', {});
  assert.equal(calls, 1);
  assert.equal(result.content[0].type, 'image');
});

test('budgeted quick research keeps the time target in its guidance', async t => {
  const startedAt = Date.now();
  const runtime = createStageTools(JSON.stringify({ ...config, startedAt, quick: true, budgeted: true, sampleFrames: [0, 1] }));
  const now = t.mock.method(Date, 'now');
  const { tools: [, history] } = runtime;
  now.mock.mockImplementation(() => startedAt + 60_000);
  assert.match((await history.execute('id', {})).content.at(-1).text, /距本阶段目标 24分0秒，距强制停止 34分0秒/);
  assert.match((await history.execute('id', {})).content.at(-1).text, /未覆盖窗口、变化段和反例/);
  now.mock.mockImplementation(() => startedAt + config.softMs + 1);
  assert.match((await history.execute('id', {})).content.at(-1).text, /已到本阶段目标/);
});

test('ten-minute research prioritizes the full sample list and requests only targeted follow-up reads', async t => {
  const startedAt = Date.now();
  const runtime = createStageTools(JSON.stringify({
    ...config, startedAt, softMs: 120_000, quick: true, budgeted: true, quickReport: true, sampleFrames: [0, 1],
  }));
  const now = t.mock.method(Date, 'now', () => startedAt);
  const reader = runtime.wrap({ name: 'read', execute: () => ({ content: [{ type: 'image' }] }) });
  const result = await reader.execute('a', {});
  assert.match(result.content.at(-1).text, /2分0秒.*读完清单.*明确疑点.*定向补查一批.*立即提交/);
  assert.doesNotMatch(result.content.at(-1).text, /未覆盖窗口|接近本阶段目标/);
  for (const elapsed of [90_000, 121_000]) {
    now.mock.mockImplementation(() => startedAt + elapsed);
    const late = await reader.execute('b', {});
    assert.equal(late.content[0].type, 'image');
    assert.match(late.content.at(-1).text, /读完清单后立即提交简报/);
  }
});

test('quick research includes earlier observations only for successfully read frames of the current session', async () => {
  const runtime = createStageTools(JSON.stringify({ ...config, quick: true, sampleFrames: [0, 1, 2] }));
  const tool = { name: 'read', execute: () => ({ content: [{ type: 'image' }] }) };
  const read = runtime.wrap(tool);
  const hint = async observation => (await read.execute('read', { observation })).content.at(-1).text;
  assert.doesNotMatch(await hint('画面 #0 未读取'), /未读取/);
  runtime.record([{ frame: 0, timeUs: 0 }]);
  assert.match(await hint('画面 #0 出现小船'), /#0 出现小船/);
  assert.doesNotMatch(await hint('画面 #0 和 #2 发生变化'), /发生变化/);
  assert.doesNotMatch(await hint('画面 #0–2 增加分数'), /增加分数/);
  runtime.record([{ frame: 1, timeUs: 33000 }]);
  assert.match(await hint('画面 #1 出现水花'), /#0 出现小船\n画面 #1 出现水花/);
  assert.match(await hint('画面 #0 至 1 船只移动'), /船只移动/);
  const other = createStageTools(JSON.stringify({ ...config, quick: true, sampleFrames: [0, 1, 2] }));
  assert.doesNotMatch((await other.wrap(tool).execute('read', {})).content.at(-1).text, /小船/);
});

test('long quick research retains observations from more than four batches', async () => {
  const sampleFrames = Array.from({ length: 72 }, (_, i) => i * 3000);
  const runtime = createStageTools(JSON.stringify({ ...config, quick: true, sampleFrames }));
  const read = runtime.wrap({ name: 'read', execute: () => ({ content: [{ type: 'image' }] }) });
  let hint;
  for (let i = 0; i < 11; i++) {
    const frame = sampleFrames[i * 6];
    runtime.record([{ frame, timeUs: frame * 33333 }]);
    hint = (await read.execute('read', { observation: '画面 #' + frame + ' 发生变化' })).content.at(-1).text;
  }
  assert.match(hint, /#0 发生变化/);
  assert.match(hint, /#180000 发生变化/);
  assert.equal(hint.match(/发生变化/g).length, 11);
});
