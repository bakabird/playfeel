import { element, node, option, showLine, timeLabel } from './dom.js';
import { showRewind } from './rewind.js';
import { homeModels } from './home-models.js';
import { setupGuide } from './setup-guide.js';
import { planName, planPicker, planStages, researchReader } from './home-plan.js';
import { PLAN_HEADER, ANALYSIS_JOB_ID, ANALYSIS_PREFILL_QUERY, isAnalysisFinished, isProblemVersion, JOB_ID_HEADER, LIBRARY_VIDEO_ID, VIDEO_LIBRARY_PATH } from '../contracts.js';
import type { AnalysisPlanChoice, AnalysisParameterPrefill, AnalysisQueue, AnalysisReplay, AngleReport, CommentaryReport, AngleReviewResults, Evidence, JobView, LibraryVideo, ModelSettings, PreferredVariant, RecommendationSummary, Report, Review, ReviewAngle } from '../contracts.js';
import { ApiError, fetchJson, isConnectionError, readJson, requestId, retryDelay } from './http.js';
import { currentLanguage, initializeLanguage, message, setText } from './i18n.js';
import type { LocalizedText } from './i18n.js';
import { problemGroups, problemOverview } from './report-reader.js';
import { partialReviewNotice, problemTimeline, recommendationGroups, screenshotGallery } from './recommendations.js';
import { createVideoThumbnails } from './video-thumbnails.js';
import { checkRecording, libraryHeaders, libraryVideoUrl, processingPicker, recordingIndicator, uploadLibraryVideo } from './video-upload.js';
import type { RecordingSelection } from './video-upload.js';

initializeLanguage();

const example = element<HTMLDialogElement>('example');
element('show-example').onclick = () => example.showModal();
const modelOptions = element<HTMLDetailsElement>('model-options');
const input = element<HTMLInputElement>('file');
const video = element<HTMLVideoElement>('video');
const player = element('player');
const screenshotDialog = element<HTMLDialogElement>('recording-screenshot-dialog');
const screenshotCaption = element('recording-screenshot-caption');
const screenshotImage = element<HTMLImageElement>('recording-screenshot-image');
const stage = element('stage');
const recording = recordingIndicator('home');
const processing = processingPicker();
stage.before(processing.control, recording.note);
const dropZone = element('drop-zone');
const chooseButton = element<HTMLButtonElement>('choose');
const replaceButton = element<HTMLButtonElement>('replace');
const attachButton = element<HTMLButtonElement>('attach-video');
const replayPlaceholder = element('replay-placeholder');
const analyzeButton = element<HTMLButtonElement>('analyze');
const analyzeHint = element('analyze-hint');
const queueStatus = element('analysis-queue-status');
const queueList = element('analysis-queue-list');
const status = element('status');
const statusText = element('status-text');
const percent = element('status-percent');
const progress = element<HTMLProgressElement>('progress');
const fileError = element('file-error');
const libraryStatus = element('library-upload-status');
const retryUpload = element<HTMLButtonElement>('retry-library-upload');
const analysisError = element('analysis-error');
const warnings = element('warnings');
const reportCard = element('report-card');
const planProgress = element('plan-progress');
let research: ReturnType<typeof researchReader> | undefined;
let replayJob: JobView | undefined;
let campaignSourceId: string | undefined;
let clipEnd: number | undefined;
const reportTitle = element('report-title');
const reportContent = element('report-content');
const commentaryReport = element('commentary-report');
const commentaryContent = element('commentary-content');
const commentaryComparison = element('commentary-comparison');
const commentaryReading = element('commentary-reading');
const commentaryOverview = element('commentary-overview');
const commentaryAdvice = element('commentary-advice');
const commentaryError = element('commentary-error');
const commentaryHistory = element<HTMLAnchorElement>('commentary-history');
const campaignLink = element<HTMLAnchorElement>('campaign-link');
const issueLink = element<HTMLAnchorElement>('issue-link');
const legacyReport = element('legacy-report');
const results = element('results');
const reportFilter = element('report-filter');
const angleReviewsPanel = element('angle-reviews-panel');
const recommendationColumns = element('recommendation-columns');
const standardRecommendationsLabel = element('standard-recommendations-label');
const oneShotRecommendations = element('one-shot-recommendations');
const oneShotResults = element('one-shot-results');
const oneShotPreference = element('one-shot-preference');
const preferenceStatus = element('one-shot-preference-status');
const preferenceError = element('one-shot-preference-error');
const voteButtons = { A: element<HTMLButtonElement>('prefer-a'), B: element<HTMLButtonElement>('prefer-b') };
const reviewsLabel = element('reviews-label');
const reportColumns = element('report-columns');
const workflowBPanel = element('workflow-b-panel');
const workflowBResults = element('workflow-b-results');
const recommendationsPanel = element('recommendations-panel');
const recommendations = element('recommendations');
const paramsPanel = element('analysis-params');
const editAnalysis = element<HTMLButtonElement>('edit-analysis');
const prefillNote = element('prefill-note');
const libraryPickers = document.querySelectorAll<HTMLAnchorElement>('[data-library-picker]');
const filter = element<HTMLSelectElement>('persona-filter');

let selected: LibraryVideo | undefined;
let pendingRecording: RecordingSelection | undefined;
let analysisId: string | undefined;
let attaching = false;
let objectURL: string | undefined;
let report: Report | undefined;
let reportDurationMs: number | undefined;
let thumbnails: ReturnType<typeof createVideoThumbnails> | undefined;
let screenshotLoad: AbortController | undefined;
let preferredOneShot: PreferredVariant | undefined;
let preferenceFailure: string | undefined;
const votesInFlight = new Set<string>();
const angles = new Map<string, ReviewAngle>();
let pendingSeek: number | undefined;
let pendingJob: { signature: string; id: string } | undefined;
let editingAnalysis = false;
let isBusy = false;
let queueLoading = false;
let queueFingerprint = '';
let queueHasWork = false;
let analysisWatch: AbortController | undefined;
const labels = { frame: message('画面'), dialogue: message('对白'), music: message('配乐'), sound: message('音效') };

