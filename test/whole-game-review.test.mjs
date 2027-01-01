import assert from 'node:assert/strict';
import test from 'node:test';
import { combineReviews, overallMessage } from '../dist/server/whole-game-review.js';

const scene = {
  id: 'p4', title: '跳台的起跳标记和地板同色', type: '操作引导', description: '- 起跳标记与地板颜色接近。\n- 玩家难以判断起跳位置。',
  videoFrames: [42], citations: [], evidenceIds: [], evidenceKind: 'visual',
};
const sequence = {
  ...scene, title: '每次练习前都要跑完走廊', type: '重试节奏',
  description: '- 两次失足后都要从走廊起点重来。\n- 建议把练习入口放在跳台旁。',
  videoFrames: [20, 42, 78, 90], evidenceKind: 'pattern',
};
const success = { status: 'complete', version: 3, modelId: 'example/author' };
const failed = { status: 'failed', version: 3 };
const local = { ...success, overview: '- 标记很淡。', problems: [scene], omitted: [{ id: 'p1', reason: '已删除的草稿' }] };
const overall = { ...success, overview: '- 看清起跳点需要多次尝试。', problems: [sequence], omitted: [{ id: 'p1', reason: '反例' }] };

test('the overall author receives verified local leads without a draft, verdicts or reused identifiers', () => {
  const message = overallMessage('原始请求', local);
  assert.ok(message.startsWith('原始请求\n'));
  assert.ok(message.includes(scene.title));
  assert.ok(message.includes('"videoFrames":[42]'));
  assert.doesNotMatch(message, /p4|p1|已删除的草稿|标记很淡|example\/author/);
  assert.equal(overallMessage('原始请求', failed), overallMessage('原始请求', undefined));
  assert.equal(overallMessage('原始请求', failed), overallMessage('原始请求', { ...local, problems: [] }));
});

test('one overview combines related issues without overwriting a local scene or duplicating its text', () => {
  const second = { ...overall, problems: [{ ...scene, id: 'p7', description: scene.description.replace('\n', '\n\n') }, sequence] };
  const before = structuredClone([local, second]);
  const result = combineReviews(local, second);
  assert.equal(result.overview, overall.overview);
  assert.deepEqual(result.problems, [{ ...scene, id: 'p1', scope: 'local' }, { ...sequence, id: 'p2', scope: 'overall' }]);
  assert.deepEqual(result.omitted.map(row => row.id), ['local/p1', 'overall/p1']);
  assert.deepEqual([local, second], before);
});

test('a failure never replaces approved work and an independently verified empty review stays valid', () => {
  assert.deepEqual(combineReviews(failed, failed), failed);
  const fallback = combineReviews(local, failed);
  assert.equal(fallback.overview, local.overview);
  assert.deepEqual(fallback.problems, [{ ...scene, id: 'p1', scope: 'local' }]);
  const empty = { ...success, overview: '- 重试很快。', problems: [] };
  assert.deepEqual(combineReviews(empty, empty), empty);
  assert.deepEqual(combineReviews(failed, overall), combineReviews(empty, overall));
  assert.equal(combineReviews(local, empty).overview, empty.overview);
  assert.deepEqual(combineReviews(local, empty).problems, fallback.problems);
});
