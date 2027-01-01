import { problemTimeline } from '../contracts.js';
import type { Report } from '../contracts.js';
import type { ExperimentReport, IssueMatch } from '../experiments.js';
import { suggestIssueMatches } from './experiment-matcher.js';
import type { ExperimentStore } from './experiment-store.js';
import type { History } from './history.js';
import { HttpError } from './http.js';

export function anonymousReport(report?: Report): ExperimentReport {
  if (report?.kind !== 'commentary' || report.commentary.status !== 'complete' || !('problems' in report.commentary)) {
    throw new HttpError(409, '终稿缺失，暂时无法盲评。');
  }
  const { overview, problems } = report.commentary;
  const sounds = new Map(report.evidence.map(item => [item.id, item]));
  const times = new Map(problemTimeline(problems, report.reviewFrameTimesUs, sounds)
    .flatMap(group => group.rows.map(row => [row.item, row.times] as const)));
  return { overview, problems: problems.map(item => ({
    title: 'title' in item ? item.title : '体验问题',
    type: 'type' in item ? item.type : '',
    description: item.description, timesMs: times.get(item) ?? [],
  })) };
}

export class SuggestionQueue {
  private running = false;

  constructor(private readonly store: ExperimentStore, private readonly history: History, private readonly shutdown: AbortSignal,
    private readonly suggest = suggestIssueMatches) {}

  request(id: string, pairId: string) {
    const result = this.store.requestSuggestion(id, pairId);
    if (result.status === 'pending') this.start();
    return result;
  }

  start() {
    if (this.running || this.shutdown.aborted) return;
    this.running = true;
    void this.drain();
  }

  private async drain() {
    try {
      while (!this.shutdown.aborted) {
        const next = this.store.nextSuggestion();
        if (!next) return;
        const { id, pairId } = next;
        const matches = await this.match(id, pairId).catch(() => undefined);
        if (!this.shutdown.aborted) this.store.finishSuggestion(id, pairId, matches);
      }
    } catch (error) {
      if (!this.shutdown.aborted) console.error('盲评配对队列中断', error);
    } finally {
      this.running = false;
    }
  }

  private async match(id: string, pairId: string): Promise<IssueMatch[] | undefined> {
    const run = this.store.read(id);
    const pair = run.tickets.find(item => item.id === pairId);
    if (run.status !== 'ready' || !pair) return;
    const left = anonymousReport(this.history.savedReport(pair.leftId));
    const right = anonymousReport(this.history.savedReport(pair.rightId));
    const signal = AbortSignal.any([this.shutdown, AbortSignal.timeout(90_000)]);
    return this.suggest(left, right, signal);
  }
}
