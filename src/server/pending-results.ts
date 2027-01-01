import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ANALYSIS_JOB_ID, isAnalysisFinished } from '../contracts.js';
import type { JobView, VideoMime } from '../contracts.js';

type Result = { job: JobView; videoMime?: VideoMime; finishedAt: number };
const idPattern = new RegExp('^' + ANALYSIS_JOB_ID + '$');

export class PendingResults {
  private readonly entries = new Map<string, Result>();
  private readonly saved = new Set<string>();

  constructor(private readonly directory: string, private readonly commit: (result: Result) => void) {}

  ids() {
    return [...this.entries.keys()];
  }

  warning(id: string) {
    if (!this.entries.has(id)) return;
    return this.saved.has(id) ? '分析结果已暂存，正在自动重试写入请求记录。'
      : '分析结果仅在内存中，正在重试保存。请检查磁盘空间和权限，暂勿关闭服务。';
  }

  private path(id: string) {
    return join(this.directory, id + '.json');
  }

  restore(running: Set<string>) {
    if (!existsSync(this.directory)) return;
    for (const file of readdirSync(this.directory)) {
      if (!file.endsWith('.json')) continue;
      const id = file.slice(0, -5);
      if (!idPattern.test(id)) continue;
      if (!running.has(id)) continue;
      try {
        const result: Result = JSON.parse(readFileSync(this.path(id), 'utf8'));
        if (result.job.id !== id || !isAnalysisFinished(result.job.phase) || !Number.isSafeInteger(result.finishedAt)
          || !Array.isArray(result.job.warnings) || result.job.phase === 'complete' && !result.job.report) throw Error();
        this.entries.set(id, result);
        this.saved.add(id);
      } catch {
        console.error('无法读取暂存结果，保留文件供核查。', id);
      }
    }
  }

  save(job: JobView, videoMime?: VideoMime) {
    this.entries.set(job.id, { job, videoMime, finishedAt: Date.now() });
    return this.retry(job.id);
  }

  retry(id: string) {
    const result = this.entries.get(id);
    if (!result) return;
    const path = this.path(id);
    if (!this.saved.has(id)) {
      try {
        mkdirSync(this.directory, { recursive: true, mode: 0o700 });
        writeFileSync(path + '.tmp', JSON.stringify(result), { mode: 0o600, flush: true });
        renameSync(path + '.tmp', path);
        this.saved.add(id);
      } catch {
        console.error('无法暂存分析结果。', id);
      }
    }
    try {
      this.commit(result);
    } catch {
      return;
    }
    this.entries.delete(id);
    if (this.saved.delete(id)) {
      try { rmSync(path, { force: true }); }
      catch { console.error('分析已保存，但暂存文件未能移除。', id); }
    }
    return result.job;
  }
}
