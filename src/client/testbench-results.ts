import type { ModelOption, TestbenchDescription, TestbenchMaterialSummary, TestbenchPromptScore, TestbenchPromptScoreSummary,
  TestbenchRescoreOption, TestbenchScore, TestbenchScoreSummary, TestbenchState } from '../contracts.js';
import { element, node, showLine } from './dom.js';
import { ApiError, isConnectionError } from './http.js';
import { message, setText } from './i18n.js';
import { errorLine, read, submitJob, writeError } from './testbench-api.js';
import { gameplayView } from './testbench-gameplay.js';
import { date, materialName, provenance, recognitionView } from './testbench-materials.js';
import { researchView } from './testbench-research.js';

export const itemStates = { waiting: '等待', running: '运行中', complete: '已完成', failed: '失败' };

export function scoreValue(score: TestbenchScoreSummary | TestbenchPromptScoreSummary) {
  return score.status === 'complete' ? message('{score}/100 分', { score: score.score ?? '' }) : message(itemStates[score.status]);
}

function scoreLabel(score: TestbenchScoreSummary) {
  return message('{name} · {result}', { name: score.name, result: scoreValue(score) });
}

const scorerSource = { saved: '共享配置', original: '原运行配置', case: '人工复验题' };

function rescoreForm(endpoint: string, onQueued: () => void) {
  const list = node('div', 'testbench-picker');
  const notice = node('p', 'settings-status', '', { role: 'status', hidden: true });
  const error = node('p', 'settings-status error', '', { role: 'alert', hidden: true });
  const start = node('button', 'button button-primary', message('开始评分'), { disabled: true, type: 'submit' });
  const controls = node('fieldset', 'testbench-fields', [list, node('div', '', [start])]);
  const form = node('form', '', [controls, notice, error]);
  const section = node('details', 'testbench-rescore', [node('summary', '', message('重新评分')), form]);
  let loading = 0;
  let submitting = false;
  let request: { id: string; scorerIds: string[]; key: string } | undefined;
  const selected = () => Array.from(list.querySelectorAll<HTMLInputElement>('input:checked'), input => input.value);
  list.addEventListener('change', () => { start.disabled = !selected().length; });
  async function loadOptions() {
    const version = ++loading;
    list.replaceChildren();
    start.disabled = true;
    showLine(error);
    showLine(notice, '正在读取可用打分器…');
    try {
      const options = await read<TestbenchRescoreOption[]>(endpoint + '/rescore');
      if (version !== loading) return;
      list.replaceChildren(...options.map(option => node('label', '', [
        node('input', '', '', { type: 'checkbox', value: option.id }),
        node('span', '', [node('strong', '', option.name), node('span', 'settings-hint testbench-rescore-meta',
          message('{source} · {model} · {count} 道题', {
            source: message(scorerSource[option.source]), model: option.modelId, count: option.questionCount,
          }))]),
      ])));
      showLine(notice, options.length ? '' : '没有命中这段录像的打分器。可在测试项中配置题目并保存为共享配置。');
    } catch (failure) {
      if (version !== loading) return;
      showLine(notice);
      errorLine(error, failure);
    }
  }
  section.addEventListener('toggle', () => { if (section.open && !submitting) void loadOptions(); });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const scorerIds = selected();
    if (!scorerIds.length || submitting) return;
    const key = JSON.stringify(scorerIds);
    if (!request || request.key !== key) request = { id: crypto.randomUUID(), scorerIds, key };
    submitting = controls.disabled = true;
    showLine(error);
    showLine(notice, '正在提交评分…');
    try {
      await submitJob(endpoint + '/rescore/' + request.id, { scorerIds: request.scorerIds });
      request = undefined;
      for (const check of list.querySelectorAll<HTMLInputElement>('input:checked')) check.checked = false;
      start.disabled = true;
      showLine(notice, '评分已加入队列。');
      onQueued();
    } catch (failure) {
      if (!isConnectionError(failure)) request = undefined;
      if (failure instanceof ApiError && failure.status === 400) await loadOptions();
      showLine(notice);
      showLine(error, failure instanceof ApiError ? failure.message : writeError);
    } finally {
      submitting = controls.disabled = false;
    }
  });
  return section;
}

export function scoreBatches<T extends TestbenchScoreSummary>(scores: T[]) {
  const batches = new Map<string, T[]>();
  for (const score of scores) {
    const batch = score.batchId ?? '';
    const group = batches.get(batch) ?? [];
    group.push(score);
    batches.set(batch, group);
  }
  return [...batches].map(([id, group], index) => ({ id, group, number: batches.has('') ? index : index + 1 })).reverse();
}

