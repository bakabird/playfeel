import { planName, planStageStatus } from './home-plan.js';
import type { PlanMaterial } from '../analysis-plans.js';
import { ANALYSIS_PREFILL_QUERY } from '../contracts.js';
import { element, loadOnOpen, node, showLine } from './dom.js';
import type {
  AnalysisHistoryDetail, AnalysisHistoryItem, AnalysisHistoryPage, AnalysisPlanProgress, ResearchDraft, ResearchStats,
  FrameToolCall, ObserverToolCall, OmpSessionDetail, OmpSessionItem, OmpTurnDetail, OmpTurnItem, VideoReviewRound,
} from '../contracts.js';
import { currentLanguage, initializeLanguage, message, setText } from './i18n.js';
import type { LocalizedText } from './i18n.js';
import { fetchJson, readJson } from './http.js';
import { duration, loadUsageOnOpen, sessionLabel, usageDetails, usagePanel } from './history-usage.js';
import { createHistoryReader } from './history-reader.js';
import { stageReading } from './stage-reading.js';
import { commandControls, showRewind } from './rewind.js';

initializeLanguage();

const content = element('history-content');
const { logBlock, finalBlock } = createHistoryReader(content);
const title = element('history-title');
const description = element('history-description');
const sectionTitle = element('history-content-title');
const meta = element('history-meta');
const back = element<HTMLAnchorElement>('history-back');
const refresh = element<HTMLButtonElement>('history-refresh');
const replayLink = element<HTMLAnchorElement>('history-replay');
const prefillLink = element<HTMLAnchorElement>('history-prefill');
const dialog = element<HTMLDialogElement>('history-image-dialog');
const preview = element<HTMLImageElement>('history-preview-image');
const previewCaption = element('history-image-caption');
const jobId = location.pathname.split('/')[2];
const jobEndpoint = jobId ? '/api/history/' + encodeURIComponent(jobId) : '';
const pageParam = Number(new URLSearchParams(location.search).get('page') ?? 1);
const page = Number.isSafeInteger(pageParam) && pageParam > 0 && pageParam <= 1_000_000 ? pageParam : 1;
const dates = {
  'zh-CN': new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'medium' }),
  en: new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'medium' }),
};
const statusText: Record<OmpTurnItem['status'] | AnalysisHistoryItem['status'], string> = {
  queued: '排队中',
  saving: '待保存',
  running: '进行中',
  complete: '已完成',
  failed: '失败',
  interrupted: '已中断',
  unsent: '未发送',
};

function get<T>(endpoint: string) {
  return readJson<T>(endpoint, '无法读取请求记录。');
}

function status(value: keyof typeof statusText) {
  const badge = node('span', 'history-badge', message(statusText[value]));
  badge.dataset.status = value;
  return badge;
}

function link(text: LocalizedText, href: string, className = '') {
  return node('a', className, text, { href });
}

function prefillUrl(id: string) {
  return '/?' + new URLSearchParams({ [ANALYSIS_PREFILL_QUERY]: id });
}

function time(value: number) {
  return node('time', '', () => dates[currentLanguage()].format(value), { dateTime: new Date(value).toISOString() });
}

function errorText(error: unknown) {
  return error instanceof Error ? error.message : '无法读取请求记录。';
}

function state(text: LocalizedText, error = false) {
  const line = node('p', 'history-state' + (error ? ' error' : ''), text);
  line.setAttribute('role', error ? 'alert' : 'status');
  return line;
}

function experimentLabels(item: AnalysisHistoryItem) {
  const labels = [];
  if (item.plan) labels.push([() => planName(item.plan!), undefined] as const);
  if (item.angleExperiment) labels.push([message('评测代理如何观察'), item.anglePreference] as const);
  if (item.experiment) labels.push([message('综合改动建议'), item.preferredVariant] as const);
  if (item.oneShotExperiment) labels.push([message('One-shot A/B 测试'), item.oneShotPreference] as const);
  if (item.commentaryAB) labels.push([message('评论输出 A/B 测试'), undefined] as const);
  return labels.map(([test, variant]) => variant ? message('{test} · 偏好 {variant}', { test, variant }) : test);
}

