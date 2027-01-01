import type { EventEntry, EventMaterial, EventObservation, TestbenchMaterialSummary, TestbenchVideo, VideoSegment } from '../contracts.js';
import type { OmpMaterialAccess } from './omp.js';
import { parseResearchAnswer } from './research-json.js';
import { InputError, parseRecord, record } from './process.js';

type Source = TestbenchMaterialSummary & { text: string };
type Timeline = (number | undefined)[];
const limit = 50;
const unverified = 'unverified_model_text';

function eventStatus(): Pick<EventEntry, 'titleStatus' | 'verification'> {
  return {
    titleStatus: unverified,
    verification: { frameTimes: 'checked', referenceIds: 'checked', input: 'unknown', causality: 'unknown', outcome: 'unknown' },
  };
}

export const eventUsage = '按物料 ID 和事件编号引用，元素与界面编号只适用于 sources 中的对应版本。'
  + 'verification 仅核对帧号与时码、引用编号是否存在。title 和 observations 中的 state 均为待核实的模型转述，'
  + 'sampled 只记录离散采样时刻的状态，不能填补帧间过程；continuous 仅表示局部连续取帧。'
  + '不能据此认定对象身份、输入、因果或胜负。hypotheses 是推测，questions 是未决问题。'
  + '采纳结论前须回看原片并列出能直接支持结论的物料 ID、事件编号、帧号及可见依据。证据不足时保留为未知或推测。';

export function eventTextForRead(text: string) {
  const material: EventMaterial = JSON.parse(text);
  for (const entry of material.entries) {
    Object.assign(entry, eventStatus());
    for (const item of entry.observations) item.stateStatus = unverified;
  }
  return JSON.stringify(material, null, 2);
}

const eventIntro = `制作关键事件记录。先完整读取 INDEX.md 和列出的每份物料，长文件按提示用 page 续读。分段只作粗定位，图鉴只作身份线索。核对本版本编号、外观、位置和数量，区分同屏相似个体。如有界面与教学信息，核对当时的页面、文字与反馈。`;
const eventConclusion = `按先后拆开不同变化。分别写发生前、发生时、发生后的可见状态，交代哪些对象仍在，哪些已看不到。对照相似片段，既看重复现象也找反例，逐次独立举证。标题和状态只描述可见变化。不把先后、共现、消失、转场或图标当作因果或胜负的证明。输入动作、触发条件、意图和结果未经证实时只列为推测或未决问题。缺图先补取，仍无法确认就保留疑点，不要填补空白。`;
const legacySampling = `用 OMP 的 read 回看 upload.mp4。覆盖全片，按分段寻找对象接近、分离、形态或数量变化、提示变化、短暂特效和场景切换。先用 times 分批选点，再把重要变化前后的窗口向两侧展开，必要时跨越粗分段边界。用小数秒连续取帧，例如 {"path":"upload.mp4","range":{"start":"1.1s","end":"1.6s","step":"0.05s"}}，每批最多 12 帧。根据返回的实际帧号缩小范围，用 {"path":"upload.mp4:16"} 这样的帧号逐帧补齐缺口。记下看过的位置，避免重复取图。不要只看整数秒或单帧。`;
const sampling = `用 OMP 的 read 回看 upload.mp4。先用 times 分批覆盖全片，必要时跨越粗分段边界。优先选择有助于理解实际玩法、可重复对照的变化，分别记录各次出现的位置与反例。普通位置、数量、提示或场景对比用 sampled，只写前、中、后三个采样点各自可见的内容。不要把相隔较远的采样点逐帧连起来。
仅对碰撞、消失、瞬时反馈等用 continuous。先定位变化，再用帧号在变化附近连续取帧，优先使用紧邻的三帧。用 {"path":"upload.mp4","frames":[15,16,17]} 一批读完所需帧号，每批最多 12 帧，可同时补多个局部窗口。记下实际帧号，避免重复取图。`;

export const eventPrompt = [eventIntro, sampling, eventConclusion].join('\n\n');

export function eventPromptForRun(prompt: string) {
  return prompt === [eventIntro, legacySampling, eventConclusion].join('\n\n') ? eventPrompt : prompt;
}