function scoreDetails(score: TestbenchScore | TestbenchPromptScore, expanded: Set<string>) {
  const prompt = 'kind' in score;
  const id = (prompt ? 'prompt-score-' : 'score-') + score.id;
  const model = !prompt && score.source ? message('{source} · {model}', {
    source: message(scorerSource[score.source]), model: score.modelId,
  }) : score.modelId;
  const details = node('details', prompt ? 'testbench-prompt-score' : '', [
    node('summary', '', scoreLabel(score)),
    ...(model ? [node('p', 'settings-hint', model)] : []),
  ], { id, open: expanded.has(id) });
  if (score.sessionExportUrl) details.append(node('div', 'settings-actions', [sessionLink(score.sessionExportUrl)]));
  if (score.error) details.append(node('p', 'settings-status error', message(score.error)));
  if (score.result) {
    details.append(node('p', 'testbench-score-reason', score.result.reason));
    if (prompt && score.result.metrics?.length) {
      details.append(node('dl', 'testbench-prompt-metrics', score.result.metrics.flatMap(metric => [
        node('dt', '', metric.label), node('dd', '', metric.threshold ? metric.value + ' · ' + metric.threshold : metric.value),
      ])));
    }
    if (prompt && score.result.findings?.length) {
      details.append(node('ul', 'testbench-prompt-findings', score.result.findings.map(finding => node('li', 'testbench-prompt-finding-' + finding.severity, [
        node('strong', '', message(finding.severity === 'critical' ? '严重' : finding.severity === 'warning' ? '警告' : '提示')),
        node('span', '', finding.message + (finding.line ? message('（第 {line} 行）', { line: finding.line }) : '')),
        ...(finding.excerpt ? [node('code', '', finding.excerpt)] : []),
        ...(finding.penalty ? [node('small', '', message('扣 {score} 分', { score: finding.penalty }))] : []),
      ]))));
    }
    if (score.result.questions?.length) {
      details.append(...score.result.questions.map((question, index) => node('section', '', [
        node('h4', '', message('题目 {number}', { number: index + 1 })),
        node('ul', 'testbench-criteria', question.criteria.map(criterion => node('li', '', [
          node('strong', '', message('{kind} · {judgment}', { kind: message(criterion.required ? '必须项' : '可选项'),
            judgment: message(criterion.met ? '满足' : '未满足') })),
          node('p', '', criterion.standard),
          node('p', 'settings-hint', criterion.reason),
        ]))),
      ])));
    }
  }
  return details;
}

function promptResults(scores: TestbenchScore[] | TestbenchPromptScore[]): scores is TestbenchPromptScore[] {
  return 'kind' in scores[0];
}

function scorePanel() {
  const view = node('div', 'testbench-score-details', [], { hidden: true });
  let previous = '';
  function render(scores: TestbenchScore[] | TestbenchPromptScore[]) {
    const key = JSON.stringify(scores);
    if (previous === key) return;
    previous = key;
    view.hidden = !scores.length;
    const expanded = new Set(Array.from(view.querySelectorAll('details[open]'), detail => detail.id));
    view.replaceChildren();
    if (!scores.length) return;
    if (promptResults(scores)) {
      view.append(node('h3', '', message('提示词评分')), ...scores.map(score => scoreDetails(score, expanded)));
      return;
    }
    view.append(node('h3', '', message('评分结果')));
    for (const { id, group, number } of scoreBatches(scores)) {
      view.append(node('h4', 'testbench-score-batch', id
        ? message('重新评分 {number} · {time}', { number, time: date(group[0].batchCreatedAt!) }) : message('原始评分')),
        ...group.map(score => scoreDetails(score, expanded)));
    }
  }
  return { view, render };
}

function segmentTime(ms: number) {
  const seconds = String(Math.floor(ms / 1000) % 60).padStart(2, '0');
  const fraction = String(ms % 1000).padStart(3, '0').replace(/0+$/, '');
  return Math.floor(ms / 60_000) + ':' + seconds + (fraction ? '.' + fraction : '');
}

export function sessionLink(url: string) {
  return node('a', 'button button-quiet history-replay', message('查看会话记录'), {
    href: url, target: '_blank', rel: 'noopener noreferrer',
  });
}

