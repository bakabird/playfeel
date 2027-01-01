import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createFrameReader } from '../../scripts/experiment-video-frames.mjs';
import type { EvidenceMaterial, RecognitionEntry, RecognitionMaterial, RecognitionObservation, TestbenchVideo } from '../contracts.js';
import { recordingDigest } from './archive.js';
import { InputError, record } from './process.js';
import { parseResearchAnswer } from './research-json.js';

type Kind = RecognitionMaterial['type'];
const maxEntries = 100;
const maxFrames = 100;

const strategy = `用 OMP 的 read 查看 upload.mp4。先按场景规划取帧。若有分段参考，先读目录和分段，把标题与摘要当作待核对的线索。
覆盖前、中、后段和短暂出现的画面。用 times 列表分批看不同位置，记录已经看过的帧号。发现新外观、提示或状态差异，再补看变化附近尚未看过的帧。避免反复取同一位置。
只记录本次看清的内容。每条选一张最能辨认特征的代表图，另列不同时刻的状态。区分不同场景，同一对象再次出现时沿用名称。两次采样之间的过程、因果、操作者和结果不能从单帧推出。
用简体中文描述。名称按可见特征或画面原文拟定。不要把惯例、分段措辞、相邻或同时出现当成功能或角色关系的证据。没有明文依据时 role 写“未知”。`;

export const recognitionPrompts = {
  elements: strategy + `

制作游戏元素图鉴。逐个核对可移动对象、固定物、地形与局部纹理、标记和特效。注意非角色区域、边界和短暂变化。
用颜色、轮廓、纹理、面部、数量和相对位置区分同屏对象。能独立辨认的对象或区域分别列项。跨场景不能确认身份时分别描述。记录各帧可见的形态、位置或表情差异，避免给对象预设阵营、用途或胜负含义。`,
  interface: strategy + `

提取界面与教学信息。逐项寻找教学、按键与操作提示、目标、数值、菜单控件、确认框和结算文字。特别查看边角、短暂覆盖层，以及高亮、选中、禁用、文字切换等不同状态。
每帧保留具体页面、位置和文字原文，包括大小写、标点、换行及按键名称。不要翻译、补写或改述原文。纯图标的 text 写 null，文字看不清写“未知”。teaching 仅摘录 text 中明确教给玩家的连续原文，没有或不确定写“未知”。`,
};

export function recognitionFormat(type: Kind, durationMs: number) {
  const fields = type === 'interface' ? ',"text":"画面原文","teaching":"未知"' : '';
  const original = type === 'interface'
    ? 'text 保留同帧完整原文，纯图标填 null，不能辨认填“未知”。teaching 仅限同帧 text 的连续原文或“未知”。'
    : '元素旁若有明确说明，可在对应观察中加 text 逐字转录。没有可辨认的同帧文字时 role 必须写“未知”。';
  return `使用 OMP 的 read 核对本次 ${durationMs} 毫秒录像。必须用带时间或帧号的 read 取图，如 {"path":"upload.mp4","times":["1s","3s"]}。概览图不能举证。
只返回 JSON 对象 {"entries":[{"name":"名称","appearance":"可辨认的外观","role":"未知","representativeFrame":0,"observations":[{"frame":0,"scene":"场景","position":"画面位置","state":"可见状态"${fields}}]}]}。
每项必须有至少一条观察。示例数字仅占位，frame 填本次 read 成功返回的实际整数帧号，不能填秒数、毫秒数或猜测帧号。representativeFrame 必须选自本条 observations。名称不能重复，同一条目内帧号不能重复。${original}
功能或角色关系不明写 "未知"。只有画面文字直接说明时，role 可改为 {"frame":0,"quote":"逐字引用的说明"}。本条须有该帧观察，引文须逐字摘自本次结果同一帧的 text，可以引用另一条目的转录。仅仅同屏不能证明角色关系，不能摘录“未知”占位符。只用指定字段。系统负责标记引文来源、编号、计算时码和保存截图。最多 ${maxEntries} 条、共 ${maxFrames} 个不同证据帧。`;
}

const failure = '识别结果无效。';

function invalid(reason: string): never {
  throw new InputError(failure + reason);
}

function fields(value: unknown, keys: string[]) {
  const row = record(value);
  if (!row || Object.keys(row).some(key => !keys.includes(key))) invalid('请检查 JSON 字段，勿自行填写编号、时码或图片路径。');
  return row;
}

function required(value: unknown, key: string, verbatim = false) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) invalid('缺少有效的 ' + key + '。');
  return verbatim ? value : value.trim();
}

const unknownLine = /^[^\S\r\n]*未知[^\S\r\n]*$/mu;

export function completeTranscript(text: string | null | undefined) {
  return typeof text === 'string' && !unknownLine.test(text) ? text.trim() : '';
}

function supportsQuote(text: string | null | undefined, quote: string) {
  return Boolean(typeof text === 'string' && completeTranscript(quote) && text.split(unknownLine).some(part => part.includes(quote)));
}

