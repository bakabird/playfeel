import { existsSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { LIBRARY_VIDEO_ID } from '../../dist/contracts.js';
import { promptfooAssertion, promptfooProjectEnv, promptfooViewerBase } from '../../dist/tuning/promptfoo.js';
import { evaluate, historyPath, videoAssertion, videoCase, videoProvider } from './project.mjs';
import { readJson, writeJson } from './session.mjs';

const labels = { baseline: '基线', candidate: '候选', verify: '独立复验', rescore: '复评', retry: '生成补跑' };

function location(file, id) {
  return join(dirname(file), '.promptfoo-' + id);
}

function extract(databasePath, id) {
  if (!existsSync(databasePath)) return;
  const db = new DatabaseSync(databasePath, { readOnly: true, timeout: 3000 });
  try {
    const evaluations = db.prepare("SELECT id, results FROM evals WHERE json_extract(config, '$.metadata.totolookRound.id') = ?").all(id);
    if (evaluations.length > 1) throw Error('本轮对应多个 Promptfoo 结果');
    if (!evaluations.length) return;
    const { id: evalId, results } = evaluations[0];
    const rows = db.prepare('SELECT test_case, response, grading_result, error FROM eval_results WHERE eval_id = ?').all(evalId);
    const parsed = value => value == null ? undefined : JSON.parse(value);
    return { evalId, finished: Number.isFinite(parsed(results)?.evaluationDurationMs),
      rows: rows.map(item => ({ testCase: parsed(item.test_case), response: parsed(item.response),
        gradingResult: parsed(item.grading_result), error: item.error })) };
  } finally {
    db.close();
  }
}

function assign(row, path, values) {
  Object.assign(path.reduce((target, key) => target[key], row), values);
}

async function importRound(file, directory, row, interrupted, recovered = false) {
  const { id, cases, threshold, databasePath, history } = await readJson(join(directory, 'import.json'));
  let stored;
  let exported;
  const errors = [];
  try {
    stored = extract(databasePath, id);
    exported = await readJson(join(directory, 'result.json')).catch(error => {
      if (!stored?.finished) errors.push(error.message);
    });
    if (exported && exported.evalId !== stored?.evalId) {
      errors.push('Promptfoo 导出与结果库的 evalId 不一致');
      exported = undefined;
    }
  } catch (error) {
    errors.push(error.message);
  }
  const results = exported?.results?.results ?? stored?.rows ?? [];
  if (stored) {
    row.evalId = stored.evalId;
    row.resultPath = '/eval/' + encodeURIComponent(stored.evalId);
    const origin = await promptfooViewerBase(history);
    row.resultUrl = origin ? origin + row.resultPath : row.resultPath;
  }
  if (!stored) errors.push('未找到本轮持久化的 Promptfoo 结果');
  if (interrupted) errors.push(interrupted);
  else if (stored && !exported && !stored.finished) errors.push('Promptfoo 评估未完成');
  const indexed = new Map();
  for (const result of results) {
    const index = result.testCase?.metadata?.totolookCase;
    if (!Number.isInteger(index) || !cases[index] || indexed.has(index)) {
      errors.push('Promptfoo 用例缺少标识或重复');
      continue;
    }
    indexed.set(index, result);
  }
  let passed = true;
  for (const [index, item] of cases.entries()) {
    const result = indexed.get(index);
    const components = result?.gradingResult?.componentResults ?? [];
    let generationError;
    if (item.generation) {
      const progressPath = join(directory, index + '-generation.json');
      const progress = await readJson(progressPath);
      const started = await readJson(progressPath + '.started');
      const response = result?.response?.output !== undefined || result?.response?.error ? result.response : progress;
      const { generationMs, effectiveThinkingLevel } = response?.metadata ?? progress?.metadata ?? {};
      const generationSession = response?.metadata?.generationSession ?? progress?.metadata?.generationSession ?? started?.generationSession;
      const output = response?.output;
      generationError = response?.error ?? progress?.error ?? (typeof output === 'string' && output.trim()
        ? undefined : '缺少录像生成输出');
      if (generationError) errors.push(generationError);
      const generationFailure = generationError ? response?.metadata?.generationFailure ?? progress?.metadata?.generationFailure
        ?? { kind: 'unknown' } : undefined;
      assign(row, item.generation, { generationSession, generationMs, effectiveThinkingLevel, generationFailure,
        generationStarted: started ? true : undefined, error: generationError, output });
    }
    const replayError = item.replay && result && result.response?.output !== item.output ? '复评输出与原轮次不一致' : undefined;
    if (replayError) errors.push(replayError);
    if (!result && !generationError) errors.push('缺少 Promptfoo 用例 ' + (index + 1));
    const caseError = generationError ?? (!components.length ? result?.error : undefined);
    for (const [position, rating] of item.ratings.entries()) {
      const matching = components.filter(component => component.assertion?.metric === rating.name);
      const progress = await readJson(join(directory, index + '-' + position + '.json'));
      const scored = matching[0] ?? progress;
      const { sessionId, score, reason, questions, metrics, findings, error } = scored?.metadata ?? {};
      const failure = generationError ?? replayError ?? (matching.length > 1 ? '评分结果重复' : error ?? (Number.isInteger(score) && score >= 0 && score <= 100
        && (matching.length === 1 || !result) ? undefined : caseError ?? '缺少评分结果'));
      if (failure) {
        errors.push(rating.name + ' · ' + failure);
        assign(row, rating.target, { sessionId, score: undefined, reason: undefined, questions: undefined,
          metrics: undefined, findings: undefined, passed: undefined, error: failure });
      } else {
        passed &&= score > threshold;
        assign(row, rating.target, { sessionId, score, reason, questions, metrics, findings, passed: score > threshold, error: undefined });
      }
    }
  }
  row.status = errors.length ? 'incomplete' : passed ? 'passed' : 'failed';
  row.error = errors.length ? [...new Set(errors)].join('\n') : undefined;
  if (row.operation === 'retry' && (stored?.finished || exported || recovered)) row.importedAt = new Date().toISOString();
  await writeJson(file, row);
  return row;
}

export async function executeRound({ root, file, row, config, cases, signal }) {
  const id = row.id;
  const parent = dirname(file);
  const directory = location(file, id);
  const promptLabel = row.promptLabel;
  const description = [config.name || basename(root), labels[row.operation], promptLabel, id.slice(0, 8)].filter(Boolean).join(' · ');
  const generators = config.generators ?? [{ id: 'g1', model: config.generator }];
  const scorers = config.scorers ?? [config.scorer];
  const selectedModels = new Set(cases.filter(item => item.generation).map(item => item.model));
  const providers = row.operation === 'rescore' ? ['echo'] : generators.filter(model => row.operation !== 'retry' || selectedModels.has(model.id))
    .map(model => videoProvider(model, config, parent));
  if (row.operation !== 'rescore' && cases.some(item => !item.video)) providers.unshift('echo');
  const tests = cases.map((item, index) => {
    const assertions = item.ratings.map(({ name, promptScorer }, position) => {
      const assertion = promptScorer ? promptfooAssertion(promptScorer, config.threshold, parent)
        : videoAssertion(scorers, { scorer: name, questions: item.questions[name] }, config.threshold, parent);
      assertion.config.progress = join(directory, index + '-' + position + '.json');
      return assertion;
    });
    if (item.video && !new RegExp('^' + LIBRARY_VIDEO_ID + '$').test(item.video.id)) throw Error('录像标识无效');
    const test = item.video ? videoCase(item.video, item.path, [item.replay ? 'echo' : item.model], assertions)
      : { description: '起始提示词', providers: ['echo'], assert: assertions };
    if (item.video) {
      test.description += ' · ' + item.model + ' · ' + item.video.id.slice(0, 8);
      test.vars.model = item.model;
    }
    test.metadata = { ...test.metadata, totolookCase: index };
    if (item.generation) Object.assign(test.metadata, { initialPrompt: row.prompt,
      generationProgress: join(directory, index + '-generation.json') });
    else test.providerOutput = item.output;
    return test;
  });
  row.status = 'incomplete';
  row.evalName = description;
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const databasePath = join(promptfooProjectEnv(historyPath).PROMPTFOO_CONFIG_DIR, 'promptfoo.db');
  await writeJson(join(directory, 'import.json'), { id, cases, threshold: config.threshold,
    ...(row.fingerprint ? { experiment: config } : {}),
    history: historyPath, databasePath, pid: process.pid });
  await writeJson(file, row);
  await writeFile(join(directory, 'input.txt'), row.prompt ?? '使用来源轮次的输出复评', { mode: 0o600 });
  const filename = join(directory, 'config.json');
  await writeJson(filename, {
    description, prompts: [{ raw: 'file://input.txt', label: promptLabel || labels[row.operation] }], providers, tests,
    sharing: false, metadata: { totolookRound: { id, operation: row.operation,
      sourceRoundId: row.sourceRoundId, sourceEvalId: row.sourceEvalId } },
  });
  let interrupted;
  try {
    const result = await evaluate(filename, { output: join(directory, 'result.json'), signal,
      onSpawn: pid => writeFileSync(join(directory, 'worker.json'), JSON.stringify({ pid }), { mode: 0o600 }) });
    if (signal.aborted) interrupted = 'Promptfoo 评估已中断';
    else if (![0, 100].includes(result.code)) interrupted = 'Promptfoo 退出：' + (result.signal ?? result.code);
  } catch (error) {
    interrupted = error.message;
  }
  await writeJson(join(directory, 'exit.json'), { interrupted });
  return importRound(file, directory, row, interrupted);
}

export async function recoverRound(file) {
  const row = await readJson(file);
  if (!row?.operation) throw Error('该记录没有可恢复的 Promptfoo 评估');
  const directory = location(file, row.id);
  const exit = await readJson(join(directory, 'exit.json'));
  if (!exit) {
    const { pid } = await readJson(join(directory, 'import.json'));
    const worker = await readJson(join(directory, 'worker.json'));
    for (const active of [pid, worker?.pid]) {
      if (!Number.isInteger(active) || active <= 0) continue;
      try {
        process.kill(active, 0);
        throw Error('评估进程仍在运行');
      } catch (error) {
        if (error.code !== 'ESRCH') throw error;
      }
    }
  }
  return importRound(file, directory, row, exit?.interrupted, true);
}

export async function archivedRoundConfig(file, row, config) {
  const directory = location(file, row.id);
  const archive = await readJson(join(directory, 'import.json'));
  if (archive?.id !== row.id) throw Error('原轮缺少 Promptfoo 配置归档，无法补跑。');
  if (archive.threshold !== config.threshold || (archive.experiment && JSON.stringify(archive.experiment) !== JSON.stringify(config))) {
    throw Error('原轮配置归档与实验包的固定配置不一致。');
  }
  if (await readFile(join(directory, 'input.txt'), 'utf8') !== row.prompt) throw Error('原轮提示词与归档不一致。');
  return archive.experiment ?? config;
}
