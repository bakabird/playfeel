import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { BEHAVIOR_TEST, ELEMENT_TEST, EVENT_TEST, FEEDBACK_TEST, INTERFACE_TEST, SEGMENT_TEST, VIDEO_READING_TEST } from '../dist/contracts.js';

process.env.TOTOLOOK_OMP = join(import.meta.dirname, 'fixtures/recognition-omp.mjs');
const { Testbench } = await import('../dist/server/testbench.js');
const { testbenchFlows } = await import('../dist/server/testbench-flows.js');
const { behaviorMaterial, feedbackMaterial, researchContext } = await import('../dist/server/testbench-research.js');
const { videoFrameTimes } = await import('../scripts/experiment-video-frames.mjs');
const { feedbackAudio, alignAudio } = await import('../dist/server/testbench-feedback-audio.js');
const { config } = await import('../dist/server/config.js');
const { ModelCatalog } = await import('../dist/server/models.js');
const { VideoLibrary } = await import('../dist/server/library.js');

const signal = new AbortController().signal;
const id = 'a'.repeat(64);
const digest = 'f'.repeat(64);
const video = { id, durationMs: 4000, sourceSha256: digest };
const chapters = [{ startMs: 0, endMs: video.durationMs, title: '片头' }];
const timeline = [0, 27000, 199123, 221999, 410000, 500000, 630021, 700000, 2333333, 3200000];
const seen = new Map(timeline.map((time, frame) => [frame, time]));
const sample = frame => ({ frame, state: '位置 ' + frame });
const occurrence = (eventId, ...frames) => ({ eventId, observations: frames.map(sample) });
const first = occurrence('EV001', 1, 2, 3);
const second = occurrence('EV002', 4, 5, 6);
const repeat = { kind: 'repeat', occurrences: [first, second], hypotheses: ['可能感到挫败，也可能在对比路线'], questions: ['是否主动返回？'] };
const feedback = { ...first, changes: { animation: [1, 2], state: [2, 3] }, questions: [] };
const reply = (...entries) => JSON.stringify({ entries, questions: [] });
const source = { elements: { id: 'elements', version: 2, text: JSON.stringify({ schemaVersion: 1, type: 'elements',
  videoId: id, durationMs: video.durationMs, entries: [{ id: 'E01', name: '图标' }] }) }, segments: { id: 'segments', version: 3 } };
const changes = [2, 5].map(frame => ({ title: '图标变化', elementIds: ['E01'], interfaceIds: [],
  before: sample(frame - 1), during: sample(frame), after: sample(frame + 1), hypotheses: [], questions: [] }));
const events = { schemaVersion: 1, sourceSha256: digest, videoId: id, durationMs: video.durationMs, type: 'events',
  sources: { elements: { materialId: 'elements', version: 2 }, segments: { materialId: 'segments', version: 3 } },
  entries: changes.map((event, i) => ({
    id: ['EV001', 'EV002'][i], title: event.title, timeUs: timeline[event.during.frame],
    clip: { startUs: 0, endUs: [1221999, 1630021][i] },
    elements: [{ id: 'E01', name: '图标' }], interface: [], segments: [{ index: 1, title: '片头' }],
    observations: ['before', 'during', 'after'].map(phase => ({ ...event[phase], phase, timeUs: timeline[event[phase].frame] })),
  })) };
const inputs = { ...source, events: { id: 'v1', version: 1, text: JSON.stringify(events) } };
const contextFor = (film, selected, times) => researchContext(film, selected, times, chapters);
const context = contextFor(video, inputs, timeline);
const behavior = (...entries) => behaviorMaterial(reply(...entries), context, seen);
const audio = { status: 'analyzed', classification: 'complete', transcription: 'failed', warnings: ['转写失败'],
  evidence: [{ id: 'A1', kind: 'sound', startMs: 200, endMs: 350, observation: '短响' },
    { id: 'A2', kind: 'music', startMs: 1222, endMs: 1550, observation: '配乐' }] };
const visual = (...entries) => feedbackMaterial(reply(...entries), context, seen, { audio });

