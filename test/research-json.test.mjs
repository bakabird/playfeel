import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseResearchAnswer } from '../dist/server/research-json.js';
import { videoSegments } from '../dist/server/testbench-flows.js';
import { parseAnswer } from '../dist/tuning/omp.js';

const data = { entries: [{ text: '引号 "、反斜杠 \\、花括号 } {、换行\n和 ```json' }] };
const json = JSON.stringify(data);
const fenced = '```json\n' + json + '\n```';

test('research extracts one intact object without rewriting strings or relaxing the shared parser', () => {
  for (const reply of [json, fenced, '已读完录像。\n' + fenced + '\n保留疑点。', '结果如下\n' + json + '\n已核验。',
    '结果\n```JSON\r\n' + json + '\r\n```', '```\n' + json + '\n```']) {
    assert.deepEqual(parseResearchAnswer(reply), data);
  }
  assert.throws(() => parseAnswer('已读完录像。\n' + fenced));
});

test('research rejects multiple candidates, broken wrappers and inner objects in invalid containers', () => {
  for (const reply of ['', 'null', '[]', '"{}"', json + '\n' + json, fenced + fenced, '示例 {}\n' + fenced,
    '```json\n' + json, json + '\n```', '```text\n' + json + '\n```', fenced + '\n```json\n[]\n```',
    '[' + json + ']', '[' + json, json + ']', '{ "data": ' + json, '{ bad: ' + json + ' }',
    json + '\n{', '}' + json, '结果 {"entries":[1,]}', '结果 {"entries":[{"text":"未结束"}']) {
    assert.throws(() => parseResearchAnswer(reply), SyntaxError, reply);
  }
});

test('only new segment replies allow explanations and still require valid segment boundaries', () => {
  const reply = startMs => '以下是分段\n' + JSON.stringify({ segments: [{ startMs, title: '标题', summary: '画面' }] });
  assert.equal(videoSegments(reply(0), 1500, parseResearchAnswer)[0].endMs, 1500);
  assert.throws(() => videoSegments(reply(1), 1500, parseResearchAnswer), /startMs/);
  assert.throws(() => videoSegments(reply(0), 1500), /JSON/);
});