export function eventFormat(durationMs: number, last: number) {
  return `必须用 OMP 的 read 完整读取目录与选定物料，并从本次 ${durationMs} 毫秒录像实际取帧。仅返回 JSON 对象，描述用简体中文。
{"events":[{"evidenceMode":"sampled","title":"三个采样点的对象位置","elementIds":["E01"],"interfaceIds":[],"before":{"frame":0,"state":"圆形在左侧"},"during":{"frame":8,"state":"圆形在中央"},"after":{"frame":20,"state":"圆形在右侧"},"hypotheses":[],"questions":[]}]}
示例编号只占位。elementIds 至少一个，限本次图鉴确有且相关的编号。interfaceIds 只用选定界面物料的相关编号，无关联或未选填 []。勿自行填写事件编号、时码、版本或图片。
frame 仅填 read 成功返回的整数帧号（0 到 ${last}），按时间严格递增。仅当 during 是首帧可将 before 写为 null，仅当 during 是末帧可将 after 写为 null。至少两帧。不要把漏取当作片头片尾。
每条必须选 evidenceMode。普通对比用 sampled，仅须实际取到 before、during、after 引用的采样帧。只描述各点状态，不能宣称帧间动作、持续过程、精确触发时刻或因果。用“该帧未见”表达单帧状态。
碰撞、消失、短暂闪烁、瞬时反馈等必须用 continuous，局部窗口从 before 到 after 每帧都要读到。优先用变化附近相邻三帧，按帧号批量 read 如 {"path":"upload.mp4","frames":[15,16,17]}，每批最多 12 帧。无需补齐大段间隔。证据不足时只保留确实可见的采样点状态，推测另列。
title 和 state 只转述该帧可见的内容。看到按键提示或结算字样时，只记录原文和位置，不能推断实际输入、胜负或因果。不得自行填写核验状态。因果推测写入 hypotheses，未决问题写入 questions，各为字符串数组，没有填 []。最多 ${limit} 个事件。取帧后未确认有关联元素的关键变化，返回 {"events":[]}。`;
}

function invalid(reason: string): never {
  throw new InputError('关键事件记录无效。' + reason);
}

function missingRanges(first: number, last: number, sorted: number[]) {
  let next = first;
  const ranges: string[] = [];
  for (const number of sorted) {
    if (number < next) continue;
    if (number > last) break;
    if (number > next) ranges.push(next === number - 1 ? String(next) : next + '–' + (number - 1));
    next = number + 1;
  }
  if (next <= last) ranges.push(next === last ? String(next) : next + '–' + last);
  return ranges.length > 10 ? ranges.slice(0, 10).join('、') + ' 等共 ' + ranges.length + ' 处' : ranges.join('、');
}

export function trackEventReads(access?: OmpMaterialAccess, name = '关键事件记录') {
  function rejectRead(reason: string): never { throw new InputError(name + '无效。' + reason); }
  if (!access) rejectRead('缺少本次工作区。');
  const pages = new Map<string, { total: number; seen: Set<number> }>();
  return {
    paths: access.paths,
    onRead(event: Parameters<OmpMaterialAccess['onRead']>[0]) {
      access.onRead(event);
      if (!event.success || !event.page || !event.pages) return;
      const file = pages.get(event.path) ?? { total: event.pages, seen: new Set<number>() };
      file.total = Math.max(file.total, event.pages);
      file.seen.add(event.page);
      pages.set(event.path, file);
    },
    verify() {
      const missing = access.paths.flatMap(path => {
        const file = pages.get(path);
        if (!file) return [path + '（尚未读取，请从第 1 页读到末页）'];
        const gaps = missingRanges(1, file.total, [...file.seen].sort((a, b) => a - b));
        return gaps ? [path + '（缺第 ' + gaps + ' 页，共 ' + file.total + ' 页）'] : [];
      });
      if (missing.length) rejectRead('请用 read 完整读取 ' + missing.join('、') + '。按 path 和 page 逐页补读。');
    },
  };
}

function fields(value: unknown, keys: string[]) {
  const row = record(value);
  if (!row || Object.keys(row).some(key => !keys.includes(key))) invalid('请只返回指定字段，勿自填时间、编号或路径。');
  return row;
}

function required(value: unknown) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) invalid('请填写非空文字。');
  return value.trim();
}

function strings(value: unknown) {
  if (!Array.isArray(value)) invalid('推测与未决问题须分别填写数组。');
  return value.map(required);
}

function source(material: Source) {
  return { materialId: material.id, version: material.version };
}

function catalog(material: Source, type: 'elements' | 'interface', video: TestbenchVideo) {
  const data = parseRecord(material.text);
  if (data?.schemaVersion !== 1 || data.type !== type || data.videoId !== video.id || data.durationMs !== video.durationMs
    || !Array.isArray(data.entries)) invalid('上游识别物料与录像不符。');
  const names = new Map<string, string>();
  for (const value of data.entries) {
    const row = record(value);
    const id = row?.id;
    if (typeof id !== 'string' || names.has(id) || !(type === 'elements' ? /^E\d+$/ : /^UI\d+$/).test(id)) {
      invalid('上游条目编号无效。');
    }
    names.set(id, required(row?.name));
  }
  return names;
}

