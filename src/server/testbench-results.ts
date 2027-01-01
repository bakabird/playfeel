import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { GAMEPLAY_TEST, TESTBENCH_PATH } from '../contracts.js';
import type { EventMaterial, EvidenceMaterial, GameplayMaterial, GameplayReview, ModelOption, TestbenchConfig,
  TestbenchDescription, TestbenchDescriptionSummary, TestbenchPromptScore, TestbenchPromptScoreResult, TestbenchPromptScoreSummary,
  TestbenchRun, TestbenchRunSummary, TestbenchScore, TestbenchScoreResult, TestbenchScoreSummary } from '../contracts.js';
import { recordingDigest } from './archive.js';
import type { VideoLibrary } from './library.js';
import { nativeOmpSessionFile } from './omp-export.js';
import { InputError, parseRecord, record } from './process.js';
import { itemModel, transaction, videoRow } from './testbench-database.js';
import { eventTextForRead } from './testbench-events.js';
import { testbenchFlows } from './testbench-flows.js';
import { gameplayCatalog, gameplaySource, reviseGameplay } from './testbench-gameplay.js';
import type { TestbenchMaterials } from './testbench-materials.js';
import { evidenceImage, hasFrameEvidence, matchingRecording, withholdUnsupportedQuotes } from './testbench-recognition.js';
import { readScorers } from './testbench-scoring.js';
import type { TestbenchWorkspaces } from './testbench-workspace.js';

const runColumns = 'max(rev.parent_id) AS parentId, r.id, r.test_id AS testId, r.output_shelf AS outputShelf, r.created_at AS createdAt,'
  + " count(DISTINCT json_extract(i.video, '$.id')) AS videoCount, COALESCE(json_array_length(r.config, '$.models'), 1) AS modelCount,"
  + " count(i.id) AS total, sum(i.status IN ('waiting', 'running') OR EXISTS ("
  + " SELECT 1 FROM testbench_scores s WHERE s.item_id = i.id AND s.status IN ('waiting', 'running')))"
  + " + (SELECT count(*) FROM testbench_prompt_scores p WHERE p.run_id = r.id AND p.status IN ('waiting', 'running')) AS pending,"
  + " sum(i.status = 'complete') AS complete, sum(i.status = 'failed') AS failed";
const runTables = 'FROM testbench_runs r JOIN testbench_run_items i ON i.run_id = r.id'
  + ' LEFT JOIN testbench_gameplay_revisions rev ON rev.item_id = i.id';
type ScoreRow = Omit<TestbenchScore, 'result' | 'sessionExportUrl'> & { itemId: string; nativeFile: string | null; payload?: string };
type PromptScoreRow = Omit<TestbenchPromptScore, 'result' | 'sessionExportUrl'> & { nativeFile: string | null; payload?: string };
export type DescriptionRow = Omit<TestbenchDescriptionSummary, 'video' | 'model' | 'legacy'> & {
  text: string; legacy: number; prompts: string | null;
  video: string; model: string; config: string; nativeFile: string | null; sessionId: string; testId: string;
};

export class TestbenchResults {
  constructor(private readonly db: DatabaseSync, private readonly library: VideoLibrary, private readonly sessions: string,
    private readonly materials: TestbenchMaterials, private readonly workspaces: TestbenchWorkspaces) {}

  runs(): TestbenchRunSummary[] {
    return this.db.prepare(`SELECT ${runColumns} ${runTables} WHERE NOT EXISTS (SELECT 1 FROM analysis_plan_items p WHERE p.run_id = r.id) GROUP BY r.id
      ORDER BY r.created_at DESC, r.rowid DESC LIMIT 20`).all() as unknown as TestbenchRunSummary[];
  }

