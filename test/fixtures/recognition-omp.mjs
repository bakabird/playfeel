#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { registerHooks } from 'node:module';
import { createInterface } from 'node:readline';

const arg = key => process.argv[process.argv.indexOf(key) + 1];
const [provider, ...model] = arg('--model').split('/');
const video = process.env.TOTOLOOK_OMP_VIDEO;
const send = event => process.stdout.write(JSON.stringify(event) + '\n');
const handlers = {};
let tool;
if (video) {
  registerHooks({
    resolve(specifier, context, next) {
      if (specifier !== '@oh-my-pi/pi-coding-agent') return next(specifier, context);
      return { shortCircuit: true, url: 'data:text/javascript,export const createReadTool = () => ({})' };
    },
  });
  const { default: extension } = await import('../../scripts/omp-experiment-video-read.mjs');
  extension({
    registerTool(value) { tool = value; },
    getAllTools: () => [tool],
    on(name, handler) { handlers[name] = handler; },
  });
  handlers.session_start();
}

async function read(input) {
  const toolCallId = crypto.randomUUID();
  const result = await tool.execute(toolCallId, input);
  if (process.env.TOTOLOOK_TEST_BAD_TIME && result.details.totolookFrames) result.details.totolookFrames.frames[0].timeUs++;
  handlers.tool_result({ toolName: 'read', toolCallId, input, ...result });
}

let text;
let stage;
for await (const line of createInterface({ input: process.stdin })) {
  const { id, type, message } = JSON.parse(line);
  const respond = data => send({ type: 'response', id, success: true, data });
  if (type === 'get_state') respond({
    model: { id: model.join('/'), provider, input: ['text', 'image'] },
    thinkingLevel: video && process.env.TOTOLOOK_PLAN_REPLIES ? arg('--thinking') : 'medium', thinkingLevels: ['auto', 'medium'],
  });
  if (type === 'prompt') {
    respond({ agentInvoked: true });
    if (video) {
      const replies = process.env.TOTOLOOK_PLAN_REPLIES;
      stage ??= message.split('\n')[0];
      const log = event => {
        if (process.env.TOTOLOOK_PLAN_TRACE) appendFileSync(process.env.TOTOLOOK_PLAN_TRACE,
          JSON.stringify({ event, stage, at: Date.now(), pid: process.pid }) + '\n');
      };
      if (replies) {
        log('start');
        await delay(Number(process.env.TOTOLOOK_PLAN_DELAY ?? 100));
      }
      if (id !== 'repair-prompt') {
        for (const path of JSON.parse(process.env.TOTOLOOK_OMP_MATERIAL_PATHS ?? '[]')) await read({ path });
      }
      await read({ path: 'upload.mp4', times: JSON.parse(process.env.TOTOLOOK_TEST_TIMES ?? '["0s","0.51s"]') });
      text = replies ? JSON.parse(replies)[stage] : process.env.TOTOLOOK_TEST_OBSERVATION;
      if (replies) log('end');
    } else {
      const { output, questions } = JSON.parse(message);
      const { entries } = JSON.parse(output);
      text = JSON.stringify({ score: 84, reason: entries[0].id, questions: questions.map(({ id, required }) => ({
        id, criteria: required.map(item => ({ id: item.id, met: true, reason: '有编号' })),
      })) });
    }
    send({ type: 'prompt_result', id, status: 'completed' });
  }
  if (type === 'get_last_assistant_text') respond({ text });
}
