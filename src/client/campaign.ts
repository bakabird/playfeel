import type { CampaignDraft, CampaignExport, CampaignProblem, CampaignSource } from '../campaign.js';
import { element, node, showLine, timeLabel } from './dom.js';
import { fetchJson, isConnectionError, readJson } from './http.js';
import { currentLanguage, initializeLanguage, message, setText } from './i18n.js';

initializeLanguage();

const sourcePicker = element<HTMLSelectElement>('campaign-analysis');
const reportLink = element<HTMLAnchorElement>('campaign-report');
const form = element<HTMLFormElement>('campaign-form');
const game = element<HTMLInputElement>('campaign-game');
const overview = element<HTMLTextAreaElement>('campaign-overview');
const headline = element<HTMLInputElement>('campaign-headline');
const review = element<HTMLTextAreaElement>('campaign-review');
const framing = element<HTMLSelectElement>('campaign-framing');
const center = element<HTMLInputElement>('campaign-center');
const reset = element<HTMLButtonElement>('campaign-reset');
const preview = element<HTMLDialogElement>('campaign-preview');
const clip = element<HTMLVideoElement>('campaign-clip');
const output = element('campaign-output');
const versions = element<HTMLSelectElement>('campaign-exports');
const movie = element<HTMLVideoElement>('campaign-video');
const progress = element<HTMLProgressElement>('campaign-progress');
const pageError = element('campaign-error');
const exportError = element('campaign-export-error');
const submitError = element('campaign-submit-error');
const api = '/api/campaign';
const exportsPath = api + '/exports/';
const statuses = { queued: '排队中', rendering: '生成中', failed: '失败', complete: '已完成' };
let sources: CampaignSource[] = [];
let jobs: CampaignExport[] = [];
let source: CampaignSource | undefined;
let selected: CampaignExport | undefined;
let rows: ReturnType<typeof issue>[] = [];
let problemLimit: number;
let dirty = false;
let loading = false;
let submitting = false;

function dateLabel(ms: number) {
  return new Date(ms).toLocaleString(currentLanguage(), { dateStyle: 'short', timeStyle: 'medium', hour12: false });
}

function reason(error: unknown) {
  return error instanceof Error ? error.message : '无法读取活动视频。';
}

if (!CSS.supports('field-sizing: content')) {
  function fitText(field: HTMLTextAreaElement) {
    field.style.height = 'auto';
    field.style.height = field.scrollHeight + 2 + 'px';
  }
  new ResizeObserver(() => form.querySelectorAll('textarea').forEach(fitText)).observe(form);
  form.addEventListener('input', event => {
    if (event.target instanceof HTMLTextAreaElement) fitText(event.target);
  });
}

function playSegment(id: string, start: number, end: number, focus: number) {
  movie.pause();
  showLine(element('campaign-preview-error'));
  const crop = framing.value === 'crop';
  clip.style.objectFit = crop ? 'cover' : 'contain';
  clip.onloadedmetadata = () => {
    const width = clip.videoHeight * 9 / 16;
    const margin = clip.videoWidth - width;
    const position = crop && margin > 0 ? (clip.videoWidth * focus - width * 50) / margin : 50;
    clip.style.objectPosition = Math.max(0, Math.min(100, position)) + '% center';
  };
  clip.onplay = () => {
    if (clip.currentTime < start || clip.currentTime >= end - .02) clip.currentTime = start;
  };
  clip.ontimeupdate = () => {
    if (clip.currentTime >= end) clip.pause();
  };
  clip.src = '/api/history/' + id + '/video#t=' + start + ',' + end;
  preview.showModal();
  void clip.play().catch(error => {
    if (preview.open && error.name !== 'AbortError') showLine(element('campaign-preview-error'), '原片无法播放，请确认浏览器支持这段录像。');
  });
}

element('campaign-close').onclick = () => preview.close();
preview.onclose = () => {
  clip.pause();
  clip.removeAttribute('src');
  clip.load();
};

function field(caption: string, input: HTMLElement) {
  return node('label', '', [node('span', '', message(caption)), input]);
}