  async run(id: string): Promise<TestbenchRun | undefined> {
    const row = this.db.prepare(`SELECT ${runColumns}, r.config ${runTables} WHERE r.id = ? GROUP BY r.id`).get(id) as
      (TestbenchRunSummary & { config: string }) | undefined;
    if (!row) return;
    const io = this.materials.snapshot(id);
    const dependencies = this.materials.dependencies(id);
    const workspaces = this.workspaces.history(id);
    const items = this.db.prepare(`SELECT id, video, model, status, error, native_file AS nativeFile,
      EXISTS (SELECT 1 FROM testbench_materials m WHERE m.id = testbench_run_items.id AND m.prompts IS NOT NULL) AS published
      FROM testbench_run_items WHERE run_id = ? ORDER BY rowid`)
      .all(id) as unknown as (Omit<TestbenchRun['items'][number], 'video' | 'model' | 'dependencies' | 'workspaces'> & { published: number; video: string; model: string | null; nativeFile: string | null })[];
    const retries = this.db.prepare(`SELECT a.id, a.item_id AS itemId, a.native_file AS nativeFile
      FROM testbench_run_retries a JOIN testbench_run_items i ON i.id = a.item_id
      WHERE i.run_id = ? AND a.native_file IS NOT NULL ORDER BY a.rowid DESC`)
      .all(id) as { id: string; itemId: string; nativeFile: string }[];
    const sessions = Map.groupBy(retries, retry => retry.itemId);
    const config = JSON.parse(row.config) as TestbenchConfig;
    const [promptScores, scores] = await Promise.all([this.promptScores(id, false), this.scores(id)]);
    return { ...row, config, io, promptScores,
      items: await Promise.all(items.map(async ({ nativeFile, model, published, ...item }) => {
        const attempts = [...(sessions.get(item.id) ?? []), { id: item.id, nativeFile }];
        const urls = await Promise.all(attempts.map(attempt => this.exportUrl(id, attempt.id, attempt.nativeFile)));
        const [sessionExportUrl, ...previousSessionExportUrls] = urls.filter(url => url !== undefined);
        return { ...item, video: videoRow(item.video), model: model ? JSON.parse(model) : config.model, sessionExportUrl,
          dependencies: io || published ? dependencies.get(item.id) ?? [] : null,
          workspaces: workspaces.get(item.id) ?? [],
          ...(previousSessionExportUrls.length ? { previousSessionExportUrls } : {}), scores: scores.get(item.id) ?? [] };
      })) };
  }

  private async promptScores(runId: string, detail: true): Promise<TestbenchPromptScore[]>;
  private async promptScores(runId: string, detail: false): Promise<TestbenchPromptScoreSummary[]>;
  private async promptScores(runId: string, detail: boolean): Promise<TestbenchPromptScoreSummary[]> {
    const rows = this.db.prepare(`SELECT id, kind, name, model_id AS modelId, status, score, error, native_file AS nativeFile
      ${detail ? ', result AS payload' : ''} FROM testbench_prompt_scores WHERE run_id = ? ORDER BY rowid`)
      .all(runId) as unknown as PromptScoreRow[];
    return Promise.all(rows.map(async ({ payload, nativeFile, modelId, ...row }) => ({
      ...row, score: row.score ?? undefined, error: row.error ?? undefined,
      sessionExportUrl: await this.exportUrl(runId, row.id, nativeFile),
      ...(detail ? { modelId: modelId ?? undefined,
        result: payload ? JSON.parse(payload) as TestbenchPromptScoreResult : undefined } : {}),
    })));
  }