function identify(target: HTMLElement, id: string) {
  const color = angles.get(id)?.color;
  if (color && /^#[0-9a-f]{6}$/i.test(color)) target.style.setProperty('--persona-color', color);
}

function showStatus(text: LocalizedText, value: number) {
  status.hidden = false;
  setText(statusText, typeof text === 'string' ? message(text) : text);
  percent.textContent = value + '%';
  progress.value = value;
}

function setAnalysisId(id?: string, recheck = false) {
  analysisId = id;
  const url = new URL(location.href);
  if (!recheck) url.searchParams.delete('recheck');
  if (id) {
    url.searchParams.set('analysis', id);
    url.searchParams.delete(ANALYSIS_PREFILL_QUERY);
    for (const picker of libraryPickers) picker.href = '/library';
  } else url.searchParams.delete('analysis');
  if (!id && selected) url.searchParams.set('video', selected.id);
  else url.searchParams.delete('video');
  history.replaceState(history.state, '', url);
}

function displayVideo(source?: string, readOnly = false) {
  pendingSeek = undefined;
  clipEnd = undefined;
  if (screenshotDialog.open) screenshotDialog.close();
  thumbnails?.dispose();
  thumbnails = source ? createVideoThumbnails(source) : undefined;
  player.hidden = !source;
  const needsVideo = Boolean(report && analysisId && !source && !readOnly);
  dropZone.hidden = Boolean(source) || needsVideo;
  replayPlaceholder.hidden = !needsVideo;
  video.preload = source?.startsWith('blob:') ? 'metadata' : 'none';
  if (source) video.src = source;
  else if (video.hasAttribute('src')) {
    video.removeAttribute('src');
    video.load();
  }
}

function selectLibraryVideo(item: LibraryVideo, source?: string, updateAddress = true) {
  recording.match(item.durationMs);
  selected = item;
  if (updateAddress) {
    stopWatchingAnalysis();
    setAnalysisId();
  }
  element('video-actions').hidden = false;
  element('file-name').textContent = item.alias || item.fileName;
  element('file-meta').textContent = timeLabel(item.durationMs) + ' · ' + (item.size / 1024 / 1024).toFixed(1) + ' MiB';
  if (!source || video.error) {
    showLine(fileError);
    displayVideo(libraryVideoUrl(item));
  }
  renderReport();
}

async function saveLocalVideo(selection: RecordingSelection) {
  if (isBusy) return;
  retryUpload.hidden = true;
  showLine(fileError);
  setBusy(true);
  try {
    const uploaded = await uploadLibraryVideo(selection, text => showLine(libraryStatus, text), processing.select.value);
    pendingRecording = undefined;
    showLine(libraryStatus, uploaded.reused ? '视频已在资料库中，已直接复用。' : '视频已加入资料库。');
    selectLibraryVideo(uploaded.video, objectURL);
  } catch (error) {
    showLine(libraryStatus);
    showLine(fileError, error instanceof Error && error.name !== 'TypeError' ? error.message : '无法上传视频到资料库，请重试。');
    retryUpload.hidden = false;
  } finally {
    setBusy(false);
  }
}

function resetRecording() {
  stopWatchingAnalysis();
  pendingRecording = undefined;
  pendingJob = undefined;
  selected = undefined;
  reportDurationMs = undefined;
  setAnalysisId();
  showLine(fileError);
  showLine(analysisError);
  showLine(libraryStatus);
  retryUpload.hidden = true;
  status.hidden = true;
  warnings.hidden = true;
  report = undefined;
  editingAnalysis = false;
  filter.value = '';
  if (objectURL) URL.revokeObjectURL(objectURL);
  objectURL = undefined;
}

async function readRecording(file: File) {
  setBusy(true);
  showLine(fileError);
  showLine(libraryStatus, '正在读取录像时长…');
  try {
    return await checkRecording(file);
  } catch (error) {
    showLine(fileError, error instanceof Error ? error.message : '无法读取视频。请检查文件是否完整。');
  } finally {
    showLine(libraryStatus);
    setBusy(false);
  }
}

async function chooseFile(file: File | undefined) {
  if (isBusy || !file) return;
  const choosing = document.activeElement === chooseButton;
  const selection = await readRecording(file);
  if (!selection) return;
  resetRecording();
  pendingRecording = selection;
  recording.set(selection.mode);
  element('video-actions').hidden = false;
  element('file-name').textContent = file.name;
  const duration = selection.durationMs ? timeLabel(selection.durationMs) + ' · ' : '';
  element('file-meta').textContent = duration + (file.size / 1024 / 1024).toFixed(1) + ' MiB';
  objectURL = URL.createObjectURL(file);
  displayVideo(objectURL);
  renderReport();
  await saveLocalVideo(selection);
  if (choosing && document.activeElement === document.body) replaceButton.focus();
}

function setBusy(busy: boolean) {
  isBusy = busy;
  input.disabled = chooseButton.disabled = replaceButton.disabled = attachButton.disabled = busy;
  processing.select.disabled = busy;
  retryUpload.disabled = busy;
  updateAnalysisControls();
}

function updateAnalysisControls() {
  models.setBusy(isBusy);
  plans.select.disabled = isBusy;
  editAnalysis.disabled = isBusy;
  if (modelOptions.querySelector('.observation-model-options + p:not([hidden])')) modelOptions.open = true;
  analyzeButton.disabled = isBusy || plans.invalid || !selected || models.invalid;
  setText(analyzeButton, message(isBusy ? '请稍候…' : !analysisError.hidden ? '重试分析'
    : queueHasWork || analysisWatch ? '加入队列' : report ? '重新分析' : '开始分析'));
  showLine(analyzeHint, isBusy ? '' : pendingRecording ? '视频入库后即可分析。' : !selected ? '先选一段录像。' : '');
}

function personaName(id: string) {
  return () => {
    const angle = angles.get(id);
    if (!angle) return id;
    return currentLanguage() === 'en' ? angle.name : angle.label;
  };
}

function populateReportFilter(reviews: Review[]) {
  const before = filter.value;
  const ids = new Set(reviews.map(({ personaId }) => personaId));
  filter.replaceChildren(option(message('全部角度'), ''), ...Array.from(ids, id => option(personaName(id), id)));
  if (ids.has(before)) filter.value = before;
}

function seek(ms: number) {
  if (Number.isFinite(video.duration)) {
    video.currentTime = Math.min(ms / 1000, video.duration);
  } else {
    pendingSeek = ms;
    if (video.preload === 'none') {
      video.preload = 'metadata';
      video.load();
    }
  }
}

function showRecommendationScreenshot(ms: number, image: string, archived = false) {
  screenshotLoad?.abort();
  const load = screenshotLoad = new AbortController();
  const time = message('{seconds} 秒', { seconds: ms / 1000 });
  setText(screenshotCaption, message('录像截图 · {time}', { time }));
  screenshotImage.src = image;
  if (!screenshotDialog.open) screenshotDialog.showModal();
  if (archived) return;
  void thumbnails?.enlarged(ms, load.signal).then(enlarged => {
    if (enlarged && !load.signal.aborted && screenshotDialog.open) screenshotImage.src = enlarged;
  });
}

function recommendationVideo() {
  const durationMs = reportDurationMs ?? selected?.durationMs ?? video.duration * 1000;
  if (!thumbnails || !Number.isFinite(durationMs) || durationMs <= 0) return;
  return {
    durationMs,
    observe: thumbnails.observe,
    preview: showRecommendationScreenshot,
    seek(ms: number) {
      seek(ms);
      const bounds = player.getBoundingClientRect();
      if (bounds.top < 0 || bounds.bottom > window.innerHeight) {
        player.scrollIntoView({ block: 'start', inline: 'nearest' });
      }
    },
  };
}

function timeButton(ms: number) {
  const label = timeLabel(ms, true);
  const button = node('button', 'time-button', label, {
    type: 'button', disabled: !video.hasAttribute('src'), onclick: () => seek(ms),
  });
  setText(button, message('跳到 {time}', { time: label }), 'aria-label');
  return button;
}

function evidenceDetails(ids: string[], evidence: ReadonlyMap<string, Evidence>) {
  const anchors = ids.map(id => evidence.get(id)).filter(anchor => anchor !== undefined);
  if (!anchors.length) return [];
  const list = node('ul', 'evidence-details', anchors.map(anchor => node('li', '', [
    timeButton(anchor.startMs), node('span', '', () => labels[anchor.kind]() + ' · ' + anchor.observation),
  ])));
  return [node('details', '', [node('summary', '', message('查看依据')), list])];
}

function feedbackModel(modelId: string) {
  return node('div', 'feedback-model', [node('span', '', message('模型 ID')), node('code', '', modelId)]);
}

function reviewCard(review: Review, evidence: ReadonlyMap<string, Evidence>) {
  const title = node('div', 'review-heading', [node('span', 'persona-dot'), node('h3', '', personaName(review.personaId))]);
  const card = node('article', 'review', [
    title, feedbackModel(review.modelId), node('p', '', review.text), ...evidenceDetails(review.evidenceIds, evidence),
  ]);
  identify(card, review.personaId);
  return card;
}

type CompletedAdvice = Extract<RecommendationSummary, { status: 'complete' }>;
function renderRecommendations(target: HTMLElement, summary: CompletedAdvice, evidence: ReadonlyMap<string, Evidence>) {
  target.replaceChildren(feedbackModel(summary.modelId), node('p', 'recommendation-overview', summary.overview),
    ...recommendationGroups(summary.recommendations, item => evidenceDetails(item.evidenceIds, evidence), recommendationVideo()));
}

function renderReviews(target: HTMLElement, output?: AngleReviewResults) {
  if (!output) return target.replaceChildren(node('p', 'empty-copy', message('此版本未能生成。')));
  const evidence = new Map(output.evidence.map(item => [item.id, item]));
  const cards = output.reviews.filter(review => !filter.value || filter.value === review.personaId)
    .map(review => reviewCard(review, evidence));
  target.replaceChildren(cards.length ? node('div', 'results-list', cards) : node('p', 'empty-copy', message('这个角度暂时没有评测。')));
}

function canVote() {
  return report?.kind === 'angle' && report.recommendationSummary?.status === 'complete' && report.oneShotRecommendation?.status === 'complete';
}

function renderOneShotPreference() {
  oneShotPreference.hidden = !canVote();
  const saving = Boolean(analysisId && votesInFlight.has(analysisId));
  for (const [variant, button] of Object.entries(voteButtons)) {
    button.disabled = saving || !analysisId;
    button.setAttribute('aria-pressed', String(preferredOneShot === variant));
  }
  showLine(preferenceStatus, saving ? '正在保存偏好…'
    : preferredOneShot ? message('已保存偏好 · {variant}', { variant: preferredOneShot }) : '');
  showLine(preferenceError, preferenceFailure);
}

async function chooseOneShotPreference(preference: PreferredVariant) {
  const id = analysisId;
  if (!id || !canVote() || preferredOneShot === preference || votesInFlight.has(id)) return;
  votesInFlight.add(id);
  preferenceFailure = undefined;
  renderOneShotPreference();
  const fallback = '无法保存偏好，请重试。';
  try {
    const saved = await fetchJson<{ preference: PreferredVariant }>('/api/history/' + id + '/one-shot-preference', fallback, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ preference }), signal: AbortSignal.timeout(15_000),
    });
    if (analysisId === id) preferredOneShot = saved.preference;
  } catch (error) {
    if (analysisId === id) preferenceFailure = error instanceof ApiError ? error.message : fallback;
  } finally {
    votesInFlight.delete(id);
    if (analysisId === id) renderOneShotPreference();
  }
}

