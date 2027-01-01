import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { generationTrace } from './summary.mjs';
import { combinations, completion, hasOutput, retryLimit, retryReason, verification, withRoundLock } from './retry.mjs';

function compareRating(before, after) {
  if (!before?.questions || !after?.questions) return { delta: null, changes: [] };
  const changes = before.questions.flatMap((question, i) => question.criteria.flatMap((criterion, j) => {
    const next = after.questions[i].criteria[j];
    return criterion.met === next.met ? [] : [{ question: question.id, standard: criterion.standard, before: criterion, after: next }];
  }));
  return { delta: after.score - before.score, changes };
}

function generations(material) {
  return material.generations ?? [material];
}

function compareScores(before, after) {
  return before.ratings.map(rating => ({
    scorer: rating.scorer, ...compareRating(rating, after?.ratings.find(result => result.scorer === rating.scorer)),
  }));
}

export async function runExperiment(config, command, args, { root, rounds, json, optionalJson, uuid, readRunPrompt, execute,
  evaluationFields, archivedConfig, videoIdPattern }) {
  const digest = createHash('sha256').update(JSON.stringify(config));
  const videoId = new RegExp('^' + videoIdPattern + '$');
  const paths = new Map();
  for (const { video } of config.materials) {
    if (!videoId.test(video.id)) throw Error('录像标识无效');
    const path = join(root, 'materials', video.id, 'upload.mp4');
    paths.set(video.id, path);
    const mediaDigest = createHash('sha256');
    for await (const chunk of createReadStream(path)) mediaDigest.update(chunk);
    digest.update(mediaDigest.digest());
  }
  const fingerprint = digest.digest('hex');
  const models = config.version >= 3 ? new Map(config.generators.map(({ id, model }) => [id, model])) : undefined;
  const modelCount = models?.size ?? 1;
  const scoreCalls = config.materials.reduce((count, material) => count + material.scores.length, 0) * modelCount;
  const promptScoreCalls = config.promptScorers?.length ?? 0;
  await mkdir(rounds, { recursive: true });
  const roundIds = async () => (await readdir(rounds)).filter(id => uuid.test(id));
  async function readRound(id, skipOther = false) {
    if (!uuid.test(id)) throw Error('Invalid round ID');
    const directory = join(rounds, id);
    let row;
    try {
      row = await json(join(directory, 'round.json'));
    } catch (error) {
      if (skipOther && error.code === 'ENOENT') return;
      throw error;
    }
    if (row.fingerprint !== fingerprint) {
      if (skipOther) return;
      throw Error('录像或固定配置已改变');
    }
    const entries = await readdir(directory);
    const batches = async prefix => {
      const items = await Promise.all(entries.filter(name => name.startsWith(prefix) && name.endsWith('.json'))
        .map(name => json(join(directory, name))));
      return items.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
        .map(batch => ({ ...batch, ...evaluationFields(batch) }));
    };
    const [rescores, retries] = await Promise.all([batches('rescore-'), batches('retry-')]);
    return { ...row, ...evaluationFields(row), rescores, retries };
  }

  async function report(row) {
    const progress = completion(row, config.threshold);
    let historicalSource;
    if (row.operation === 'verify' && !row.verificationSource && uuid.test(row.sourceRoundId ?? '')) {
      const source = await optionalJson(join(rounds, row.sourceRoundId, 'round.json'));
      const firstPass = source?.fingerprint === row.fingerprint && source.prompt === row.prompt && source.status === 'passed';
      historicalSource = { firstPass, eligible: firstPass };
    }
    return { completion: progress, verification: verification(row, progress, historicalSource) };
  }

  async function withTraces(row) {
    const trace = async generation => ({ ...generation,
      trace: generation.generationSession ? await generationTrace(join(rounds, row.id, generation.generationSession)) : null,
    });
    const materials = await Promise.all(row.materials.map(async material => material.generations
      ? { ...material, generations: await Promise.all(material.generations.map(trace)) }
      : await trace(material)));
    const retries = await Promise.all(row.retries.map(async batch => ({ ...batch, generations: await Promise.all(batch.generations.map(trace)) })));
    return { ...row, materials, retries, ...await report(row) };
  }

  if (command === 'inspect' && !args.length) {
    return { config, fingerprint, generationCalls: config.materials.length * modelCount, scoreCalls, promptScoreCalls, retryLimit,
      rounds: await roundIds() };
  }
  const scoreCase = (video, model, scores) => ({ video, path: paths.get(video.id), model: model ?? 'g1',
    questions: Object.fromEntries(scores.map(({ scorer, questions }) => [scorer, questions])) });
  if ((command === 'run' && (!args.length || (args.length === 2 && args[0] === '--prompt')))
    || (command === 'verify' && args.length === 1)) {
    const source = command === 'verify' ? await readRound(args[0]) : undefined;
    const sourceProgress = source && completion(source, config.threshold);
    const { prompt, notes, promptLabel } = source ?? await readRunPrompt(args, config.baseline, fingerprint);
    const id = randomUUID();
    const directory = join(rounds, id);
    const makeGeneration = scores => ({ ratings: scores.map(({ scorer }) => ({ scorer })) });
    const materials = config.materials.map(({ video, scores }) => models
      ? { video, generations: [...models.keys()].map(model => ({ model, ...makeGeneration(scores) })) }
      : { video, ...makeGeneration(scores) });
    const cases = materials.flatMap((material, index) => generations(material).map((generation, position) => {
      const target = models ? ['materials', index, 'generations', position] : ['materials', index];
      return { ...scoreCase(material.video, generation.model, config.materials[index].scores), generation: target,
        ratings: generation.ratings.map(({ scorer }, i) => ({ name: scorer, target: [...target, 'ratings', i] })) };
    }));
    const promptScorers = config.promptScorers ?? [];
    if (promptScorers.length) cases.unshift({ output: prompt, ratings: promptScorers.map((promptScorer, i) => ({
      name: promptScorer.name, promptScorer, target: ['promptRatings', i],
    })) });
    const row = { id, fingerprint, createdAt: new Date().toISOString(), prompt, notes,
      promptLabel: promptLabel ?? (prompt === config.baseline ? '基线' : '候选'),
      operation: source ? 'verify' : args.length ? 'candidate' : 'baseline',
      sourceRoundId: source?.id, sourceEvalId: source?.evalId,
      verificationSource: sourceProgress && { eligible: sourceProgress.effective.status === 'passed', firstPass: source.status === 'passed' },
      promptRatings: promptScorers.map(({ name, kind }) => ({ scorer: name, kind })), materials };
    await execute(join(directory, 'round.json'), row, cases);
    return { ...row, ...await report({ ...row, retries: [], rescores: [] }) };
  }
  if (command === 'retry' || command === 'rescore') {
    const retry = command === 'retry';
    const { values, positionals } = parseArgs({
      args, allowPositionals: true, options: { material: { type: 'string' }, model: { type: 'string' },
        ...(retry ? {} : { scorer: { type: 'string' } }) },
    });
    if (positionals.length !== 1) throw Error(command + ' ID [--model ID] [--material ID]' + (retry ? '' : ' [--scorer NAME]'));
    if (values.model !== undefined && !(models ? models.has(values.model) : values.model === 'g1')) {
      throw Error('生成模型标识无效，请使用 inspect 查看。');
    }
    if (values.material !== undefined && !paths.has(values.material)) throw Error('录像标识无效，请使用 inspect 查看。');
    const id = positionals[0];
    if (!uuid.test(id)) throw Error('Invalid round ID');
    const directory = join(rounds, id);
    return withRoundLock(directory, async () => {
      const row = await readRound(id);
      const pending = row.retries.find(batch => !batch.importedAt);
      if (pending) throw Error(`补跑批次尚未导入，请先运行 recover ${id} ${pending.id}。`);
      const materials = new Map(config.materials.map(material => [material.video.id, material]));
      const selected = combinations(row).filter(item => (values.model === undefined || values.model === item.model)
        && (values.material === undefined || values.material === item.videoId));
      const batch = { id: randomUUID(), createdAt: new Date().toISOString(), operation: command,
        promptLabel: row.promptLabel ?? (row.prompt === config.baseline ? '基线' : '候选'),
        sourceRoundId: row.id, sourceEvalId: row.evalId };
      if (retry) {
        batch.prompt = row.prompt;
        batch.generations = [];
        const skipped = [];
        const cases = selected.flatMap(item => {
          const reason = retryReason(item);
          if (reason) {
            const latest = item.history.at(-1)?.generation ?? item.original;
            skipped.push({ videoId: item.videoId, model: item.model, reason,
              error: reason === 'has-output' ? undefined : latest.error, failure: reason === 'has-output' ? undefined : latest.generationFailure });
            return [];
          }
          const { video, scores } = materials.get(item.videoId);
          const target = ['generations', batch.generations.length];
          batch.generations.push({ videoId: video.id, model: item.model, ratings: scores.map(({ scorer }) => ({ scorer })) });
          return [{ ...scoreCase(video, item.model, scores), generation: target,
            ratings: scores.map(({ scorer }, i) => ({ name: scorer, target: [...target, 'ratings', i] })) }];
        });
        if (!cases.length) return { round: id, status: 'skipped', generationCalls: 0, skipped, ...await report(row) };
        const snapshot = await archivedConfig(join(directory, 'round.json'), row);
        await execute(join(directory, 'retry-' + batch.id + '.json'), batch, cases, snapshot);
        row.retries.push(batch);
        return { round: id, ...batch, generationCalls: batch.generations.filter(item => item.generationStarted).length,
          skipped, ...await report(row) };
      }
      batch.ratings = [];
      const cases = selected.flatMap(({ videoId, model, original, repair }) => {
        const generation = repair?.generation ?? original;
        const { video, scores } = materials.get(videoId);
        const matches = scores.filter(match => values.scorer === undefined || values.scorer === match.scorer);
        if (!hasOutput(generation) || !matches.length) return [];
        return [{ ...scoreCase(video, model, matches), output: generation.output, replay: true,
          ratings: matches.map(({ scorer }) => {
            const target = ['ratings', batch.ratings.length];
            batch.ratings.push({ videoId, ...(models || repair ? { model } : {}), scorer, sourceRetryId: repair?.batchId });
            return { name: scorer, target };
          }) }];
      });
      if (!cases.length) throw Error('没有匹配且已有输出的评分组合');
      await execute(join(directory, 'rescore-' + batch.id + '.json'), batch, cases);
      row.rescores.push(batch);
      return { round: id, ...batch, ...await report(row) };
    });
  }
  if (command === 'compare' && args.length === 2) {
    const [before, after] = await Promise.all(args.map(async id => withTraces(await readRound(id))));
    const comparisons = before.materials.map(material => {
      const next = after.materials.find(item => item.video.id === material.video.id);
      const videoId = material.video.id;
      if (!models) return { videoId, scores: compareScores(material, next) };
      return { videoId, generations: material.generations.map(generation => ({
        model: generation.model, scores: compareScores(generation, next?.generations.find(item => item.model === generation.model)),
      })) };
    });
    const promptComparisons = (before.promptRatings ?? []).map(rating => {
      const next = after.promptRatings?.find(item => item.scorer === rating.scorer);
      return { scorer: rating.scorer, kind: rating.kind,
        delta: typeof rating.score === 'number' && typeof next?.score === 'number' ? next.score - rating.score : null };
    });
    return { ...(models ? { generators: config.generators, threshold: config.threshold } : {}), before, after, comparisons,
      promptComparisons };
  }
  if (command === 'summary' && !args.length) {
    const promptGroups = new Map();
    const excludedRounds = [];
    const rows = [];
    for (const id of await roundIds()) {
      const row = await readRound(id, true);
      if (row) rows.push(row);
      else excludedRounds.push(id);
    }
    let retryGenerationCalls = 0;
    for (const row of rows.sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
      const group = promptGroups.get(row.prompt) ?? {
        prompt: row.prompt, baseline: row.prompt === config.baseline, generations: [], rescores: [],
      };
      promptGroups.set(row.prompt, group);
      const { materials, retries, completion, verification } = await withTraces(row);
      retryGenerationCalls += completion.retryGenerationCalls;
      group.generations.push({ roundId: row.id, createdAt: row.createdAt, notes: row.notes, status: row.status,
        promptRatings: row.promptRatings ?? [], materials, retries, completion, verification, ...evaluationFields(row) });
      group.rescores.push(...row.rescores.map(batch => ({ roundId: row.id, ...batch })));
    }
    return { version: config.version, ...(models ? { generators: config.generators } : {}),
      ...(config.promptScorers ? { promptScorers: config.promptScorers } : {}),
      threshold: config.threshold, excludedRounds, roundCount: rows.length, retryGenerationCalls,
      promptGroups: [...promptGroups.values()] };
  }
  throw Error('inspect | summary | run [--prompt file] | verify ID | recover ID [BATCH_ID] | retry ID [--model ID] [--material ID]'
    + ' | rescore ID [--model ID] [--material ID] [--scorer NAME] | compare ID ID');
}