function issue(problem: CampaignProblem, index: number, recording: CampaignSource) {
  const include = node('input', '', '', { type: 'checkbox', checked: index < problemLimit });
  const title = node('input', '', '', { type: 'text', required: true, value: problem.title, maxLength: 60 });
  const type = node('input', '', '', { type: 'text', required: true, value: problem.type, maxLength: 32 });
  const description = node('textarea', '', '', { rows: 4, required: true, value: problem.description, maxLength: 400 });
  const timing = { type: 'number', min: '0', max: String(recording.durationMs / 1000), step: '.001', required: true };
  const start = node('input', '', '', { ...timing, value: String(problem.startMs / 1000) });
  const end = node('input', '', '', { ...timing, value: String(problem.endMs / 1000) });
  const focus = node('input', '', '', { type: 'number', min: '0', max: '100', step: 'any', value: String(problem.center ?? '') });
  const focusField = field('单段中心（%）', focus);
  focusField.className = 'campaign-crop';
  const play = node('button', 'button button-quiet', message('预览原片'), { type: 'button' });
  const stamp = node('span', 'campaign-time');
  const summary = node('p', 'settings-hint');
  const fields = node('div', 'campaign-fields', [
    node('div', 'campaign-columns', [field('问题标题', title), field('问题类型', type)]),
    node('div', 'campaign-times', [field('开始（秒）', start), field('结束（秒）', end), focusField, play]),
    field('问题正文', description),
  ]);
  const panel = node('fieldset', 'campaign-issue', [
    node('legend', '', [node('label', '', [include, node('span', '', message('问题 {n}', { n: index + 1 }))]), stamp]), summary, fields,
  ]);
  function updateTimes() {
    const duration = Math.round((end.valueAsNumber - start.valueAsNumber) * 1000);
    const invalid = duration < Math.min(1000, recording.durationMs) || duration > 30_000;
    end.setCustomValidity(invalid ? message('每段原片应为 1 到 30 秒。录像不足 1 秒时请保留整段。')() : '');
    stamp.textContent = Number.isFinite(duration) && !invalid
      ? timeLabel(Math.round(start.valueAsNumber * 1000), true) + ' – ' + timeLabel(Math.round(end.valueAsNumber * 1000), true) : '';
  }
  start.oninput = end.oninput = updateTimes;
  updateTimes();
  function updateSelection() {
    panel.disabled = fields.hidden = !include.checked;
    summary.hidden = include.checked;
    summary.textContent = title.value;
  }
  updateSelection();
  include.onchange = () => {
    updateSelection();
    updateControls();
  };
  play.onclick = () => {
    if (start.reportValidity() && end.reportValidity() && center.reportValidity() && focus.reportValidity()) {
      playSegment(recording.id, start.valueAsNumber, end.valueAsNumber, focus.value ? focus.valueAsNumber : center.valueAsNumber);
    }
  };
  function read(): CampaignProblem {
    return {
      title: title.value, type: type.value, description: description.value,
      startMs: Math.round(start.valueAsNumber * 1000), endMs: Math.round(end.valueAsNumber * 1000),
      ...(focus.value && !focus.disabled ? { center: focus.valueAsNumber } : {}),
    };
  }
  return { panel, read, include, focus };
}

function updateFraming() {
  const crop = framing.value === 'crop';
  form.classList.toggle('is-cropped', crop);
  center.disabled = !crop;
  for (const row of rows) {
    row.focus.disabled = !crop;
    row.focus.placeholder = center.value;
  }
}

function readDraft(): CampaignDraft {
  return {
    game: game.value, overview: overview.value, shortReview: review.value,
    ...(headline.value.trim() ? { headline: headline.value } : {}),
    framing: framing.value === 'crop' ? 'crop' : 'fit', center: center.disabled ? 50 : center.valueAsNumber,
    problems: rows.filter(row => row.include.checked).map(row => row.read()),
  };
}

function fillDraft(recording: CampaignSource, draft: CampaignDraft) {
  game.value = draft.game;
  overview.value = draft.overview;
  headline.value = draft.headline ?? '';
  review.value = draft.shortReview;
  framing.value = draft.framing;
  center.value = String(draft.center);
  rows = draft.problems.map((problem, i) => issue(problem, i, recording));
  element('campaign-problems').replaceChildren(...rows.map(row => row.panel));
  showLine(element('campaign-selection-limit'), rows.length > problemLimit
    ? message('每个视频最多选 {limit} 条。取消勾选后可改选其他问题。', { limit: problemLimit }) : '');
  updateFraming();
  reportLink.href = '/?analysis=' + recording.id;
}

function running(job: CampaignExport) {
  return job.status === 'rendering' || job.status === 'queued';
}

function updateControls() {
  const count = rows.filter(row => row.include.checked).length;
  for (const row of rows) row.include.disabled = !row.include.checked && count >= problemLimit;
  setText(element('campaign-count'), message('选中 {count} / {total}', { count, total: rows.length }));
  form.hidden = reportLink.hidden = !source;
  form.inert = loading || submitting;
  versions.disabled = sourcePicker.disabled = loading || submitting;
  for (const button of document.querySelectorAll<HTMLButtonElement>('.campaign-shell button[type="submit"]')) {
    button.hidden = !source;
    button.disabled = !count || loading || submitting || jobs.some(running);
  }
  element('campaign-cover-title').textContent = selected?.game ?? game.value;
}

function showVersions(job?: CampaignExport) {
  if (job !== selected || job?.status === 'complete') output.scrollTop = 0;
  selected = job;
  versions.hidden = !jobs.length;
  versions.replaceChildren(...jobs.map(item => node('option', '',
    message('{game} · {time} · {status}', { game: item.game, time: () => dateLabel(item.createdAt), status: message(statuses[item.status]) }),
    { value: item.id })));
  if (!selected) versions.prepend(node('option', '', message('尚未生成 · 查看其他导出记录'), { value: '', disabled: true }));
  versions.value = selected?.id ?? '';
  const ready = job?.status === 'complete';
  element('campaign-cover').hidden = ready;
  movie.hidden = element('campaign-downloads').hidden = !ready;
  if (ready) {
    const base = exportsPath + job.id;
    if (movie.getAttribute('src') !== base + '/video') movie.src = base + '/video';
    element<HTMLAnchorElement>('campaign-mp4').href = base + '/video?download=1';
    element<HTMLAnchorElement>('campaign-srt').href = base + '/subtitles';
  } else if (movie.hasAttribute('src')) {
    movie.removeAttribute('src');
    movie.load();
  }
  showLine(exportError, selected?.error);
  updateControls();
}

