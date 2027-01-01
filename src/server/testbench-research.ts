import type { EventEntry, EventMaterial, TestbenchVideo, VideoSegment } from '../contracts.js';
import type { BehaviorEntry, BehaviorMaterial, FeedbackEntry, FeedbackMaterial, ResearchAudio } from '../research.js';
import { behaviorKinds, visualChannels } from '../research.js';
import { parseResearchAnswer } from './research-json.js';
import { InputError, parseRecord, record } from './process.js';
import type { MaterialSources } from './testbench-materials.js';
import { eventInputs } from './testbench-events.js';
import { alignAudio } from './testbench-feedback-audio.js';

type Timeline = (number | undefined)[];
type Sample = BehaviorEntry['observations'][number];
const strategy = `先用 OMP 的 read 完整读取 INDEX.md 和每份选定的物料，长文件按 page 续读。分段用于定位，图鉴用于核对同屏个体，界面信息用于核对原文。事件编号只在选定版本内有效。事件标题与画面描述是未经独立核实的模型文字，不能据此认定操作、意图、胜负或因果。保留上下游的分歧。
逐段回看 upload.mp4，核对关键事件的 during 帧及其前后画面。按帧号读取如 {"path":"upload.mp4:16"}，或用 times 多点、range 小步长在变化附近补帧，每批不超过 12 帧。按实际返回的帧号记录采样位置，不要反复索取同一帧。单帧只证明采样时刻的画面，稀疏采样不能证明中间的过程。\n`;

export const researchPrompts = {
  behavior: strategy + `追踪可观察的尝试、停留、重复操作、重试和探索路径。依据位置、可见操作指示、路线分叉、返回或重置前后的状态选择证据帧。比较同类片段，区分连续动作和新的尝试。重复读取或一次动作的多帧只作一份证据。重试须能找到前一次尝试、重置和再次尝试的画面。探索路径按时间列出途经位置的事件和证据帧。
无法从画面确定按键、动机或情绪。观察片段数不等同于输入次数。别把停留写成困惑、重复写成挫败。可能的解释仅写入 hypotheses，注明其他可能。证据不足时只提问题。`,
  feedback: strategy + `逐事件比较前、中、后帧的动画、特效、镜头、界面和状态变化，区分对象移动与镜头运动，关注转瞬即逝的变化。每个确认的通道选择能看清差异的两帧。声音由系统按原片时间轴另行核对，不得从画面猜测音效或断言同步、因果或响应延迟。未确认的通道留空。采样画面中未见反馈不能推论游戏没有反馈。`,
};

export function researchFormat(type: keyof typeof researchPrompts) {
  const shared = `只返回 JSON，文字用简体中文。完整读取目录、所有输入文件和原片后，按下列结构输出。示例编号仅占位。eventId 必须来自本次关键事件。observations 按时间递增，frame 只填本次 read 成功返回的实际不同帧号，包含该事件的 during 帧。每帧只填 frame，不填写画面说明。系统将核对每个帧号并关联已选事件。不得自填时码、计数、路径、声音或心理结论。最多 50 条、共 150 个不同证据帧。questions 只填待核对的主题数组，可用 ${Object.keys(questionTopics).join('、')}，无疑问填 []。未确认时可返回 {"entries":[],"questions":["coverage"]}。\n`;
  if (type === 'behavior') return shared + `{"entries":[{"kind":"attempt","occurrences":[{"eventId":"EV001","observations":[{"frame":1},{"frame":2}]}],"hypotheses":[],"questions":[]}],"questions":[]}
kind 用 attempt 尝试、dwell 停留、repeat 重复操作、retry 重试、exploration 探索路径。每个 occurrence 至少两帧，关联一个事件。前两类各一段，后三类至少两段，按时间排列，互不重叠。同一类内不能复用事件或证据帧。retry 首段是初次尝试，后续每段另填 resetFrame 指向本段中早于 during 的重置画面。hypotheses 仅列推测字符串，不能作为观察或次数依据。`;
  return shared + `{"entries":[{"eventId":"EV001","observations":[{"frame":1},{"frame":2}],"changes":{"animation":[1,2]},"questions":[]}],"questions":[]}
每个事件至多一条。仅引用其 clip 窗口内的帧。changes 的键限 animation 动画、effect 特效、camera 镜头、interface 界面、state 状态变化。值为 observations 中先后两帧的编号，须覆盖事件时刻或在其后。未能确认变化时省略该键，全部未确认写 {}。不要声称游戏缺少反馈。`;
}