  private async scores(runId: string, itemId: string): Promise<TestbenchScore[]>;
  private async scores(runId: string): Promise<Map<string, TestbenchScoreSummary[]>>;
  private async scores(runId: string, itemId?: string): Promise<TestbenchScoreSummary[] | Map<string, TestbenchScoreSummary[]>> {
    const detail = itemId !== undefined;
    const rows = this.db.prepare(`SELECT s.item_id AS itemId, s.id, s.name, s.model_id AS modelId, s.status, s.score, s.error, s.native_file AS nativeFile,
      b.id AS batchId, b.created_at AS batchCreatedAt
      ${detail ? ", s.result AS payload, json_extract(s.snapshot, '$.source') AS source, json_extract(s.snapshot, '$.caseId') AS caseId" : ''}
      FROM testbench_scores s LEFT JOIN testbench_rescore_batches b ON s.batch_id = b.id
      WHERE s.item_id ${detail ? '= ?' : 'IN (SELECT id FROM testbench_run_items WHERE run_id = ?)'} ORDER BY s.item_id, s.rowid`)
      .all(itemId ?? runId) as unknown as ScoreRow[];
    const scores = await Promise.all(rows.map(async ({ itemId, payload, nativeFile, modelId, source, caseId, ...row }) => ({
      ...row, score: row.score ?? undefined, error: row.error ?? undefined,
      batchId: row.batchId ?? undefined, batchCreatedAt: row.batchCreatedAt ?? undefined,
      sessionExportUrl: await this.exportUrl(runId, row.id, nativeFile),
      ...(detail ? { modelId, source: source ?? undefined, ...(caseId ? { caseId } : {}),
        result: payload ? JSON.parse(payload) as TestbenchScoreResult : undefined } : {}),
    })));
    return detail ? scores : Map.groupBy(scores, (_, index) => rows[index].itemId);
  }

  async sessionFile(runId: string, sessionId: string) {
    const item = this.db.prepare(`
      SELECT native_file FROM testbench_run_items WHERE run_id = ? AND id = ?
      UNION ALL
      SELECT a.native_file FROM testbench_run_retries a JOIN testbench_run_items i ON i.id = a.item_id
      WHERE i.run_id = ? AND a.id = ?
      UNION ALL
      SELECT s.native_file FROM testbench_scores s JOIN testbench_run_items i ON i.id = s.item_id
      WHERE i.run_id = ? AND s.id = ?
      UNION ALL
      SELECT native_file FROM testbench_prompt_scores WHERE run_id = ? AND id = ?
    `).get(runId, sessionId, runId, sessionId, runId, sessionId, runId, sessionId);
    if (typeof item?.native_file === 'string') return nativeOmpSessionFile(join(this.sessions, sessionId), item.native_file);
  }

  private async exportUrl(runId: string, itemId: string, fileName: string | null) {
    if (fileName && await nativeOmpSessionFile(join(this.sessions, itemId), fileName)) {
      return TESTBENCH_PATH + '/runs/' + runId + '/sessions/' + itemId + '/export';
    }
  }

  descriptionRow(id: string) {
    const row = this.db.prepare(`SELECT d.id, i.video, i.run_id AS runId, d.created_at AS createdAt, r.test_id AS testId,
      d.shelf_id AS shelfId, m.type, m.version, m.prompts, m.prompts IS NULL AND rev.item_id IS NULL AS legacy, rev.parent_id AS parentId,
      d.text, d.effective_thinking_level AS effectiveThinkingLevel, r.config, ${itemModel},
      COALESCE(a.id, i.id) AS sessionId, CASE WHEN a.id IS NULL THEN i.native_file ELSE a.native_file END AS nativeFile
      FROM testbench_descriptions d JOIN testbench_materials m ON m.id = d.id JOIN testbench_run_items i ON i.id = d.id
      JOIN testbench_runs r ON r.id = i.run_id LEFT JOIN testbench_gameplay_revisions rev ON rev.item_id = i.id
      LEFT JOIN testbench_run_retries a ON a.id = (
        SELECT id FROM testbench_run_retries WHERE item_id = i.id ORDER BY rowid DESC LIMIT 1
      ) WHERE d.id = ?`).get(id) as
      DescriptionRow | undefined;
    if (row?.type === 'events') row.text = eventTextForRead(row.text);
    return row;
  }

