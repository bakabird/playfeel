import { timeLabel } from '../contracts.js';
import { ratingDimensions, ratingKeys } from '../experiment-ratings.js';
import { comparison } from './experiments-comparison.js';
import { draftEditor } from './experiments-draft.js';
import { dimensions, ratingSummary, rubric } from './experiments-scoring.js';
import type { ExperimentChoice, ExperimentDetail, ExperimentPair, ExperimentPairDetail, ExperimentResumeOptions, ExperimentRun, ExperimentTrace,
  ExperimentTrial, ExperimentVote } from '../experiments.js';
import { configSummary, groups, modeName, runLabel, videoName } from './experiments-config.js';
import { box, button, card, check, choice, dialog, el, icon, letter, line, link, literal, metric, modal, pill, read, sub, table,
  title, titleRow, toast, view } from './experiments-ui.js';
import type { Bench } from './experiments-ui.js';
import { currentLanguage, message, setText } from './i18n.js';
import type { LocalizedText } from './i18n.js';

const verdicts = { left: '甲更好', tie: '两份相当', right: '乙更好', unable: '无法判断' };
const tags = ['关键事实有误', '遗漏重要问题', '发现独有问题', '推断过度', '建议可执行'];
const choices = Object.keys(verdicts) as ExperimentChoice[];
const runPath = (run: ExperimentRun) => '/runs/' + encodeURIComponent(run.id);
const pairPath = (run: ExperimentRun, pair: ExperimentPair) => runPath(run) + '/pairs/' + encodeURIComponent(pair.id);
const names = { queued: '排队中', running: '运行中', ready: '待盲评', sealed: '已定稿', failed: '失败', cancelled: '已取消' };
const empty = (text: string) => box('panel blank', text);
const isRunning = (run: ExperimentRun) => run.status === 'queued' || run.status === 'running';

function progress(label: LocalizedText, current: number, total: number) {
  const bar = el('progress', 'progress mt');
  setText(bar, typeof label === 'string' ? message(label) : label, 'aria-label');
  bar.max = Math.max(total, 1);
  bar.value = current;
  return box('run-progress', box('between tiny', label, el('b', '', current + ' / ' + total)), bar);
}

function lookup(run: ExperimentRun, id: string) {
  return run.set.videos.find(v => v.id === id)!;
}

function details(run: ExperimentRun) {
  const cfg = run.config;
  dialog('实验配置', [
    el('b', '', runLabel(run)), el('p', '', modeName(cfg), ' · ', message('每段 {n} 次', { n: cfg.repeats }), ' · ', (cfg.pairing === 'all' ? '全部两两对比' : '各组对基准')),
    box('chips aliases', ...run.set.videos.map(v => pill(videoName(v) + ' · ' + v.id.slice(0, 8)))),
    line(), configSummary(cfg),
  ]);
}

function failureTable(run: ExperimentDetail) {
  const rows = run.trials.filter(t => t.status === 'failed').map(t => [
    literal(videoName(lookup(run, t.videoId))), letter(t.group), String(t.repeat), el('p', 'error-text', t.error || '运行失败'),
  ]);
  return rows.length ? table(['录像', '组别', '轮次', '失败原因'], rows) : sub('没有失败的运行。');
}