function invalid(reason: string): never {
  throw new InputError('研究记录无效。' + reason);
}

function fields(value: unknown, keys: string[]) {
  const row = record(value);
  if (!row || Object.keys(row).some(key => !keys.includes(key))) invalid('请只填写指定字段。');
  return row;
}

function text(value: unknown) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) invalid('请填写有效文字。');
  return value.trim();
}

function list(value: unknown, limit = 50): unknown[] {
  if (!Array.isArray(value) || value.length > limit) invalid('请检查数组格式及条目数量。');
  return value;
}

const questionTopics = {
  coverage: '是否需要补取画面核对变化？',
  input: '是否有输入记录佐证操作方式和次数？',
  retry: '能否确认重置后出现了新的尝试？',
  path: '能否确认各位置之间的实际路线？',
  dwell: '首末采样之间是否持续停留？',
  intent: '是否有玩家自述可以核对动机或感受？',
  animation: '采样窗口内是否出现动画变化？',
  effect: '采样窗口内是否出现特效？',
  camera: '采样窗口内是否出现镜头变化？',
  interface: '采样窗口内是否出现界面变化？',
  state: '采样窗口内是否出现状态变化？',
  sound: '能否从原始音轨核对事件附近的音效？',
  source: '现有证据能否区分线索来源？',
  other: '还有待核对的问题，详见模型回复原文。',
};

function questionsFor(value: unknown) {
  const result = new Set<string>();
  for (const item of list(value)) {
    const input = text(item);
    if (Object.hasOwn(questionTopics, input)) result.add(questionTopics[input as keyof typeof questionTopics]);
    else if (/^(?:(?:这次|此次|该|本次)?(?:事件|切换|操作|变化|采样)(?:时|后|前|中)?)?(?:有没有|有无|是否有|能否确认)(?:明显的?)?(?:音效|声音|动画|特效|镜头变化|界面变化|状态变化|反馈|输入记录)[？?]$/.test(input)) {
      result.add(input);
    } else if (/音效|音轨|声音|音源|配乐|对白/.test(input)) result.add(questionTopics.sound);
    else if (/操作|输入|按键|点击/.test(input)) result.add(questionTopics.input);
    else if (/路线|路径|返回/.test(input)) result.add(questionTopics.path);
    else if (/采样|画面|反馈/.test(input)) result.add(questionTopics.coverage);
    else result.add(questionTopics.other);
  }
  return [...result];
}

export function researchSources(video: TestbenchVideo, materials: MaterialSources) {
  for (const key of ['events', 'segments', 'elements', 'interface']) {
    const item = materials[key];
    if (!item && key === 'interface') continue;
    if (!item?.id || !Number.isSafeInteger(item.version) || item.version < 1) invalid('缺少有效的上游物料编号或版本。');
  }
  const data = parseRecord(materials.events?.text);
  const sources = record(data?.sources);
  if (data?.schemaVersion !== 1 || data.type !== 'events' || typeof data.sourceSha256 !== 'string'
    || !/^[a-f0-9]{64}$/.test(data.sourceSha256) || data.videoId !== video.id || data.durationMs !== video.durationMs
    || !Array.isArray(data.entries) || data.entries.length > 50 || !sources) invalid('关键事件记录与原片不符。');
  for (const key of ['segments', 'elements', 'interface']) {
    const selected = materials[key];
    const source = record(sources[key]);
    if (key === 'interface' && !selected && sources[key] === undefined) continue;
    if (!selected || source?.materialId !== selected.id || source.version !== selected.version) {
      invalid('请选用关键事件所依据的同一版分段、图鉴与界面物料。未使用界面时请留空。');
    }
    if (key !== 'segments') {
      const catalog = parseRecord(selected.text);
      if (catalog?.schemaVersion !== 1 || catalog.type !== key || catalog.videoId !== video.id
        || catalog.durationMs !== video.durationMs || !Array.isArray(catalog.entries)
        || (catalog.sourceSha256 !== undefined && catalog.sourceSha256 !== data.sourceSha256)) invalid('上游识别物料与录像不符。');
    }
  }
  return data as unknown as EventMaterial;
}