async function list() {
  const { items, hasNext } = await get<AnalysisHistoryPage>('/api/history?page=' + page);
  content.replaceChildren();

  if (!items.length) {
    const copy = page === 1 ? '完成上传后，分析请求会出现在这里。' : '这一页没有分析记录。';
    content.append(state(message(copy)));
    if (page === 1) content.append(link(message('前往分析'), '/', 'history-empty-link'));
  } else {
    const rows = items.map(item => {
      const row = node('li', 'history-entry');
      const anchor = link('', '/history/' + item.id + (page > 1 ? '?page=' + page : ''), 'history-row');
      const fileName = node('span', 'history-name', item.fileName);
      const experiments = experimentLabels(item);
      const name = experiments.length ? node('span', 'history-job-name', [
        fileName, ...experiments.map(label => node('span', 'history-meta', label)),
      ]) : fileName;
      anchor.append(name, status(item.status), time(item.startedAt), node('span', 'history-count', message('{count} 次 OMP 会话', { count: item.sessionCount })));
      const actions = node('div', 'history-entry-actions', [link(message('回填参数'), prefillUrl(item.id), 'history-result-link')]);
      if (item.status === 'queued' || item.status === 'running' || item.status === 'saving') {
        actions.append(link(message('查看分析进度'), '/?analysis=' + item.id, 'history-result-link'));
      } else if (item.hasResult || item.plan) actions.append(link(message('查看分析结果'), '/?analysis=' + item.id, 'history-result-link'));
      row.append(anchor, actions);
      return row;
    });
    content.append(node('ul', 'history-list', rows));
  }

  if (page > 1 || hasNext) {
    const pagination = node('nav', 'history-pagination');
    setText(pagination, message('请求记录分页'), 'aria-label');
    if (page > 1) pagination.append(link(message('上一页'), page === 2 ? '/history' : '/history?page=' + (page - 1)));
    pagination.append(node('span', '', message('第 {page} 页', { page })));
    if (hasNext) pagination.append(link(message('下一页'), '/history?page=' + (page + 1)));
    content.append(pagination);
  }
}

function images(endpoint: string, count: number) {
  const controls = Array.from({ length: count }, (_, index) => {
    const caption = message('附件 {index}', { index: index + 1 });
    return node('button', 'button button-quiet', caption, {
      type: 'button',
      onclick() {
        preview.src = endpoint + '/attachments/' + index;
        setText(preview, caption, 'alt');
        setText(previewCaption, caption);
        dialog.showModal();
      },
    });
  });
  return node('section', 'history-log', [
    node('h3', '', message('图片附件 · {count} 张', { count })),
    node('div', 'history-gallery', controls),
  ]);
}

function nativeSessionView(exportUrl?: string, running = false) {
  if (!exportUrl) return node('p', 'history-meta', message(running
    ? '正在等待 OMP 写入会话记录。' : '没有可查看的 OMP 原生会话记录。'));
  return node('a', 'button button-quiet', message('查看会话记录'), {
    href: exportUrl, target: '_blank', rel: 'noopener noreferrer',
  });
}

function nativeSessionActions(session: OmpSessionDetail) {
  const { nativeSession } = session;
  const view = nativeSessionView(nativeSession?.exportUrl, session.status === 'running');
  if (!nativeSession) return view;
  const actions = node('div', 'native-session-actions', [view]);
  const command = nativeSession.resumeCommand;
  if (!command) return actions;
  actions.append(...commandControls(command, 'resume'));
  return actions;
}

type ReviewRecord = NonNullable<OmpSessionDetail['videoReview']>;

function issueReview({ rounds, published }: ReviewRecord) {
  return rounds.some(round => round.role) || Boolean(published && 'version' in published);
}

function publishedCount(result: NonNullable<ReviewRecord['published']> & { status: 'complete' }) {
  return 'problems' in result ? result.problems.length : result.recommendations.length;
}

function lazyDetails(className: string, summary: HTMLElement, render: (panel: HTMLElement) => void) {
  const panel = node('details', className, [summary]);
  loadOnOpen(panel, () => {
    render(panel);
    return true;
  });
  return panel;
}

function reviewDiagnostics(review: ReviewRecord, counts: NonNullable<ReviewRecord['diagnostics']>) {
  const { rounds, published, checks } = review;
  const corrections = rounds.reduce((n, round) => n + (round.corrections?.length ?? 0), 0);
  const summary = node('summary', '', [node('strong', '', message(issueReview(review) ? '问题收录记录' : '建议收录诊断'))]);
  if (published?.status === 'complete') {
    summary.append(node('span', '', message('收录 {count} 条', { count: publishedCount(published) })));
    if (published.omitted?.length) summary.append(node('span', 'review-correction-count', message('未收录 {count} 条', { count: published.omitted.length })));
  }
  if (checks?.length) summary.append(node('span', '', message('送审前拦截 {count} 次', { count: checks.length })));
  if (corrections) summary.append(node('span', 'review-correction-count', message('物料纠错 {count} 处', { count: corrections })));
  return lazyDetails('review-diagnostics', summary, panel => diagnosticBody(panel, review, counts));
}

