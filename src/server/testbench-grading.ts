import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { evaluate, scoringQuestions, scoringSystemPrompt } from '../tuning/engine.js';
import { builtinPromptScore, evaluatePrompt, promptScoringSystemPrompt } from '../tuning/prompt-scoring.js';
import { matchingQuestions } from '../contracts.js';
import type { GameplayMaterial, TestbenchConfig, TestbenchPromptScoreResult, TestbenchPromptScorer, TestbenchRescoreOption,
  TestbenchScoreResult, TestbenchScorer, ThinkingLevel } from '../contracts.js';
import { OmpError } from './omp.js';
import { InputError, record } from './process.js';
import { interrupted, transaction, videoRow } from './testbench-database.js';
import { testbenchFlows } from './testbench-flows.js';
import type { DescriptionRow, TestbenchResults } from './testbench-results.js';
import { scoringModel } from './testbench-scoring.js';
import type { TestbenchSettings } from './testbench-settings.js';

export type ScoreTask = { id: string } & ({ scorer: TestbenchScorer; output: string; systemPrompt: string }
  | { scorer: TestbenchPromptScorer; prompt: string });
type RescoreCandidate = { option: TestbenchRescoreOption; scorer: TestbenchScorer; systemPrompt: string };

export class TestbenchGrading {
  constructor(private readonly db: DatabaseSync, private readonly sessions: string,
    private readonly settings: TestbenchSettings, private readonly results: TestbenchResults) {}

  recover() {
    this.db.prepare("UPDATE testbench_scores SET status = 'failed', error = ? WHERE status IN ('waiting', 'running')")
      .run(interrupted);
    this.db.prepare("UPDATE testbench_prompt_scores SET status = 'failed', error = ? WHERE status IN ('waiting', 'running')")
      .run(interrupted);
  }

  failRun(id: string) {
    this.db.prepare(`UPDATE testbench_scores SET status = 'failed', error = ?
      WHERE batch_id IS NULL AND status IN ('waiting', 'running')
      AND item_id IN (SELECT id FROM testbench_run_items WHERE run_id = ?)`)
      .run('本地服务未能完成评分。', id);
    this.db.prepare("UPDATE testbench_prompt_scores SET status = 'failed', error = ? WHERE run_id = ? AND status IN ('waiting', 'running')")
      .run('本地服务未能完成提示词评分。', id);
  }

  preparePrompts(id: string, config: TestbenchConfig, prompt: string): ScoreTask[] {
    const promptScorers = (config.promptScorers ?? []).filter(scorer => scorer.enabled)
      .map(scorer => ({ ...scorer, id: randomUUID() }));
    if (!promptScorers.length) return [];
    const insertPrompt = this.db.prepare(`INSERT INTO testbench_prompt_scores
      (id, run_id, snapshot, kind, name, model_id, status) VALUES (?, ?, ?, ?, ?, ?, 'waiting')`);
    for (const scorer of promptScorers) {
      insertPrompt.run(scorer.id, id, JSON.stringify({ scorer, systemPrompt: config.promptScoringSystemPrompt ?? promptScoringSystemPrompt }),
        scorer.kind, scorer.name, scorer.kind === 'model' ? scorer.model.modelId : null);
    }
    return promptScorers.map(scorer => ({ id: scorer.id, scorer, prompt }));
  }

  prepareOutput(id: string, videoId: string, config: TestbenchConfig, output: string): ScoreTask[] {
    const systemPrompt = config.scoringSystemPrompt ?? scoringSystemPrompt;
    const matches = (config.scorers ?? []).flatMap(scorer => {
      const questions = scorer.enabled && matchingQuestions(scorer.questions, videoId);
      return questions && questions.length ? [{ id: randomUUID(), scorer: { ...scorer, questions }, systemPrompt, output }] : [];
    });
    if (!matches.length) return [];
    const insert = this.db.prepare(`INSERT INTO testbench_scores (id, item_id, name, model_id, status)
      VALUES (?, ?, ?, ?, 'waiting')`);
    for (const { id: scoreId, scorer } of matches) insert.run(scoreId, id, scorer.name, scorer.model.modelId);
    return matches;
  }

  private rescoreCandidates(row: DescriptionRow) {
    const original: TestbenchConfig = JSON.parse(row.config);
    const flow = testbenchFlows.get(row.testId);
    const saved = flow ? this.settings.savedConfig(flow) : undefined;
    const video = videoRow(row.video);
    const candidates = new Map<string, RescoreCandidate>();
    const configurations = [{ source: 'saved', config: saved }, { source: 'original', config: original }] as const;
    for (const { source, config } of configurations) {
      const systemPrompt = config?.scoringSystemPrompt ?? scoringSystemPrompt;
      for (const scorer of config?.scorers ?? []) {
        const questions = matchingQuestions(scorer.questions, video.id);
        if (!questions.length) continue;
        const key = createHash('sha256').update(JSON.stringify([
          scorer.name, scorer.model.modelId, scorer.model.thinkingLevel, systemPrompt, scoringQuestions(questions),
        ])).digest('hex');
        if (candidates.has(key)) continue;
        candidates.set(key, { scorer: { ...scorer, questions }, systemPrompt,
          option: { id: key, name: scorer.name, modelId: scorer.model.modelId, source, questionCount: questions.length } });
      }
    }
    if (row.type === 'gameplay') {
      const material = JSON.parse(row.text) as GameplayMaterial;
      if (material.videoId !== video.id) throw new InputError('说明书与原版录像不符。');
      for (const { id, scorer } of this.results.gameplayCases(material)) {
        const key = 'case:' + id;
        candidates.set(key, { scorer, systemPrompt: scoringSystemPrompt, option: {
          id: key, name: scorer.name, modelId: scorer.model.modelId, source: 'case', questionCount: scorer.questions.length,
        } });
      }
    }
    return candidates;
  }