async function resume(bench: Bench, run: ExperimentRun) {
  const path = runPath(run) + '/resume';
  const loading = sub('正在检查可续跑的录像…');
  dialog('续跑失败项', [loading]);
  const { videos } = await read<ExperimentResumeOptions>(path).finally(() => { loading.hidden = true; });
  if (!modal.open || !loading.isConnected) return;
  if (!videos.length) {
    dialog('续跑失败项', [el('p', '', '本批次没有待续跑的录像。请在运行记录中查看后续批次。')]);
    return;
  }
  const selected = sub('');
  selected.setAttribute('role', 'status');
  const confirm = button('确认续跑', async () => {
    const videoIds = videos.filter((_, i) => inputs[i].checked).map(row => row.videoId);
    if (!videoIds.length) return;
    picker.inert = true;
    try { await bench.save(path, { videoIds }); } finally { picker.inert = false; }
    if (!modal.open || !confirm.isConnected) return;
    modal.close();
    bench.go('runs');
  }, 'primary');
  const update = () => {
    const rows = videos.filter((_, i) => inputs[i].checked);
    confirm.disabled = !rows.length;
    setText(selected, message('已选 {n} / {total} 段，续跑 {failed} 份报告', {
      n: rows.length, total: videos.length, failed: rows.reduce((sum, row) => sum + row.failed, 0),
    }));
  };
  const inputs = videos.map(row => check(literal(videoName(lookup(run, row.videoId))), true, update));
  const toggle = (checked: boolean) => {
    for (const input of inputs) input.checked = checked;
    update();
  };
  update();
  const picker = box('',
    box('between mt', selected, videos.length > 1 && box('flex', link('全选', () => toggle(true)), link('清空', () => toggle(false)))),
    box('file-picker', ...videos.map(({ videoId, stages, failed, completed }, i) => {
      const video = lookup(run, videoId);
      return el('label', 'setrow', inputs[i], box('grow',
        box('between', el('b', '', literal(videoName(video))), sub(timeLabel(video.durationMs) + ' · ' + video.id.slice(0, 8))),
        sub(message('续跑 {failed} 份 · 沿用终稿 {completed} 份', { failed, completed })),
        stages.length ? sub(message('待核验的已完成步骤 · {steps}', {
          steps: () => stages.map(stage => message(stage)()).join(currentLanguage() === 'en' ? ', ' : '、'),
        })) : sub('没有可复用的研究步骤。')));
    })));
  dialog('续跑失败项', [
    el('b', '', runLabel(run)),
    el('p', '', '新批次沿用原录像、模型和提示词，从失败步骤继续。原批次和盲评记录保持不变。'), picker,
    box('quiet mt', '成功的终稿不重跑。通过核验的步骤会直接复用。其余步骤将调用模型并产生用量。'),
  ], [confirm]);
}

function runRow(bench: Bench, run: ExperimentRun, clone: (run: ExperimentRun) => void) {
  const active = isRunning(run);
  const ready = run.status === 'ready';
  const status = pill(ready && run.voted ? '盲评中' : names[run.status], 'dot ' + (run.status === 'sealed' ? 'good' : ready ? 'warn' : ''));
  const stop = () => dialog('取消本次实验？', [el('p', '', '停止正在执行的任务，取消后续运行。之前的模型消耗仍然计入本次实验。')],
    [button('确认取消实验', async () => {
      await bench.save(runPath(run) + '/cancel');
      modal.close();
      bench.go('runs');
    }, 'primary')]);
  const inspectFailure = async () => {
    const detail = await read<ExperimentDetail>(runPath(run));
    dialog('运行失败明细', [failureTable(detail)], [], true);
  };
  const current = run.current;
  const source = run.resumeOf && bench.state.runs.find(item => item.id === run.resumeOf);
  const canResume = run.failed > 0 && (run.status === 'failed' || run.status === 'sealed' || ready);
  return card(box('between', box('flex', el('h3', '', runLabel(run)), status),
    box('flex', link('实验配置', () => details(run)), button('复制配置', () => clone(run)),
      canResume && button('续跑失败项', () => resume(bench, run)),
      active && button('取消实验', stop),
      ready && button(run.voted ? '继续盲评' : '开始盲评', () => bench.go('blind', run.id), 'primary'),
      run.status === 'sealed' && button('查看结果', () => bench.go('results', run.id), 'primary'),
      run.failed > 0 && !active && !ready && link('失败明细', inspectFailure))),
    el('p', 'muted mt', modeName(run.config), '　·　', message('{groups} 组配置　·　{n} 次 / 段', { groups: groups(run.config), n: run.config.repeats })),
    !!run.resumeOf && sub(message('续跑自 {source} · {videos} · 沿用终稿 {count} 份', {
      source: () => source ? new Date(source.createdAt).toLocaleString(currentLanguage()) : run.resumeOf!.slice(0, 8),
      videos: run.set.videos.length === 1 ? videoName(run.set.videos[0]) : message('{count} 段', { count: run.set.videos.length }), count: run.reused ?? 0,
    })),
    current && active && sub(message('{video} · 第 {n} 次 · {group} 组 · {phase} {progress}%', {
      video: videoName(lookup(run, current.videoId)), n: current.repeat, group: letter(current.group), phase: current.phase, progress: current.progress,
    }), 'mt'),
    box('cols pair', progress(message('成功 {ok} 份 · 失败 {bad} 份', { ok: run.completed, bad: run.failed }), run.completed + run.failed, run.total),
      progress('人工盲评', run.voted, run.pairs)),
    !!run.error && box('notice warn mt', run.error));
}

