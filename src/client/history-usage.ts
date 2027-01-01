import type { AnalysisPlanProgress, AnalysisUsage, AnalysisUsageAttempt, AnalysisUsageUnit, ResearchStats } from '../contracts.js';
import { loadOnOpen, node } from './dom.js';
import { readJson } from './http.js';
import { message } from './i18n.js';
import type { LocalizedText } from './i18n.js';

export function duration(ms?: number): LocalizedText {
  if (ms === undefined) return message('耗时未知');
  const seconds = Math.floor(ms / 1000);
  return ms > 0 && !seconds ? message('不到 1 秒')
    : message('{min} 分 {sec} 秒', { min: Math.floor(seconds / 60), sec: seconds % 60 });
}

function known(stats: ResearchStats, value: number) {
  return stats.availability === 'complete' || value > 0 ? value.toLocaleString() : '—';
}

function cost(stats: ResearchStats) {
  return stats.costUSD === null ? message('未计价') : '$' + stats.costUSD.toFixed(6);
}

export function usageDetails(stats: ResearchStats) {
  if (stats.availability === 'missing') return [node('p', '', message('没有可用的会话统计，无法确认用量。'))];
  const items: HTMLElement[] = [];
  if (stats.availability === 'partial') items.push(node('small', 'usage-partial', message('统计不完整，仅显示已记录的用量。')));
  items.push(node('p', '', message('{tokens} Token · 估算费用 {cost} · 压缩 {count} 次', {
    tokens: known(stats, stats.tokens), cost: cost(stats), count: known(stats, stats.compactions),
  })), node('p', '', message('取帧 {total} 张 · 不同帧位 {unique} 个 · 重复 {count} 张（不含概览）', {
    total: known(stats, stats.frames), unique: known(stats, stats.distinctFrames), count: known(stats, stats.repeats),
  })));
  if (stats.unpriced) items.push(node('small', '', message('有 {count} 条用量未计价，费用仅含已计价部分。', { count: stats.unpriced })));
  if (stats.missingUsage) items.push(node('small', '', message('有 {count} 条记录未返回有效用量，统计可能不完整。', { count: stats.missingUsage })));
  if (stats.hotspots.length) items.push(node('p', '', message('重复最多的帧位（含首次） · {list}', {
    list: stats.hotspots.map(item => '#' + item.frame + ' · ' + (item.timeMs / 1000).toFixed(3) + 's × ' + item.count).join(' / '),
  })));
  return items;
}

function timing(attempt: AnalysisUsageAttempt) {
  if (attempt.runMs !== undefined && attempt.queueMs !== undefined) {
    return message('处理 {run} · 排队 {wait}', { run: duration(attempt.runMs), wait: duration(attempt.queueMs) });
  }
  return attempt.elapsedMs !== undefined ? message('含排队共 {elapsed}', { elapsed: duration(attempt.elapsedMs) })
    : message(attempt.status === 'interrupted' ? '中断时间未知' : '尚未结束');
}

export function sessionLabel(label: string) {
  const followup = /^评论输出 · 补充核验 (\d+)$/.exec(label);
  return followup ? message('评论输出 · 补充核验 {round}', { round: followup[1] }) : message(label);
}

function unitRow(unit: AnalysisUsageUnit) {
  const { stats, role } = unit;
  const label = sessionLabel(unit.label);
  const text = role === 'review' ? unit.reviewRole ? message('{label} · 第 {round} 轮{role}', {
    label, round: unit.round!, role: message(unit.reviewRole === 'fact' ? '事实审查' : '文法审查'),
  }) : message('{label} · 第 {round} 轮录像审查', { label, round: unit.round! })
    : role === 'author' ? message('{label} · 作者', { label }) : label;
  const totals = stats.availability === 'missing' ? message('无法统计')
    : message('{tokens} Token · {cost}', { tokens: known(stats, stats.tokens), cost: cost(stats) });
  return node('details', 'usage-unit', [
    node('summary', '', [node('span', '', text), node('span', '', duration(unit.durationMs)), node('span', '', totals)]),
    ...usageDetails(stats),
  ]);
}

function attemptRow(attempt: AnalysisUsageAttempt, index: number, current: boolean) {
  const title = index ? message('第 {count} 次恢复', { count: index }) : message('原始请求');
  const row = node('details', 'usage-attempt', [
    node('summary', '', [node('strong', '', title), node('span', '', timing(attempt))]),
  ], { open: current });
  if (!current) {
    row.append(node('a', '', message('查看这次请求'), { href: '/history/' + attempt.id }), ...usageDetails(attempt.stats));
  }
  row.append(...attempt.units.map(unitRow));
  return row;
}

type UsageStatus = AnalysisUsageAttempt['status'] | AnalysisPlanProgress['stages'][number]['status'];

export function loadUsageOnOpen(panel: HTMLDetailsElement, load: () => Promise<UsageStatus | undefined>) {
  loadOnOpen(panel, async () => {
    const status = await load();
    return status === 'complete' || status === 'failed' || status === 'interrupted';
  });
}

export function usagePanel(endpoint: string) {
  const body = node('div', 'usage-body');
  const panel = node('details', 'history-usage', [node('summary', '', message('处理耗时、费用与取帧')), body]);
  loadUsageOnOpen(panel, async () => {
    body.replaceChildren(node('p', '', message('读取中…')));
    try {
      const { attempts, cumulative, totalRunMs, totalElapsedMs } = await readJson<AnalysisUsage>(endpoint + '/usage', '无法读取用量统计。');
      const latest = attempts.at(-1)!;
      const grid = node('div', 'usage-grid', [
        node('section', '', [node('h3', '', message('本次执行')), node('strong', '', timing(latest)), ...usageDetails(latest.stats)]),
      ]);
      if (attempts.length > 1) {
        grid.append(node('section', '', [
          node('h3', '', message('累计 · 含原始请求和 {count} 次恢复', { count: attempts.length - 1 })),
          node('strong', '', totalRunMs !== undefined ? message('累计处理 {run}', { run: duration(totalRunMs) })
            : totalElapsedMs !== undefined ? message('含排队共 {elapsed}', { elapsed: duration(totalElapsedMs) })
              : message('累计处理耗时暂不可用')), ...usageDetails(cumulative),
        ]));
      }
      const rows = attempts.map((item, i) => attemptRow(item, i, item === latest));
      body.replaceChildren(grid, node('p', 'history-meta', message('复用物料只计入原请求。作者耗时包含等待审查的时间，费用按会话去重。估算费用仅供参考。')), ...rows.reverse());
      return latest.status;
    } catch {
      body.replaceChildren(node('p', 'error', message('无法读取用量统计。')));
    }
  });
  return panel;
}
