import type { PlanMaterial } from '../analysis-plans.js';
import { analysisTier, DEFAULT_ANALYSIS_TIER, FULL_ANALYSIS_TIER, GAMEPLAY_BASES, GAMEPLAY_CATEGORIES, GAMEPLAY_KINDS, GAMEPLAY_STATUSES, HOME_ANALYSIS_TIERS,
  homeAnalysisTier, legacyHomeAnalysisTier, PUBLISHED_PLANS_PATH, QUICK_ANALYSIS_TIER, TESTBENCH_MATERIALS } from '../contracts.js';
import type { AnalysisPlanChoice, AnalysisPlanProgress, AnalysisTier, EventMaterial, GameplayMaterial, JobView, MaterialCitation,
  RecognitionMaterial, VideoSegment } from '../contracts.js';
import type { ResearchMaterial } from '../research.js';
import { element, eventSamplingNote, materialAdjustments, node, option, roleQuote, sampledPhases, showLine } from './dom.js';
import { screenshotGallery } from './recommendations.js';
import { readJson } from './http.js';
import { message, setText } from './i18n.js';

function retiredTier(plan: AnalysisPlanChoice) {
  return plan.version === 1 ? legacyHomeAnalysisTier(plan.planId) : undefined;
}

function tierName({ name, targetMinutes }: AnalysisTier) {
  if (targetMinutes === undefined) return message(name);
  if (targetMinutes === null) return message('{name} · Max', { name: message(name) });
  if (name === targetMinutes + ' 分钟') return message('{minutes} 分钟', { minutes: targetMinutes });
  return message('{name} · {minutes} 分钟', { name: message(name), minutes: targetMinutes });
}

function planHint(tier?: AnalysisTier, previousTier?: AnalysisTier) {
  if (!tier) return '提交时固定方案版本和各阶段模型。评论作者将读取本次生成的研究物料。';
  if (previousTier) return message('原请求使用「{old}」。本次回填改用「{next}」。目标用时不含排队。', {
    old: tierName(previousTier), next: tierName(tier),
  });
  if (tier.targetMinutes != null) {
    const focus = tier.planId === QUICK_ANALYSIS_TIER.planId ? '分批取帧分析玩法，保留事实与文法审查。'
      : '先用速评定位局部问题，再结合玩家行为、玩法规则和视听反馈评价整体体验。';
    return message('{focus}目标用时不含排队。首稿完成后按剩余时间安排补充核验。', { focus: message(focus) });
  }
  return tier.types.includes('behavior') ? '独立阅读画面，结合玩法说明书、玩家行为和视听反馈核对关键事件。'
    : tier.types.includes('feedback') ? '整理玩法说明书，核对关键事件前后的视听反馈。'
    : '从视频分段、游戏元素、界面和关键事件整理玩法说明书。';
}

export function planName(plan: AnalysisPlanChoice) {
  const tier = homeAnalysisTier(plan.planId) ?? retiredTier(plan);
  const name = tier ? tierName({ ...tier, name: plan.name })() : message('自定义 · {name}', { name: plan.name })();
  return name + ' · v' + plan.version;
}