function showStages(job?: JobView, reader?: ReturnType<typeof researchReader>) {
  planProgress.hidden = !job?.plan;
  if (!job?.plan) {
    planProgress.replaceChildren();
    return;
  }
  const previous = planProgress.querySelector<HTMLDetailsElement>('.plan-progress');
  const key = [job.id, job.plan.revision, job.phase].join('/');
  if (!reader && previous?.dataset.key === key) return;
  const panel = planStages(job.plan, job, previous, reader);
  panel.dataset.key = key;
  planProgress.replaceChildren(panel);
}

function playClip({ startUs, endUs }: { startUs: number; endUs: number }) {
  seek(startUs / 1000);
  clipEnd = endUs / 1_000_000;
  player.scrollIntoView({ block: 'center' });
  void video.play().catch(() => { clipEnd = undefined; });
}

video.addEventListener('timeupdate', () => {
  if (clipEnd !== undefined && video.currentTime >= clipEnd) video.pause();
});
video.addEventListener('pause', () => { clipEnd = undefined; });

function renderResearch(job?: JobView) {
  research = job?.plan ? researchReader(job, {
    video: recommendationVideo(),
    preview: (ms, url) => showRecommendationScreenshot(ms, url, true),
    play: video.hasAttribute('src') ? playClip : undefined,
  }) : undefined;
  if (job) showStages(job, research);
}

