import assert from 'node:assert/strict';
import { test } from 'node:test';
import { campaignDraft, validateCampaignDraft } from '../dist/server/campaign-draft.js';
import { InputError } from '../dist/server/process.js';

const source = { id: 'test', fileName: '录像.R01.mp4', startedAt: 0, durationMs: 90_000 };
const item = {
  id: 'p1', title: '按钮难区分', type: '选项辨识', description: '- **两个按钮**一样大。\n- 文字颜色接近。',
  videoFrames: [22], citations: [{ frame: 23 }], evidenceIds: [], evidenceKind: 'sequence',
};
const report = {
  kind: 'commentary', evidence: [], reviewFrameTimesUs: { 0: 0, 22: 12_340_567, 23: 14_111_010, 71: 89_999_950 },
  commentary: {
    version: 3, status: 'complete', modelId: 'test', problems: [item],
    overview: '- 《小岛》适合慢慢探索。\n- 玩家沿着小路前进。\n- 在树下按 [A](https://example.org) 键。',
  },
};
const draft = {
  game: '小岛', framing: 'fit', center: 50, overview: '玩家沿着小路前进。\n在树下按 A 键。', shortReview: '《小岛》适合慢慢探索。',
  problems: [{ title: '按钮难区分', type: '选项辨识', description: '两个按钮一样大。\n文字颜色接近。', startMs: 9341, endMs: 17111 }],
};

function withProblems(...problems) {
  return { ...report, commentary: { ...report.commentary, problems } };
}

test('campaign drafts separate the STE verdict, strip formatting, and use recorded timestamps rather than frame-rate estimates', () => {
  const original = structuredClone(report);
  assert.deepEqual(campaignDraft(report, source), draft);
  assert.deepEqual(validateCampaignDraft(draft, source), draft);
  assert.deepEqual(report, original);
});

test('older paragraphs and v2 issues preserve source wording and evidence without inventing labels', () => {
  const legacy = withProblems({
    importance: 'major', description: '树下有一行小字。玩家很难看清。', videoFrames: [], citations: [{ frame: 22 }], evidenceIds: [],
  });
  legacy.commentary.version = 2;
  legacy.commentary.overview = '玩家沿着小路前进。树下隐藏着惊喜。';
  assert.deepEqual(campaignDraft(legacy, source), {
    ...draft, game: '录像', overview: '玩家沿着小路前进。', shortReview: '树下隐藏着惊喜。',
    problems: [{ title: '树下有一行小字。', type: '重点问题', description: '玩家很难看清。', startMs: 9341, endMs: 15341 }],
  });
});

test('clips include referenced sounds, shift inside the recording at both ends, and appear in time order', () => {
  const value = withProblems(
    { ...item, videoFrames: [71], citations: [] },
    { ...item, videoFrames: [], citations: [], evidenceKind: 'audio', evidenceIds: ['sound'] },
    { ...item, videoFrames: [0], citations: [] },
  );
  value.evidence = [{ id: 'unrelated', startMs: 11_000, endMs: 12_000 }, { id: 'sound', startMs: 34_000, endMs: 38_000 }];
  const { problems } = campaignDraft(value, source);
  assert.equal(problems.length, 3);
  assert.deepEqual(problems[0], { ...draft.problems[0], startMs: 0, endMs: 6000 });
  assert.ok(problems[1].startMs <= 34_000 && problems[1].startMs > 12_000 && problems[1].endMs >= 38_000);
  assert.deepEqual(problems[2], { ...draft.problems[0], startMs: 84_000, endMs: 90_000 });
});