export function researchContext(video: TestbenchVideo, materials: Parameters<typeof eventInputs>[1], timeline: Timeline, segments: VideoSegment[]) {
  const data = researchSources(video, materials);
  if (data.sourceSha256 !== video.sourceSha256) invalid('关键事件记录与本次录像摘要不符。');
  const catalog = eventInputs(video, materials, segments, data.sourceSha256);
  function checkReferences(refs: EventEntry['elements'], names: Map<string, string>) {
    if (!Array.isArray(refs) || refs.some(ref => !ref || !names.has(ref.id) || names.get(ref.id) !== ref.name)
      || new Set(refs.map(ref => ref.id)).size !== refs.length) invalid('关键事件中的图鉴或界面引用与所选版本不符。');
  }
  const events = new Map<string, EventEntry>();
  const durationUs = video.durationMs * 1000;
  for (const event of data.entries) {
    if (!event || event.id !== 'EV' + String(events.size + 1).padStart(3, '0') || !Array.isArray(event.observations)
      || !Number.isSafeInteger(event.clip?.startUs) || !Number.isSafeInteger(event.clip.endUs)
      || event.clip.startUs < 0 || event.clip.endUs > durationUs) invalid('关键事件编号或回看区间无效。');
    const anchors = event.observations.filter(item => item?.phase === 'during');
    if (anchors.length !== 1 || anchors[0].timeUs !== event.timeUs || event.observations.length < 2
      || event.observations.some((item, index) => !item || !Number.isSafeInteger(item.frame) || !Number.isSafeInteger(item.timeUs)
        || !['before', 'during', 'after'].includes(item.phase) || timeline[item.frame] !== item.timeUs || item.timeUs < event.clip.startUs || item.timeUs >= event.clip.endUs
        || (index > 0 && event.observations[index - 1].timeUs >= item.timeUs))) invalid('关键事件时码与原片不符。');
    const phases = event.observations.map(item => item.phase).join(',');
    if (phases !== 'before,during,after' && !(phases === 'during,after' && anchors[0].frame === 0)
      && !(phases === 'before,during' && anchors[0].frame === timeline.length - 1)) invalid('关键事件阶段与原片边界不符。');
    checkReferences(event.elements, catalog.elements);
    checkReferences(event.interface, catalog.ui);
    const first = event.observations[0];
    const last = event.observations.at(-1)!;
    const expected = segments.flatMap(({ startMs, endMs, title }, index) => startMs * 1000 <= last.timeUs && endMs * 1000 > first.timeUs
      ? [{ index: index + 1, title }] : []);
    if (!event.elements.length || !Array.isArray(event.segments) || expected.length !== event.segments.length
      || expected.some(({ index, title }, i) => event.segments[i]?.index !== index || event.segments[i].title !== title)) {
      invalid('关键事件中的元素或分段引用不完整。');
    }
    events.set(event.id, event);
  }
  const sources = { ...catalog.sources, events: { materialId: materials.events.id, version: materials.events.version } };
  return { video, events, sources, timeline, sourceSha256: data.sourceSha256 };
}

type Context = ReturnType<typeof researchContext>;