  async image(id: string, videoId: string, frame: number): Promise<Buffer | undefined> {
    if (!Number.isSafeInteger(frame) || frame < 0) return;
    const revision = this.db.prepare(`SELECT json_extract(rev.images, ?) AS source FROM testbench_gameplay_revisions rev
      JOIN testbench_materials m ON m.id = rev.item_id JOIN testbench_run_items i ON i.id = m.id
      WHERE m.id = ? AND m.video_id = ? AND i.status = 'complete' AND json_extract(i.video, '$.id') = m.video_id`)
      .get('$."' + frame + '"', id, videoId);
    if (revision && typeof revision.source !== 'string') return;
    const row = this.db.prepare(`SELECT c.session_id AS sessionId, json_extract(c.hashes, ?) AS hash
      FROM testbench_recognitions c JOIN testbench_materials m ON m.id = c.item_id
      JOIN testbench_run_items i ON i.id = c.item_id WHERE c.item_id = ? AND m.video_id = ?
      AND i.status = 'complete' AND json_extract(i.video, '$.id') = m.video_id`).get('$."' + frame + '"', revision?.source ?? id, videoId);
    if (typeof row?.hash === 'string') return evidenceImage(join(this.sessions, row.sessionId as string), frame, row.hash);
  }

  async description(id: string): Promise<TestbenchDescription | undefined> {
    const row = this.descriptionRow(id);
    if (!row) return;
    const { nativeFile, sessionId, testId, prompts, parentId, legacy, ...detail } = row;
    const video = videoRow(detail.video);
    const model = JSON.parse(detail.model) as ModelOption;
    const { models: _runModels, ...config } = JSON.parse(detail.config) as TestbenchConfig;
    const segments = detail.type === 'segments' ? parseRecord(detail.text)?.segments : undefined;
    const framed = hasFrameEvidence(detail.type);
    const original = framed ? this.db.prepare('SELECT reply, hashes FROM testbench_recognitions WHERE item_id = ?').get(id) : undefined;
    const recognition: EvidenceMaterial | undefined = original || (parentId && detail.type === 'gameplay') ? JSON.parse(detail.text) : undefined;
    const dependencies = legacy ? null : this.materials.dependencies(detail.runId, id).get(id) ?? [];
    const research = recognition?.type === 'behavior' || recognition?.type === 'feedback' ? recognition : undefined;
    const pin = research?.sources.events;
    const source = pin && dependencies?.find(item => item.key === 'events' && item.material.type === 'events'
      && item.material.id === pin.materialId && item.material.version === pin.version)?.material;
    const upstream = source && parseRecord(this.descriptionRow(source.id)?.text) as EventMaterial | undefined;
    const eventDescriptions = source && upstream?.type === 'events' && upstream.videoId === video.id
      && upstream.sourceSha256 === research?.sourceSha256 && Array.isArray(upstream.entries)
      ? { materialId: source.id, version: source.version,
        entries: upstream.entries.map(({ id, observations }) => ({ id, observations })) } : undefined;
    const available = Boolean(await this.library.available(video.id));
    const bound = framed || !!video.sourceSha256;
    const playbackSha256 = available && bound ? await this.library.inspectRecording(video.id, async path => {
      if (recognition?.videoId === video.id) return matchingRecording(path, recognition, parseRecord(original?.hashes) ?? {});
      if (!framed && video.sourceSha256 && video.sourceSha256 === await recordingDigest(path)) return video.sourceSha256;
    }).catch(() => undefined) : undefined;
    return { ...detail, testId, ...(Array.isArray(segments) ? { segments } : {}),
      ...(parentId ? { parentId } : {}),
      ...(original ? { rawReply: original.reply as string } : {}),
      ...(bound ? { playbackSha256 } : {}),
      ...(recognition ? (recognition.type === 'gameplay'
        ? { gameplay: recognition, review: this.review(row, recognition) }
        : recognition.type === 'events' ? { events: recognition }
          : recognition.type === 'behavior' || recognition.type === 'feedback' ? { [recognition.type]: recognition, eventDescriptions }
            : { recognition, unsupportedQuotes: withholdUnsupportedQuotes(recognition) }) : {}),
      ...(bound && available && !playbackSha256 ? { sourceMismatch: true } : {}),
      legacy: Boolean(legacy), prompts: prompts ? JSON.parse(prompts) : null,
      dependencies, versions: this.materials.history(id),
      workspaces: this.workspaces.history(detail.runId, id).get(id) ?? [],
      video, videoAvailable: bound ? Boolean(playbackSha256) : available, model, config: { ...config, model },
      sessionExportUrl: await this.exportUrl(detail.runId, sessionId, nativeFile),
      promptScores: await this.promptScores(detail.runId, true),
      scores: await this.scores(detail.runId, id) };
  }