function diagnosticBody(panel: HTMLElement, review: ReviewRecord, counts: NonNullable<ReviewRecord['diagnostics']>) {
  const { rounds, published, authorReads, checks } = review;
  const draftSize = (round?: VideoReviewRound) => {
    const draft = round?.dispatch ?? round?.draft;
    if (!draft || typeof draft !== 'object') return;
    if ('problems' in draft && Array.isArray(draft.problems)) return draft.problems.length;
    if ('recommendations' in draft && Array.isArray(draft.recommendations)) return draft.recommendations.length;
  };
  const accepted = published?.status === 'complete' ? publishedCount(published) : undefined;
  const dual = issueReview(review);
  const omitted = published?.status === 'complete' ? published.omitted : undefined;
  const authorFrames = authorReads?.reduce((sum, read) => sum + read.frames.length, 0);
  const reviewFrames = rounds.reduce((sum, round) => sum + (round.frameCount ?? round.frames.length), 0);
  const corrections = rounds.flatMap((round, index) => (round.corrections ?? []).map(item => {
    const frame = round.frames.find(frame => frame.frame === item.frame);
    const location = frame ? frameTime(Math.round(frame.timeUs / 1000)) : '#' + item.frame;
    return node('li', '', [
      node('strong', '', message('第 {round} 轮 · {entry} · v{version} · {time}', {
        round: index + 1, entry: item.entryId, version: item.version, time: location,
      })),
      node('p', '', item.reason), node('small', '', message('物料 ID · {id}', { id: item.materialId })),
    ]);
  }));
  function metric(label: string, value?: number) {
    return node('div', '', [node('dt', '', message(label)), node('dd', '', String(value ?? '—'))]);
  }
  panel.append(node('dl', '', [
    metric('首次送审', draftSize(rounds[0])), metric('最近送审', draftSize(rounds.at(-1))), metric('最终收录', accepted),
    metric('作者取帧', authorFrames), metric('审查取帧', reviewFrames), metric('审查轮数', rounds.length),
    metric('已确认规则', counts.confirmedRules), metric('关键事件', counts.events),
    ...(dual ? [metric('事实审查', rounds.filter(round => round.role === 'fact').length),
      metric('文法审查', rounds.filter(round => round.role === 'grammar').length)]
      : [metric('同帧配对', counts.linkedPairs), metric('候选配对', counts.candidatePairs)]),
  ]));
  if (omitted?.length) panel.append(node('h4', '', message(dual ? '未收录的问题' : '未收录的建议')), node('ul', '', omitted.map(item =>
    node('li', '', [node('strong', '', item.id), ...item.reason.split('\n').map(line => node('p', '', message(line)))])
  )));
  if (corrections.length) panel.append(node('h4', '', message('物料纠错记录')), node('ul', '', corrections));
  if (checks?.length) panel.append(lazyDetails('', node('summary', '', message('查看送审前拦截原因')), entry => {
    entry.append(...checks.map((check, index) => logBlock(message('第 {index} 次 · {kind}', {
      index: index + 1, kind: message(check.kind === 'duplicate' ? '重复送审' : '草稿校验未通过'),
    }), check.reason, true)));
  }));
  if (authorReads?.length) panel.append(lazyDetails('', node('summary', '', message('作者直接取帧记录')), entry => {
    entry.append(logBlock(message('成功取帧'), JSON.stringify(authorReads, null, 2)));
  }));
}

function reviewHeading(round: VideoReviewRound, index: number, running: boolean) {
  if (!round.role) return index ? message('改写与复核 · 第 {round} 轮', { round: index + 1 }) : message('草稿与录像审查');
  const status = round.error ? '审查失败' : round.blocked ? '需修改' : round.findings || round.grammarFindings
    ? '已通过' : running ? '进行中' : '未完成';
  return message('第 {round} 轮 · {role} · {status}', { round: index + 1,
    role: message(round.role === 'fact' ? '事实审查' : '文法审查'), status: message(status) });
}

function reviewRound(details: HTMLElement, round: VideoReviewRound, running: boolean) {
  details.append(nativeSessionView(round.exportUrl, running && !round.findings && !round.grammarFindings && !round.error));
  if (round.model) details.append(node('p', 'history-meta', [round.model, round.level, round.child].filter(Boolean).join(' · ')));
  if (round.dispatch) {
    details.append(logBlock(message('本轮实际送审内容'), JSON.stringify(round.dispatch, null, 2)));
    details.append(lazyDetails('', node('summary', '', message('查看完整草稿')), panel =>
      panel.append(logBlock(message('提交审查的草稿'), JSON.stringify(round.draft, null, 2)))));
  } else details.append(logBlock(message('提交审查的草稿'), JSON.stringify(round.draft, null, 2)));
  for (const row of round.findings ?? round.grammarFindings ?? []) {
    const version = round.versions?.[row.id];
    const id = version ? row.id + ' · v' + version : row.id;
    const blocked = round.blocked?.[row.id];
    if ('verdict' in row) {
      const label = { supported: '有依据', contradicted: '与画面矛盾', insufficient: '证据不足' }[row.verdict];
      const verdict = message(label);
      const times = round.frames.filter(f => row.frames.includes(f.frame)).map(f => frameTime(Math.round(f.timeUs / 1000)));
      details.append(node('p', '', () => [id, verdict(), row.reason, ...times, ...row.evidenceIds].join(' · ')));
      if (blocked && blocked !== row.reason) details.append(state(message(blocked), true));
    } else {
      const verdict = message(blocked ? '需修改' : row.issues.length ? '通过，存在轻微文法问题' : '文法通过');
      details.append(node('p', '', () => id + ' · ' + verdict()));
    }
    if (row.issues?.length) {
      details.append(node('ul', '', row.issues.map(issue => {
        const kind = message(issue.kind === 'fact' ? '事实问题' : '文法问题');
        const severity = message({ major: '重度', moderate: '中度', minor: '轻度' }[issue.severity]);
        return node('li', '', () => [kind(), severity(), issue.reason].join(' · '));
      })));
    }
  }
  if (round.frames.length) {
    const label = message('审查子代理取帧位置');
    const times = round.frames.map(f => frameTime(Math.round(f.timeUs / 1000))).join('、');
    details.append(node('p', '', () => label() + ' · ' + times));
  }
  if (round.error) details.append(state(message(round.error), true));
}