function renderReport() {
  thumbnails?.clearObservers();
  if (report && thumbnails && !recommendationVideo() && video.preload === 'none') {
    video.preload = 'metadata';
    video.load();
  }
  const showParams = !report || editingAnalysis;
  paramsPanel.hidden = !showParams;
  setText(reportTitle, message(showParams ? '分析设置' : '评测反馈'));
  reportCard.classList.toggle('full-report', !showParams && Boolean(report?.kind === 'commentary'
    || report?.recommendationSummary || report?.comparison || report?.angleComparison));
  element('synthetic-label').hidden = showParams;
  editAnalysis.hidden = !report || !selected;
  setText(editAnalysis, message(showParams ? '返回反馈' : '调整分析设置'));
  reportContent.hidden = showParams;
  commentaryReport.hidden = report?.kind !== 'commentary';
  legacyReport.hidden = report?.kind !== 'angle';
  updateAnalysisControls();
  renderResearch(replayJob);
  if (report?.kind === 'commentary') renderCommentaryReport(report);
  else if (report) renderLegacyReport(report);
}

function fillCommentary(title: HTMLElement, overview: HTMLElement, advice: HTMLElement,
  commentary: CompletedAdvice, evidence: Map<string, Evidence>) {
  setText(title, message(commentary.omitted?.length ? '已核实的观察' : '概述短评'));
  overview.replaceChildren(...partialReviewNotice(commentary.recommendations.length, commentary.omitted?.length),
    feedbackModel(commentary.modelId), node('p', 'recommendation-overview', commentary.overview));
  const reader = research;
  const groups = recommendationGroups(commentary.recommendations, ({ evidenceIds, citations, videoFrames, evidenceKind }) => [
    ...evidenceDetails(evidenceIds, evidence),
    ...(reader && videoFrames?.length ? reader.frameGallery(videoFrames) : []),
    ...(reader && citations ? citations.map(ref => reader.citation(ref, Boolean(evidenceKind))) : []),
  ], recommendationVideo());
  advice.replaceChildren(...(groups.length ? groups : [node('p', 'empty-copy', message('暂无改动建议。'))]));
}

function commentaryVariant(title: string, result: RecommendationSummary, evidence: Map<string, Evidence>, readVideo?: boolean) {
  const section = node('section', 'commentary-variant', [node('h3', '', message(title))]);
  if (readVideo !== undefined) {
    section.append(node('p', 'settings-hint', message(readVideo ? '已读到画面' : '未读到画面')));
  }
  if (result.status === 'failed') {
    section.append(node('p', 'error', message('此版本未能生成。')));
    return section;
  }
  const heading = node('h4', 'reviews-title');
  const overview = node('div');
  const advice = node('div');
  fillCommentary(heading, overview, advice, result, evidence);
  section.append(heading, overview, node('h4', 'reviews-title', message('改动建议')), advice);
  return section;
}