  private gameplay(id: string) {
    const row = this.descriptionRow(id);
    if (row?.type !== 'gameplay' || row.testId !== GAMEPLAY_TEST) throw new InputError('找不到该版玩法说明书。');
    const material = JSON.parse(row.text) as GameplayMaterial;
    return { row, material };
  }

  private catalog(row: DescriptionRow, material: GameplayMaterial) {
    const video = videoRow(row.video);
    const rootId = material.revision?.rootId ?? row.id;
    const root = rootId === row.id ? material : this.gameplay(rootId).material;
    const inputs = this.materials.pinned(row.runId, row.id, video.id, testbenchFlows.get(GAMEPLAY_TEST)!);
    if (material.videoId !== video.id || material.sourceSha256 !== root.sourceSha256) {
      throw new InputError('说明书与原版录像不符。');
    }
    const catalog = gameplayCatalog(video, inputs, { id: rootId, material: root });
    if (JSON.stringify(catalog.sources) !== JSON.stringify(material.sources)) throw new InputError('说明书依赖与固定版本不符。');
    return catalog;
  }

  private successor(id: string) {
    return this.db.prepare('SELECT item_id FROM testbench_gameplay_revisions WHERE parent_id = ?').get(id)?.item_id as string | undefined;
  }

  gameplayCases(material: GameplayMaterial): GameplayReview['cases'] {
    const sourceSha256 = gameplaySource(material);
    if (!sourceSha256) return [];
    const rows = this.db.prepare(`SELECT c.id, c.item_id AS materialId, c.rule_id AS ruleId, c.scorer
      FROM testbench_gameplay_cases c JOIN testbench_materials m ON c.item_id = m.id
      JOIN testbench_descriptions d ON m.id = d.id
      WHERE m.type = 'gameplay' AND m.video_id = ? AND c.source_sha256 = ?
        AND json_extract(d.text, '$.sourceSha256') = c.source_sha256 ORDER BY c.rowid DESC`)
      .all(material.videoId, sourceSha256) as { id: string; materialId: string; ruleId: string; scorer: string }[];
    return rows.map(item => ({ ...item, sourceSha256, scorer: JSON.parse(item.scorer) }));
  }

  private review(row: DescriptionRow, material: GameplayMaterial): GameplayReview {
    const revision = material.revision;
    const previous = revision && this.gameplay(revision.parentId).material.entries.find(item => item.id === revision.ruleId);
    return { previous, successorId: this.successor(row.id), cases: this.gameplayCases(material),
      frames: [...this.catalog(row, material).frames.values()].sort((a, b) => a.timeUs - b.timeUs) };
  }