function updateProgress() {
  const active = jobs.find(running);
  progress.hidden = !active;
  progress.value = active?.progress ?? 0;
  showLine(element('campaign-job'), active ? message('{game} · {status} {n}%', {
    game: active.game, status: message(statuses[active.status]), n: active.progress,
  }) : '');
}

async function watch(job: CampaignExport) {
  while (running(job)) {
    await new Promise(resolve => setTimeout(resolve, 1800));
    try {
      const result = await readJson<{ job: CampaignExport }>(exportsPath + job.id, '无法读取导出进度。');
      const previous = job.status;
      Object.assign(job, result.job);
      updateProgress();
      if (previous !== job.status) showVersions(selected);
      else showLine(exportError, selected?.error);
    } catch (error) {
      if (!isConnectionError(error)) {
        job.status = 'failed';
        job.error = reason(error);
        updateProgress();
        showVersions(selected);
        return;
      }
      showLine(exportError, reason(error));
      await new Promise(resolve => setTimeout(resolve, 8000));
    }
  }
}

async function openDraft(recording?: CampaignSource, version?: CampaignExport, original = false) {
  if (dirty && !confirm(message('放弃还未导出的修改？')())) {
    sourcePicker.value = source?.id ?? '';
    versions.value = selected?.id ?? '';
    return;
  }
  loading = true;
  updateControls();
  showLine(pageError);
  showLine(submitError);
  try {
    if (recording) {
      const path = version ? exportsPath + version.id : api + '/' + recording.id + (original ? '?original=1' : '');
      const { draft } = await readJson<{ draft: CampaignDraft }>(path, '无法读取活动稿件。');
      fillDraft(recording, draft);
    }
    source = recording;
    history.replaceState(null, '', source ? '/campaign?analysis=' + source.id : '/campaign');
    showVersions(original ? undefined : version ?? jobs.find(job => job.analysisId === source?.id));
    dirty = false;
  } catch (error) {
    showLine(pageError, reason(error));
  } finally {
    loading = false;
    sourcePicker.value = source?.id ?? '';
    versions.value = selected?.id ?? '';
    updateControls();
  }
}

framing.onchange = updateFraming;
center.oninput = updateFraming;
form.oninput = () => {
  dirty = true;
  showLine(submitError);
  element('campaign-cover-title').textContent = selected?.game ?? game.value;
};
reset.onclick = () => void openDraft(source, undefined, true);
sourcePicker.onchange = () => void openDraft(sources.find(item => item.id === sourcePicker.value));
versions.onchange = () => {
  const job = jobs.find(item => item.id === versions.value);
  if (job) void openDraft(sources.find(item => item.id === job.analysisId), job);
};

form.onsubmit = async event => {
  event.preventDefault();
  if (!source || loading || submitting || jobs.some(running)) return;
  submitting = true;
  showLine(submitError);
  updateControls();
  try {
    const { job } = await fetchJson<{ job: CampaignExport }>(api + '/' + source.id, '无法提交视频导出。', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(readDraft()),
    });
    dirty = false;
    jobs.unshift(job);
    showVersions(job);
    updateProgress();
    if (running(job)) void watch(job);
    output.scrollIntoView({ block: 'nearest' });
  } catch (error) {
    showLine(submitError, reason(error));
    submitError.scrollIntoView({ block: 'nearest' });
  } finally {
    submitting = false;
    updateControls();
  }
};

async function load() {
  try {
    const index = await readJson<{ sources: CampaignSource[]; exports: CampaignExport[]; problemLimit: number }>(api, '无法读取活动视频。');
    problemLimit = index.problemLimit;
    sources = index.sources;
    jobs = index.exports;
    element('campaign-source').hidden = !sources.length;
    element('campaign-empty').hidden = Boolean(sources.length);
    element('campaign-workspace').hidden = !sources.length && !jobs.length;
    sourcePicker.replaceChildren(...sources.map(item => node('option', '',
      () => item.fileName + ' · ' + timeLabel(item.durationMs) + ' · ' + dateLabel(item.startedAt), { value: item.id })));
    const id = new URLSearchParams(location.search).get('analysis');
    const requested = sources.find(item => item.id === id);
    const initial = id ? requested : sources.find(item => item.id === jobs[0]?.analysisId) ?? sources[0];
    await openDraft(initial, !initial && !id ? jobs[0] : undefined);
    if (id && !requested) showLine(pageError, '这份报告没有可用的录像或体验问题。请选择其他报告。');
    updateProgress();
    for (const job of jobs.filter(running)) void watch(job);
  } catch (error) {
    showLine(pageError, reason(error));
  } finally {
    element('campaign-loading').hidden = true;
  }
}

void load();