function renderCommentaryReport({ commentary, evidence, comparison, reviewFrameTimesUs }: CommentaryReport) {
  const problems = 'version' in commentary;
  campaignLink.hidden = true;
  setText(element('commentary-advice-title'), message(problems ? '体验问题' : '改动建议'));
  commentaryContent.hidden = Boolean(comparison) || commentary.status !== 'complete';
  commentaryComparison.hidden = !comparison;
  showLine(commentaryReading, comparison || commentary.readVideo === undefined ? ''
    : commentary.readVideo ? '评论作者已读到画面' : '评论作者未读到画面');
  commentaryHistory.hidden = !analysisId || (!problems && !comparison && commentary.status === 'complete' && !commentary.omitted?.length);
  if (analysisId) commentaryHistory.href = '/history/' + analysisId;
  showLine(commentaryError, replayJob?.error || (!comparison && commentary.status === 'failed'
    ? problems ? '评论未能生成。可在请求记录中查看研究物料和审查详情。' : '评论未能生成。可在请求记录中查看画面观察和错误详情。' : ''));
  const evidenceById = new Map(evidence.map(item => [item.id, item]));
  if (problems) {
    if (commentary.status === 'failed') return;
    setText(element('commentary-title'), message('概述短评'));
    commentaryOverview.replaceChildren(feedbackModel(commentary.modelId), problemOverview(commentary.overview));
    const timeline = problemTimeline(commentary.problems, reviewFrameTimesUs, evidenceById);
    const source = recommendationVideo();
    if (campaignSourceId && campaignSourceId === analysisId && source
      && timeline.some(group => group.rows.some(row => row.times.some(time => time >= 0 && time < source.durationMs)))) {
      campaignLink.href = '/campaign?analysis=' + campaignSourceId;
      campaignLink.hidden = false;
    }
    commentaryAdvice.replaceChildren(...problemGroups(timeline, (item, times) => {
      const start = times[0];
      if (start === undefined) return [];
      const stamp = timeLabel(start, true);
      if (!source) return [node('span', 'problem-time', stamp), ...(research?.archivedFrames(item.citations) ?? [])];
      const replay = node('button', 'time-button problem-time', message('回看 {time}', { time: stamp }), {
        type: 'button', onclick: () => playClip({
          startUs: Math.max(0, start - 1000) * 1000,
          endUs: Math.min(source.durationMs, Math.min(times.at(-1)!, start + 5000) + 1500) * 1000,
        }),
      });
      return [replay, ...screenshotGallery(new Set(times), source)];
    }));
  } else if (comparison) {
    commentaryComparison.replaceChildren(
      commentaryVariant(research ? 'A · 根据研究物料写评论' : 'A · 根据画面观察写评论', commentary, evidenceById),
      commentaryVariant('B · 可直接读取录像', comparison.commentary, evidenceById, comparison.readVideo),
    );
  } else if (commentary.status === 'complete') {
    fillCommentary(element('commentary-title'), commentaryOverview, commentaryAdvice, commentary, evidenceById);
  }
}

function renderLegacyReport(report: AngleReport) {
  const summary = report.recommendationSummary ?? report.comparison;
  const workflow = report.angleComparison;
  const oneShot = report.oneShotRecommendation;
  recommendationsPanel.hidden = !summary && !oneShot;
  standardRecommendationsLabel.hidden = oneShotRecommendations.hidden = !oneShot;
  recommendationColumns.classList.toggle('is-comparison', Boolean(oneShot));
  angleReviewsPanel.hidden = Boolean(oneShot && !report.reviews.length);
  renderOneShotPreference();
  workflowBPanel.hidden = !workflow;
  reportColumns.classList.toggle('has-workflow', Boolean(workflow));
  const a = workflow?.primary === 'B' ? undefined : report;
  const b = workflow?.primary === 'B' ? report : workflow?.other.status === 'complete' ? workflow.other : undefined;
  setText(reviewsLabel, message(workflow ? 'A · 角度代理直接查帧' : '分角度评测'));
  const reviews = [...(a?.reviews ?? []), ...(b?.reviews ?? [])];
  reportFilter.hidden = !reviews.length;
  populateReportFilter(reviews);
  element('reviews-count').textContent = workflow ? '' : String(report.reviews.length);
  const evidence = new Map(report.evidence.map(item => [item.id, item]));
  renderReviews(results, a);
  if (workflow) renderReviews(workflowBResults, b);
  if (summary?.status === 'complete') renderRecommendations(recommendations, summary, evidence);
  else recommendations.replaceChildren(node('p', 'empty-copy', message(oneShot
    ? 'A 版综合改动建议未能生成。' : '综合改动建议未能生成，已保留分角度评测。')));
  if (oneShot?.status === 'complete') renderRecommendations(oneShotResults, oneShot, new Map());
  else oneShotResults.replaceChildren(node('p', 'empty-copy', message('B 版 One-shot 改动建议未能生成。')));
}

async function submitAnalysis(item: LibraryVideo) {
  const metadata = libraryHeaders(item.id);
  metadata.set(PLAN_HEADER, JSON.stringify(plans.selection));
  models.apply(metadata);
  const signature = JSON.stringify([...metadata]);
  const id = pendingJob?.signature === signature ? pendingJob.id : requestId();
  pendingJob = { signature, id };
  metadata.set(JOB_ID_HEADER, id);
  try {
    for (let attempt = 1; ; attempt++) {
      try {
        const job = await fetchJson<JobView>('/api/jobs', '无法提交分析，请重试。', {
          method: 'POST', headers: metadata, signal: AbortSignal.timeout(20_000),
        });
        pendingJob = undefined;
        return job;
      } catch (error) {
        if (!isConnectionError(error) || attempt >= 3) throw error;
        showStatus('连接不稳，正在确认分析是否已提交…', 5);
        await retryDelay(attempt);
      }
    }
  } catch (error) {
    if (error instanceof ApiError && !isConnectionError(error)) {
      pendingJob = undefined;
      if (error.status === 409) { void models.refresh(); void plans.refresh(); }
    }
    throw error;
  }
}

