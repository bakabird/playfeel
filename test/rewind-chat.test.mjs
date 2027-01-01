import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { config } from '../dist/server/config.js';
import { runRewindChat } from '../dist/server/rewind-chat.js';

function makeChat(t) {
  const directory = mkdtempSync(join(tmpdir(), "游感 ' rewind "));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const workspace = join(directory, 'workspace');
  mkdirSync(join(workspace, 'materials'), { recursive: true });
  writeFileSync(join(workspace, 'INDEX.md'), 'materials/run.json');
  writeFileSync(join(workspace, 'materials/run.json'), '["已核对"]');
  writeFileSync(join(directory, 'system-prompt.txt'), '不能自动发送原评价');
  return {
    directory, workspace, video: join(directory, 'upload.mp4'), sessionId: randomUUID(),
    paths: ['INDEX.md', 'materials/run.json'], model: { modelId: 'local/author', thinkingLevel: 'max' },
    evidence: [{ kind: 'sound', startMs: 1000, observation: '提示音' }], summary: '回到评价开始前',
  };
}

test('rewind TUI opens without a message, isolates input history and never loads the archived prompt', async t => {
  const chat = makeChat(t);
  const old = config.omp;
  const env = process.env;
  t.after(() => { config.omp = old; process.env = env; });
  process.env = { ...env, TOTOLOOK_OMP_STAGE: 'old', TOTOLOOK_REVIEW_SESSION: 'old', PI_CODING_AGENT_DIR: 'old' };
  for (const stream of [process.stdin, process.stdout]) {
    const previous = Object.getOwnPropertyDescriptor(stream, 'isTTY');
    t.after(() => previous ? Object.defineProperty(stream, 'isTTY', previous) : delete stream.isTTY);
    Object.defineProperty(stream, 'isTTY', { configurable: true, value: true });
  }
  config.omp = join(chat.directory, 'simulated omp');
  writeFileSync(config.omp, `#!/usr/bin/env node
const fs = require('node:fs');
const keys = ['TOTOLOOK_REVIEW_SESSION','TOTOLOOK_OMP_STAGE','PI_CODING_AGENT_DIR','XDG_DATA_HOME','XDG_CACHE_HOME',
 'XDG_STATE_HOME','TOTOLOOK_OMP_VIDEO','TOTOLOOK_OMP_MATERIAL_PATHS','TOTOLOOK_REWIND_SUMMARY'];
fs.writeFileSync('record.json', JSON.stringify({args:process.argv.slice(2),
 env:Object.fromEntries(keys.map(key=>[key,process.env[key]]))}));
`, { mode: 0o700 });
  await runRewindChat(chat, new AbortController().signal);
  const { args, env: child } = JSON.parse(readFileSync(join(chat.workspace, 'record.json')));
  const value = key => args[args.indexOf(key) + 1];
  assert.deepEqual(child, {
    XDG_DATA_HOME: join(chat.directory, 'omp-home'), XDG_CACHE_HOME: join(chat.directory, 'omp-home'),
    XDG_STATE_HOME: join(chat.directory, 'omp-home'), TOTOLOOK_OMP_VIDEO: chat.video,
    TOTOLOOK_OMP_MATERIAL_PATHS: JSON.stringify(chat.paths), TOTOLOOK_REWIND_SUMMARY: chat.summary,
  });
  assert.equal(value('--session-id'), chat.sessionId);
  assert.equal(value('--session-dir'), join(chat.directory, 'sessions'));
  assert.equal(value('--model'), chat.model.modelId);
  assert.equal(value('--thinking'), chat.model.thinkingLevel);
  assert.equal(value('--tools'), 'totolook_rewind_guard');
  for (const name of ['--no-session', '--no-title', '--no-context-files', '--no-extensions', '--no-skills']) assert.ok(args.includes(name));
  assert.ok(!args.includes('--resume') && !args.includes('--continue') && !args.includes('--mode'));
  const settings = JSON.parse(readFileSync(value('--config')));
  assert.equal(settings.autoResume, false);
  assert.equal(settings.memories.enabled, false);
  assert.equal(settings.composer.predictions, false);
  assert.equal(args.at(-1), value('--system-prompt'));
  const prompt = readFileSync(args.at(-1), 'utf8');
  assert.match(prompt, /INDEX.md/);
  assert.match(prompt, /提示音/);
  assert.doesNotMatch(prompt, /不能自动发送原评价/);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(runRewindChat(chat, controller.signal), { name: 'AbortError' });
});