function sessionBody(body: HTMLElement, session: OmpSessionDetail) {
  const summary = node('div', 'history-session-meta', [node('span', '', session.model), time(session.startedAt)]);
  if (session.thinkingLevel) {
    summary.append(node('span', '', message('Thinking Level · {level}', { level: session.thinkingLevel })));
  }
  if (session.effectiveThinkingLevel && session.effectiveThinkingLevel !== session.thinkingLevel) {
    summary.append(node('span', '', message('OMP 实际档位 · {level}', { level: session.effectiveThinkingLevel })));
  }
  if (!session.sentAt) summary.append(node('span', '', message('提示尚未发送')));
  if (session.readVideo !== undefined) {
    summary.append(node('span', '', message(session.readVideo ? '评论作者已读到画面'
      : session.status === 'running' ? '评论作者暂未读到画面' : '评论作者未读到画面')));
  }
  body.replaceChildren(summary, nativeSessionActions(session));
  const published = session.videoReview?.published;
  if (published?.status === 'complete') {
    const frames = session.videoReview!.rounds.flatMap(round => round.frames);
    const times = Object.fromEntries(frames.map(({ frame, timeUs }) => [frame, timeUs]));
    const meta = node('span', '', message('收录 {count} 条', { count: publishedCount(published) }));
    body.append(finalBlock(message('最终收录的评论'), JSON.stringify(published, null, 2), meta, undefined, times));
  }
  if (session.videoReview?.diagnostics) body.append(reviewDiagnostics(session.videoReview, session.videoReview.diagnostics));
  if (session.workspace) body.append(lazyDetails('history-payload', node('summary', '', message('作者物料读取记录')), panel => {
    panel.append(logBlock(message('授权物料与分页'), JSON.stringify(session.workspace, null, 2)));
  }));
  if (session.videoReview) {
    if (!session.videoReview.diagnostics && session.videoReview.authorReads?.length) body.append(logBlock(message('作者直接取帧记录'),
      JSON.stringify(session.videoReview.authorReads, null, 2)));
    for (const [index, round] of session.videoReview.rounds.entries()) {
      const title = reviewHeading(round, index, session.status === 'running');
      body.append(lazyDetails('history-payload', node('summary', '', title), panel => reviewRound(panel, round, session.status === 'running')));
    }
    if (session.videoReview.outcome) {
      body.append(node('p', '', published?.status === 'complete' && 'problems' in published
        ? message('独立审查完成，收录 {count} 条体验问题。', { count: published.problems.length }) : message(session.videoReview.outcome)));
    }
  }
  if (session.parentSessionId) body.append(sessionLink(session.parentSessionId, '查看派发任务的评测会话'));
  if (session.error) body.append(state(message(session.error), true));
  if (session.turns) {
    body.append(logBlock(message('系统提示词'), session.systemPrompt));
    const commentaryRepair = session.stage === 'synthesizing' && session.batchCount === undefined;
    body.append(...session.turns.map(turn => turnRow(session.id, turn, commentaryRepair)));
    return;
  }
  appendPayload(body, session, jobEndpoint + '/sessions/' + session.id, session.systemPrompt);
}

function appendPayload(body: HTMLElement, payload: OmpSessionDetail | OmpTurnDetail, endpoint: string, systemPrompt?: string) {
  const heading = message(payload.sentAt ? '发送给 OMP' : '准备发送给 OMP');
  const request = node('div', 'history-payload', [node('h3', 'history-payload-title', heading)]);
  if (systemPrompt !== undefined) request.append(logBlock(message('系统提示词'), systemPrompt));
  request.append(logBlock(message('请求内容'), payload.message));
  if (payload.imageCount) request.append(images(endpoint, payload.imageCount));

  const empty = message(payload.status === 'running' ? '尚未收到回复。刷新可查看最新状态。' : '没有返回文本。');
  body.append(request, node('div', 'history-payload', [
    node('h3', 'history-payload-title', message('OMP 回复')),
    payload.reply ? logBlock(message('原始文本'), payload.reply) : node('p', 'history-meta', empty),
  ]));
}

function frameTime(ms: number) {
  const seconds = String(Math.floor(ms / 1000) % 60).padStart(2, '0');
  return Math.floor(ms / 60_000) + ':' + seconds + '.' + String(ms % 1000).padStart(3, '0');
}