function references(value: unknown, names: Map<string, string>, field: 'elementIds' | 'interfaceIds', issues: string[]) {
  if (!Array.isArray(value) || (field === 'elementIds' && !value.length) || new Set(value).size !== value.length) {
    issues.push(field + ' 须为不重复的编号数组，elementIds 至少一个。');
    return [];
  }
  return value.flatMap(id => {
    const name = names.get(id);
    if (name) return [{ id, name }];
    const label = typeof id === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(id) ? ' ' + id : '';
    issues.push(field + ' 引用的编号' + label + ' 不在本次选定的上游物料中。');
    return [];
  });
}

export function eventInputs(video: TestbenchVideo, materials: Record<string, Source>, segments: VideoSegment[], sourceSha256: string) {
  const elements = catalog(materials.elements, 'elements', video);
  const ui = materials.interface ? catalog(materials.interface, 'interface', video) : new Map<string, string>();
  const sources = { segments: source(materials.segments), elements: source(materials.elements),
    ...(materials.interface ? { interface: source(materials.interface) } : {}) };
  return { video, segments, elements, ui, sources, sourceSha256 };
}

export function samplingIssues(texts: string[]) {
  const issues: string[] = [];
  const claims = texts.map(text => text.replace(/(?:原文|文字|写着|显示|写有|提示为)[：:]?\s*[“「『"][^”」』"\n]+[”」』"]/gu, '')).join('\n');
  const inference = claims.match(/触发|导致|因此|因而|由于|从而|造成|引发|使得|按键使|按下后|精确时刻|恰在|首次(?:出现|亮起)|全程|一直|持续|始终|不间断|连续移动|逐帧|逐渐|一路|过程中|飞向|穿过|划过|滑向|移动到|移动至|向[左右上下前后]移动/);
  if (inference) issues.push('“' + inference[0] + '”超出采样点可见状态，去掉帧间过程和精确时刻，因果只写入 hypotheses。');
  const transient = claims.match(/碰撞|相撞|撞击|接触瞬间|相碰|碰到|撞上|消失|闪烁|闪现|闪过|闪了一下|一闪|一晃而过|瞬时|瞬间|短暂|立即|立刻|同时消除|被消除|爆炸/);
  if (transient) issues.push('“' + transient[0] + '”需要局部连续帧。可只写各帧状态（如该帧未见），或核对变化附近的相邻帧并用 continuous 重写前中后，不能只改模式。');
  return { issues, needsContinuous: Boolean(transient) };
}

function repairBatches(missing: Set<number>) {
  const frames = [...missing].sort((a, b) => a - b);
  const batches = [];
  for (let i = 0; i < frames.length; i += 12) {
    batches.push(JSON.stringify({ path: 'upload.mp4', frames: frames.slice(i, i + 12) }));
  }
  return batches.length ? '\n按需批量调用 read，每行一批，仅列未核实的帧号：\n' + batches.join('\n') : '';
}

export function eventMaterial(reply: string, inputs: ReturnType<typeof eventInputs>, timeline: Timeline,
  observed: ReadonlyMap<number, number>, attempt = { proposedEvents: false }): EventMaterial {
  const { video, segments, elements, ui, sources, sourceSha256 } = inputs;
  let answer: unknown;
  try { answer = parseResearchAnswer(reply); } catch { invalid('请返回 JSON 对象。'); }
  const rows = fields(answer, ['events']).events;
  if (!Array.isArray(rows)) invalid('请检查事件数量。');
  if (!rows.length && attempt.proposedEvents) invalid('补证不能清空首稿中的全部事件。');
  attempt.proposedEvents = rows.length > 0;
  if (rows.length > limit) invalid('请检查事件数量。');
  if (!observed.size && !rows.length) invalid('未取得带帧号的原片画面。');
  const durationUs = video.durationMs * 1000;
  const verified = new Set<number>();
  for (const [frame, timeUs] of observed) {
    if (Number.isSafeInteger(timeUs) && timeUs >= 0 && timeUs < durationUs && timeline[frame] === timeUs) verified.add(frame);
    else if (!rows.length) invalid('帧 ' + frame + ' 缺少与原片一致的本次取帧记录。');
  }
  const issues: string[] = [];
  const missing = new Set<number>();
  const keys = new Set<string>();
  function inspect(value: unknown, index: number) {
    const row = fields(value, ['evidenceMode', 'title', 'elementIds', 'interfaceIds', 'before', 'during', 'after', 'hypotheses', 'questions']);
    const mode = row.evidenceMode === undefined ? 'continuous' : row.evidenceMode;
    if (mode !== 'continuous' && mode !== 'sampled') invalid('evidenceMode 须为 sampled 或 continuous。');
    function observation(phase: EventObservation['phase']) {
      const { frame, state } = fields(row[phase], ['frame', 'state']);
      if (typeof frame !== 'number' || !Number.isSafeInteger(frame) || frame < 0 || frame >= timeline.length) {
        invalid(phase + ' 的证据帧号无效，限 0 到 ' + (timeline.length - 1) + '。');
      }
      return { phase, frame, state: required(state) };
    }
    const during = observation('during');
    const observations = [during];
    if (row.before !== null) observations.unshift(observation('before'));
    else if (during.frame !== 0) invalid('仅片头允许缺少前帧。');
    if (row.after !== null) observations.push(observation('after'));
    else if (during.frame !== timeline.length - 1) invalid('仅片尾允许缺少后帧。');
    if (observations.length < 2 || observations.some((item, i) => i > 0 && item.frame <= observations[i - 1].frame)) {
      invalid('请按顺序提供不同的前、中、后画面。');
    }
    const first = observations[0].frame;
    const last = observations.at(-1)!.frame;
    const title = required(row.title).normalize('NFC');
    const problems: string[] = [];
    const key = JSON.stringify([during.frame, title]);
    if (keys.has(key)) problems.push('同一帧的事件标题重复。');
    keys.add(key);
    const frames = observations.map(item => item.frame);
    const local = () => {
      for (let frame = Math.max(first, during.frame - 1); frame <= Math.min(last, during.frame + 1); frame++) {
        if (!verified.has(frame)) missing.add(frame);
      }
    };
    if (mode === 'sampled') {
      const sampling = samplingIssues([title, ...observations.map(item => item.state)]);
      problems.push(...sampling.issues);
      if (sampling.needsContinuous) local();
      const absent = frames.filter(frame => !verified.has(frame));
      if (absent.length) problems.push('采样点缺帧 ' + absent.join('、'));
      for (const frame of absent) missing.add(frame);
    } else {
      const present: number[] = [];
      for (let frame = first; frame <= last; frame++) {
        if (verified.has(frame)) present.push(frame);
        else if (last - first < 12) missing.add(frame);
      }
      if (present.length !== last - first + 1) {
        if (last - first < 12) problems.push('缺帧 ' + missingRanges(first, last, present));
        else {
          local();
          problems.push('连续证据有缺口。请改为 sampled 仅比较采样点，或缩至 ' + during.frame
            + ' 附近能看到瞬时变化的相邻帧，按新帧重写状态。补读列表只列该中心附近，勿补整段。');
        }
      }
    }
    const linked = {
      elements: references(row.elementIds, elements, 'elementIds', problems),
      interface: references(row.interfaceIds, ui, 'interfaceIds', problems),
    };
    if (problems.length) {
      issues.push('第 ' + (index + 1) + ' 条（' + first + '–' + last + '）' + problems.join(' '));
      return;
    }
    if (mode === 'continuous') {
      for (let frame = first + 1; frame <= last; frame++) {
        if (observed.get(frame)! <= observed.get(frame - 1)!) invalid('证据时码须严格递增。');
      }
    } else if (frames.some((frame, i) => i > 0 && observed.get(frame)! <= observed.get(frames[i - 1])!)) {
      invalid('证据时码须严格递增。');
    }
    return { observations, linked, title, mode, hypotheses: strings(row.hypotheses), questions: strings(row.questions) } as const;
  }
  const intervals = rows.flatMap((value, index) => {
    try {
      const event = inspect(value, index);
      return event ? [event] : [];
    } catch (error) {
      if (!(error instanceof InputError)) throw error;
      issues.push('第 ' + (index + 1) + ' 条 ' + error.message.replace(/^关键事件记录无效。/, ''));
      return [];
    }
  });
  if (issues.length) {
    invalid('请按下列条目修正。只用本会话与原片时码一致的帧，不要虚构帧号或清空事件。\n'
      + issues.join('\n') + repairBatches(missing));
  }
  const entries = intervals.map(({ observations: steps, title, mode, linked, hypotheses, questions }): EventEntry => {
    const observations = steps.map((step): EventObservation => ({ ...step, timeUs: observed.get(step.frame)!, stateStatus: unverified }));
    const during = observations.find(item => item.phase === 'during')!;
    const first = observations[0];
    const last = observations.at(-1)!;
    return {
      id: '', title, evidenceMode: mode, ...eventStatus(), timeUs: during.timeUs, ...linked,
      segments: segments.flatMap(({ startMs, endMs, title }, index) => startMs * 1000 <= last.timeUs && endMs * 1000 > first.timeUs
        ? [{ index: index + 1, title }] : []),
      observations, hypotheses, questions,
      clip: { startUs: Math.max(0, first.timeUs - 1_000_000), endUs: Math.min(durationUs, last.timeUs + 1_000_000) },
    };
  });
  entries.sort((a, b) => a.timeUs - b.timeUs || (a.title < b.title ? -1 : 1));
  entries.forEach((entry, index) => { entry.id = 'EV' + String(index + 1).padStart(3, '0'); });
  return { schemaVersion: 1, type: 'events', videoId: video.id, sourceSha256, durationMs: video.durationMs, sources, entries };
}