const analysisMessages: Record<JobView['phase'], string> = {
  research: '正在生成研究物料…',
  queued: '正在排队…',
  saving: '等待保存，正在自动重试…',
  video: '正在定位游戏画面…',
  audio: '正在识别对白、配乐与音效…',
  observing: '正在看游戏画面…',
  reacting: '正在按各角度撰写评测…',
  synthesizing: '正在撰写评论…',
  'fact-review': '正在核对问题描述中的事实…',
  'grammar-review': '正在检查问题描述的文法…',
  auditing: '正在审查短评和建议…',
  reauditing: '正在复核改写后的评论…',
  'one-shot': '正在等待 One-shot 改动建议…',
  complete: '分析完成',
  failed: '分析未完成',
  interrupted: '这次分析已中断。',
};

function analysisStatus({ phase, reviewScope }: Pick<JobView, 'phase' | 'reviewScope'>) {
  const stage = message(analysisMessages[phase]);
  if (!reviewScope) return stage;
  return message(reviewScope === 'local' ? '局部速评 · {stage}' : '整体深评 · {stage}', { stage });
}

async function refreshAnalysisQueue() {
  if (queueLoading || document.hidden) return;
  queueLoading = true;
  try {
    const data = await fetchJson<AnalysisQueue>('/api/jobs/queue', '无法读取处理队列。', { signal: AbortSignal.timeout(5000) });
    const fingerprint = JSON.stringify(data);
    queueHasWork = Boolean(data.active || data.waiting.length || data.saving?.length);
    queueList.hidden = !queueHasWork;
    if (fingerprint !== queueFingerprint) {
      const rows = data.waiting.map(item => queueRow(item, message('排队第 {position} 位', { position: item.position })));
      if (data.active) {
        const { progress } = data.active;
        const row = queueRow(data.active, message('{stage} · {percent}%', { stage: analysisStatus(data.active), percent: progress }));
        const meter = node('progress', '', '', { value: progress, max: 100 });
        setText(meter, message('分析进度'), 'aria-label');
        row.append(stopAnalysisButton(data.active), meter);
        rows.unshift(row);
      }
      for (const item of data.saving ?? []) rows.unshift(queueRow(item, message(analysisMessages.saving)));
      queueList.replaceChildren(...rows);
      queueFingerprint = fingerprint;
    }
    showLine(queueStatus, queueHasWork ? '' : '没有正在处理或等待的任务。');
  } catch {
    showLine(queueStatus, '暂时无法读取处理队列，稍后自动重试。');
  } finally {
    queueLoading = false;
    updateAnalysisControls();
  }
}

function queueRow(item: { id: string; fileName: string; plan?: AnalysisPlanChoice }, label: LocalizedText) {
  return node('li', 'analysis-queue-item', [
    node('a', '', item.plan ? item.fileName + ' · ' + planName(item.plan) : item.fileName, { href: '/history/' + item.id }),
    node('span', '', label),
  ]);
}

function stopAnalysisButton({ id, stopping }: NonNullable<AnalysisQueue['active']>) {
  const button = node('button', 'button button-quiet', message(stopping ? '停止中…' : '停止分析'),
    { type: 'button', disabled: Boolean(stopping) });
  button.onclick = async () => {
    button.disabled = true;
    setText(button, message('停止中…'));
    try {
      await fetchJson('/api/jobs/' + id + '/stop', '无法停止分析，请重试。', { method: 'POST', signal: AbortSignal.timeout(5000) });
      void refreshAnalysisQueue();
    } catch (error) {
      button.disabled = false;
      setText(button, message('停止分析'));
      showLine(queueStatus, error instanceof ApiError ? error.message : '无法停止分析，请重试。');
    }
  };
  return button;
}

async function waitForJob(initial: JobView, signal: AbortSignal) {
  let job = initial;
  let failures = 0;
  const endpoint = '/api/jobs/' + initial.id;
  while (true) {
    signal.throwIfAborted();
    showStatus(analysisStatus(job), job.progress);
    showStages(job);
    if (isAnalysisFinished(job.phase)) return job;
    try {
      const query = new URLSearchParams({ phase: job.phase, progress: String(job.progress) });
      if (job.plan) query.set('revision', String(job.plan.revision));
      const response = await fetch(endpoint + '?' + query, { signal: AbortSignal.any([signal, AbortSignal.timeout(25_000)]) });
      if (!response.ok) throw new ApiError('无法读取分析任务，请重新提交。', response.status);
      if (response.status !== 204) job = await response.json() as JobView;
      failures = 0;
    } catch (error) {
      signal.throwIfAborted();
      if (!isConnectionError(error) && !(error instanceof SyntaxError)) throw error;
      failures++;
      showStatus('连接不稳，正在重新获取分析进度…', job.progress);
      await retryDelay(failures, signal);
    }
  }
}

function applyReport(job: JobView, preference?: PreferredVariant) {
  warnings.replaceChildren(...job.warnings.map(warning => node('li', '', message(warning))));
  warnings.hidden = !job.warnings.length;
  if (!job.report && !job.plan) throw new Error(job.error || '本次分析没有生成结果。');
  report = job.report ?? { kind: 'commentary', evidence: [], commentary: { status: 'failed' } };
  replayJob = job;
  reportDurationMs = job.durationMs;
  preferredOneShot = preference;
  preferenceFailure = undefined;
  editingAnalysis = false;
  filter.value = '';
}

async function withMediaTask(target: HTMLElement, fallback: string, work: () => Promise<void>) {
  setBusy(true);
  try {
    await work();
  } catch (error) {
    status.hidden = true;
    showLine(target, error instanceof Error ? error.message : fallback);
  } finally {
    setBusy(false);
  }
}