export function planPicker(initial: AnalysisPlanChoice[], update: () => void) {
  const select = element<HTMLSelectElement>('analysis-plan');
  const hint = element('analysis-plan-hint');
  const available = (items: AnalysisPlanChoice[]) => items.filter(item => !retiredTier(item));
  let plans = available(initial);
  const standard = () => plans.find(item => item.planId === DEFAULT_ANALYSIS_TIER.planId) ?? { ...DEFAULT_ANALYSIS_TIER, version: 1 };
  let current = plans.find(item => item.planId === QUICK_ANALYSIS_TIER.planId && item.version === 1) ?? standard();
  let legacy: AnalysisPlanChoice | undefined;
  const choices = () => legacy && !plans.some(item => item.planId === legacy?.planId) ? [...plans, legacy] : plans;
  let request = 0;
  const key = (item: AnalysisPlanChoice) => item.planId + '/' + item.version;
  const fixedResearch = () => !(homeAnalysisTier(current.planId) ?? retiredTier(current)) || current.version !== 1;
  const stale = () => !choices().some(item => key(item) === key(current));
  function render(previousTier?: AnalysisTier) {
    const builtins = HOME_ANALYSIS_TIERS.flatMap(tier => {
      const item = plans.find(plan => plan.planId === tier.planId);
      return item ? [option(tierName(tier), key(item))] : [];
    });
    const others = choices().filter(item => homeAnalysisTier(item.planId)?.targetMinutes === undefined);
    select.replaceChildren(...builtins, ...others.map(item => option(() => planName(item), key(item))));
    const invalid = stale();
    if (invalid) {
      const previous = option(() => planName(current), key(current));
      previous.disabled = true;
      select.append(previous);
    }
    select.value = key(current);
    select.setAttribute('aria-invalid', String(invalid));
    const unavailable = retiredTier(current) ? '原评测档位已停用，请重新选择。' : '原方案版本已下线，请重新选择。';
    showLine(hint, invalid ? unavailable : planHint(homeAnalysisTier(current.planId), previousTier));
    const fixed = fixedResearch();
    element('observation-field').hidden = fixed;
    element('fixed-research-field').hidden = !fixed;
    const models = plans.find(item => key(item) === key(current))?.stageModels ?? [];
    element('fixed-research-models').replaceChildren(...models.map(model =>
      node('span', '', model.modelId + ' · ' + model.thinkingLevel)));
  }
  select.onchange = () => {
    current = choices().find(item => key(item) === select.value) ?? current;
    render();
    update();
  };
  render();
  return {
    set(value?: AnalysisPlanChoice) {
      const previousTier = value && retiredTier(value);
      current = previousTier && previousTier.targetMinutes !== 30 ? { ...FULL_ANALYSIS_TIER, version: 1 } : value ?? standard();
      legacy = current.version === 1 && analysisTier(current.planId) ? current : undefined;
      render(previousTier);
      update();
    },
    get selection() { return { planId: current.planId, version: current.version }; },
    get invalid() { return stale(); },
    get fixedResearch() { return fixedResearch(); },
    select,
    async refresh() {
      const id = ++request;
      try {
        const next = await readJson<AnalysisPlanChoice[]>(PUBLISHED_PLANS_PATH, '无法读取已发布方案。', AbortSignal.timeout(5000));
        if (id !== request) return;
        plans = available(next);
        render();
        update();
      } catch {
        if (id === request) showLine(hint, '无法读取已发布方案。');
      }
    },
  };
}

const statuses = { waiting: '等待中', running: '进行中', complete: '已完成', blocked: '上游未完成', failed: '失败', interrupted: '已中断', stale: '已过期' };

export function planStageStatus(stage: AnalysisPlanProgress['stages'][number]) {
  const repairStatus = stage.repair && (stage.status === 'running' ? '原会话补证中'
    : stage.status === 'complete' ? '修正后通过' : stage.status === 'failed' ? '修正后失败' : undefined);
  return message(repairStatus || statuses[stage.status]);
}

export function planStages(plan: AnalysisPlanProgress, job: JobView, previous: HTMLDetailsElement | null, reader?: ReturnType<typeof researchReader>) {
  const { stages } = plan;
  const done = stages.filter(stage => stage.status === 'complete').length;
  const reused = stages.filter(stage => stage.reusedFrom).length;
  const counts = node('span', 'plan-counts', [node('span', '', message('已完成 {done} / {total}', { done, total: stages.length }))]);
  if (reused) counts.append(node('span', '', message('复用 {count} 项', { count: reused })));
  const heading = node('summary', 'plan-heading', [
    node('strong', '', message(reader?.hasMaterials ? '研究阶段与物料' : '研究阶段')),
    node('span', 'plan-tier', () => planName(plan)), counts,
  ]);
  const previousRows = new Map(Array.from(previous?.querySelectorAll<HTMLDetailsElement>('[data-stage]') ?? [], row => [row.dataset.stage, row]));
  const rows = stages.map(stage => {
    const prior = previousRows.get(stage.id);
    const name = node('span', 'stage-name', [node('strong', '', message(stage.label))]);
    if (stage.reusedFrom) name.append(node('span', 'stage-reused', message('已复用')));
    const badge = node('span', 'history-badge', planStageStatus(stage));
    badge.dataset.status = stage.status;
    const summary = node('summary', 'stage-heading', [name, badge]);
    const metadata = node('div', 'stage-metadata', [
      node('span', '', message('阶段 ID · {id}', { id: stage.id })),
      node('span', '', stage.model.modelId + ' · ' + stage.model.thinkingLevel),
    ]);
    if (stage.draftCount) metadata.append(node('span', '', message('草稿 {count} 版', { count: stage.draftCount })));
    if (stage.reusedFrom) metadata.append(node('a', '', message('查看原阶段记录'), { href: '/history/' + stage.reusedFrom }));
    const body = node('div', 'stage-history', [metadata]);
    const row = node('details', 'history-stage', [summary, body], { open: prior?.open ?? false });
    row.dataset.stage = stage.id;
    row.dataset.status = stage.status;
    if (stage.reason) {
      summary.append(node('span', 'stage-error-preview', message(stage.reason)));
      body.append(node('p', 'error', message(stage.reason)));
    }
    if (stage.repair) body.append(node('details', 'plan-repair', [
      node('summary', '', message('首次校验未通过 · 查看原因')), node('small', '', stage.repair.reason),
    ], { open: Boolean(prior?.querySelector('.plan-repair[open]')) }));
    reader?.attach(stage.id, row, body);
    return row;
  });
  const footer = node('div', 'plan-links', [node('a', '', message('查看请求记录'), { href: '/history/' + job.id })]);
  if (plan.sourceSha256) footer.append(node('details', '', [
    node('summary', '', message('录像校验值')), node('code', '', 'SHA-256 · ' + plan.sourceSha256),
  ], { open: Boolean(previous?.querySelector('.plan-links details[open]')) }));
  const finished = job.phase === 'complete';
  const open = previous?.dataset.finished === String(finished) ? previous.open : !finished;
  const section = node('details', 'plan-progress', [heading, node('div', 'stage-list', rows), footer], { open });
  section.dataset.finished = String(finished);
  return section;
}