export function resultDialog(state: TestbenchState, scoringModels: ModelOption[], changed: (shelfId?: string) => void) {
  const dialog = element<HTMLDialogElement>('testbench-result');
  const resultContent = element('testbench-result-content');
  let resultRead = 0;
  let resultPoll: ReturnType<typeof setTimeout> | undefined;

  dialog.addEventListener('close', () => {
    if (!dialog.open) {
      clearTimeout(resultPoll);
      resultContent.querySelector('video')?.pause();
    }
  });

  function outputType(testId: string) {
    return state.tests.find(test => test.id === testId)?.outputType ?? 'unknown';
  }

  function showResult(id: string, testId: string, back?: () => void) {
    const request = ++resultRead;
    clearTimeout(resultPoll);
    setText(element('testbench-result-title'), materialName(outputType(testId)));
    if (!dialog.open) dialog.showModal();
    dialog.scrollTop = 0;
    resultContent.replaceChildren(node('p', 'settings-status', message('正在读取测试结果…')));
    const promptScores = scorePanel();
    const outputScores = scorePanel();
    const endpoint = '/descriptions/' + id;
    const current = () => request === resultRead && dialog.open;
    let scoreRead = 0;
    async function refreshScores() {
      clearTimeout(resultPoll);
      const version = ++scoreRead;
      try {
        const update = await read<TestbenchDescription>(endpoint);
        if (current() && version === scoreRead) updateScores(update.promptScores, update.scores);
      } catch {
        if (current() && version === scoreRead) resultPoll = setTimeout(refreshScores, 5_000);
      }
    }
    function updateScores(prompt: TestbenchPromptScore[], scores: TestbenchScore[]) {
      promptScores.render(prompt);
      outputScores.render(scores);
      if ([...prompt, ...scores].some(score => score.status === 'running' || score.status === 'waiting')) {
        resultPoll = setTimeout(refreshScores, 5_000);
      }
    }
    void read<TestbenchDescription>(endpoint).then(result => {
      if (!current()) return;
      const { text, sessionExportUrl } = result;
      const research = result.behavior ?? result.feedback;
      const previous = node('button', 'button button-quiet', message('返回上一份物料'), { type: 'button' });
      if (back) previous.addEventListener('click', back);
      setText(element('testbench-result-title'), message('{name} · v{version}', {
        name: materialName(result.type), version: result.version,
      }));
      const recognition = result.events ?? result.recognition;
      const openMaterial = (item: Pick<TestbenchMaterialSummary, 'id' | 'testId'>) => showResult(item.id, item.testId, () => showResult(id, testId, back));
      const [header, ...sources] = provenance(result, state, openMaterial);
      const metadata = [
        ...sources,
        ...(sessionExportUrl ? [node('div', 'settings-actions', [sessionLink(sessionExportUrl)])] : []),
        promptScores.view,
        ...(result.segments || recognition || result.gameplay || research ? [node('details', 'bench-material-details', [
          node('summary', '', message('物料原文')), node('div', 'testbench-result-text', text),
        ])] : []),
        ...(result.rawReply ? [node('details', 'bench-material-details', [
          node('summary', '', message(research ? '模型回复原文 · 未独立核实' : '模型回复原文')), node('div', 'testbench-result-text', result.rawReply),
        ])] : []),
      ];
      resultContent.replaceChildren(
        ...(back ? [previous] : []),
        header,
        ...(result.gameplay ? [node('details', 'bench-material-details', [
          node('summary', '', message('上游版本、来源与原文')), ...metadata,
        ])] : metadata),
        result.gameplay && result.review ? gameplayView({ result, material: result.gameplay, review: result.review,
          models: scoringModels, open: openMaterial, saved(nextId) {
            changed(result.shelfId);
            if (current()) showResult(nextId, result.testId, back);
          } })
          : research ? researchView(result, research, openMaterial)
          : recognition ? recognitionView(result, recognition, openMaterial)
          : result.segments ? node('ol', 'testbench-list', result.segments.map(segment => node('li', 'testbench-row', [
          node('div', '', [
            node('span', 'settings-hint', segmentTime(segment.startMs) + ' – ' + segmentTime(segment.endMs)),
            node('h3', '', segment.title), node('p', '', segment.summary),
          ]),
        ]))) : node('div', 'testbench-result-text', text),
        rescoreForm(endpoint, () => {
          changed();
          if (current()) void refreshScores();
        }),
        outputScores.view,
      );
      updateScores(result.promptScores, result.scores);
    }).catch(error => {
      if (current()) {
        const line = node('p', 'settings-status error');
        errorLine(line, error);
        resultContent.replaceChildren(line);
      }
    });
  }

  function resultButton(id: string, testId: string) {
    const type = outputType(testId);
    const label = type === 'segments' ? message('查看视频分段') : message('查看{name}', { name: materialName(type) });
    const control = node('button', 'button button-quiet', label, { type: 'button' });
    control.addEventListener('click', () => showResult(id, testId));
    return control;
  }

  return { open: showResult, button: resultButton };
}