export function withholdUnsupportedQuotes(material: RecognitionMaterial) {
  let changed = false;
  const entries = new Map(material.entries.map(entry => [entry.id, entry]));
  for (const entry of material.entries) {
    const source = entry.role;
    if (source !== undefined && source !== '未知') {
      const target = entry.observations.find(item => item.frame === source.frame);
      const origin = source.sourceEntryId === undefined ? entry : entries.get(source.sourceEntryId);
      const observation = origin?.observations.find(item => item.frame === source.frame);
      if (!target || !observation || target.timeUs !== observation.timeUs || !supportsQuote(observation.text, source.quote)) {
        entry.role = '未知';
        changed = true;
      }
    }
    for (const item of entry.observations) {
      if (item.teaching !== undefined && item.teaching !== '未知' && !supportsQuote(item.text, item.teaching)) {
        item.teaching = '未知';
        changed = true;
      }
    }
  }
  return changed;
}

function resolveRoles(entries: RecognitionEntry[], roles: Map<RecognitionEntry, unknown>) {
  const transcripts = new Map<number, Map<string, string>>();
  for (const entry of entries) {
    for (const { frame, text } of entry.observations) {
      if (!text) continue;
      if (!transcripts.has(frame)) transcripts.set(frame, new Map());
      transcripts.get(frame)!.set(entry.id, text);
    }
  }
  let unknown = 0;
  for (const entry of entries) {
    const value = roles.get(entry);
    if (value === '未知') continue;
    const ref = record(value);
    if (ref && Object.keys(ref).length === 2 && typeof ref.frame === 'number' && typeof ref.quote === 'string') {
      const { frame, quote } = ref;
      const sameFrame = transcripts.get(frame);
      if (sameFrame && entry.observations.some(item => item.frame === frame)) {
        if (supportsQuote(sameFrame.get(entry.id), quote)) {
          entry.role = { frame, quote };
        } else {
          for (const [sourceEntryId, text] of sameFrame) {
            if (supportsQuote(text, quote)) {
              entry.role = { frame, quote, sourceEntryId };
              break;
            }
          }
        }
      }
    }
    if (entry.role === '未知') unknown++;
  }
  return unknown;
}

export function recognitionMaterial(reply: string, type: Kind, video: TestbenchVideo, seen: ReadonlyMap<number, number>): RecognitionMaterial {
  let answer: unknown;
  try { answer = parseResearchAnswer(reply); } catch { invalid('请返回有效的 JSON 对象。'); }
  const rows = fields(answer, ['entries']).entries;
  if (!Array.isArray(rows) || !rows.length) invalid('请检查条目数量。');
  const names = new Set<string>();
  const frames = new Set<number>();
  const roles = new Map<RecognitionEntry, unknown>();
  const adjustments = { droppedEntries: 0, droppedObservations: 0, unknownRoles: 0, unknownTeachings: 0 };
  function entry(raw: unknown): RecognitionEntry {
    const row = fields(raw, ['name', 'appearance', 'role', 'representativeFrame', 'observations']);
    const name = required(row.name, 'name').normalize('NFC');
    if (names.has(name)) invalid('条目名称重复。');
    const appearance = required(row.appearance, 'appearance');
    if (!Array.isArray(row.observations) || !row.observations.length) invalid('每条都要有可核对的出现时间与状态。');
    const used = new Set<number>();
    let unknownTeachings = 0;
    let added = 0;
    function observe(value: unknown): RecognitionObservation {
      const keys = ['frame', 'scene', 'position', 'state', 'text'];
      if (type === 'interface') keys.push('teaching');
      const item = fields(value, keys);
      const frame = item.frame;
      if (typeof frame !== 'number' || !Number.isSafeInteger(frame) || frame < 0 || used.has(frame)) invalid('帧号无效或重复。');
      const timeUs = seen.get(frame);
      if (timeUs === undefined || !Number.isSafeInteger(timeUs) || timeUs < 0 || timeUs >= video.durationMs * 1000) {
        invalid('帧 ' + frame + ' 缺少本次录像的有效取帧记录。请按时间取图并引用返回的帧号。');
      }
      if (!frames.has(frame) && frames.size + added >= maxFrames) invalid('证据帧过多。');
      const observation = { frame, timeUs, scene: required(item.scene, 'scene'), position: required(item.position, 'position'),
        state: required(item.state, 'state') };
      if (type === 'elements' && item.text === undefined) return observation;
      const text = item.text === null ? null : required(item.text, 'text', true);
      if (type === 'elements') return { ...observation, text };
      const teaching = typeof item.teaching === 'string' && supportsQuote(text, item.teaching) ? item.teaching : '未知';
      if (teaching !== item.teaching) unknownTeachings++;
      return { ...observation, text, teaching };
    }
    const observations: RecognitionObservation[] = [];
    let firstProblem: InputError | undefined;
    for (const value of row.observations) {
      try {
        const observation = observe(value);
        observations.push(observation);
        used.add(observation.frame);
        if (!frames.has(observation.frame)) added++;
      } catch (error) {
        if (!(error instanceof InputError)) throw error;
        firstProblem ??= error;
      }
    }
    if (!observations.length && firstProblem) throw firstProblem;
    observations.sort((a, b) => a.timeUs - b.timeUs || a.frame - b.frame);
    const representativeFrame = row.representativeFrame;
    if (typeof representativeFrame !== 'number' || !used.has(representativeFrame)) {
      const current = typeof representativeFrame === 'number' ? String(representativeFrame) : '无效';
      const options = [...used].slice(0, 8).join('、') + (used.size > 8 ? ' 等' : '');
      invalid('代表图必须是本条的证据帧。representativeFrame 为 ' + current + '，可选 ' + options + '。');
    }
    const result: RecognitionEntry = { id: '', name, appearance, role: '未知', representativeFrame, observations };
    names.add(name);
    for (const frame of used) frames.add(frame);
    roles.set(result, row.role);
    adjustments.droppedObservations += row.observations.length - observations.length;
    adjustments.unknownTeachings += unknownTeachings;
    return result;
  }
  const issues: string[] = [];
  const entries: RecognitionEntry[] = [];
  for (const [index, raw] of rows.entries()) {
    if (entries.length === maxEntries) break;
    try {
      entries.push(entry(raw));
    } catch (error) {
      if (!(error instanceof InputError)) throw error;
      if (issues.length < maxEntries) issues.push('第 ' + (index + 1) + ' 条：' + error.message.slice(failure.length));
    }
  }
  if (!entries.length) invalid(issues.join('\n'));
  entries.sort((a, b) => a.observations[0].timeUs - b.observations[0].timeUs || (a.name < b.name ? -1 : 1));
  entries.forEach((item, index) => { item.id = (type === 'elements' ? 'E' : 'UI') + String(index + 1).padStart(2, '0'); });
  adjustments.droppedEntries = rows.length - entries.length;
  adjustments.unknownRoles = resolveRoles(entries, roles);
  return { schemaVersion: 1, type, videoId: video.id, durationMs: video.durationMs, entries,
    ...(Object.values(adjustments).some(Boolean) ? { adjustments } : {}) };
}