export const behaviors = { attempt: '尝试', dwell: '停留', repeat: '重复操作', retry: '重试', exploration: '探索路径' };
export const channels = { animation: '动画', effect: '特效', camera: '镜头', interface: '界面', state: '状态变化' };

type Entry = (GameplayMaterial | EventMaterial | RecognitionMaterial | ResearchMaterial)['entries'][number];
type Clip = { startUs: number; endUs: number };
type Playback = { video?: Parameters<typeof screenshotGallery>[1]; preview(ms: number, url: string): void; play?: (clip: Clip) => void };

export function researchReader(job: JobView, playback: Playback) {
  const sources = (job.plan?.stages ?? []).flatMap(stage => {
    const data = job.materials?.[stage.id];
    if (!data || data.id !== stage.materialId || data.type === 'unknown') return [];
    const parsed = data.type === 'description' ? {} : JSON.parse(data.text);
    const entries: Entry[] = parsed.entries ?? [];
    const segments: VideoSegment[] = parsed.segments ?? [];
    const research: ResearchMaterial | undefined = data.type === 'behavior' || data.type === 'feedback' ? parsed : undefined;
    const adjustments = data.type === 'elements' || data.type === 'interface' || data.type === 'gameplay' ? parsed.adjustments : undefined;
    return [{ data, entries, segments, research, adjustments, label: TESTBENCH_MATERIALS[data.type].name, stage }];
  });
  const seconds = (us: number) => (us / 1_000_000).toFixed(3);
  const notice = () => node('p', 'settings-hint', message('物料为模型生成，描述未经独立确认。请对照录像区分直接观察与推论。'));
  function play(clip: Clip) {
    return node('button', 'time-button', message('回看 {start}–{end} 秒', { start: seconds(clip.startUs), end: seconds(clip.endUs) }),
      { type: 'button', disabled: !playback.play, onclick: () => playback.play?.(clip) });
  }
  function image(data: PlanMaterial, entry: Entry, obs: Entry['observations'][number], compact = false) {
    const url = '/api/history/' + job.id + '/materials/' + data.id + '/' + obs.frame + '.jpg';
    const title = compact ? message('{seconds} 秒', { seconds: seconds(obs.timeUs) })
      : message('第 {frame} 帧 · {time} 秒', { frame: obs.frame, time: seconds(obs.timeUs) });
    const thumb = node('img', '', '', { alt: '', src: url, loading: 'lazy', decoding: 'async' });
    setText(thumb, title, 'alt');
    const button = node('button', 'recommendation-screenshot-preview', [thumb],
      { type: 'button', onclick: () => playback.preview(obs.timeUs / 1000, url) });
    setText(button, title, 'aria-label');
    thumb.onerror = () => { button.disabled = true; setText(button, message('截图不可用')); };
    const clip = 'clip' in entry ? entry.clip : {
      startUs: Math.max(0, obs.timeUs - 1_000_000), endUs: Math.min(data.video.durationMs * 1000, obs.timeUs + 1_500_000),
    };
    const caption = node('figcaption', '', [node('strong', '', title)]);
    if (compact) {
      caption.append(play(clip));
      return node('figure', 'plan-frame', [button, caption]);
    }
    if ('kind' in obs) {
      const refs = [...obs.events, ...obs.elements, ...obs.interface].map(ref => ref.id).join(' · ');
      caption.append(node('span', '', () => [message(GAMEPLAY_KINDS[obs.kind])(), refs].filter(Boolean).join(' · ')));
    }
    if ('phase' in obs) {
      const phases = { before: '事件发生前', during: '事件发生时', after: '事件发生后', supplemental: '补充采样' };
      const label = 'title' in entry && entry.evidenceMode === 'sampled' && obs.phase !== 'supplemental'
        ? sampledPhases[obs.phase] : phases[obs.phase];
      caption.append(node('span', '', message(label)));
    }
    if ('eventId' in obs) caption.append(node('span', '', message('采样事件 · {id}', { id: obs.eventId })));
    else caption.append(node('span', '', message('模型转述 · 待核实 · {text}', { text: obs.state })));
    if ('text' in obs && obs.text) caption.append(node('span', '', message('模型转述 · 待核实 · {text}', { text: obs.text })));
    if ('role' in entry && entry.role !== '未知' && entry.role.frame === obs.frame && entry.role.sourceEntryId) {
      caption.append(node('span', '', roleQuote(entry.role)));
    }
    caption.append(play(clip));
    return node('figure', 'plan-frame', [button, caption]);
  }
  function entryView(data: PlanMaterial, entry: Entry) {
    const title = 'claim' in entry ? entry.claim : 'name' in entry ? entry.name : 'title' in entry ? entry.title
      : 'event' in entry ? entry.event.id : message('模型归类 · {kind}', { kind: message(behaviors[entry.kind]) });
    const body = node('article', 'plan-entry', [node('h4', '', [node('span', '', entry.id + ' · '), node('span', '', title)])]);
    if ('title' in entry) body.append(node('strong', '', message('模型标题 · 待核实')), eventSamplingNote(entry),
      node('p', '', message('实际输入、因果与胜负均未核实，需另行举证。')));
    if ('occurrences' in entry) body.append(node('p', '', message('独立观察片段 · {count}', { count: entry.observedCount })));
    if ('channels' in entry) {
      for (const key of Object.keys(channels) as (keyof typeof channels)[]) {
        const channel = entry.channels[key];
        const status = channel.status === 'reported'
          ? message('模型标注 · 帧 {first} → {last}', { first: channel.frames[0], last: channel.frames[1] })
          : message(channel.status === 'insufficient' ? '采样不足' : '采样画面中未确认变化');
        body.append(node('p', '', () => message(channels[key])() + ' · ' + status()));
      }
      body.append(node('p', '', message('声音线索 · {count} 条，待核实', { count: entry.audio.cues.length })));
    }
    if ('claim' in entry) {
      body.append(node('strong', '', message('模型判断 · {status} · 未独立核实', { status: message(GAMEPLAY_STATUSES[entry.status]) })),
        node('p', '', () => message(GAMEPLAY_CATEGORIES[entry.category])() + ' · ' + message(GAMEPLAY_BASES[entry.basis])()),
        node('p', '', message('适用范围 · {scope}', { scope: entry.scope })), node('p', '', message('模型判断依据 · {text}', { text: entry.reason })),
        node('p', '', message('复验 · {check}', { check: entry.check })));
    }
    if ('hypotheses' in entry) for (const text of entry.hypotheses) body.append(node('p', '', message('推测 · {text}', { text })));
    if ('questions' in entry) for (const text of entry.questions) body.append(node('p', '', message('未决问题 · {text}', { text })));
    if (entry.observations.length) body.append(node('div', 'plan-gallery', entry.observations.map(obs => image(data, entry, obs))));
    return body;
  }
  function attach(stageId: string, row: HTMLDetailsElement, body: HTMLElement) {
    const source = sources.find(item => item.stage.id === stageId);
    if (!source) return;
    const { data, label, entries, segments, research, adjustments } = source;
    function display() {
      if (!row.open) return;
      row.removeEventListener('toggle', display);
      const details = node('section', 'plan-material', [node('strong', '', () => message(label)() + ' · v' + data.version)]);
      body.append(details);
      details.append(notice(), ...materialAdjustments(adjustments));
      const events = data.dependencies.events;
      if (events) details.append(node('p', '', message('事件来源 · {id} · v{version}', { id: events.id, version: events.version })));
      if (research) {
        details.append(node('p', '', message('本次取到 {count} 个不同帧', { count: research.sampledFrames })),
          node('p', '', message(research.type === 'behavior'
            ? '行为类别是对画面线索的归纳。片段数不能证明输入次数、持续停留或玩家感受。'
            : '仅列采样画面中的变化。声音时差按线索起点相对事件计算，窗口重叠与音量变化不能证明触发关系或输入延迟。')));
        if (research.type === 'feedback') {
          for (const warning of research.audio.warnings) details.append(node('p', '', message(warning)));
        }
        for (const text of research.questions) details.append(node('p', '', message('未决问题 · {text}', { text })));
      }
      for (const entry of entries) details.append(entryView(data, entry));
      if (data.evidence.length) details.append(node('details', '', [node('summary', '', message('采样帧与截图摘要')),
        node('pre', '', JSON.stringify(data.evidence, null, 2))]));
      for (const [i, segment] of segments.entries()) details.append(node('p', '', [node('strong', '', 'S' + (i + 1) + ' · '),
        play({ startUs: segment.startMs * 1000, endUs: segment.endMs * 1000 }), node('span', '', ' ' + segment.title + ' · ' + segment.summary),
      ]));
      const text = node('pre', '', data.text);
      details.append(data.type === 'description' ? text : node('details', '', [node('summary', '', message('物料原文')), text]),
        node('details', '', [node('summary', '', message('提示词与物料读取记录')),
          node('p', 'settings-hint', [data.model.modelId, data.effectiveThinkingLevel ?? data.model.thinkingLevel, data.id].join(' · ')),
          node('pre', '', JSON.stringify({ prompts: data.prompts, dependencies: data.dependencies, workspace: data.workspace }, null, 2))]));
    }
    row.addEventListener('toggle', display);
    display();
  }
  return {
    hasMaterials: sources.length > 0,
    attach,
    archivedFrames(refs: MaterialCitation[]) {
      const shown = new Set<number>();
      return refs.flatMap(ref => {
        const source = sources.find(item => item.data.id === ref.materialId && item.data.version === ref.version);
        const entry = source?.entries.find(item => item.id === ref.entryId);
        const obs = entry?.observations.find(item => item.frame === ref.frame);
        if (!source || !entry || !obs || shown.has(ref.frame)) return [];
        shown.add(ref.frame);
        return [image(source.data, entry, obs, true)];
      });
    },
    frameGallery(frames: number[]) {
      const times = job.report?.kind === 'commentary' ? job.report.reviewFrameTimesUs : undefined;
      const stamps = new Set<number>();
      for (const frame of frames) {
        const us = times?.[frame];
        if (us !== undefined && Number.isSafeInteger(us) && us >= 0) stamps.add(us / 1000);
      }
      if (!stamps.size) return [node('p', 'settings-hint', message('截图不可用'))];
      if (!playback.video) return [node('p', 'settings-hint', () => [message('作者引用的画面')(),
        ...Array.from(stamps, ms => message('{seconds} 秒', { seconds: Math.round(ms) / 1000 })())].join(' · '))];
      return screenshotGallery(stamps, playback.video, '作者引用的画面');
    },
    citation(ref: MaterialCitation, compact = false) {
      const source = sources.find(item => item.data.id === ref.materialId && item.data.version === ref.version);
      if (!source) return node('p', 'error', message('找不到本次物料版本。'));
      const { data, entries, label, stage } = source;
      const entry = entries.find(item => item.id === ref.entryId);
      const obs = entry?.observations.find(item => item.frame === ref.frame);
      const citation = node('div', 'plan-citation', [
        node('strong', '', compact ? message(label) : () => message(label)() + ' · ' + stage.id + ' · v' + ref.version + ' · ' + ref.entryId),
        node('p', '', ref.quote),
      ]);
      if (!compact) citation.append(node('small', '', data.id), notice());
      if (entry && 'title' in entry) citation.append(eventSamplingNote(entry));
      if (entry && obs) citation.append(image(data, entry, obs, compact));
      else {
        const us = job.report?.kind === 'commentary' ? job.report.reviewFrameTimesUs?.[ref.frame] : undefined;
        if (!compact) citation.append(node('p', '', message('审查帧 {frame}', { frame: ref.frame })));
        if (us !== undefined) {
          citation.append(...screenshotGallery(new Set([us / 1000]), playback.video),
            play({ startUs: Math.max(0, us - 1_000_000), endUs: Math.min(data.video.durationMs * 1000, us + 1_500_000) }));
        }
      }
      return citation;
    },
  };
}