function frameToolRow(call: FrameToolCall, endpoint: string, index: number) {
  const title = message('补查截图 · 第 {index} 次', { index: index + 1 });
  const body = node('div', 'history-session-body');
  let parameters = call.request;
  if (parameters && typeof parameters === 'object' && 'intent' in parameters && typeof parameters.intent === 'string' && parameters.intent.trim()) {
    const { intent, ...timing } = parameters;
    body.append(logBlock(message('调用意图'), intent.trim()));
    parameters = timing;
  }
  body.append(logBlock(message('工具参数'), JSON.stringify(parameters, null, 2) ?? '', true));
  const card = node('details', 'history-session history-frame-tool', [
    node('summary', 'history-session-summary', [node('span', 'history-name', title),
      status(call.frames ? 'complete' : call.error ? 'failed' : 'running')]),
    body,
  ]);
  if (call.error) body.append(state(message(call.error), true));
  if (call.frames?.length) {
    const src = endpoint + '/tools/' + call.id + '/image';
    const photo = node('img', 'history-frame-sheet');
    const caption = message(call.frames.length > 1 ? '补查截图拼图，按从左到右、从上到下排列' : '补查截图');
    setText(photo, caption, 'alt');
    const button = node('button', 'history-frame-preview', [photo], {
      type: 'button',
      onclick() {
        preview.src = src;
        setText(preview, caption, 'alt');
        setText(previewCaption, caption);
        dialog.showModal();
      },
    });
    setText(button, message('放大补查截图'), 'aria-label');
    card.addEventListener('toggle', () => {
      if (card.open && !photo.hasAttribute('src')) photo.src = src;
    });
    body.append(button, node('ol', 'history-frame-times', call.frames.map(frame => node('li', '', message(
      '{id} · 请求 {requested} · 实际 {actual}',
      { id: frame.id, requested: frameTime(frame.requestedMs), actual: frameTime(frame.timeMs) },
    )))));
  }
  return card;
}

function turnRow(sessionId: string, turn: OmpTurnItem, commentaryRepair: boolean) {
  const endpoint = jobEndpoint + '/sessions/' + sessionId + '/turns/' + turn.id;
  const title = commentaryRepair ? message(turn.attempt === 1 ? '初次回复' : '格式修正')
    : message('第 {batch} 批', { batch: turn.batch });
  return detailsRow<OmpTurnDetail>(turn.status, {
    title, meta: message('第 {attempt} 次', { attempt: turn.attempt }),
    count: turn.imageCount ? message('{count} 张图片', { count: turn.imageCount }) : message('文本'),
  }, endpoint, (target, detail) => {
    target.replaceChildren();
    if (detail.sentAt) target.append(time(detail.sentAt));
    if (detail.error) target.append(state(message(detail.error), true));
    appendPayload(target, detail, endpoint);
    if (detail.toolCalls?.length) {
      target.append(...detail.toolCalls.map((call, index) => frameToolRow(call, endpoint, index)));
    }
    if (detail.observerCalls?.length) target.append(...detail.observerCalls.map(observerToolRow));
  });
}

function sessionLink(id: string, label: string) {
  const anchor = link(message(label), '#session-' + id);
  anchor.addEventListener('click', () => {
    const target = document.getElementById('session-' + id);
    if (target instanceof HTMLDetailsElement) target.open = true;
  });
  return anchor;
}

function observerToolRow(call: ObserverToolCall, index: number) {
  const title = message('询问画面观察 · 第 {index} 次', { index: index + 1 });
  const task = call.request && typeof call.request === 'object' && 'task' in call.request && typeof call.request.task === 'string'
    ? call.request.task : JSON.stringify(call.request, null, 2) ?? '';
  const body = node('div', 'history-session-body', [logBlock(message('观察任务'), task)]);
  if (call.observerSessionId) body.append(sessionLink(call.observerSessionId, '查看画面观察会话'));
  if (call.answer) body.append(logBlock(message('观察回复'), call.answer));
  if (call.evidence?.length) body.append(node('ul', 'history-frame-times', call.evidence.map(item =>
    node('li', '', item.id + ' · ' + frameTime(item.startMs) + ' · ' + item.observation))));
  if (call.error) body.append(state(message(call.error), true));
  return node('details', 'history-session history-frame-tool', [
    node('summary', 'history-session-summary', [node('span', 'history-name', title),
      status(call.answer ? 'complete' : call.error ? 'failed' : 'running')]), body,
  ]);
}

function sessionRow(session: OmpSessionItem) {
  const stages = { observing: '画面观察', reviewing: '评测会话', synthesizing: '评论作者' };
  const stage = message(stages[session.stage]);
  const attempt = message('第 {attempt} 次', { attempt: session.attempt });
  const row = detailsRow(session.status, {
    title: session.parentSessionId ? message('画面观察 · {angle}', { angle: session.label })
      : session.stage === 'reviewing' ? session.label : sessionLabel(session.label),
    meta: () => [session.variant, session.batchCount === undefined ? stage() : '', attempt()].filter(Boolean).join(' · '),
    count: session.batchCount !== undefined ? message('{count} 批', { count: session.batchCount })
      : session.imageCount ? message('{count} 张图片', { count: session.imageCount })
      : session.readVideo !== undefined || (session.stage === 'observing' && session.label === '画面观察')
        ? message('MP4 录像') : message('文本'),
  }, jobEndpoint + '/sessions/' + session.id, sessionBody);
  row.id = 'session-' + session.id;
  return row;
}