test('behavior counts disjoint event observations and labels explanations separately', () => {
  const retry = { ...repeat, kind: 'retry', occurrences: [first, { ...second, resetFrame: 4 }] };
  const output = behavior(retry, repeat, { ...repeat, kind: 'exploration' },
    ...['dwell', 'attempt'].map(kind => ({ ...repeat, kind, occurrences: [first] })));
  assert.equal(output.entries.length, 5);
  assert.deepEqual(output.entries.map(entry => entry.observedCount), [1, 1, 2, 2, 2]);
  const entry = output.entries.find(entry => entry.kind === 'retry');
  assert.equal(entry.occurrences[1].resetFrame, 4);
  assert.equal(entry.occurrences[0].spanUs, 194999);
  assert.deepEqual(entry.occurrences.map(item => item.event.timeUs), [199123, 500000]);
  assert.deepEqual(entry.hypotheses, repeat.hypotheses);
  assert.match(entry.questions[0], /路线/);
  assert.doesNotMatch(JSON.stringify(entry.observations), /挫败/);
  assert.equal(output.sources.elements.version, 2);
  for (const patch of [{ observedCount: 20 }, { kind: 'retry' }, { kind: 'confusion' }, { occurrences: [first, first] },
    { occurrences: [first, occurrence('EV002', 3, 5)] }, { occurrences: [first, occurrence('EV002', 5, 5)] },
    { occurrences: [first, occurrence('EV999', 5, 6)] }, { occurrences: [first, occurrence('EV002', 6, 7)] },
    { kind: 'retry', occurrences: [first, { ...second, resetFrame: 5 }] },
    { occurrences: [first, { ...second, observations: [sample(4), { frame: 5, phase: 'before' }] }] }]) {
    assert.throws(() => behavior({ ...repeat, ...patch }), /记录无效/);
  }
  assert.throws(() => behavior(repeat, repeat), /重复/);
  assert.throws(() => behaviorMaterial(reply(repeat), context, new Map([[2, 199123]])), /本次取帧/);
  assert.throws(() => behaviorMaterial(reply(repeat), context, new Map(seen).set(2, 199124)), /时码/);
  const sparse = behavior({ ...repeat, occurrences: [occurrence('EV001', 2)] });
  assert.deepEqual(sparse.entries, []);
  assert.match(sparse.questions[0], /证据不足/);
});

test('an empty event version keeps provenance and open questions without asserting missing feedback', () => {
  const empty = contextFor(video, { ...inputs, events: { ...inputs.events, text: JSON.stringify({ ...events, entries: [] }) } }, timeline);
  const result = feedbackMaterial(reply(), empty, seen, { audio });
  assert.deepEqual(result.entries, []);
  assert.match(result.questions[0], /关键事件/);
  assert.equal(result.sources.events.materialId, 'v1');
  assert.equal(result.sources.interface, undefined);
  assert.equal(behaviorMaterial(reply(), empty, seen).entries.length, 0);
  assert.throws(() => behaviorMaterial(reply(repeat), empty, seen), /未知/);
  assert.throws(() => feedbackMaterial(reply(), empty, new Map(), { audio }), /未取得/);
});

test('event-aligned feedback scopes unconfirmed channels and missing samples without inventing sound or timing', () => {
  const { entries } = visual(feedback);
  const [a, b] = entries;
  assert.deepEqual(a.channels.animation, { status: 'reported', frames: [1, 2] });
  assert.equal(a.channels.effect.status, 'unconfirmed');
  assert.equal(b.channels.effect.status, 'insufficient');
  assert.equal(b.observations.length, 0);
  const uncertain = visual({ ...feedback, questions: ['无法确认声音反馈，需核对原始音轨。'] });
  assert.match(uncertain.entries[0].questions[0], /原始音轨/);
  assert.deepEqual(a.audio.cues, [{ id: 'A1', startOffsetUs: 877, endOffsetUs: 150877 }]);
  assert.deepEqual(b.audio.cues.map(item => item.id), ['A1', 'A2']);
  assert.equal(b.audio.cues[0].startOffsetUs, -300000);
  assert.equal(visual({ ...feedback, changes: {}, observations: [sample(2)] }).entries[0].channels.state.status, 'insufficient');
  for (const patch of [{ audio: [] }, { timeUs: 123 }, { eventId: 'EV009' }, { observations: [sample(2), sample(9)] },
    { changes: { sound: [1, 2] } }, { changes: { state: [1, 1] } }, { changes: { effect: [2, 6] } },
    { observations: [{ frame: 2, timeUs: 1 }] }, { questions: [null] }]) {
    assert.throws(() => visual({ ...feedback, ...patch }), /记录无效/);
  }
  assert.throws(() => visual(feedback, feedback), /重复/);
  assert.throws(() => contextFor(video, inputs, timeline.with(2, 199124)), /时码/);
  assert.throws(() => contextFor(video, { ...inputs, elements: { ...inputs.elements, version: 3 } }, timeline), /同一版/);
  assert.throws(() => contextFor(video, { ...inputs, segments: { ...inputs.segments, id: 'other' } }, timeline), /同一版/);
  assert.throws(() => contextFor({ ...video, id: 'other' }, inputs, timeline), /原片/);
});