function stopWatchingAnalysis() {
  analysisWatch?.abort();
  replayJob = undefined;
  showStages();
  analysisWatch = undefined;
  status.hidden = true;
}

function showReplayVideo(data: AnalysisReplay, readOnly = false) {
  const { fileName, job, videoUrl } = data;
  if (job.durationMs !== undefined) recording.match(job.durationMs);
  element('file-name').textContent = fileName;
  element('file-meta').textContent = job.durationMs === undefined ? '' : timeLabel(job.durationMs);
  element('video-actions').hidden = false;
  displayVideo(videoUrl, readOnly);
}

async function watchAnalysis(id: string, { initial, recheck = false }: { initial?: JobView; recheck?: boolean } = {}) {
  stopWatchingAnalysis();
  const watcher = analysisWatch = new AbortController();
  const { signal } = watcher;
  const errorTarget = initial ? analysisError : fileError;
  const endpoint = '/api/history/' + id + '/result' + (recheck ? '?recheck=1' : '');
  const readReplay = () => readJson<AnalysisReplay>(endpoint, '无法读取分析结果。', signal);
  if (recheck) {
    status.hidden = false;
    setText(statusText, message('正在核对原稿、录像和审查记录…'));
    percent.textContent = '';
    progress.removeAttribute('value');
  }
  try {
    let data: AnalysisReplay | undefined;
    const job = initial ?? (data = await readReplay()).job;
    signal.throwIfAborted();
    if (!recheck && !isAnalysisFinished(job.phase)) {
      if (data) showReplayVideo(data);
      await waitForJob(job, signal);
      data = undefined;
    }
    data ??= await readReplay();
    signal.throwIfAborted();
    const result = data.job.report?.kind === 'commentary' ? data.job.report.commentary : undefined;
    const previewStatus = result?.status === 'complete' && result.omitted?.length ? '部分建议通过校验 · 仅预览' : '原稿校验通过 · 仅预览';
    showStatus(recheck ? previewStatus : analysisMessages[data.job.phase], data.job.progress);
    applyReport(data.job, data.oneShotPreference);
    const completed = !recheck && data.job.phase === 'complete' && result?.status === 'complete';
    showRewind(completed && 'problems' in result ? id : undefined);
    issueLink.hidden = !(completed && 'problems' in result && isProblemVersion(result.version)
      && result.problems.length > 0 && !data.job.report?.comparison);
    if (!issueLink.hidden) issueLink.href = '/issues?analysis=' + id;
    campaignSourceId = completed && data.videoUrl ? id : undefined;
    if (!initial || (data.job.plan && data.videoUrl)) showReplayVideo(data, recheck);
    renderReport();
    if (initial && (document.activeElement === document.body || document.activeElement === analyzeButton)) reportTitle.focus();
  } catch (error) {
    if (signal.aborted) return;
    const reason = error instanceof Error ? error.message : '无法读取分析结果。';
    if (recheck) {
      status.hidden = true;
      errorTarget.hidden = false;
      errorTarget.replaceChildren(node('span', '', message(reason)), ' ',
        node('a', '', message('返回原请求记录'), { href: '/history/' + id }));
    } else showLine(errorTarget, reason);
  } finally {
    if (analysisWatch === watcher) {
      analysisWatch = undefined;
      updateAnalysisControls();
      void refreshAnalysisQueue();
    }
  }
}

function prefillAnalysis(id: string, selectedVideo?: string) {
  const endpoint = '/api/history/' + id + '/parameters';
  for (const picker of libraryPickers) picker.href = '/library?' + new URLSearchParams({ [ANALYSIS_PREFILL_QUERY]: id });
  return withMediaTask(prefillNote, '无法回填原请求的参数。', async () => {
    showLine(prefillNote, '正在回填原请求的参数…');
    const data = await readJson<AnalysisParameterPrefill>(endpoint, '无法回填原请求的参数。');
    plans.set(data.plan);
    models.prefill(data);
    modelOptions.open = true;
    updateAnalysisControls();
    showLine(prefillNote, data.plan ? '已回填原请求的参数。' : '已回填旧请求的可用参数，重新分析将使用常规档。');
    let item = data.video;
    if (selectedVideo && selectedVideo !== item?.id) {
      item = await readJson<LibraryVideo>(VIDEO_LIBRARY_PATH + '/' + selectedVideo, '无法读取所选的视频。').catch(error => {
        if (!(error instanceof ApiError) || error.status !== 404) throw error;
        return undefined;
      });
    }
    if (item) selectLibraryVideo(item, undefined, false);
    else showLine(fileError, selectedVideo ? '所选录像已不在资料库，请重新选择视频。' : '资料库中未找到原录像，请选择视频。');
  });
}

function openLibraryVideo(id: string) {
  return withMediaTask(fileError, '找不到资料库中的视频。', async () => {
    const item = await readJson<LibraryVideo>(VIDEO_LIBRARY_PATH + '/' + id, '找不到资料库中的视频。');
    selectLibraryVideo(item);
  });
}

async function attachVideo(file: File | undefined) {
  if (!file || !analysisId || isBusy) return;
  const id = analysisId;
  const selection = await readRecording(file);
  if (!selection || analysisId !== id || replayPlaceholder.hidden) return;
  const endpoint = '/api/history/' + id + '/video';
  return withMediaTask(fileError, '无法关联原视频。', async () => {
    try {
      const { video: item } = await uploadLibraryVideo(selection, text => showLine(libraryStatus, text), processing.select.value);
      const linked = await fetchJson<{ videoUrl: string }>(endpoint, '无法关联原视频。', {
        method: 'PUT', headers: libraryHeaders(item.id),
      });
      reportDurationMs = item.durationMs;
      recording.match(item.durationMs);
      displayVideo(linked.videoUrl);
      campaignSourceId = analysisId;
      renderReport();
      showStatus('已关联原视频', 100);
    } finally {
      showLine(libraryStatus);
    }
  });
}