export function runsView(bench: Bench, clone: (run: ExperimentRun) => void) {
  const runs = bench.state.runs;
  view.replaceChildren(title('运行记录', '按创建时间排序。可以查看配置快照，或复制配置再做一次实验。',
    link('刷新', bench.refresh), button('新建实验', () => bench.go('create'), 'primary', 'plus')),
    runs.length ? box('stack', ...runs.map(run => runRow(bench, run, clone))) : empty('还没有运行记录。'));
}

function seal(bench: Bench, run: ExperimentDetail) {
  const unable = run.tickets.filter(p => p.vote?.choice === 'unable').length;
  dialog('整批盲评定稿？', [el('p', '', message('共 {all} 对，其中 {unable} 对无法判断。定稿后将锁定选择，揭晓模型、流程与中间材料。', { all: run.tickets.length, unable }))],
    [button('定稿并揭晓', async () => {
      await bench.save(runPath(run) + '/seal');
      modal.close();
      bench.go('results', run.id);
    }, 'primary')]);
}

function ballot(bench: Bench, run: ExperimentDetail, pair: ExperimentPairDetail, index: number, signal: AbortSignal) {
  const video = lookup(run, pair.videoId);
  const path = runPath(run);
  const draft = draftEditor(path, pair, signal);
  const vote = draft.data;
  const { ratings } = vote;
  const summary = box('');
  const changed = () => {
    layout.touch();
    draft.change();
    summary.replaceChildren(ratingSummary(ratings, layout.cards));
  };
  const layout = comparison(pair, video.durationMs, vote.alignment, ratings, { change: changed, path, signal });
  summary.append(ratingSummary(ratings, layout.cards));
  const legacy = box('quiet mt', '这张旧票含有人工维度判断。提交逐项评分后，四个维度将改用加权结果。');
  legacy.hidden = !!pair.vote?.ratings || !ratingKeys.some(key => pair.vote?.dimensions[key]);
  const move = (i: number) => bench.go('blind', run.id + '/' + run.tickets[i].id);
  const another = (offset: number) => {
    const target = index + offset;
    const control = button(offset > 0 ? '下一对' : '上一对', () => move(target));
    control.disabled = target < 0 || target >= run.tickets.length;
    return control;
  };
  const save = button('确认配对并提交', async () => {
    if (!vote.choice) return;
    layout.touch();
    const scored = [ratings.left, ratings.right].some(side => [side.overview, ...side.problems].some(item => Object.keys(item).length));
    const dimensions = { ...pair.vote?.dimensions };
    if (vote.whole) dimensions.whole = vote.whole;
    else delete dimensions.whole;
    const submitted: ExperimentVote = { pairId: pair.id, choice: vote.choice, tags: vote.tags, note: vote.note,
      alignment: vote.alignment, dimensions };
    if (legacy.hidden || scored) {
      submitted.ratings = ratings;
      submitted.dimensions = ratingDimensions(ratings, vote.whole);
    }
    content.inert = true;
    try {
      await draft.flush();
      signal.throwIfAborted();
      await bench.save(path + '/vote', { ...submitted, revision: draft.revision });
      draft.submitted();
      pair.vote = structuredClone(submitted);
      if (submitted.ratings) legacy.hidden = true;
      if (signal.aborted) return;
      const latest = await read<ExperimentDetail>(path, signal);
      signal.throwIfAborted();
      const next = latest.tickets.findIndex((t, i) => i > index && !t.vote);
      const pending = next < 0 ? latest.tickets.findIndex(t => !t.vote) : next;
      const incomplete = latest.tickets.findIndex(t => t.hasDraft);
      if (pending >= 0) move(pending);
      else if (incomplete >= 0) {
        toast('还有改票草稿，请提交或放弃后再定稿。');
        move(incomplete);
      } else {
        run.voted = latest.voted;
        progressBox.replaceChildren(pairProgress());
        seal(bench, latest);
      }
    } finally {
      content.inert = false;
    }
  }, 'primary');
  const answers = box('vote');
  const mark = () => {
    choices.forEach((key, i) => {
      answers.children[i].setAttribute('aria-pressed', String(vote.choice === key));
      answers.children[i].classList.toggle('chosen', vote.choice === key);
    });
    layout.mark(vote.choice);
    save.disabled = !vote.choice;
  };
  for (const key of choices) {
    answers.append(button(verdicts[key], () => {
      vote.choice = key;
      mark();
      changed();
    }));
  }
  mark();
  const note = el('textarea', 'mt');
  setText(note, message('盲评备注'), 'aria-label');
  setText(note, message('哪些具体内容影响了你的选择？'), 'placeholder');
  note.maxLength = 2000;
  note.rows = 3;
  note.value = vote.note;
  note.oninput = () => { vote.note = note.value; changed(); };
  const whole = box('seg');
  whole.setAttribute('role', 'group');
  setText(whole, message(dimensions.whole), 'aria-label');
  const markWhole = () => choices.forEach((key, i) => {
    const active = vote.whole === key;
    whole.children[i].setAttribute('aria-pressed', String(active));
    whole.children[i].classList.toggle('on', active);
  });
  ['甲优', '相当', '乙优', '无法判断'].forEach((label, i) => whole.append(button(label, () => {
    if (vote.whole === choices[i]) delete vote.whole;
    else vote.whole = choices[i];
    markWhole();
    changed();
  }, '')));
  markWhole();
  const extra = el('details', 'pair', el('summary', '', '补充判断依据', el('span', 'muted tiny', '　可选')),
    box('flex mt', ...tags.map(text => el('label', 'opt tiny', check(text, vote.tags.includes(text), enabled => {
      if (enabled) vote.tags.push(text); else vote.tags = vote.tags.filter(t => t !== text);
      changed();
    }), text))), note);
  extra.open = Boolean(vote.note || vote.tags.length);
  const pairProgress = () => progress(message('第 {n} 对 · 已评', { n: index + 1 }), run.voted, run.pairs);
  const progressBox = box('', pairProgress());
  const decision = card(el('h3', '', '哪份更有用？'), answers, extra,
    box('between pair', box('', layout.submittedCount, sub('整批定稿前可以改票。')), save));
  const scores = card(el('h3', '', '评分汇总'), summary, box('whole-rating pair', box('', el('h3', '', dimensions.whole),
    sub('哪份报告更能把局部问题和游戏目标、节奏或系统联系起来？')), whole));
  const goTo = (target: Element) => target.scrollIntoView({ block: 'start' });
  layout.controls.append(scores, decision);
  layout.sidePanel.append(box('panel review-shortcuts', box('between',
    link('概述与短评', () => goTo(layout.cards)), link('体验问题', () => goTo(layout.cards.querySelector('.comparison-head')!)),
    link('评分汇总', () => goTo(scores)), link('查看盲评标准', rubric)), draft.status));
  const content = box('stack ballot', box('between panel ballot-toolbar',
    box('flex', box('film', icon('film')), box('grow', el('h3', '', literal(videoName(video))),
      sub(timeLabel(video.durationMs) + ' · ' + video.id.slice(0, 8)))),
    box('flex', progressBox, another(-1), another(1)), legacy), layout.element);
  bench.beforeLeave = () => draft.pending() ? draft.flush() : undefined;
  signal.addEventListener('abort', () => { delete bench.beforeLeave; }, { once: true });
  return content;
}

