import type { TestbenchRun, TestbenchRunSummary, TestbenchScoreSummary, TestbenchState } from '../contracts.js';
import { element, node, option, showLine } from './dom.js';
import { ApiError, isConnectionError } from './http.js';
import { message } from './i18n.js';
import { errorLine, read, submitJob, writeError } from './testbench-api.js';
import { date, modelLabel, shelfName, videoLabel, workspaceHistory } from './testbench-materials.js';
import { itemStates, scoreBatches, scoreValue, sessionLink } from './testbench-results.js';
import type { resultDialog } from './testbench-results.js';

export function recentRuns(state: TestbenchState, results: ReturnType<typeof resultDialog>) {
  const runPicker = element<HTMLSelectElement>('testbench-runs');
  const repeatButton = element<HTMLButtonElement>('testbench-repeat');
  const repeatStatus = element('testbench-repeat-status');
  const runStatus = element('testbench-run-status');
  let runRead = 0;
  let activeRun = new URL(location.href).searchParams.get('run') ?? '';
  let poll: ReturnType<typeof setTimeout> | undefined;
  const retryingItems = new Set<string>();
  let repeatRequest: { source: string; id: string } | undefined;

  function setRun(id: string) {
    if (activeRun !== id) {
      repeatButton.hidden = true;
      showLine(repeatStatus);
    }
    activeRun = id;
    const url = new URL(location.href);
    if (id) url.searchParams.set('run', id);
    else url.searchParams.delete('run');
    history.replaceState(null, '', url);
  }

  async function repeatRun(run: TestbenchRun) {
    if (repeatButton.disabled || run.id !== activeRun) return;
    const materialIds: Record<string, Record<string, string>> = {};
    for (const { video, dependencies } of run.items) {
      const bindings = Object.fromEntries((dependencies ?? []).map(({ key, material }) => [key, material.id]));
      if (materialIds[video.id] && JSON.stringify(materialIds[video.id]) !== JSON.stringify(bindings)) {
        showLine(repeatStatus, '同一录像的物料版本不一致，请手动选择输入。');
        return;
      }
      materialIds[video.id] = bindings;
    }
    const prompt = message('将复用这次运行的录像、模型、提示词、打分器和已选物料版本，重新生成全部 {total} 个组合。确定继续吗？',
      { total: run.total });
    const warning = run.items.some(item => !item.dependencies) ? '\n\n' + message('旧记录缺少上游物料信息，相关录像将仅使用原片。')() : '';
    if (!window.confirm(prompt() + warning)) return;
    if (repeatRequest?.source !== run.id) repeatRequest = { source: run.id, id: crypto.randomUUID() };
    const id = repeatRequest.id;
    repeatButton.disabled = true;
    repeatStatus.classList.remove('error');
    showLine(repeatStatus, '正在提交测试…');
    try {
      await submitJob('/runs/' + id, { testId: run.testId, config: run.config, videoIds: Object.keys(materialIds), materialIds });
      repeatRequest = undefined;
      if (activeRun === run.id) setRun(id);
      await refreshRuns();
    } catch (error) {
      if (!isConnectionError(error)) repeatRequest = undefined;
      if (activeRun === run.id) {
        repeatStatus.classList.add('error');
        showLine(repeatStatus, error instanceof ApiError ? error.message : writeError);
      }
    } finally {
      repeatButton.disabled = false;
    }
  }

  function runScores(scores: TestbenchScoreSummary[]) {
    const list = node('ul', 'testbench-score-status');
    for (const { id, group, number } of scoreBatches(scores)) {
      const label = id ? message('复评 {number}', { number }) : message('原始评分');
      for (const score of group) list.append(node('li', '', [
        node('small', '', label), node('span', '', score.name), node('strong', '', scoreValue(score)),
      ]));
    }
    return list;
  }

  async function retryRunItem(runId: string, itemId: string, control: HTMLButtonElement) {
    if (retryingItems.has(itemId)) return;
    retryingItems.add(itemId);
    control.disabled = true;
    showLine(runStatus, '正在提交重跑…');
    try {
      await submitJob('/runs/' + runId + '/retry/' + itemId + '/' + crypto.randomUUID(), {});
      await refreshRuns();
    } catch (error) {
      if (activeRun === runId) errorLine(runStatus, error);
      return;
    } finally {
      retryingItems.delete(itemId);
      const visible = document.getElementById(control.id) as HTMLButtonElement | null;
      if (visible) visible.disabled = false;
    }
  }

  function renderRun(run: TestbenchRun) {
    repeatButton.hidden = Boolean(run.parentId);
    repeatButton.onclick = () => void repeatRun(run);
    const existing = element('testbench-run-items');
    const view = JSON.stringify({ promptScores: run.promptScores, items: run.items });
    if (view === existing.dataset.view) return;
    existing.dataset.view = view;
    const expanded = new Set(Array.from(existing.querySelectorAll('details[open][id]'), detail => detail.id));
    const prompt = run.promptScores.length ? node('li', 'testbench-run-prompt', [
      node('strong', '', message('提示词评分')),
      ...run.promptScores.map(score => node('div', 'testbench-prompt-score-summary', [
        node('span', '', score.name), node('strong', '', scoreValue(score)),
        ...(score.error ? [node('small', 'settings-status error', message(score.error))] : []),
      ])),
    ]) : undefined;
    existing.replaceChildren(...(prompt ? [prompt] : []), ...run.items.map(item => {
      const info = node('div', 'bench-run-info', [node('div', 'bench-run-heading', [node('strong', '', videoLabel(item.video)),
        node('span', 'bench-state bench-state-' + item.status, message(itemStates[item.status]))]),
        node('p', 'bench-video-meta', run.parentId ? message('人工修订 · 原模型 {model}', { model: item.model.modelId })
          : item.model.modelId + ' · ' + item.model.thinkingLevel)]);
      for (const { purpose, material } of item.dependencies ?? []) {
        const source = node('button', 'button button-quiet', message('{name} · {version}', {
          name: message(purpose), version: 'v' + material.version + ' · ' + modelLabel(material),
        }), { type: 'button' });
        source.addEventListener('click', () => results.open(material.id, material.testId));
        info.append(source);
      }
      if (!run.parentId) info.append(workspaceHistory(item.id, item.workspaces, item.status));
      if (item.error) info.append(node('p', 'settings-status error', message(item.error)));
      if (item.scores.length) info.append(runScores(item.scores));
      if (item.previousSessionExportUrls?.length) {
        info.append(node('details', 'bench-session-history', [node('summary', '', message('此前会话记录')),
          node('div', 'video-action-buttons', item.previousSessionExportUrls.map(sessionLink))]));
      }
      const actions = [];
      if (item.status === 'failed') {
        const retry = node('button', 'button button-quiet', message('重跑'), {
          type: 'button', id: 'testbench-retry-' + item.id, disabled: retryingItems.has(item.id),
        });
        retry.addEventListener('click', () => void retryRunItem(run.id, item.id, retry));
        actions.push(retry);
      }
      if (item.sessionExportUrl) actions.push(sessionLink(item.sessionExportUrl));
      else if (item.status === 'complete') info.append(node('p', 'settings-hint', message('没有可查看的 OMP 原生会话记录。')));
      if (item.status === 'complete') actions.push(results.button(item.id, run.testId));
      return node('li', 'testbench-row', actions.length ? [info, node('div', 'video-action-buttons', actions)] : [info]);
    }));
    for (const details of existing.querySelectorAll('details[id]')) {
      if (expanded.has(details.id)) details.setAttribute('open', '');
    }
  }

  async function refreshRuns() {
    const request = ++runRead;
    clearTimeout(poll);
    let watching = false;
    try {
      const summaries = await read<TestbenchRunSummary[]>('/runs');
      if (request !== runRead) return;
      watching = summaries.some(run => run.pending > 0);
      if (!activeRun && summaries[0]) activeRun = summaries[0].id;
      runPicker.hidden = !summaries.length;
      const run = activeRun ? await read<TestbenchRun>('/runs/' + encodeURIComponent(activeRun)).catch(error => {
        if (!(error instanceof ApiError) || error.status !== 404) throw error;
        return undefined;
      }) : undefined;
      if (request !== runRead) return;
      if (!run) {
        if (activeRun) setRun('');
        showLine(runStatus, '暂无运行记录。');
        showLine(element('testbench-run-progress'));
        element('testbench-run-items').replaceChildren();
        delete element('testbench-run-items').dataset.view;
        if (summaries.length) void refreshRuns();
        return;
      }
      watching ||= run.pending > 0;
      const choices = summaries.some(item => item.id === run.id) ? summaries : [...summaries, run];
      const key = JSON.stringify(choices);
      if (runPicker.dataset.view !== key) {
        runPicker.dataset.view = key;
        runPicker.replaceChildren(...choices.map(item => {
          const shelf = state.shelves.find(candidate => candidate.id === item.outputShelf);
          const test = state.tests.find(test => test.id === item.testId);
          return option(message(item.parentId ? '{test} · {time} · {shelf} · 人工修订' : '{test} · {time} · {shelf} · {done}/{total} 完成', {
            test: test ? message(test.label) : item.testId, time: date(item.createdAt),
            shelf: shelf ? shelfName(shelf) : item.outputShelf, done: item.complete, total: item.total,
          }), item.id);
        }));
      }
      runPicker.value = run.id;
      showLine(element('testbench-run-progress'), run.modelCount > 1
        ? message('录像 {videos} 段 · 模型 {models} 个 · 组合 {total} 个 · 已完成 {done} · 失败 {failed}', {
          videos: run.videoCount, models: run.modelCount, total: run.total, done: run.complete, failed: run.failed,
        })
        : message('录像 {total} 段 · 已完成 {done} · 失败 {failed}', { total: run.total, done: run.complete, failed: run.failed }));
      renderRun(run);
      showLine(runStatus);
    } catch (error) {
      if (request === runRead) {
        watching = true;
        errorLine(runStatus, error);
      }
    } finally {
      if (watching && request === runRead) poll = setTimeout(refreshRuns, document.hidden ? 15_000 : 5_000);
    }
  }

  element('testbench-refresh').addEventListener('click', refreshRuns);
  runPicker.addEventListener('change', () => { setRun(runPicker.value); void refreshRuns(); });
  window.addEventListener('online', () => { void refreshRuns(); });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) void refreshRuns();
  });
  if (activeRun && !location.hash) history.replaceState(null, '', location.href + '#recent-runs');

  return { select: setRun, refresh: refreshRuns };
}