async function runAnalysis() {
  const item = selected;
  if (analyzeButton.disabled || !item || paramsPanel.hidden) return;
  stopWatchingAnalysis();
  showLine(analysisError);
  warnings.hidden = true;
  await withMediaTask(analysisError, '分析失败，请重试。', async () => {
    showStatus('正在提交分析…', 5);
    const initial = await submitAnalysis(item);
    setAnalysisId(initial.id);
    report = undefined;
    renderReport();
    void watchAnalysis(initial.id, { initial });
    void refreshAnalysisQueue();
  });
  if (!analysisError.hidden && document.activeElement === document.body) analyzeButton.focus();
}

function openVideoPicker(forAttachment: boolean) {
  attaching = forAttachment;
  input.click();
}

for (const button of [chooseButton, replaceButton, attachButton]) {
  button.addEventListener('click', () => openVideoPicker(button === attachButton));
}
voteButtons.A.addEventListener('click', () => { void chooseOneShotPreference('A'); });
voteButtons.B.addEventListener('click', () => { void chooseOneShotPreference('B'); });
analyzeButton.addEventListener('click', () => { void runAnalysis(); });
retryUpload.addEventListener('click', () => { if (pendingRecording) void saveLocalVideo(pendingRecording); });
editAnalysis.addEventListener('click', () => {
  editingAnalysis = !editingAnalysis;
  renderReport();
});
input.addEventListener('change', () => {
  const file = input.files?.[0];
  if (attaching) void attachVideo(file);
  else void chooseFile(file);
  input.value = '';
});

stage.addEventListener('dragover', event => {
  if (!event.dataTransfer?.types.includes('Files')) return;
  event.preventDefault();
  if (!isBusy) stage.classList.add('is-dragging');
});
stage.addEventListener('dragleave', event => {
  if (!(event.relatedTarget instanceof Node) || !stage.contains(event.relatedTarget)) stage.classList.remove('is-dragging');
});
stage.addEventListener('drop', event => {
  event.preventDefault();
  stage.classList.remove('is-dragging');
  const file = event.dataTransfer?.files[0];
  if (!replayPlaceholder.hidden) void attachVideo(file);
  else void chooseFile(file);
});
screenshotDialog.addEventListener('close', () => {
  if (screenshotDialog.open) return;
  screenshotLoad?.abort();
  screenshotLoad = undefined;
  screenshotImage.removeAttribute('src');
});
video.addEventListener('loadedmetadata', () => {
  const time = pendingSeek;
  pendingSeek = undefined;
  if (time !== undefined && Number.isFinite(video.duration)) seek(time);
  if (report && reportDurationMs === undefined && !selected && Number.isFinite(video.duration)) {
    reportDurationMs = video.duration * 1000;
    recording.match(reportDurationMs);
    element('file-meta').textContent = timeLabel(reportDurationMs);
    renderReport();
  }
});
video.addEventListener('error', () => {
  if (video.hasAttribute('src')) {
    if (pendingRecording && !retryUpload.hidden) return;
    showLine(fileError, pendingRecording ? '浏览器暂时无法预览原片，视频入库后会重试。'
      : selected ? '浏览器暂时无法预览这段录像，你仍可以开始分析。'
      : '浏览器无法播放这段录像，你仍可以查看反馈。');
  }
});
filter.addEventListener('change', renderReport);
const startup = JSON.parse(element('workbench-data').textContent ?? '') as { personas: ReviewAngle[]; models: ModelSettings; plans: AnalysisPlanChoice[] };
const plans = planPicker(startup.plans, () => {
  models.setPlan(plans.selection.planId, plans.fixedResearch);
  updateAnalysisControls();
});
const models = homeModels(updateAnalysisControls);
setupGuide(settings => models.refresh(settings));
models.setPlan(plans.selection.planId, plans.fixedResearch);
for (const angle of startup.personas) angles.set(angle.id, angle);
renderReport();
void models.refresh(startup.models);
window.addEventListener('focus', () => { void models.refresh(); void plans.refresh(); });
window.addEventListener('pageshow', event => { if (event.persisted) { void models.refresh(); void plans.refresh(); } });
const params = new URLSearchParams(location.search);
if (params.get('setup') === '1' && params.size === 1) {
  history.replaceState(history.state, '', location.pathname);
  element('show-setup').click();
}
const requestedAnalysis = params.get('analysis');
const requestedPrefill = params.get(ANALYSIS_PREFILL_QUERY);
const requestedVideo = params.get('video');
const jobId = new RegExp('^' + ANALYSIS_JOB_ID + '$');
const libraryVideoId = requestedVideo && new RegExp('^' + LIBRARY_VIDEO_ID + '$').test(requestedVideo) ? requestedVideo : undefined;
if (requestedAnalysis && jobId.test(requestedAnalysis)) {
  const recheck = params.get('recheck') === '1';
  setAnalysisId(requestedAnalysis, recheck);
  void watchAnalysis(requestedAnalysis, { recheck });
} else if (requestedPrefill && jobId.test(requestedPrefill)) {
  void prefillAnalysis(requestedPrefill, libraryVideoId);
} else if (libraryVideoId) {
  void openLibraryVideo(libraryVideoId);
}

void refreshAnalysisQueue();
setInterval(() => { void refreshAnalysisQueue(); }, 3000);
document.addEventListener('visibilitychange', () => { void refreshAnalysisQueue(); });