function reader(reply: string, context: Context, observed: ReadonlyMap<number, number>) {
  const { events, video, sources, timeline } = context;
  let value;
  try { value = parseResearchAnswer(reply); } catch { invalid('请返回 JSON 对象。'); }
  const answer = fields(value, ['entries', 'questions']);
  if (!observed.size) invalid('未取得可定位的原片画面。');
  for (const [frame, timeUs] of observed) {
    if (!Number.isSafeInteger(frame) || !Number.isSafeInteger(timeUs) || timeline[frame] !== timeUs
      || timeUs < 0 || timeUs >= video.durationMs * 1000) invalid('本次取帧时码与原片不符。');
  }
  const used = new Set<number>();
  function read(row: Record<string, unknown>) {
    const event = events.get(text(row.eventId));
    if (!event) invalid('未知的关键事件编号。');
    const anchor = { id: event.id, timeUs: event.timeUs,
      frame: event.observations.find(item => item.phase === 'during')!.frame };
    const pending: string[] = [];
    const samples = list(row.observations, 150).map((value): Sample => {
      const item = fields(value, ['frame', 'state']);
      const frame = item.frame;
      if (typeof frame !== 'number' || !observed.has(frame)) {
        invalid(event.id + ' 的证据帧缺少本次取帧记录。' + (typeof frame === 'number' ? '请核对帧 ' + frame + '。' : 'frame 须填整数帧号。'));
      }
      if (used.add(frame).size > 150) invalid('证据帧过多。');
      const reference = event.observations.find(sample => sample.frame === frame);
      if (item.state !== undefined && text(item.state) !== reference?.state) {
        pending.push('帧 ' + frame + ' 的补充描述未经独立核实，需回看原片。');
      }
      return { eventId: event.id, frame, timeUs: observed.get(frame)!, phase: reference?.phase ?? 'supplemental' };
    });
    if (samples.some((sample, i) => i > 0 && (sample.frame <= samples[i - 1].frame || sample.timeUs <= samples[i - 1].timeUs))) {
      invalid('同一段证据须按时间递增，重复帧不能计作重复操作。');
    }
    if (samples.length && !samples.some(sample => sample.frame === anchor.frame)) {
      invalid('缺少对应事件的发生帧。' + event.id + ' 须包含帧 ' + anchor.frame + '。');
    }
    return { anchor, samples, pending };
  }
  const base = { schemaVersion: 2 as const, evidenceScope: 'sampledFrames' as const, modelAssessment: 'unverified' as const,
    videoId: video.id, sourceSha256: context.sourceSha256, durationMs: video.durationMs, sources,
    sampledFrames: observed.size, questions: questionsFor(answer.questions) };
  return { rows: list(answer.entries), base, read };
}

export function behaviorMaterial(reply: string, context: Context, observed: ReadonlyMap<number, number>): BehaviorMaterial {
  const { rows, base, read } = reader(reply, context, observed);
  const entries: BehaviorEntry[] = [];
  const seen = new Set<string>();
  for (const value of rows) {
    const row = fields(value, ['kind', 'occurrences', 'hypotheses', 'questions']);
    if (typeof row.kind !== 'string' || !Object.hasOwn(behaviorKinds, row.kind)) invalid('未知的行为类别。');
    const kind = row.kind as BehaviorEntry['kind'];
    const observations: Sample[] = [];
    const questions = questionsFor(row.questions);
    const occurrences: BehaviorEntry['occurrences'] = [];
    const multiple = kind !== 'attempt' && kind !== 'dwell';
    let sufficient = true;
    for (const item of list(row.occurrences, multiple ? 50 : 1)) {
      const needsReset = kind === 'retry' && occurrences.length > 0;
      const part = fields(item, ['eventId', 'observations', ...(needsReset ? ['resetFrame'] : [])]);
      const { samples, anchor, pending } = read(part);
      questions.push(...pending);
      if (samples.length < 2) sufficient = false;
      if (!samples.length) continue;
      const first = samples[0];
      const last = samples.at(-1)!;
      if (observations.length && observations.at(-1)!.timeUs >= first.timeUs) invalid('重复或重叠的片段不能分别计次。');
      const reset = samples.find(sample => sample.frame === part.resetFrame);
      if (needsReset && (!reset || reset.timeUs >= anchor.timeUs)) invalid('重试须在再次尝试前举证重置画面。');
      occurrences.push({ event: anchor, frames: samples.map(sample => sample.frame), spanUs: last.timeUs - first.timeUs,
        ...(reset ? { resetFrame: reset.frame } : {}) });
      observations.push(...samples);
    }
    const hypotheses = list(row.hypotheses).map(text);
    if (!sufficient || occurrences.length < (multiple ? 2 : 1)) {
      base.questions.push(behaviorKinds[kind] + '的独立画面证据不足，需补取不同时间的画面。', ...questions);
      continue;
    }
    for (const { frame } of observations) {
      const key = kind + ':' + frame;
      if (seen.has(key)) invalid('同类行为不能重复使用同一帧计次。');
      seen.add(key);
    }
    const clip = { startUs: Math.max(0, observations[0].timeUs - 1_000_000),
      endUs: Math.min(base.durationMs * 1000, observations.at(-1)!.timeUs + 1_000_000) };
    entries.push({ id: '', kind, occurrences, observedCount: occurrences.length, observations, clip,
      hypotheses, questions });
  }
  entries.sort((a, b) => a.observations[0].timeUs - b.observations[0].timeUs || a.kind.localeCompare(b.kind));
  entries.forEach((entry, index) => { entry.id = 'B' + String(index + 1).padStart(3, '0'); });
  if (!entries.length && !base.questions.length) base.questions.push('尚未确认可独立举证的行为片段。');
  return { ...base, type: 'behavior', entries };
}

