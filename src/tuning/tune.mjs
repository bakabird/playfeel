import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, readdir } from 'node:fs/promises';
import { basename, dirname, join, parse, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { generationTrace, summary } from './summary.mjs';
import { withRoundLock } from './retry.mjs';

const json = async path => JSON.parse(await readFile(path, 'utf8'));
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const projectNames = new Set(['playfeel', 'totolook']);
const signal = new AbortController();
process.on('SIGINT', () => signal.abort());
process.on('SIGTERM', () => signal.abort());

async function optionalJson(path) {
  try {
    return await json(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

async function projectRuntime(root, localProject) {
  const explicit = process.env.TOTOLOOK_PROJECT_ROOT;
  let path = explicit ? resolve(explicit) : localProject;
  if (!path) {
    for (let parent = root; ; parent = dirname(parent)) {
      if (projectNames.has((await optionalJson(join(parent, 'package.json')))?.name)) {
        path = parent;
        break;
      }
      if (parent === dirname(parent)) break;
    }
  }
  path ??= (await optionalJson(join(root, 'totolook-project.json')))?.root;
  if (!path) throw Error('找不到游感项目。请设置 TOTOLOOK_PROJECT_ROOT，或在仓库运行 npm run tune:round -- <实验包目录> <命令>。');
  const project = await optionalJson(join(path, 'package.json'));
  const locked = project?.devDependencies?.promptfoo;
  if (!projectNames.has(project?.name) || locked !== '0.126.0') throw Error('游感项目路径无效（' + path + '）。');
  if ((await optionalJson(join(path, 'node_modules/promptfoo/package.json')))?.version !== locked) {
    throw Error('请在 ' + path + ' 运行 npm ci 安装项目锁定的 Promptfoo。');
  }
  try {
    return await import(pathToFileURL(join(path, 'evals/promptfoo/round.mjs')).href);
  } catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
    throw Error('无法加载轮次执行器。请在 ' + path + ' 运行 npm run build。' + error.message);
  }
}

export function evaluationFields(row) {
  const { operation, evalName, evalId, resultPath, resultUrl, sourceRoundId, sourceEvalId } = row;
  return { operation, evalName, evalId, resultPath, resultUrl, sourceRoundId, sourceEvalId,
    ...(!operation && !evalId ? { resultLabel: '本地历史轮次' } : {}) };
}

async function readRunPrompt(args, baseline, fingerprint, rounds) {
  const prompt = args.length ? await readFile(args[1], 'utf8') : baseline;
  if (!prompt.trim()) throw Error('起始提示词为空');
  if (prompt === baseline) return { prompt, promptLabel: '基线' };
  const { dir, name } = parse(args[1]);
  const path = join(dir, name + '.notes.json');
  let notes;
  try {
    notes = await json(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw Error('无法读取调整思路 ' + path + '：' + error.message);
    let latest;
    for (const id of (await readdir(rounds)).filter(id => uuid.test(id))) {
      let previous;
      try {
        previous = await json(join(rounds, id, 'round.json'));
      } catch (error) {
        if (error.code === 'ENOENT') continue;
        throw error;
      }
      if (previous.fingerprint === fingerprint && previous.prompt === prompt && (!latest || previous.createdAt > latest.createdAt)) {
        latest = previous;
      }
    }
    if (latest) return { prompt, notes: latest.notes, promptLabel: basename(args[1]) };
    throw Error('请先在 ' + path + ' 填写调整思路：problem、change、expected。');
  }
  for (const key of ['problem', 'change', 'expected']) {
    if (typeof notes?.[key] !== 'string' || !notes[key].trim()) throw Error(path + ' 缺少非空文本字段 ' + key);
  }
  return { prompt, promptLabel: basename(args[1]), notes: { problem: notes.problem, change: notes.change, expected: notes.expected } };
}

async function main(argv) {
  const project = argv[0] === '--experiment' ? resolve(import.meta.dirname, '../..') : undefined;
  if (project && !argv[1]) throw Error('请指定实验包目录。');
  const root = project ? resolve(argv[1]) : import.meta.dirname;
  const [command, ...args] = project ? argv.slice(2) : argv;
  const rounds = join(root, 'rounds');
  const video = join(root, 'upload.mp4');
  const runtime = () => projectRuntime(root, project);
  const runPrompt = (args, baseline, fingerprint) => readRunPrompt(args, baseline, fingerprint, rounds);
  const execute = async (file, row, cases, snapshot = config) => {
    await (await runtime()).executeRound({ root, file, row, config: snapshot, cases, signal: signal.signal });
    if (row.status === 'incomplete') process.exitCode = 1;
    return row;
  };
  const recover = async (round, batch) => {
    if (!uuid.test(round) || (batch !== undefined && !uuid.test(batch))) throw Error('轮次或批次 ID 无效');
    const directory = join(rounds, round);
    if (!await optionalJson(join(directory, 'round.json'))) throw Error('找不到原轮。');
    return withRoundLock(directory, async () => {
      const retry = batch && join(directory, 'retry-' + batch + '.json');
      const file = retry && await optionalJson(retry) ? retry : join(directory, batch ? 'rescore-' + batch + '.json' : 'round.json');
      const row = await (await runtime()).recoverRound(file);
      if (row.status === 'incomplete') process.exitCode = 1;
      return row;
    });
  };
  const config = await json(join(root, 'experiment.json'));
  if (command === 'recover' && [1, 2].includes(args.length)) return recover(...args);
  if (config.version === 2 || config.version === 3 || config.version === 4) {
    const { runExperiment } = await import('./multi.mjs');
    const { LIBRARY_VIDEO_ID } = await import(project ? '../../dist/contracts.js' : './dist/contracts.js');
    const archivedConfig = async (file, row) => (await runtime()).archivedRoundConfig(file, row, config);
    return runExperiment(config, command, args, { root, rounds, json, optionalJson, uuid, readRunPrompt: runPrompt,
      execute, evaluationFields, archivedConfig, videoIdPattern: LIBRARY_VIDEO_ID });
  }
  if (config.version !== 1) throw Error('Unsupported experiment version');
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(video)) digest.update(chunk);
  const fingerprint = digest.update(JSON.stringify(config)).digest('hex');
  await mkdir(rounds, { recursive: true });
  async function readRound(id, skipOtherExperiments = false) {
    if (!uuid.test(id)) throw Error('Invalid round ID');
    const path = join(rounds, id, 'round.json');
    const row = skipOtherExperiments ? await optionalJson(path) : await json(path);
    if (!row) return;
    if (row.fingerprint !== fingerprint) {
      if (skipOtherExperiments) return;
      throw Error('录像或固定配置已改变');
    }
    const entries = await readdir(join(rounds, id));
    const rescores = await Promise.all(entries.filter(name => name.startsWith('rescore-') && name.endsWith('.json')).sort().map(name => json(join(rounds, id, name))));
    return { ...row, ...evaluationFields(row), rescores };
  }
  if (command === 'inspect' && !args.length) return { config, fingerprint, rounds: (await readdir(rounds)).filter(id => uuid.test(id)) };
  if (command === 'summary' && !args.length) {
    const rows = [];
    const excludedRounds = [];
    for (const id of (await readdir(rounds)).filter(id => uuid.test(id))) {
      const row = await readRound(id, true);
      if (row) rows.push(row);
      else excludedRounds.push(id);
    }
    return { threshold: config.threshold, excludedRounds, ...await summary(rows, rounds, config.baseline, evaluationFields) };
  }
  const scoreCase = { model: 'g1', video: config.video, path: video,
    questions: { [config.scorer.name]: config.scorer.questions } };
  if ((command === 'run' && (!args.length || (args.length === 2 && args[0] === '--prompt')))
    || (command === 'verify' && args.length === 1)) {
    const source = command === 'verify' ? await readRound(args[0]) : undefined;
    const { prompt, notes, promptLabel } = source ?? await runPrompt(args, config.baseline, fingerprint);
    const id = randomUUID();
    const dir = join(rounds, id);
    const row = { id, fingerprint, createdAt: new Date().toISOString(), prompt, notes,
      promptLabel: promptLabel ?? (prompt === config.baseline ? '基线' : '候选'),
      operation: source ? 'verify' : args.length ? 'candidate' : 'baseline',
      sourceRoundId: source?.id, sourceEvalId: source?.evalId, rating: {} };
    return execute(join(dir, 'round.json'), row, [{ ...scoreCase, generation: [], ratings: [
      { name: config.scorer.name, target: ['rating'] },
    ] }]);
  }
  if (command === 'rescore' && args.length === 1) {
    const row = await readRound(args[0]);
    if (!row.output) throw Error('该轮没有可评分的输出');
    const rating = { id: randomUUID(), createdAt: new Date().toISOString(), operation: 'rescore',
      sourceRoundId: row.id, sourceEvalId: row.evalId, promptLabel: row.promptLabel ?? (row.prompt === config.baseline ? '基线' : '候选') };
    await execute(join(rounds, row.id, 'rescore-' + rating.id + '.json'), rating, [
      { ...scoreCase, output: row.output, replay: true, ratings: [{ name: config.scorer.name, target: [] }] },
    ]);
    return { round: row.id, id: rating.id, status: rating.status, ...evaluationFields(rating), rating };
  }
  if (command === 'compare' && args.length === 2) {
    const [a, b] = await Promise.all(args.map(async id => {
      const row = await readRound(id);
      const trace = row.generationSession ? await generationTrace(join(rounds, id, row.generationSession)) : null;
      return { ...row, trace };
    }));
    const graded = a.rating?.questions && b.rating?.questions;
    const changes = graded ? a.rating.questions.flatMap((q, i) => q.criteria.flatMap((c, j) => {
      const next = b.rating.questions[i].criteria[j];
      return c.met === next.met ? [] : [{ question: q.id, standard: c.standard, before: c, after: next }];
    })) : [];
    return { before: a, after: b, delta: graded ? b.rating.score - a.rating.score : null, changes };
  }
  throw Error('inspect | summary | run [--prompt file] | verify ID | rescore ID | recover ID [RESCORE_ID] | compare ID ID');
}

try {
  console.log(JSON.stringify(await main(process.argv.slice(2))));
} catch (error) {
  console.log(JSON.stringify({ error: error.message }));
  process.exitCode = 1;
}