function detailsRow<T extends { status: OmpTurnItem['status'] }>(initialStatus: OmpTurnItem['status'],
  copy: { title: LocalizedText; meta?: LocalizedText; count: LocalizedText },
  endpoint: string, render: (body: HTMLElement, detail: T) => void) {
  const left = node('span', 'history-session-title', [node('span', 'history-name', copy.title)]);
  if (copy.meta) left.append(node('span', 'history-meta', copy.meta));
  const head = node('summary', 'history-session-summary', [left, node('span', 'history-count', copy.count), status(initialStatus)]);
  const body = node('div', 'history-session-body');
  const card = node('details', 'history-session', [head, body]);
  loadOnOpen(card, async () => {
    body.replaceChildren(state(message('正在加载会话…')));
    try {
      const detail = await get<T>(endpoint);
      render(body, detail);
      head.lastElementChild?.replaceWith(status(detail.status));
      return detail.status !== 'running';
    } catch (error) {
      const reason = message(errorText(error));
      const retry = message('关闭后重新展开可重试。');
      body.replaceChildren(state(() => reason() + ' ' + retry(), true));
    }
  });
  return card;
}

type HistoryStage = AnalysisPlanProgress['stages'][number];

function stageElapsed(stage: HistoryStage) {
  if (stage.startedAt === undefined) return '';
  const end = stage.finishedAt ?? (stage.status === 'running' ? Date.now() : undefined);
  if (end === undefined) return message('耗时未知');
  return message(stage.reusedFrom ? '原耗时 {time}' : '耗时 {time}', {
    time: duration(Math.max(0, end - stage.startedAt)),
  });
}

function stageModel({ model }: HistoryStage) {
  return node('span', 'stage-model', [node('span', '', model.modelId, { title: model.modelId }),
    node('span', '', ' · ' + model.thinkingLevel)]);
}

function stageHistory(stage: HistoryStage, showModel: boolean, open: boolean) {
  const name = node('span', 'stage-name', [node('strong', '', message(stage.label))]);
  if (stage.reusedFrom) name.append(node('span', 'stage-reused', message('已复用')));
  if (showModel) name.append(stageModel(stage));
  const notes = node('span', 'stage-notes');
  if (stage.draftCount) notes.append(node('span', '', message('草稿 {count} 版', { count: stage.draftCount })));
  if (stage.reminders?.length) notes.append(node('span', '', message('提醒 {count} 次', { count: stage.reminders.length })));
  const badge = node('span', 'history-badge', planStageStatus(stage));
  badge.dataset.status = stage.status;
  const metrics = node('span', 'stage-metrics', [notes, node('span', 'stage-time', stageElapsed(stage))]);
  const head = node('summary', 'stage-heading', [name, metrics, badge]);
  if (stage.reason && stage.status === 'failed') {
    const reason = message(stage.reason);
    head.append(node('span', 'stage-error-preview', () => {
      const text = reason();
      return text.includes('\n') ? text.split(/(?<=。)|\n/, 1)[0] + ' ' + message('展开查看详情')() : text;
    }));
  }
  const metadata = node('div', 'stage-metadata', [node('span', '', message('阶段 ID · {id}', { id: stage.id }))]);
  if (stage.reusedFrom) metadata.append(link(message('查看原阶段记录'), '/history/' + stage.reusedFrom));
  const box = node('div', 'stage-history', [metadata]);
  const row = node('details', 'history-stage', [head, box], { open });
  row.dataset.stage = stage.id;
  row.dataset.status = stage.status;
  const session = stage.sessionId ?? stage.materialId;
  const base = jobEndpoint + '/research/' + session;
  if (stage.status === 'complete' && session && stage.materialId) {
    const output = node('div', 'stage-output');
    box.append(output);
    loadOnOpen(row, async () => {
      output.replaceChildren(state(message('正在读取最终交稿…')));
      try {
        const material = await get<Pick<PlanMaterial, 'id' | 'type' | 'version' | 'createdAt' | 'text'>>(base + '/final');
        const title = message('最终交稿 · {stage}', { stage: message(stage.label) });
        const meta = node('span', '', [node('span', '', message(stage.reusedFrom ? '复用原阶段交稿' : '通过阶段校验')),
          document.createTextNode(' · v' + material.version + ' · '), time(material.createdAt)]);
        output.replaceChildren(finalBlock(title, material.text, meta, () => stageReading(material)));
        return true;
      } catch (error) {
        output.replaceChildren(state(message(errorText(error)), true), node('small', '', message('关闭后重新展开可重试。')));
      }
    });
  } else {
    const pending = stage.status === 'running' || stage.status === 'waiting';
    box.append(node('p', 'stage-no-output', message(stage.status === 'complete' ? '找不到该阶段的最终交稿。'
      : pending ? '本阶段尚未交稿。' : '本阶段没有通过校验的最终交稿。')));
  }
  if (stage.reason) box.append(state(message(stage.reason), true));
  if (stage.repair) box.append(node('details', 'plan-repair', [
    node('summary', '', message('首次校验未通过 · 查看原因')), node('small', '', stage.repair.reason),
    node('p', '', [time(stage.repair.startedAt), node('span', '', message(' · 原会话自动补证 1 次'))]),
  ]));
  if (!session) return row;
  stageUsage(row, box, base, stage);
  if (stage.draftCount) box.append(stageDrafts(base, stage.draftCount));
  return row;
}

