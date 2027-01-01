import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createReviewReader } from '../scripts/review-frame-reader.mjs';

const task = 'Complete assignment thoroughly:\n\n' + JSON.stringify({ problems: [
  { videoFrames: [25, 10], citations: [{ frame: 19 }] },
  { videoFrames: [10, 0], citations: [] },
] });
const targets = (...frames) => frames.map(frame => ({ frame }));
const read = async frames => ({
  content: [], details: { totolookFrames: { frames: frames.map(item => ({ status: 'complete', ...item })) } },
});
const hint = result => result.content.at(-1).text;

test('quick fact checks track unique source and citation frames, excluding failed reads and other reviewers', async () => {
  let first = true;
  const review = createReviewReader(async batch => {
    const result = await read(batch);
    if (first) result.details.totolookFrames.frames[1].status = 'failed';
    first = false;
    return result;
  }, Date.now() + 60_000);
  const partial = await review('a', targets(10, 19), undefined, task);
  assert.match(hint(partial), /尚未读到的引用帧：0、19、25。/);
  const second = await review('b', targets(0, 19, 25), undefined, task);
  assert.match(hint(second), /尚未读到的引用帧：10。/);
  const done = await review('a', targets(0, 19, 25));
  assert.match(hint(done), /全部引用帧均已读到.*yield/);
  assert.deepEqual(done.details.totolookFrames.frames.map(item => item.frame), [0, 19, 25]);
});

test('quick fact checks reject fully duplicated batches without spending budget and allow targeted rechecks after the target time', async () => {
  const review = createReviewReader(read, Date.now() - 1000);
  assert.match(hint(await review('a', targets(25, 0), undefined, task)), /已到整份报告目标时间/);
  await assert.rejects(review('a', targets(0, 25)), /重复.*10、19/);
  assert.match(hint(await review('a', targets(25))), /尚未读到的引用帧：10、19/);
  assert.match(hint(await review('a', targets(25, 10, 19))), /全部引用帧均已读到/);
  const extra = hint(await review('a', targets(30, 31)));
  assert.match(extra, /已复看 2 张画面.*直接 yield/);
  assert.doesNotMatch(extra, /请核对反例|最多再取/);
  for (let i = 0; i < 2; i++) await review('a', Array.from({ length: 12 }, (_, n) => ({ frame: 100 + i * 12 + n })));
  assert.match(hint(await review('a', targets(32))), /最多再取 3 帧/);
  assert.match(hint(await review('a', targets(33, 34, 35))), /停止取帧/);
  await assert.rejects(review('a', targets(20)), /停止取帧.*insufficient/);
});

test('quick fact checks recognize both new counterexamples and individual rereads after coverage', async () => {
  const review = createReviewReader(read, Date.now() + 100_000);
  await review('a', targets(0, 10, 19, 25), undefined, task);
  assert.match(hint(await review('a', targets(26, 27))), /另读过 2 个不同帧位.*直接 yield/);
  await review('b', targets(0, 10, 19, 25), undefined, task);
  const repeat = hint(await review('b', targets(10)));
  assert.match(repeat, /已复看 1 张画面.*停止逐张重读.*直接 yield/);
  assert.doesNotMatch(repeat, /请核对反例/);
});

test('whole-game reviewers see missing frames and repeat counts without losing their ability to compare scenes', async () => {
  const review = createReviewReader(read, undefined, true);
  const start = hint(await review('a', targets(0, 10), undefined, task));
  assert.match(start, /尚未读到的引用帧：19、25/);
  const ready = hint(await review('a', targets(19, 25)));
  assert.match(ready, /直接引用帧均已读到.*前后画面和反例/);
  assert.doesNotMatch(ready, /目标时间|每组最多 5 帧/);
  assert.match(hint(await review('a', targets(0, 10))), /30 \/ 36.*已复看 2 张画面/);
  assert.match(hint(await review('b', targets(0), undefined, task)), /尚未读到的引用帧：10、19、25/);
  assert.match(hint(await review('c', targets(0), undefined, 'invalid')), /还可取 35 \/ 36/);
});

test('untimed and unrecognized assignments keep the ordinary frame status without claiming coverage', async () => {
  const ordinary = createReviewReader(read);
  await ordinary('a', targets(0, 25), undefined, task);
  assert.match(hint(await ordinary('a', targets(0, 25))), /还可取 32 \/ 36/);
  for (const raw of [undefined, 'invalid', '{"problems":[]}', '{"problems":[{"videoFrames":["1"],"citations":[]}]}']) {
    const review = createReviewReader(read, Date.now());
    assert.match(hint(await review('a', targets(1), undefined, raw)), /还可取 35 \/ 36/);
  }
});