const channelKeys = Object.keys(visualChannels) as (keyof typeof visualChannels)[];

export function feedbackMaterial(reply: string, context: Context, observed: ReadonlyMap<number, number>,
  sound: { audio: ResearchAudio; pcm?: Buffer }): FeedbackMaterial {
  const { rows, base, read } = reader(reply, context, observed);
  const byEvent = new Map<string, Record<string, unknown>>();
  for (const value of rows) {
    const row = fields(value, ['eventId', 'observations', 'changes', 'questions']);
    const id = text(row.eventId);
    if (!context.events.has(id) || byEvent.has(id)) invalid('关键事件编号未知或重复。');
    byEvent.set(id, row);
  }
  const effects = new Set(sound.audio.evidence.filter(item => item.kind === 'sound').map(item => item.id));
  const entries = [...context.events.values()].map((event, index): FeedbackEntry => {
    const row = byEvent.get(event.id) ?? { eventId: event.id, observations: [], changes: {}, questions: [] };
    const { anchor, samples, pending } = read(row);
    const questions = [...questionsFor(row.questions), ...pending];
    const frames = new Set(samples.map(sample => sample.frame));
    for (const sample of samples) {
      if (sample.timeUs < event.clip.startUs || sample.timeUs >= event.clip.endUs) {
        invalid('反馈画面超出对应事件的回看区间。请核对 ' + event.id + ' 的帧 ' + sample.frame + '。');
      }
    }
    const changes = fields(row.changes, channelKeys);
    const complete = event.observations.every(item => frames.has(item.frame));
    if (!complete) questions.push('事件前后采样不足，未确认的通道需补帧核对。');
    const channels = {} as FeedbackEntry['channels'];
    for (const key of channelKeys) {
      const pair = changes[key];
      if (pair === undefined) {
        channels[key] = { status: complete ? 'unconfirmed' : 'insufficient' };
        continue;
      }
      if (!Array.isArray(pair) || pair.length !== 2 || !frames.has(pair[0]) || !frames.has(pair[1])
        || pair[0] >= pair[1] || pair[1] < anchor.frame) invalid('通道变化须引用该事件中可核对的前后两帧。');
      channels[key] = { status: 'reported', frames: [pair[0], pair[1]] };
    }
    const audio = alignAudio(sound.audio, event, sound.pcm);
    if (!audio.cues.some(cue => effects.has(cue.id))) {
      questions.push('该窗口的音效尚待核对。');
    }
    const { startUs, endUs } = event.clip;
    return { id: 'F' + String(index + 1).padStart(3, '0'), event: anchor, clip: { startUs, endUs },
      observations: samples, channels, audio, questions };
  });
  if (!entries.length) base.questions.push('选定版本未记录关键事件，暂无法逐事件核对反馈。');
  return { ...base, type: 'feedback', audio: sound.audio, entries };
}