function stageUsage(row: HTMLDetailsElement, box: HTMLElement, base: string, stage: HistoryStage) {
  const notices = stage.reminders ?? [];
  const values = node('div', 'stage-stat-values');
  box.append(values);
  const reminderStatus = node('small', '');
  const reminders = node('details', 'stage-reminders', [
    node('summary', '', message('提醒 {count} 次', { count: notices.length })), reminderStatus,
  ]);
  const receipts = notices.map(notice => {
    const receipt = node('small', '');
    reminders.append(node('p', '', [time(notice.at), node('span', '', ' · ' + notice.message), receipt]));
    return receipt;
  });
  if (receipts.length) box.append(reminders);
  loadUsageOnOpen(row, async () => {
    values.replaceChildren(node('small', '', message('读取中…')));
    try {
      const data = await get<ResearchStats & { exportUrl?: string; effectiveThinkingLevel?: string }>(base + '/stats');
      values.replaceChildren(nativeSessionView(data.exportUrl, stage.status === 'running'));
      if (data.effectiveThinkingLevel && data.effectiveThinkingLevel !== stage.model.thinkingLevel) {
        values.append(node('span', '', message('OMP 实际档位 · {level}', { level: data.effectiveThinkingLevel })));
      }
      values.append(...usageDetails(data));
      if (receipts.length && data.reminderLog) {
        setText(reminderStatus, message('OMP 已接收 {total} 条提醒，原会话日志中找到 {logged} 条。写入日志不代表模型已读。', {
          total: receipts.length, logged: data.reminderLog.filter(Boolean).length,
        }));
        for (const [index, at] of data.reminderLog.entries()) {
          receipts[index]?.replaceChildren(...(at ? [node('span', '', message('写入原会话日志')), ' · ', time(at)]
            : [node('span', '', message('原会话日志中未找到'))]));
        }
      }
      return stage.status;
    } catch (error) {
      values.replaceChildren(state(message(errorText(error)), true), node('small', '', message('关闭后重新展开可重试。')));
    }
  });
}

function stageDrafts(base: string, count: number) {
  const drafts = node('details', 'stage-drafts', [node('summary', '', message('草稿 {count} 版 · 未校验，未提交下游', { count }))]);
  for (let version = count; version > 0; version--) {
    const label = node('summary', '', 'v' + version);
    const entry = node('details', '', [label]);
    loadOnOpen(entry, async () => {
      entry.replaceChildren(label, node('small', '', message('读取中…')));
      try {
        const draft = await get<ResearchDraft>(base + '/drafts/' + version);
        label.append(' · ', time(draft.savedAt));
        entry.replaceChildren(label, logBlock(message('阶段草稿 · 未校验'), draft.content));
        if (draft.observations) entry.append(logBlock(message('观察笔记'), draft.observations));
        return true;
      } catch (error) {
        entry.replaceChildren(label, state(message(errorText(error)), true));
      }
    });
    drafts.append(entry);
  }
  return drafts;
}

function researchHistory(plan: AnalysisPlanProgress) {
  const { stages } = plan;
  const completed = stages.filter(stage => stage.status === 'complete').length;
  const heading = node('header', 'stage-overview', [
    node('h3', '', message('研究阶段')),
    node('span', '', message('已完成 {done} / {total}', { done: completed, total: stages.length })),
  ]);
  const first = stages[0]?.model;
  const sharedModel = stages.every(({ model }) =>
    model.modelId === first.modelId && model.thinkingLevel === first.thinkingLevel);
  if (first && sharedModel) heading.append(stageModel(stages[0]));
  const expanded = new Set(Array.from(content.querySelectorAll<HTMLElement>('.history-stage[open]'), row => row.dataset.stage));
  const rows = stages.map(stage => stageHistory(stage, !sharedModel, expanded.has(stage.id)));
  return node('section', 'history-research', [heading, node('div', 'stage-list', rows)]);
}

function planSnapshot(plan: AnalysisPlanProgress) {
  const body = node('div', 'snapshot-content');
  const details = node('details', 'history-snapshot', [node('summary', '', message('提交时的分析快照')), body]);
  if (plan.sourceSha256) body.append(node('p', 'history-meta', 'SHA-256 · ' + plan.sourceSha256));
  const config = node('div', '');
  body.append(config);
  loadOnOpen(details, async () => {
    config.replaceChildren(state(message('读取中…')));
    try {
      const snapshot = await get<unknown>(jobEndpoint + '/snapshot');
      config.replaceChildren(logBlock(() => planName(plan), JSON.stringify(snapshot, null, 2)));
      return true;
    } catch (error) {
      config.replaceChildren(state(message(errorText(error)), true), node('small', '', message('关闭后重新展开可重试。')));
    }
  });
  return details;
}