function aggregate(run: ExperimentDetail, byId: Map<string, ExperimentTrial>) {
  const rows = [];
  const count = groups(run.config);
  for (let i = 0; i < count - 1; i++) {
    if (i && run.config.pairing === 'baseline') break;
    for (let j = i + 1; j < count; j++) {
      const tally = new Map<string, number[]>();
      let unable = 0;
      for (const ticket of run.tickets) {
        const left = byId.get(ticket.leftId!)!.group;
        const right = byId.get(ticket.rightId!)!.group;
        if (Math.min(left, right) !== i || Math.max(left, right) !== j) continue;
        const selected = ticket.vote!.choice;
        if (selected === 'unable') { unable++; continue; }
        const votes = tally.get(ticket.videoId) ?? [0, 0, 0];
        const winner = selected === 'left' ? left : right;
        votes[selected === 'tie' ? 1 : winner === j ? 0 : 2]++;
        tally.set(ticket.videoId, votes);
      }
      const totals = [0, 0, 0];
      const ratios = [0, 0, 0];
      for (const votes of tally.values()) {
        const total = votes.reduce((a, b) => a + b, 0);
        votes.forEach((n, k) => {
          ratios[k] += n / total / tally.size;
          totals[k] += n;
        });
      }
      const colors = box('resultbar');
      for (const ratio of ratios) {
        const swatch = el('i', '');
        swatch.style.width = ratio * 100 + '%';
        colors.append(swatch);
      }
      rows.push([el('b', '', message('{x} 对 {y}', { x: letter(j), y: letter(i) })), message('{n} / {total} 段', { n: tally.size, total: run.set.videos.length }),
        box('', colors, sub(tally.size ? ratios.map(x => Math.round(100 * x) + '%').join(' / ') : '暂无有效票')),
        totals.join(' / '), String(unable)]);
    }
  }
  return table(['对比', '有效录像', '胜 / 平 / 负 · 录像等权', '票数', '无法判断'], rows);
}