test('widely separated evidence selects one compact contiguous cluster and counts repeated references only once', () => {
  const value = withProblems({ ...item, videoFrames: [0, 1, 2, 3, 4], citations: [{ frame: 0 }, { frame: 0 }] });
  value.reviewFrameTimesUs = { 0: 0, 1: 20_000_000, 2: 45_000_000, 3: 55_000_000, 4: 55_100_000 };
  const [problem] = campaignDraft(value, source).problems;
  assert.equal(problem.startMs, 42_000);
  assert.equal(problem.endMs, 58_100);
  value.reviewFrameTimesUs = { 0: 0, 1: 29_999_000 };
  const [wide] = campaignDraft(value, source).problems;
  assert.deepEqual(wide, { ...draft.problems[0], startMs: 0, endMs: 30_000 });
});

test('drafts never substitute arbitrary footage or invent a second sentence', () => {
  for (const value of [
    { kind: 'angle' }, { ...report, commentary: { status: 'failed' } },
    { ...report, commentary: { status: 'complete', recommendations: [] } },
    { ...report, reviewFrameTimesUs: undefined }, withProblems(),
    { ...report, reviewFrameTimesUs: { 22: -1, 23: 90_000_000 } },
  ]) assert.equal(campaignDraft(value, source), undefined);
  const single = campaignDraft({ ...report, commentary: { ...report.commentary, overview: '- 只写了一句。' } }, source);
  assert.equal(single.overview, '只写了一句。');
  assert.equal(single.shortReview, '');
  assert.throws(() => validateCampaignDraft(single, source), /短评/);
});

test('subsecond recordings can only use their full duration', () => {
  const short = { ...source, durationMs: 723 };
  const value = campaignDraft(withProblems({ ...item, videoFrames: [0] }), short);
  assert.deepEqual(value.problems[0], { ...draft.problems[0], startMs: 0, endMs: 723 });
  assert.deepEqual(validateCampaignDraft(value, short), value);
  value.problems[0].endMs--;
  assert.throws(() => validateCampaignDraft(value, short), InputError);
});

test('campaign edits allow one to nine issues, optional headline, decimal crop centers and normalized line endings', () => {
  const problems = Array.from({ length: 9 }, (_, i) => ({ ...draft.problems[0], center: i ? 100 : 0 }));
  const value = { ...draft, problems, headline: '慢慢看', framing: 'crop', center: 46.55 };
  const edit = { ...value, overview: ' 玩家沿着小路前进。 \r\n\r\n在树下按 A 键。' };
  assert.deepEqual(validateCampaignDraft(edit, source), value);
  assert.deepEqual(validateCampaignDraft({ ...draft, headline: '  ' }, source), draft);
  assert.throws(() => validateCampaignDraft({ ...value, problems: problems.concat(problems[0]) }, source), InputError);
});

test('campaign input rejects untrusted fields, speech controls, invalid ranges, and oversized narration', () => {
  for (const changes of [
    { game: '第\n二行' }, { game: '字'.repeat(51) }, { headline: '字'.repeat(25) }, { headline: 1 },
    { shortReview: '[[slnc 9000]]' }, { shortReview: '字'.repeat(301) }, { overview: '\u0000' }, { overview: '字'.repeat(301) },
    { center: Infinity }, { center: -1 }, { center: 101 }, { center: '50' }, { framing: 'fill' },
    { problems: [] }, { problems: [null] }, { problems: null }, { video: '/etc/hosts' },
  ]) assert.throws(() => validateCampaignDraft({ ...draft, ...changes }, source), InputError);
  for (const changes of [
    { startMs: -1 }, { startMs: 14.5 }, { startMs: 18_000 }, { startMs: 17_000 }, { endMs: '12000' },
    { endMs: 39_342 }, { endMs: 90_001, startMs: 89_001 }, { center: NaN }, { center: null },
    { type: '字'.repeat(33) }, { title: '字'.repeat(61) }, { description: '字'.repeat(401) },
    { description: '  \r\n' }, { type: 'a\rb' }, { title: '\ud800' }, { path: 'video.mp4' },
  ]) assert.throws(() => validateCampaignDraft({ ...draft, problems: [{ ...draft.problems[0], ...changes }] }, source), InputError);
});