function recovery(job: AnalysisHistoryDetail) {
  if (job.canRecheck) content.append(node('div', 'history-actions', [
    link(message('重新校验原稿'), '/?analysis=' + job.id + '&recheck=1', 'button button-quiet'),
    node('span', 'settings-hint', message('在本机检查已保存的评论，仅预览结果，不调用模型。')),
  ]));
  const actions = node('div', 'history-actions');
  if (job.resumedFrom) actions.append(link(message('查看恢复前的请求'), '/history/' + job.resumedFrom, 'button button-quiet'));
  if (job.resumedBy) actions.append(link(message('查看恢复后的请求'), '/history/' + job.resumedBy, 'button button-primary'));
  else if (job.canResume) {
    const run = node('button', 'button button-primary', message('从未完成阶段恢复'), { type: 'button' });
    const hint = node('span', 'settings-hint', message('沿用提交时的设置和已通过校验的物料，重新运行未完成的阶段。'));
    run.addEventListener('click', async () => {
      run.disabled = true;
      try {
        const endpoint = jobEndpoint + '/resume';
        const response = await fetch(endpoint, { method: 'POST' });
        const result = await response.json() as {
          id?: string; confirmation?: string; error?: string; rerun?: { label: string; reason: string }[];
        };
        if (response.status === 409 && result.rerun?.length && result.confirmation) {
          const list = result.rerun.map(item => message(item.label)() + ' · ' + message(item.reason)()).join('\n');
          if (!window.confirm(message('以下阶段需要重新运行，会产生额外模型调用。确认继续吗？')() + '\n\n' + list)) {
            run.disabled = false;
            return;
          }
          const next = await fetchJson<{ id: string }>(endpoint, '无法恢复本次分析。', {
            method: 'POST', headers: { 'x-totolook-confirm-rerun': result.confirmation },
          });
          location.assign('/history/' + next.id);
          return;
        }
        if (!response.ok || !result.id) throw new Error(result.error || '无法恢复本次分析。');
        location.assign('/history/' + result.id);
      } catch (error) {
        run.disabled = false;
        showLine(hint, errorText(error));
      }
    });
    actions.append(run, hint);
  }
  if (actions.childElementCount) content.append(actions);
}

async function detail() {
  const job = await get<AnalysisHistoryDetail>(jobEndpoint);
  setText(title, job.fileName);
  const browserTitle = document.querySelector('title');
  if (browserTitle) setText(browserTitle, message('游感 · {file}', { file: job.fileName }));
  description.hidden = true;
  replayLink.href = '/?analysis=' + job.id;
  const pending = job.status === 'queued' || job.status === 'running' || job.status === 'saving';
  setText(replayLink, message(pending ? '查看分析进度' : '查看分析结果'));
  replayLink.hidden = !pending && !job.hasResult && !job.plan;
  showRewind(job.canRewind ? job.id : undefined);
  prefillLink.href = prefillUrl(job.id);
  prefillLink.hidden = false;
  meta.hidden = false;
  meta.replaceChildren(status(job.status), time(job.startedAt), node('span', '', message('{count} 次会话', { count: job.sessionCount })));
  meta.append(...experimentLabels(job).map(label => node('span', '', label)));

  const research = job.planProgress && researchHistory(job.planProgress);
  content.replaceChildren();
  recovery(job);
  if (job.status !== 'queued') content.append(usagePanel(jobEndpoint));
  if (research && job.planProgress) content.append(research, planSnapshot(job.planProgress));
  const stageError = job.planProgress?.stages.some(stage => stage.status === 'failed' && stage.reason === job.error);
  if (job.error && !stageError) content.append(state(message(job.error), true));
  if (job.warnings.length) {
    content.append(node('ul', 'history-warnings', job.warnings.map(warning => node('li', '', message(warning)))));
  }
  if (!job.sessions.length) {
    const copy = job.plan ? '评论会话尚未开始。' : pending ? 'OMP 会话尚未开始。' : '这次分析没有启动 OMP 会话。';
    content.append(state(message(copy)));
  } else {
    content.append(...job.sessions.map(sessionRow));
  }
}

async function load() {
  refresh.disabled = true;
  content.setAttribute('aria-busy', 'true');
  try {
    if (jobId) await detail();
    else await list();
  } catch (error) {
    content.replaceChildren(state(message(errorText(error)), true));
  } finally {
    content.setAttribute('aria-busy', 'false');
    refresh.disabled = false;
  }
}

if (jobId) {
  back.hidden = false;
  back.href = page === 1 ? '/history' : '/history?page=' + page;
  setText(sectionTitle, message('OMP 会话'));
}

refresh.addEventListener('click', () => { void load(); });
dialog.addEventListener('close', () => { preview.removeAttribute('src'); });
void load();