function spending(run: ExperimentDetail) {
  const rows = Array.from({ length: groups(run.config) }, (_, i) => {
    const trials = run.trials.filter(t => t.group === i && !t.reused);
    const sum = (key: 'cost' | 'elapsedMs' | 'tokens') => {
      const values = trials.map(t => t[key]).filter((x): x is number => x !== undefined);
      if (!values.length) return '—';
      const n = values.reduce((total, v) => total + v, 0);
      const number = key === 'cost' ? '$' + n.toFixed(4) : key === 'tokens' ? n.toLocaleString() : timeLabel(n);
      return number + (values.length < trials.length || key !== 'elapsedMs' && trials.some(t => t.partial) ? ' *' : '');
    };
    return [letter(i), String(trials.filter(t => t.status === 'complete').length), String(trials.filter(t => t.status === 'failed').length),
      ...(run.reused ? [String(run.trials.filter(t => t.group === i && t.reused).length)] : []),
      sum('elapsedMs'), sum('tokens'), sum('cost')];
  });
  return card(el('h3', '', '执行开销'), table(['组别', run.reused ? '新生成' : '成功', '失败', ...(run.reused ? ['沿用终稿'] : []), '总处理时长', 'Token', '估算费用'], rows),
    sub('含失败运行。复用基准材料不会重复计费。这里统计本次实际执行量，不能据此推断完整流程的提速。* 表示统计不完整。', 'mt'));
}

function voteText(pair: ExperimentPair, left: number, right: number) {
  const key = pair.vote!.choice;
  return key === 'left' || key === 'right' ? message('{group} 胜', { group: letter(key === 'left' ? left : right) }) : message(verdicts[key]);
}

async function trace(run: ExperimentRun, id: string, target: HTMLElement) {
  const data = await read<ExperimentTrace>(runPath(run) + '/trials/' + encodeURIComponent(id));
  target.replaceChildren(...data.steps.map(step => el('details', 'pair', el('summary', '', literal(step.label), step.reused && ' · 复用'),
    el('pre', 'pre quiet', literal(step.content)))));
  if (!data.steps.length) target.append(sub('没有可查看的中间产物。'));
}

async function inspect(run: ExperimentDetail, ticket: ExperimentPair, left: number, right: number) {
  const page = view.firstElementChild;
  const pair = await read<ExperimentPairDetail>(pairPath(run, ticket));
  if (!page?.isConnected) return;
  const vote = ticket.vote!;
  const layout = comparison(pair, lookup(run, ticket.videoId).durationMs, vote.alignment ?? { matches: [], different: [] }, vote.ratings);
  const items = (['left', 'right'] as const).map((side, i) => {
    const output = box('');
    const id = side === 'left' ? ticket.leftId! : ticket.rightId!;
    output.append(link('按需查看中间产物', () => trace(run, id, output)));
    return box('pair', el('b', '', side === 'left' ? '甲' : '乙', ' · ',
      message('{group} 组 · 最终报告', { group: letter(i ? right : left) })), output);
  });
  layout.controls.append(...items);
  dialog(() => videoName(lookup(run, ticket.videoId)) + ' · ' + voteText(ticket, left, right)(), [
    box('quiet', vote.note ? literal(vote.note) : '无补充备注', box('chips', ...Object.entries(dimensions).map(([key, label]) =>
      (!vote.ratings || key === 'whole') && vote.dimensions[key] && pill(() => message(label)() + ' · ' + message(verdicts[vote.dimensions[key]])())), ...vote.tags.map(t => pill(t)))),
    vote.ratings && ratingSummary(vote.ratings),
    layout.element,
  ], [], true);
}