test('research rejects foreign event identifiers, references, digests and missing pinned inputs', async () => {
  for (const id of [BEHAVIOR_TEST, FEEDBACK_TEST]) {
    await assert.rejects(testbenchFlows.get(id).run({ video }), /固定版本/);
  }
  for (const patch of [{ id: 'EV003' }, { elements: [{ id: 'E02', name: '图标' }] },
    { elements: [{ id: 'E01', name: '其他' }] }, { elements: [] }, { interface: [{ id: 'UI01', name: '图标' }] },
    { segments: [{ index: 2, title: '片头' }] }, { observations: events.entries[0].observations.slice(1) }]) {
    const changed = { ...events, entries: [{ ...events.entries[0], ...patch }] };
    assert.throws(() => contextFor(video, { ...inputs, events: { ...inputs.events, text: JSON.stringify(changed) } }, timeline), /记录无效/);
  }
  for (const patch of [{ id: '' }, { version: 0 }, { version: 1.5 }]) {
    assert.throws(() => contextFor(video, { ...inputs, events: { ...inputs.events, ...patch } }, timeline), /编号或版本/);
  }
  for (const sourceSha256 of [undefined, 'bad', 'b'.repeat(64)]) {
    const changed = { ...events, sourceSha256 };
    assert.throws(() => contextFor(video, { ...inputs, events: { ...inputs.events, text: JSON.stringify(changed) } }, timeline), /记录无效/);
  }
});

