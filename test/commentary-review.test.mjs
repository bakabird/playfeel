import assert from 'node:assert/strict';
import test from 'node:test';
import { CommentaryReview } from '../dist/server/commentary-review.js';

const model = { modelId: 'mock/vision', thinkingLevel: 'low' };
const overview = '画面中有一个矩形按钮。';
const item = { id: 'r1', tier: 'strong', title: '增加反馈', current: '按钮没有变色。',
  target: '反馈清晰', solution: '按下时变色', tradeoff: '需要维护两种状态', evidenceIds: [] };
const draft = { recommendations: [item] };
const final = { overview, ...draft };
const frames = [1064, 1065].map(frame => ({ frame, timeUs: frame * 100000 }));
const pass = { id: 'r1', verdict: 'supported', reason: '可见按钮', basis: 'frame', frames: [1064], evidenceIds: [], issues: [] };
const reject = { ...pass, verdict: 'contradicted', reason: '蓝色变为黄色', basis: 'sequence', frames: [1064, 1065],
  issues: [{ kind: 'fact', severity: 'major', reason: '按钮变色，与现状陈述矛盾。' }] };

function audit() { return new CommentaryReview(model, [], () => {}); }
function start(review, call, content = draft) {
  review.event({ kind: 'draft', call, draft: content });
}
function finish(review, call, findings, evidence = frames, child = 'reviewer') {
  review.event({ kind: 'frames', child: 'reviewer', frames: evidence });
  review.event({ kind: 'verdict', call, child, model: model.modelId, level: 'low', findings });
}
function publish(review, result) {
  return review.publish(result && JSON.stringify(result), 'mock/author');
}

test('review permits repeated revisions and only releases the approved draft with at most minor grammar issues', () => {
  const review = audit();
  start(review, 'first');
  finish(review, 'first', [reject]);
  assert.equal(publish(review, final).status, 'failed');
  const revision = { recommendations: [{ ...item, current: '按钮变色。', title: '增加声音提示' }] };
  start(review, 'second', revision);
  finish(review, 'second', [{ ...pass, issues: [{ kind: 'grammar', severity: 'moderate', reason: '说明有歧义。' }] }]);
  assert.equal(publish(review, { overview, ...revision }).status, 'failed');
  const approved = { recommendations: [{ ...revision.recommendations[0], solution: '按下后播放提示音。' }] };
  start(review, 'third', approved);
  finish(review, 'third', [{ ...pass, issues: [{ kind: 'grammar', severity: 'minor', reason: '措辞可更简练。' }] }]);
  const result = publish(review, { overview, ...approved });
  assert.equal(result.status, 'complete');
  assert.equal(result.overview, overview);
  assert.equal(result.recommendations[0].solution, '按下后播放提示音。');
  assert.equal(publish(review, { overview, ...revision }).status, 'failed');
  assert.equal(review.rounds.length, 3);
});

test('every factual issue and every major or moderate grammar issue blocks publication', () => {
  for (const [kind, severity] of [['fact', 'major'], ['fact', 'moderate'], ['fact', 'minor'],
    ['grammar', 'major'], ['grammar', 'moderate']]) {
    const review = audit();
    start(review, 'first');
    finish(review, 'first', [{ ...pass, issues: [{ kind, severity, reason: '需修改。' }] }]);
    assert.equal(publish(review, final).status, 'failed');
    assert.match(review.outcome, /审查未完成/);
  }
});

test('skipped delegation, fabricated citations, single-frame sequences and unrelated children never verify a claim', () => {
  assert.equal(publish(audit(), final).status, 'failed');
  for (const [basis, refs, child] of [['frame', [777], 'reviewer'], ['sequence', [1065], 'reviewer'],
    ['frame', [1064], 'different child'], ['audio', [], 'reviewer']]) {
    const review = audit();
    start(review, 'first');
    finish(review, 'first', [{ ...pass, basis, frames: refs }], frames, child);
    assert.equal(publish(review, final).status, 'failed');
  }
});

test('a recheck without verdicts cannot release an earlier approved draft', () => {
  const review = audit();
  start(review, 'first');
  finish(review, 'first', [pass]);
  assert.equal(publish(review, final).status, 'complete');
  start(review, 'second', { recommendations: [] });
  review.event({ kind: 'verdict', call: 'second', error: '复核超时' });
  assert.equal(publish(review, final).status, 'failed');
  assert.match(review.outcome, /未完成/);
});

test('an empty revision can be published after a valid recheck', () => {
  const review = audit();
  start(review, 'first');
  finish(review, 'first', [reject]);
  const revision = { recommendations: [] };
  const empty = { overview: '本次没有可收录的建议。', ...revision };
  assert.equal(publish(review, empty).status, 'failed');
  start(review, 'second', revision);
  finish(review, 'second', []);
  const result = publish(review, empty);
  assert.equal(result.status, 'complete');
  assert.deepEqual(result.recommendations, []);
});