function results(run: ExperimentDetail, clone: (run: ExperimentRun) => void) {
  const byId = new Map(run.trials.map(t => [t.id, t]));
  const valid = run.tickets.filter(p => p.vote?.choice !== 'unable').length;
  const rows = run.tickets.map(p => {
    const left = byId.get(p.leftId!)!;
    const right = byId.get(p.rightId!)!;
    return [() => videoName(lookup(run, p.videoId)) + (run.config.repeats > 1 ? ' · ' + message('第 {n} 次', { n: left.repeat })() : ''),
      letter(left.group) + ' / ' + letter(right.group), voteText(p, left.group, right.group),
      link('回看两份报告', () => inspect(run, p, left.group, right.group))];
  });
  return box('stack',
    card(box('between', box('flex', el('h3', '', runLabel(run)), pill('已定稿', 'good dot')),
      box('flex', link('实验配置', () => details(run)), button('复制到新实验', () => clone(run)))),
      box('gridstat pair', metric(run.set.videos.length, '段录像'), metric(groups(run.config), '组配置'), metric(run.completed, '份报告'),
        metric(valid + ' / ' + run.pairs, '有效盲评'), metric(run.failed, '失败运行'))),
    box('layout', box('stack', card(box('between', el('h3', '', '终稿盲评表现'), sub('以每行前一组为准')), aggregate(run, byId),
      box('quiet mt', '每段录像先算胜、平、负的比例，再按录像取平均。平局保留，无法判断单列。只配对同轮成功的报告。'),
      run.failed > 0 && el('details', 'pair', el('summary', '', '失败明细'), failureTable(run))), spending(run)),
      card(el('h3', '', '配置揭晓'), line(), configSummary(run.config))),
    card(titleRow('盲评明细', link('查看标准', rubric)), table(['录像', '甲 / 乙', '选择', '复盘'], rows)));
}

export async function reviewView(bench: Bench, sealed: boolean, id: string, pairId: string, signal: AbortSignal, clone: (run: ExperimentRun) => void) {
  const runs = bench.state.runs.filter(r => r.status === (sealed ? 'sealed' : 'ready'));
  const active = runs.find(r => r.id === id) ?? runs[0];
  const options = choice('选择实验', runs.map(r => () => r.set.name + ' · ' + new Date(r.createdAt).toLocaleString(currentLanguage()) + ' · ' + message('{n} 对', { n: r.pairs })()),
    runs.indexOf(active), i => {
      options.selectedIndex = runs.indexOf(active);
      bench.go(sealed ? 'results' : 'blind', runs[i].id);
    });
  options.className = 'choice';
  const header = sealed ? title('实验结果', '整批定稿后，可以查看每组表现、开销与中间产物。', !!active && options) :
    title('人工盲评', '如果只能给开发者发一份报告，你会选哪份？', !!active && options);
  if (!active) {
    view.replaceChildren(header, empty(sealed ? '还没有定稿的实验。请先完成人工盲评。' : '暂无待评报告。'),
      box('flex mt', button('查看运行记录', () => bench.go('runs')), link('刷新', bench.refresh)));
    return;
  }
  const run = await read<ExperimentDetail>(runPath(active), signal);
  signal.throwIfAborted();
  if (sealed && run.status === 'sealed') {
    view.replaceChildren(header, results(run, clone));
  } else if (!sealed && run.status === 'ready') {
    const draftIndex = run.tickets.findIndex(t => t.hasDraft);
    const fallback = draftIndex >= 0 ? draftIndex : Math.max(0, run.tickets.findIndex(t => !t.vote));
    const index = Math.max(0, pairId ? run.tickets.findIndex(t => t.id === pairId) : fallback);
    const ticket = run.tickets[index];
    const data = await read<ExperimentPairDetail>(pairPath(run, ticket), signal);
    signal.throwIfAborted();
    view.replaceChildren(header, ballot(bench, run, data, index, signal));
  } else {
    toast('实验状态已变化，正在刷新。');
    bench.refresh();
  }
}