  async revise(id: string, requestId: string, value: unknown) {
    const { row, material } = this.gameplay(id);
    const digest = createHash('sha256').update(JSON.stringify([id, value])).digest('hex');
    const existing = () => {
      const saved = this.db.prepare('SELECT item_id, digest FROM testbench_gameplay_revisions WHERE request_id = ?').get(requestId);
      if (saved && saved.digest !== digest) throw new InputError('修订请求编号已使用。');
      if (saved) return { id: saved.item_id as string };
      if (this.successor(id)) throw new InputError('此版本已有人工修订，请打开修订版后继续修改。');
    };
    const prior = existing();
    if (prior) return prior;
    const catalog = this.catalog(row, material);
    const next = reviseGameplay(id, material, catalog, value);
    const revision = next.revision!;
    const images: Record<number, string> = {};
    for (const rule of next.entries) {
      for (const { frame } of rule.observations) {
        if (images[frame]) continue;
        const source = catalog.frames.get(frame)!.imageId;
        images[frame] = source;
        if (!await this.image(source, material.videoId, frame)) {
          throw new InputError('无法复核所选归档截图。');
        }
      }
    }
    return transaction(this.db, () => {
      const saved = existing();
      if (saved) return saved;
      const itemId = randomUUID();
      const runId = randomUUID();
      const { models, ...config } = JSON.parse(row.config) as TestbenchConfig;
      const model = JSON.parse(row.model) as ModelOption;
      this.db.prepare('INSERT INTO testbench_runs VALUES (?, ?, ?, ?, ?)')
        .run(runId, GAMEPLAY_TEST, row.shelfId, JSON.stringify({ ...config, model }), revision.createdAt);
      this.db.prepare("INSERT INTO testbench_run_items (id, run_id, video, model, status) VALUES (?, ?, ?, ?, 'complete')")
        .run(itemId, runId, row.video, row.model);
      this.db.prepare('INSERT INTO testbench_run_io SELECT ?, inputs, output_type FROM testbench_run_io WHERE run_id = ?')
        .run(runId, row.runId);
      this.db.prepare(`INSERT INTO testbench_material_inputs SELECT ?, input_key, purpose, material_id
        FROM testbench_material_inputs WHERE item_id = ? ORDER BY rowid`).run(itemId, id);
      this.db.prepare('INSERT INTO testbench_descriptions VALUES (?, ?, ?, ?, NULL)')
        .run(itemId, row.shelfId, revision.createdAt, JSON.stringify(next, null, 2));
      this.materials.publish(itemId, row.shelfId, material.videoId, GAMEPLAY_TEST, 'gameplay', model, null);
      this.db.prepare(`INSERT INTO testbench_gameplay_revisions (request_id, digest, item_id, parent_id, images)
        VALUES (?, ?, ?, ?, ?)`).run(requestId, digest, itemId, id, JSON.stringify(images));
      return { id: itemId };
    });
  }

  addGameplayCase(id: string, caseId: string, value: unknown, resolveModel: (value: unknown) => ModelOption) {
    const { row, material } = this.gameplay(id);
    const digest = createHash('sha256').update(JSON.stringify([id, value])).digest('hex');
    const sourceSha256 = gameplaySource(material);
    if (!sourceSha256 || material.videoId !== videoRow(row.video).id) throw new InputError('无法核验本版录像摘要，请重新生成说明书后再保存复验题。');
    const prior = this.db.prepare('SELECT digest, source_sha256 FROM testbench_gameplay_cases WHERE id = ?').get(caseId);
    if (prior && (prior.digest !== digest || prior.source_sha256 !== sourceSha256)) throw new InputError('复验题编号已使用。');
    if (prior) return { id: caseId };
    const body = record(value);
    const entry = material.entries.find(item => item.id === body?.ruleId);
    if (!body || !entry || Object.keys(body).some(key => !['ruleId', 'name', 'model', 'required', 'optional'].includes(key))
      || !Array.isArray(body.required) || !body.required.length) throw new InputError('请选择规则并填写复验必须项。');
    const video = videoRow(row.video);
    const [scorer] = readScorers([{ name: body.name, enabled: false, model: body.model, questions: [
      { scope: 'resource', objectId: video.id, required: body.required, optional: body.optional },
    ] }], [video], resolveModel);
    if (this.gameplayCases(material).some(item => item.scorer.name === scorer.name)) throw new InputError('这段录像已有同名复验题。');
    this.db.prepare('INSERT INTO testbench_gameplay_cases (id, digest, item_id, rule_id, scorer, source_sha256) VALUES (?, ?, ?, ?, ?, ?)')
      .run(caseId, digest, id, entry.id, JSON.stringify(scorer), sourceSha256);
    return { id: caseId };
  }
}