  rescoreOptions(id: string) {
    const row = this.results.descriptionRow(id);
    if (row) return [...this.rescoreCandidates(row).values()].map(candidate => candidate.option);
  }

  rescore(id: string, batchId: string, value: unknown, signal: AbortSignal,
    enqueue: (id: string, run: () => Promise<void>, fail: () => void) => void) {
    const row = this.results.descriptionRow(id);
    if (!row) return;
    const batch = this.db.prepare('SELECT item_id AS itemId FROM testbench_rescore_batches WHERE id = ?').get(batchId);
    if (batch) {
      if (batch.itemId !== id) throw new InputError('重新评分批次已用于其他物料。');
      return { id: batchId };
    }
    const ids = record(value)?.scorerIds;
    if (!Array.isArray(ids) || !ids.length || ids.some(id => typeof id !== 'string')) {
      throw new InputError('请至少选择一个打分器。');
    }
    const candidates = this.rescoreCandidates(row);
    const chosen = [...new Set<string>(ids)].map(key => {
      const candidate = candidates.get(key);
      if (!candidate) throw new InputError('打分器配置已更改，请重新选择。');
      return { ...candidate, id: randomUUID() };
    });
    signal.throwIfAborted();
    transaction(this.db, () => {
      this.db.prepare('INSERT INTO testbench_rescore_batches (id, item_id, created_at) VALUES (?, ?, ?)')
        .run(batchId, id, Date.now());
      const insert = this.db.prepare(`INSERT INTO testbench_scores (id, item_id, batch_id, snapshot, name, model_id, status)
        VALUES (?, ?, ?, ?, ?, ?, 'waiting')`);
      for (const { id: scoreId, scorer, systemPrompt, option } of chosen) {
        insert.run(scoreId, id, batchId, JSON.stringify({ scorer, systemPrompt, source: option.source,
          ...(option.source === 'case' ? { caseId: option.id.slice(5) } : {}) }), scorer.name, scorer.model.modelId);
      }
    });
    const tasks = chosen.map(({ id, scorer, systemPrompt }) => ({ id, scorer, systemPrompt, output: row.text }));
    enqueue(batchId, () => this.run(tasks, signal), () => {
      this.db.prepare("UPDATE testbench_scores SET status = 'failed', error = ? WHERE batch_id = ? AND status IN ('waiting', 'running')")
        .run('本地服务未能完成评分。', batchId);
    });
    return { id: batchId };
  }

  async run(tasks: ScoreTask[], signal: AbortSignal) {
    for (const task of tasks) await this.score(task, signal);
  }

  private async score(task: ScoreTask, signal: AbortSignal) {
    const { id } = task;
    const table = 'prompt' in task ? 'testbench_prompt_scores' : 'testbench_scores';
    try {
      signal.throwIfAborted();
      this.db.prepare(`UPDATE ${table} SET status = 'running' WHERE id = ?`).run(id);
      const sessionDirectory = join(this.sessions, id);
      const session = { id, workspace: sessionDirectory, sessionDirectory };
      const observe = (_level?: ThinkingLevel, fileName?: string) => {
        this.db.prepare(`UPDATE ${table} SET native_file = ? WHERE id = ?`).run(fileName ?? null, id);
      };
      let result: TestbenchScoreResult | TestbenchPromptScoreResult;
      if ('output' in task) {
        const model = await scoringModel(task.scorer.model);
        result = await evaluate(model, task.systemPrompt, task.scorer.questions, task.output, session, signal, observe);
      } else if (task.scorer.kind === 'model') {
        const model = await scoringModel(task.scorer.model);
        result = await evaluatePrompt({ ...task.scorer, model }, task.prompt, session, signal, observe);
      } else {
        result = builtinPromptScore(task.scorer, task.prompt);
      }
      signal.throwIfAborted();
      this.db.prepare(`UPDATE ${table} SET status = 'complete', score = ?, result = ? WHERE id = ?`)
        .run(result.score, JSON.stringify(result), id);
    } catch (error) {
      const message = signal.aborted ? interrupted : error instanceof OmpError ? error.message
        : 'prompt' in task ? '本地服务未能完成提示词评分。' : '本地服务未能完成评分。';
      this.db.prepare(`UPDATE ${table} SET status = 'failed', error = ? WHERE id = ?`).run(message, id);
    }
  }
}