test('rewind read is the only active tool, restricts materials and supports overview, frame, time and batch selectors', async t => {
  const chat = makeChat(t);
  const hooks = registerHooks({
    resolve(name, context, next) {
      if (name !== '@oh-my-pi/pi-coding-agent') return next(name, context);
      return { shortCircuit: true, url: 'data:text/javascript,export const createReadTool=()=>({execute:(_,input)=>input.path})' };
    },
  });
  const cwd = process.cwd();
  const env = process.env;
  const tools = new Map(), events = new Map(), active = new Set();
  try {
    process.chdir(chat.workspace);
    process.env = { ...env, TOTOLOOK_OMP_VIDEO: chat.video, TOTOLOOK_OMP_MATERIAL_PATHS: JSON.stringify(chat.paths),
      TOTOLOOK_REWIND_SESSION: chat.sessionId, TOTOLOOK_REWIND_MODEL: JSON.stringify(chat.model) };
    const { default: init } = await import('../scripts/omp-rewind-read.mjs');
    init({
      registerTool: tool => tools.set(tool.name, tool), on: (event, fn) => events.set(event, fn),
      setActiveTools: names => names.forEach(name => active.add(name)), getActiveTools: () => [...active],
      getAllTools: () => [...tools.values()], getThinkingLevel: () => 'max',
    });
  } finally {
    hooks.deregister();
    process.env = env;
    process.chdir(cwd);
  }
  await events.get('session_start')({}, {
    sessionManager: { getSessionId: () => chat.sessionId }, model: { provider: 'local', id: 'author' },
  });
  assert.deepEqual([...active], ['read']);
  const tool = tools.get('read');
  assert.deepEqual(Object.keys(tool.parameters.properties).sort(), ['frames', 'page', 'path', 'range', 'times']);
  const read = (path, params) => tool.execute('test', { path, ...params });
  const check = (toolName, path) => events.get('tool_call')({ toolName, input: { path } });
  for (const name of ['bash', 'write', 'edit', 'task', 'totolook_rewind_guard']) assert.equal(check(name, 'INDEX.md').block, true);
  for (const path of ['../system-prompt.txt', 'materials/other.json', chat.video, 'a/upload.mp4', '.omp/agents/fact.md']) {
    assert.equal(check('read', path).block, true);
    await assert.rejects(read(path));
  }
  assert.equal((await read('INDEX.md')).content[0].text, 'materials/run.json');
  assert.equal((await read('materials/run.json')).content[0].text, '["已核对"]');
  rmSync(join(chat.workspace, 'materials/run.json'));
  symlinkSync(join(chat.directory, 'system-prompt.txt'), join(chat.workspace, 'materials/run.json'));
  await assert.rejects(read('materials/run.json'));
  execFileSync(process.env.TOTOLOOK_FFMPEG || 'ffmpeg', [
    '-v', 'error', '-f', 'lavfi', '-i', 'color=s=64x64:r=2:d=2', '-c:v', 'mpeg4', chat.video,
  ]);
  assert.equal(await read('upload.mp4'), chat.video);
  const positions = async (path, params) => (await read(path, params)).details.totolookFrames.frames.map(f => f.frame);
  assert.deepEqual(await positions('upload.mp4:1'), [1]);
  assert.deepEqual(await positions('upload.mp4:0.5s'), [1]);
  assert.deepEqual(await positions('upload.mp4', { frames: [3, 1] }), [3, 1]);
  assert.deepEqual(await positions('upload.mp4', { times: ['0s', '1s'] }), [0, 2]);
  assert.deepEqual(await positions('upload.mp4', { range: { start: '0s', end: '1s', step: '0.5s' } }), [0, 1, 2]);
});