async function sandbox(t) {
  const dir = await mkdtemp(join(tmpdir(), 'totolook-research-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const original = { ...config };
  t.after(() => Object.assign(config, original));
  config.whisperModel = join(dir, 'missing');
  config.soundClassifier = join(dir, 'classifier');
  await writeFile(config.soundClassifier, `#!/bin/sh\nprintf '%s' '[{"start":0.4,"end":0.6,"scores":[{"label":"beep","confidence":0.98}]}]'\n`, { mode: 0o700 });
  return dir;
}

function makeVideo(path, audio) {
  const track = audio === 'missing' ? [] : ['-itsoffset', '0.5', '-f', 'lavfi', '-i',
    audio === 'silent' ? 'anullsrc=r=16000:cl=mono' : 'sine=frequency=800:sample_rate=16000:duration=0.025', '-c:a', 'aac'];
  return promisify(execFile)('ffmpeg', ['-v', 'error', '-nostdin', '-f', 'lavfi', '-i', 'color=c=black:s=128x96:r=10',
    ...track, '-vf', "drawbox=color=white:t=fill:enable='gte(t,0.5)'", '-t', '1', '-c:v', 'libx264', path]);
}

test('audio distinguishes missing, silent and failed tracks and honors delayed audio even when transcription fails', async t => {
  const dir = await sandbox(t);
  for (const mode of ['missing', 'silent', 'pulse']) {
    const video = join(dir, mode + '.mp4');
    await makeVideo(video, mode);
    const result = await feedbackAudio(video, dir, 1000, signal);
    const { audio } = result;
    assert.equal(audio.status, mode === 'pulse' ? 'analyzed' : mode);
    assert.equal(audio.transcription, mode === 'pulse' ? 'failed' : 'skipped');
    assert.ok(audio.warnings.length);
    if (mode !== 'pulse') {
      assert.deepEqual(audio.evidence, []);
      continue;
    }
    assert.equal(audio.classification, 'complete');
    assert.equal(audio.evidence[0].startMs, 500);
    const { entries } = feedbackMaterial(reply(), context, seen, result);
    assert.ok(Math.abs(entries[1].audio.loudest.startOffsetUs) <= 20000);
    assert.ok(entries[1].audio.loudest.rmsDbfs > -30);
    assert.ok((entries[0].audio.loudest?.rmsDbfs ?? -Infinity) < -70);
    await rm(config.soundClassifier);
    const failed = await feedbackAudio(video, dir, 1000, signal);
    assert.equal(failed.audio.classification, 'failed');
    assert.equal(failed.audio.warnings.length, 2);
    assert.ok(failed.pcm.length);
    await assert.rejects(feedbackAudio(video, dir, 1000, AbortSignal.abort()), { name: 'AbortError' });
  }
  assert.equal((await feedbackAudio(join(dir, 'unknown'), dir, 1000, signal)).audio.status, 'unavailable');
  assert.deepEqual((await readdir(dir)).sort(), ['missing.mp4', 'pulse.mp4', 'silent.mp4']);
});

test('isolated OMP runs pin matching versions, retry after restart, archive distinct evidence and supply both downstream JSON files', async t => {
  const dir = await sandbox(t);
  const videos = join(dir, 'video-library');
  await mkdir(videos);
  const file = join(videos, id + '.mp4');
  await makeVideo(file, 'pulse');
  const original = await readFile(file);
  const sourceSha256 = createHash('sha256').update(original).digest('hex');
  const muted = join(dir, 'muted.mp4');
  await promisify(execFile)('ffmpeg', ['-v', 'error', '-nostdin', '-i', file, '-map', '0:v', '-c:v', 'copy', '-an', muted]);
  const bytes = await readFile(muted);
  const padding = Buffer.alloc(original.length - bytes.length);
  padding.writeUInt32BE(padding.length);
  padding.write('free', 4);
  const replacement = Buffer.concat([bytes, padding]);
  assert.equal(replacement.length, original.length);
  assert.deepEqual(await videoFrameTimes(muted, signal), await videoFrameTimes(file, signal));
  let db;
  let store;
  const restart = async () => {
    db?.close();
    db = new DatabaseSync(join(dir, 'history.sqlite'));
    store = new Testbench(db, new VideoLibrary(db, videos), new ModelCatalog(db), dir);
    await store.recover();
  };
  await restart();
  t.after(() => {
    db.close();
    delete process.env.TOTOLOOK_TEST_OBSERVATION;
    delete process.env.TOTOLOOK_TEST_TIMES;
  });
  db.prepare("INSERT INTO library_videos (id, file_name, byte_size, duration_ms, mime) VALUES (?, 'sample.mp4', ?, 1000, 'video/mp4')").run(id, original.length);
  const definition = testId => store.state().tests.find(test => test.id === testId);
  for (const [testId, type] of [[BEHAVIOR_TEST, 'behavior'], [FEEDBACK_TEST, 'feedback']]) {
    const flow = definition(testId);
    assert.equal(flow.outputType, type);
    assert.deepEqual(flow.inputs.map(port => port.type), ['video', 'events', 'segments', 'elements', 'interface']);
  }
  const finish = async run => {
    for (let i = 0; i < 600; i++) {
      const item = (await store.run(run.id)).items[0];
      if (item.status === 'failed' || item.status === 'complete') return item;
      await delay(25);
    }
    assert.fail('模拟运行超时');
  };
  const result = async item => {
    assert.equal(item.status, 'complete', item.error);
    return store.description(item.id);
  };
  const start = async (testId, answer, selected = {}) => {
    process.env.TOTOLOOK_TEST_OBSERVATION = JSON.stringify(answer);
    return store.start(randomUUID(), { testId, config: definition(testId).config,
      videoIds: [id], materialIds: { [id]: selected } }, signal);
  };
  const run = async (...args) => result(await finish(await start(...args)));
  process.env.TOTOLOOK_TEST_TIMES = JSON.stringify(['0.11s', '0.21s', '0.31s', '0.41s', '0.51s', '0.51s', '0.52s', '0.61s']);
  const segments = await run(SEGMENT_TEST, { segments: [{ startMs: 0, title: '片头', summary: '背景切换' }] });
  const observation = { ...sample(5), scene: '页面', position: '中央' };
  const element = { name: '背景', appearance: '白色', role: '未知', representativeFrame: 5, observations: [observation] };
  const catalog = await run(ELEMENT_TEST, { entries: [element] });
  const ui = await run(INTERFACE_TEST, { entries: [{ ...element, observations: [{ ...observation, text: null, teaching: '未知' }] }] });
  const selected = { segments: segments.id, elements: catalog.id, interface: ui.id };
  const upstream = await run(EVENT_TEST, { events: changes }, selected);
  const pinned = { ...selected, events: upstream.id };
  const behaviorAnswer = JSON.parse(reply(repeat));
  const feedbackAnswer = JSON.parse(reply(feedback, { ...feedback, ...second, changes: { state: [4, 5] } }));
  behaviorAnswer.entries[0].occurrences[0].observations[1].state = '玩家已经失去耐心，急于退出游戏';
  feedbackAnswer.entries[0].observations[1].state = '界面有变化，但游戏根本不提供操作反馈';
  feedbackAnswer.questions = ['切换时有没有音效？'];
  feedbackAnswer.entries[0].questions = ['这次切换有无动画？'];
  const failedFeedback = await start(FEEDBACK_TEST, { entries: [{}], questions: [] }, pinned);
  const failedItem = await finish(failedFeedback);
  assert.equal(failedItem.status, 'failed');
  assert.equal(failedItem.video.sourceSha256, sourceSha256);
  assert.equal(await store.description(failedItem.id), undefined);
  const detail = await run(FEEDBACK_TEST, feedbackAnswer, pinned);
  assert.equal(detail.feedback.sourceSha256, sourceSha256);
  assert.equal(detail.playbackSha256, sourceSha256);
  assert.equal(upstream.events.sourceSha256, sourceSha256);
  assert.equal(detail.version, 1);
  assert.match(detail.rawReply, /根本不提供/);
  assert.doesNotMatch(detail.text, /根本不提供/);
  assert.equal(detail.eventDescriptions.materialId, upstream.id);
  assert.equal(detail.eventDescriptions.entries[0].observations[1].state, '位置 2');
  assert.equal(detail.eventDescriptions.entries[0].observations[1].stateStatus, 'unverified_model_text');
  assert.deepEqual(detail.feedback.questions, feedbackAnswer.questions);
  assert.equal(detail.feedback.entries[0].questions[0], feedbackAnswer.entries[0].questions[0]);
  assert.deepEqual(detail.feedback, JSON.parse(detail.text));
  assert.equal(detail.feedback.audio.transcription, 'failed');
  assert.equal(detail.feedback.entries[1].audio.cues[0].startOffsetUs, 0);
  assert.ok(Math.abs(detail.feedback.entries[1].audio.loudest.startOffsetUs) <= 20000);
  assert.equal(detail.feedback.sampledFrames, 6);
  assert.equal(detail.workspaces[0].reads.filter(read => read.success).length, 5);
  assert.deepEqual(detail.feedback.sources, { ...upstream.events.sources, events: { materialId: upstream.id, version: 1 } });
  const workspace = session => join(dir, 'testbench-sessions', session, 'workspace');
  assert.deepEqual((await readdir(workspace(detail.id))).sort(), ['INDEX.md', 'evidence', 'materials', 'results']);
  assert.deepEqual(await readFile(join(workspace(detail.id), 'results/feedback.json'), 'utf8'), detail.text);
  assert.equal(await store.image(detail.id, 'b'.repeat(64), 5), undefined);
  assert.deepEqual(await store.image(detail.id, id, 5), await store.image(upstream.id, id, 5));
  assert.notDeepEqual(await store.image(detail.id, id, 5), await store.image(detail.id, id, 4));
  const unreadSource = await run(EVENT_TEST, { events: [{ ...changes[0], questions: ['长文件'.repeat(5000)] }] }, selected);
  const unread = await finish(await start(FEEDBACK_TEST, feedbackAnswer, { ...pinned, events: unreadSource.id }));
  assert.match(unread.error, /完整读取 materials\/events/);
  assert.equal(await store.description(unread.id), undefined);
  const failed = await start(BEHAVIOR_TEST, JSON.parse(reply({ ...repeat, occurrences: [first, first] })), pinned);
  const item = await finish(failed);
  assert.match(item.error, /重叠/);
  assert.equal(await store.description(item.id), undefined);
  const next = await run(ELEMENT_TEST, { entries: [{ ...element, name: '下一版' }] });
  const newEvents = await run(EVENT_TEST, { events: changes }, { ...selected, elements: next.id });
  assert.equal(newEvents.version, 3);
  const count = store.runs().length;
  for (const wrong of [{ interface: undefined }, { elements: next.id }, { events: newEvents.id }, { events: undefined }]) {
    await assert.rejects(start(BEHAVIOR_TEST, behaviorAnswer, { ...pinned, ...wrong }), /同一版|关键事件记录/);
  }
  assert.equal(store.runs().length, count);
  await restart();
  assert.equal(item.video.sourceSha256, sourceSha256);
  await writeFile(file, replacement);
  for (const [failedRun, initial] of [[failed, item], [failedFeedback, failedItem]]) {
    store.retry(failedRun.id, initial.id, randomUUID(), signal);
    const blocked = await finish(failedRun);
    assert.match(blocked.error, /恢复原文件或新建运行/);
    assert.deepEqual(blocked.workspaces, initial.workspaces);
    assert.equal(await store.description(initial.id), undefined);
  }
  await writeFile(file, original);
  const session = randomUUID();
  process.env.TOTOLOOK_TEST_OBSERVATION = JSON.stringify(behaviorAnswer);
  store.retry(failed.id, item.id, session, signal);
  const retried = await result(await finish(failed));
  assert.equal(retried.version, 1);
  assert.equal(retried.behavior.sourceSha256, sourceSha256);
  assert.equal(retried.playbackSha256, sourceSha256);
  assert.match(retried.rawReply, /失去耐心/);
  assert.doesNotMatch(retried.text, /失去耐心/);
  assert.equal(retried.rawReply, JSON.stringify(behaviorAnswer));
  assert.equal(retried.behavior.entries[0].observedCount, 2);
  assert.deepEqual(retried.behavior, JSON.parse(retried.text));
  assert.equal(retried.workspaces.length, 2);
  for (const attempt of retried.workspaces) {
    assert.deepEqual(Object.fromEntries(attempt.files.map(file => [file.key, file.materialId])), pinned);
  }
  assert.deepEqual(await readFile(join(workspace(session), 'results/behavior.json'), 'utf8'), retried.text);
  assert.equal((await readdir(join(workspace(session), 'evidence'))).length, 6);
  const newest = await run(BEHAVIOR_TEST, behaviorAnswer, { ...pinned, elements: next.id, events: newEvents.id });
  assert.equal(newest.version, 2);
  assert.equal(newest.behavior.sources.events.version, 3);
  assert.deepEqual(newest.versions.map(version => version.id), [newest.id, retried.id]);
  assert.deepEqual((await store.description(detail.id)).feedback, detail.feedback);
  const base = testbenchFlows.get(VIDEO_READING_TEST);
  const trial = { ...base, id: 'research-inputs', inputs: [base.inputs[0], ...['behavior', 'feedback'].map(type =>
    ({ key: type, purpose: type, type, required: true }))] };
  testbenchFlows.set(trial.id, trial);
  t.after(() => testbenchFlows.delete(trial.id));
  const downstream = await run(trial.id, '核对', { behavior: retried.id, feedback: detail.id });
  for (const source of [retried, detail]) {
    const path = 'materials/' + source.type + '.json';
    assert.ok(downstream.workspaces[0].reads.some(read => read.path === path && read.success));
    const handed = await readFile(join(workspace(downstream.id), path), 'utf8');
    assert.equal(handed, source.text);
    assert.doesNotMatch(handed, /失去耐心|根本不提供|位置 2/);
    assert.equal(JSON.parse(handed).modelAssessment, 'unverified');
  }
  assert.match(await readFile(join(workspace(downstream.id), 'INDEX.md'), 'utf8'), /采样未确认/);
  const feedbackOnly = { ...trial, id: 'feedback-input', inputs: [base.inputs[0], trial.inputs[2]] };
  testbenchFlows.set(feedbackOnly.id, feedbackOnly);
  t.after(() => testbenchFlows.delete(feedbackOnly.id));
  const readFeedback = feedback => start(feedbackOnly.id, '核对音轨', { feedback });
  const saved = feedbackOnly.run;
  feedbackOnly.run = async () => { throw new Error('模拟下游失败'); };
  const failedRead = await readFeedback(detail.id);
  const previousRead = await finish(failedRead);
  assert.equal(previousRead.status, 'failed');
  feedbackOnly.run = saved;
  const archived = await store.image(detail.id, id, 5);
  const beforeSwap = store.runs().length;
  await writeFile(file, replacement);
  for (const [source, testId, answer] of [[retried, BEHAVIOR_TEST, behaviorAnswer], [detail, FEEDBACK_TEST, feedbackAnswer]]) {
    const old = await store.description(source.id);
    assert.equal(old.videoAvailable, false);
    assert.equal(old.sourceMismatch, true);
    assert.equal(old.playbackSha256, undefined);
    assert.deepEqual(old[source.type], source[source.type]);
    assert.deepEqual(await store.image(source.id, id, 5), archived);
    await assert.rejects(start(testId, answer, pinned), /内容不匹配/);
  }
  await assert.rejects(start(trial.id, '换轨', { behavior: retried.id, feedback: detail.id }), /内容不匹配/);
  await assert.rejects(readFeedback(detail.id), /内容不匹配/);
  store.retry(failedRead.id, previousRead.id, randomUUID(), signal);
  const blockedRead = await finish(failedRead);
  assert.match(blockedRead.error, /内容不匹配/);
  assert.deepEqual(blockedRead.workspaces, previousRead.workspaces);
  assert.equal(store.runs().length, beforeSwap);
  await writeFile(file, original);
  assert.equal((await store.description(detail.id)).playbackSha256, sourceSha256);
  db.prepare("UPDATE testbench_descriptions SET text = json_remove(text, '$.sourceSha256') WHERE id = ?").run(newest.id);
  const unsigned = await store.description(newest.id);
  assert.equal(unsigned.videoAvailable, false);
  assert.equal(unsigned.sourceMismatch, true);
  assert.deepEqual(await store.image(newest.id, id, 5), archived);
  await assert.rejects(start(trial.id, '无摘要', { behavior: newest.id, feedback: detail.id }), /重新生成/);
  const previous = { ...newest.behavior, schemaVersion: 1 };
  db.prepare('UPDATE testbench_descriptions SET text = ? WHERE id = ?').run(JSON.stringify(previous), newest.id);
  assert.deepEqual((await store.description(newest.id)).behavior, previous);
  await assert.rejects(start(trial.id, '读取历史版本', { behavior: newest.id, feedback: detail.id }), /重新生成/);
  await rm(file);
  await restart();
  for (const source of [retried, detail, upstream]) {
    const history = await store.description(source.id);
    assert.equal(history.videoAvailable, false);
    assert.deepEqual(history[source.type], source[source.type]);
    assert.ok((await store.image(source.id, id, 5)).length);
  }
});

test('frame evidence excludes all model descriptions and unverified event text regardless of wording', () => {
  const clean = structuredClone(repeat);
  for (const occurrence of clean.occurrences) occurrence.observations = occurrence.observations.map(({ frame }) => ({ frame }));
  const baseline = behavior(clean);
  assert.equal(baseline.schemaVersion, 2);
  assert.equal(baseline.evidenceScope, 'sampledFrames');
  assert.equal(baseline.modelAssessment, 'unverified');
  const expected = baseline.entries[0].observations;
  assert.deepEqual(expected[1], { eventId: 'EV001', frame: 2, timeUs: 199123, phase: 'during' });
  for (const phrase of ['玩家已经失去耐心，急于退出游戏', '玩家连点了三次，显然很失望', '玩家挫败', '玩家感到沮丧', '听到操作音效', 'arbitrary annotation']) {
    const current = structuredClone(clean);
    current.occurrences[0].observations[1].state = phrase;
    const result = behavior(current);
    assert.deepEqual(result.entries[0].observations, expected);
    assert.equal(result.entries[0].observedCount, 2);
    assert.equal(JSON.stringify(result).includes(phrase), false);
    assert.ok(result.entries[0].questions.some(note => note.includes('未经独立核实')));
  }
  const modified = structuredClone(events);
  modified.sources.elements.description = '未经核实的物料说明';
  modified.sources.note = '未经核实的来源';
  modified.entries[0].clip.note = '未经核实的区间';
  modified.entries[0].title = '上游标题未经复核';
  modified.entries[0].observations[1].state = '上游内容未经复核';
  const alternate = contextFor(video, { ...inputs, events: { ...inputs.events, text: JSON.stringify(modified) } }, timeline);
  assert.deepEqual(behaviorMaterial(reply(clean), alternate, seen), baseline);
  const frames = { ...feedback, observations: feedback.observations.map(({ frame }) => ({ frame })) };
  assert.deepEqual(feedbackMaterial(reply(frames), alternate, seen, { audio }), visual(frames));
  const extra = behavior({ ...clean, occurrences: [occurrence('EV001', 0, 2), second] });
  assert.equal(extra.entries[0].observations[0].phase, 'supplemental');
});

test('feedback keeps genuine questions and limits assertions to scoped frame references and topic prompts', () => {
  for (const phrase of ['游戏根本不提供操作反馈', '游戏没有反馈', '游戏反馈为零', '游戏完全不给反馈', '这三帧未见明显动画',
    '采样画面中没有明显特效', '游戏无任何音效', '是不是游戏根本没做任何反馈？', '切换时有没有音效？游戏完全不给反馈']) {
    const current = structuredClone(feedback);
    current.observations[1].state = phrase;
    current.questions = ['这次切换有无动画？', phrase];
    const answer = { entries: [current], questions: ['切换时有没有音效？', phrase, 'sound'] };
    const result = feedbackMaterial(JSON.stringify(answer), context, seen, { audio });
    assert.equal(result.questions[0], '切换时有没有音效？');
    assert.equal(result.entries[0].questions[0], '这次切换有无动画？');
    assert.equal(result.entries[0].observations.length, 3);
    assert.equal(result.entries[0].channels.animation.status, 'reported');
    assert.equal(result.entries[0].channels.effect.status, 'unconfirmed');
    assert.equal(JSON.stringify(result).includes(phrase), false);
    const unknown = visual({ ...current, changes: {} });
    assert.ok(Object.values(unknown.entries[0].channels).every(channel => channel.status === 'unconfirmed'));
  }
});

test('sliding RMS matches an exhaustive scan at every sample including split peaks, ties and the final complete window', () => {
  const measure = (pcm, timeUs, startUs, endUs) => alignAudio({ evidence: [] }, { timeUs, clip: { startUs, endUs } }, pcm).loudest;
  const split = Buffer.alloc(2 * 16000);
  for (let i = 12848; i < 13072; i++) split.writeInt16LE(26214, 2 * i);
  for (let i = 14240; i < 14560; i++) split.writeInt16LE(18022, 2 * i);
  const result = measure(split, 800000, 0, 1000000);
  let peak = 0;
  let earliest;
  for (let start = 8800; start <= 15680; start++) {
    let sum = 0;
    for (let i = start; i < start + 320; i++) sum += split.readInt16LE(i * 2) ** 2;
    if (sum > peak) {
      earliest = start;
      peak = sum;
    }
  }
  assert.equal(result.startUs, Math.round(earliest * 62.5));
  assert.equal(result.rmsDbfs, Math.round(100 * Math.log10(peak / 320 / 32768 ** 2)) / 10);
  assert.equal(result.startUs, 797000);
  assert.equal(result.startOffsetUs, -3000);
  const tail = Buffer.alloc(2 * 16000);
  tail.fill(64, 15920 * 2);
  const end = measure(tail, 960000, 0, 1000000);
  assert.deepEqual([end.startUs, end.endUs, end.startOffsetUs], [980000, 1000000, 20000]);
  assert.equal(measure(tail, 960000, 0, 995000), undefined);
  assert.equal(measure(tail, 999999, 980001, 1000000), undefined);
  assert.equal(measure(tail, 999999, 980000, 1000000).startUs, 980000);
  assert.equal(measure(tail, 200000, 0, 1000000), undefined);
  assert.equal(measure(Buffer.alloc(638, 20), 0, 0, 1000000), undefined);
  assert.equal(measure(Buffer.alloc(640, 20), 0, 0, 20000).startUs, 0);
  assert.equal(measure(Buffer.alloc(642, 20), 0, 1, 20063).startUs, 63);
});

test('normalized audio and video share the container clock for shifted audio, delayed video and the last video frame', async t => {
  const dir = await sandbox(t);
  await rm(config.soundClassifier);
  for (const [name, origin, videoDelay, audioDelay, frame, localStart, localEnd] of [
    ['late-sound', 0, 0, 0.3, 20, 0.5, 0.52],
    ['shift', 2, 0, 0.3, 20, 0.5, 0.52],
    ['late-video', 1, 0.2, 0, 15, 0.8, 0.82],
    ['last-frame', 0, 0, 0, 24, 0.995, 1],
  ]) {
    const path = join(dir, name + '.mp4');
    await promisify(execFile)('ffmpeg', ['-v', 'error', '-nostdin', '-itsoffset', String(videoDelay), '-f', 'lavfi', '-i',
      'color=c=black:s=96x96:r=25:d=1', '-itsoffset', String(audioDelay), '-f', 'lavfi', '-i',
      "aevalsrc='if(between(t," + localStart + ',' + localEnd + "),0.8*sin(2*PI*1000*t),0)':s=16000:d=1",
      '-c:v', 'libx264', '-fps_mode', 'passthrough', '-c:a', 'alac', '-output_ts_offset', String(origin), path]);
    const times = await videoFrameTimes(path, signal);
    const durationMs = 1000 + Math.max(videoDelay, audioDelay) * 1000;
    const { audio, pcm } = await feedbackAudio(path, dir, durationMs, signal);
    const timeUs = times[frame];
    assert.equal(times[0], videoDelay * 1000000);
    assert.equal(timeUs, frame === 24 ? 960000 : 800000);
    assert.equal(audio.classification, 'failed');
    assert.equal(audio.transcription, 'failed');
    const peak = alignAudio(audio, { timeUs, clip: { startUs: 0, endUs: durationMs * 1000 } }, pcm).loudest;
    if (frame === 24) {
      assert.equal(times.length, 25);
      assert.equal(peak.startUs, 980000);
      assert.equal(peak.endUs, 1000000);
      assert.equal(peak.rmsDbfs, -11);
      const last = { ...events.entries[0], timeUs, clip: { startUs: 0, endUs: 1000000 },
        observations: [{ phase: 'before', frame: 23, timeUs: times[23] }, { phase: 'during', frame, timeUs }] };
      const film = { id, durationMs, sourceSha256: digest };
      const timed = { ...inputs,
        elements: { ...inputs.elements, text: JSON.stringify({ ...JSON.parse(inputs.elements.text), durationMs }) },
        events: { ...inputs.events, text: JSON.stringify({ ...events, durationMs, entries: [last] }) } };
      const observed = new Map([[23, times[23]], [24, times[24]]]);
      const entry = { eventId: last.id, observations: [{ frame: 23 }, { frame: 24 }], changes: {}, questions: [] };
      const material = feedbackMaterial(reply(entry), researchContext(film, timed, times, [{ ...chapters[0], endMs: durationMs }]), observed, { audio, pcm });
      assert.deepEqual(material.entries[0].audio.loudest, peak);
      assert.equal(material.entries[0].channels.animation.status, 'unconfirmed');
      last.clip.endUs = timeUs;
      timed.events.text = JSON.stringify({ ...events, durationMs, entries: [last] });
      assert.throws(() => researchContext(film, timed, times, [{ ...chapters[0], endMs: durationMs }]), /时码/);
    } else {
      assert.equal(peak.startUs, 800000);
      assert.equal(peak.startOffsetUs, 0);
    }
  }
});
