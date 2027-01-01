#!/usr/bin/env node
import { appendFile, readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
const argument = name => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
if (args[0] === '--export') {
  const contents = await readFile(args[1], 'utf8');
  if (!contents.includes('"type":"session"')) throw new Error('OMP export input is invalid.');
  await writeFile(args[2], '<!doctype html><title>OMP native export</title><p>Exported by the OMP fixture</p>');
  process.exit(0);
}
const mode = process.env.TOTOLOOK_TEST_OMP;
const sessionId = argument('--session-id');
const directory = argument('--session-dir');
const sessionFile = sessionId && directory ? join(directory, 'native_' + sessionId + '.jsonl') : undefined;
const sourcePrompt = argument('--system-prompt');
const systemPrompt = sourcePrompt && args.includes('--session-id') ? await readFile(sourcePrompt, 'utf8') : sourcePrompt;
const modelId = argument('--model');
const thinkingLevel = argument('--thinking');
const video = process.env.TOTOLOOK_OMP_VIDEO;
const separator = modelId.indexOf('/');
const provider = modelId.slice(0, separator);
const model = { provider, id: modelId.slice(separator + 1), input: provider === 'test-provider' ? ['text'] : ['image', 'text'] };
const output = value => process.stdout.write(JSON.stringify(value) + '\n');
const generationErrors = JSON.parse(process.env.TOTOLOOK_TEST_GENERATION_ERRORS ?? '{}');
const scoreOverrides = JSON.parse(process.env.TOTOLOOK_TEST_SCORE_OVERRIDES ?? '{}');
if (basename(argument('--extension') ?? '') === 'omp-experiment-video-read.mjs') {
  output({ type: 'totolook_frame_reader_ready' });
}
let answer = '';

async function save(value) {
  if (sessionFile) await appendFile(sessionFile, JSON.stringify(value) + '\n');
}

for await (const line of createInterface({ input: process.stdin })) {
  const { id, type, message } = JSON.parse(line);
  const respond = data => output({ type: 'response', id, command: type, success: true, data });
  if (type === 'get_state') {
    respond({ model, thinkingLevels: ['off', 'low', 'high'], thinkingLevel, sessionId, sessionFile });
  }
  if (type === 'prompt') {
    await save({ type: 'session', id: sessionId, version: 3, cwd: argument('--cwd') });
    await save({ type: 'message', message: { role: 'user', content: [{ type: 'text', text: message }] } });
    respond({ agentInvoked: true });
    if (process.env.TOTOLOOK_TEST_OMP_TRACE) await appendFile(process.env.TOTOLOOK_TEST_OMP_TRACE,
      JSON.stringify({ modelId, thinkingLevel, sessionId, video, systemPrompt, message }) + '\n');
    if (systemPrompt?.startsWith('你是测试台的提示词打分器。')) {
      if (!args.includes('--no-tools')) throw new Error('Prompt scorer session unexpectedly received tools.');
      if (mode === 'score-wait') continue;
      const { prompt, questions } = JSON.parse(message);
      answer = JSON.stringify({
        score: modelId.endsWith('/bad-score') ? 101 : prompt.includes('增强复核') ? 90 : 88,
        reason: '起始提示词 ' + [...prompt].filter(char => !/\s/u.test(char)).length + ' 字，结构与任务基本清晰。',
        questions: questions.map(question => ({
          id: question.id,
          criteria: [...question.required, ...question.optional].map(({ id }) => ({
            id, met: id.startsWith('m'), reason: id.startsWith('m') ? '提示词明确覆盖该项。' : '提示词部分覆盖该项。',
          })),
        })),
      });
    } else if (systemPrompt?.startsWith('你是测试台的打分器。')) {
      if (!args.includes('--no-tools')) throw new Error('Output scorer session unexpectedly received tools.');
      const { questions } = JSON.parse(message);
      answer = JSON.stringify({
        score: scoreOverrides[modelId] ?? 90,
        reason: '输出覆盖了测试标准。',
        questions: questions.map(question => ({
          id: question.id,
          criteria: [...question.required, ...question.optional].map(({ id }) => ({
            id, met: id.startsWith('m'), reason: id.startsWith('m') ? '输出满足该项。' : '输出部分覆盖该项。',
          })),
        })),
      });
    } else {
      if (!video) throw new Error('Video generation session did not receive a video.');
      if (argument('--tools') !== 'read' || argument('--only-mcp') !== '<none>') throw new Error('Video generation tools are invalid.');
      if ((await readFile(video)).subarray(4, 8).toString() !== 'ftyp') throw new Error('Video generation input is not an MP4.');
      if (modelId === process.env.TOTOLOOK_TEST_OMP_GATED_MODEL) {
        const gate = process.env.TOTOLOOK_TEST_OMP_GATE;
        while (await readFile(gate, 'utf8').catch(error => {
          if (error.code !== 'ENOENT') throw error;
        }) !== 'continue') await new Promise(resolve => setTimeout(resolve, 25));
      }
      if (generationErrors[modelId]) {
        const error = generationErrors[modelId];
        await save({ type: 'message', message: { role: 'assistant', content: [], stopReason: 'error', error } });
        output({ type: 'prompt_result', id, status: 'error', error });
        continue;
      }
      output({ type: 'tool_execution_end', toolName: 'read', isError: false, result: {
        content: [{ type: 'text', text: 'Video preview grid: upload.mp4' }, { type: 'image', data: 'eA==' }],
      } });
      answer = '画面正中是一块测试色板。';
    }
    output({ type: 'prompt_result', id, status: 'completed' });
  }
  if (type === 'get_last_assistant_text') {
    respond({ text: answer });
    await save({ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: answer }] } });
  }
  if (type === 'abort') respond({});
}