const digest = (image: Buffer) => createHash('sha256').update(image).digest('hex');

export function hasFrameEvidence(type: string): type is EvidenceMaterial['type'] {
  return type === 'elements' || type === 'interface' || type === 'events' || type === 'gameplay' || type === 'behavior' || type === 'feedback';
}

async function decodeEvidence(path: string, material: EvidenceMaterial, signal: AbortSignal,
  accept: (frame: number, image: Buffer) => Promise<void>) {
  const read = createFrameReader(path);
  const seen = new Map<number, number>();
  for (const entry of material.entries) {
    for (const { frame, timeUs } of entry.observations) {
      if (!Number.isSafeInteger(frame) || frame < 0 || !Number.isSafeInteger(timeUs) || timeUs < 0
        || timeUs >= material.durationMs * 1000) invalid('无法复核证据帧号和时码。');
      if (seen.get(frame) === timeUs) continue;
      const { content, details } = await read([{ frame }], signal);
      const position = details.totolookFrames.frames[0];
      const image = content.find(part => part.type === 'image');
      if (position.status !== 'complete' || position.frame !== frame || position.timeUs !== timeUs || !image) {
        invalid('无法从原片复核帧 ' + frame + ' 的画面与时码。');
      }
      await accept(frame, Buffer.from(image.data, 'base64'));
      seen.set(frame, timeUs);
    }
  }
}

export async function matchingRecording(path: string, material: EvidenceMaterial, hashes: Record<string, unknown>,
  signal = new AbortController().signal) {
  const current = await recordingDigest(path, signal);
  if (material.sourceSha256 !== undefined) return material.sourceSha256 === current ? current : undefined;
  if (material.type === 'gameplay' || material.type === 'behavior' || material.type === 'feedback') return;
  if (!material.entries.length || !material.entries.every(entry => entry.observations.length)) return;
  try {
    await decodeEvidence(path, material, signal, async (frame, image) => {
      if (hashes[frame] !== digest(image)) invalid('原片画面与归档证据不一致。');
    });
    return current;
  } catch {
    signal.throwIfAborted();
  }
}

export async function saveEvidence(path: string, workspace: string, material: EvidenceMaterial, signal: AbortSignal) {
  const directory = join(workspace, 'evidence');
  await mkdir(directory, { mode: 0o700 });
  const hashes: Record<number, string> = {};
  await decodeEvidence(path, material, signal, async (frame, image) => {
    await writeFile(join(directory, frame + '.jpg'), image, { flag: 'wx', mode: 0o400 });
    hashes[frame] = digest(image);
  });
  if (await recordingDigest(path, signal) !== material.sourceSha256) invalid('取帧期间录像内容已改变。');
  return hashes;
}

export async function evidenceImage(session: string, frame: number, expected: string) {
  const image = await readFile(join(session, 'workspace', 'evidence', frame + '.jpg')).catch(() => undefined);
  if (image && digest(image) === expected) return image;
}
