import type { PlanLineage } from '../analysis-plans.js';
import type { DatabaseSync } from 'node:sqlite';
import { LIBRARY_SHELF, TESTBENCH_MATERIALS } from '../contracts.js';
import type { ModelOption, EvidenceMaterial, TestbenchConfig, TestbenchDefinition, TestbenchDependency, TestbenchMaterialPage, TestbenchMaterialSummary, TestbenchMaterialType,
  TestbenchInput, TestbenchPrompts, TestbenchRunIO, TestbenchVideo } from '../contracts.js';
import type { TestbenchFlow } from './testbench-flows.js';
import { hasFrameEvidence, matchingRecording, withholdUnsupportedQuotes } from './testbench-recognition.js';
import { eventTextForRead } from './testbench-events.js';
import { InputError, parseRecord, record } from './process.js';

type SummaryRow = Omit<TestbenchMaterialSummary, 'video' | 'model' | 'legacy'> & { video: string; model: string; legacy: number };
type Material = TestbenchMaterialSummary & { text: string; purpose: string };
export type MaterialSources = Record<string, Pick<Material, 'id' | 'version' | 'text'>>;
type Binding = Pick<TestbenchInput, 'key' | 'purpose' | 'type'> & { materialId: string };

const columns = `m.id, m.type, m.version, m.prompts IS NULL AND rev.item_id IS NULL AS legacy, rev.parent_id AS parentId, d.shelf_id AS shelfId,
  d.created_at AS createdAt, d.effective_thinking_level AS effectiveThinkingLevel, i.video,
  COALESCE(i.model, json_extract(r.config, '$.model')) AS model, i.run_id AS runId, r.test_id AS testId`;
const tables = `FROM testbench_materials m JOIN testbench_descriptions d ON d.id = m.id
  JOIN testbench_run_items i ON i.id = d.id JOIN testbench_runs r ON r.id = i.run_id
  LEFT JOIN testbench_gameplay_revisions rev ON rev.item_id = i.id`;

function requireCurrentResearch(material: EvidenceMaterial) {
  if (material.type !== 'behavior' && material.type !== 'feedback') return;
  if (material.schemaVersion !== 2 || material.evidenceScope !== 'sampledFrames'
    || material.modelAssessment !== 'unverified' || typeof material.sourceSha256 !== 'string') {
    throw new InputError('此版研究记录缺少录像摘要或未分离模型描述与证据。请重新生成后再选用。');
  }
}

function summary(row: SummaryRow): TestbenchMaterialSummary {
  const { parentId, ...rest } = row;
  return { ...rest, ...(parentId ? { parentId } : {}), legacy: Boolean(row.legacy), video: JSON.parse(row.video), model: JSON.parse(row.model) };
}

export function inputShelves(flow: TestbenchDefinition, input: Record<string, unknown> | undefined, exists: (id: string) => boolean) {
  const supplied = input?.inputShelves;
  const shelves = supplied === undefined ? {} : record(supplied);
  if (!shelves || Object.keys(shelves).some(key => !flow.inputs.some(port => port.key === key))) {
    throw new InputError('输入货架与测试项不匹配。');
  }
  const inputShelf = input?.inputShelf ?? shelves.video;
  if (typeof inputShelf !== 'string' || !exists(inputShelf) || (shelves.video !== undefined && shelves.video !== inputShelf)) {
    throw new InputError('请选择输入货架。');
  }
  const bindings: Record<string, string> = {};
  for (const port of flow.inputs) {
    if (port.type === 'video') continue;
    const shelf = shelves[port.key];
    if (shelf === undefined && !port.required) continue;
    if (typeof shelf !== 'string' || shelf === LIBRARY_SHELF || !exists(shelf)) {
      throw new InputError(`请为「${port.purpose}」选择有效的物料货架。`);
    }
    bindings[port.key] = shelf;
  }
  return { inputShelf, ...(supplied !== undefined ? { inputShelves: bindings } : {}) };
}

export class TestbenchMaterials {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS testbench_materials (
        id TEXT PRIMARY KEY REFERENCES testbench_descriptions(id), type TEXT NOT NULL, video_id TEXT NOT NULL,
        series TEXT NOT NULL, version INTEGER NOT NULL, prompts TEXT, UNIQUE(series, version)
      );
      CREATE INDEX IF NOT EXISTS testbench_materials_video ON testbench_materials(video_id, type);
      CREATE TABLE IF NOT EXISTS testbench_gameplay_revisions (
        request_id TEXT PRIMARY KEY, digest TEXT NOT NULL, images TEXT NOT NULL,
        item_id TEXT UNIQUE NOT NULL REFERENCES testbench_materials(id),
        parent_id TEXT UNIQUE NOT NULL REFERENCES testbench_materials(id)
      );
      CREATE TABLE IF NOT EXISTS testbench_gameplay_cases (
        id TEXT PRIMARY KEY, digest TEXT NOT NULL, scorer TEXT NOT NULL, source_sha256 TEXT,
        item_id TEXT NOT NULL REFERENCES testbench_materials(id), rule_id TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS testbench_cases_item ON testbench_gameplay_cases(item_id);
      CREATE TABLE IF NOT EXISTS testbench_material_recordings (
        material_id TEXT PRIMARY KEY REFERENCES testbench_materials(id) ON DELETE CASCADE, sha256 TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS testbench_run_io (
        run_id TEXT PRIMARY KEY REFERENCES testbench_runs(id), inputs TEXT NOT NULL, output_type TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS testbench_material_inputs (
        item_id TEXT NOT NULL REFERENCES testbench_run_items(id), input_key TEXT NOT NULL, purpose TEXT NOT NULL,
        material_id TEXT NOT NULL REFERENCES testbench_materials(id), PRIMARY KEY(item_id, input_key)
      );
    `);
    if (!db.prepare("SELECT 1 FROM pragma_table_info('testbench_gameplay_cases') WHERE name = 'source_sha256'").get()) {
      db.exec('ALTER TABLE testbench_gameplay_cases ADD COLUMN source_sha256 TEXT');
    }
    const old = db.prepare(`SELECT d.id, d.shelf_id AS shelf, json_extract(i.video, '$.id') AS videoId,
      r.test_id AS testId, COALESCE(i.model, json_extract(r.config, '$.model')) AS model
      FROM testbench_descriptions d JOIN testbench_run_items i ON i.id = d.id JOIN testbench_runs r ON r.id = i.run_id
      WHERE NOT EXISTS (SELECT 1 FROM testbench_materials m WHERE m.id = d.id)
      ORDER BY d.created_at, d.rowid`).all() as { id: string; shelf: string; videoId: string; testId: string; model: string }[];
    const types = Object.keys(TESTBENCH_MATERIALS) as TestbenchMaterialType[];
    for (const row of old) {
      const type = types.find(key => TESTBENCH_MATERIALS[key].test === row.testId) ?? 'unknown';
      this.publish(row.id, row.shelf, row.videoId, row.testId, type, JSON.parse(row.model), null);
    }
  }

  publish(id: string, shelf: string, videoId: string, testId: string, type: TestbenchMaterialSummary['type'],
    model: ModelOption, prompts: TestbenchPrompts | null, sourceSha256?: string) {
    const series = JSON.stringify([shelf, videoId, testId, type, model.modelId, model.thinkingLevel]);
    this.db.prepare(`INSERT INTO testbench_materials (id, type, video_id, series, version, prompts)
      SELECT ?, ?, ?, ?, COALESCE(max(version), 0) + 1, ? FROM testbench_materials WHERE series = ?`)
      .run(id, type, videoId, series, prompts ? JSON.stringify(prompts) : null, series);
    if (sourceSha256) this.db.prepare('INSERT INTO testbench_material_recordings VALUES (?, ?)').run(id, sourceSha256);
  }

  list(shelf: string, page: number, videoId: string | null, type: string | null, snapshot?: number): TestbenchMaterialPage {
    const latest = this.db.prepare('SELECT COALESCE(max(rowid), 0) AS id FROM testbench_descriptions').get()!.id as number;
    const boundary = Math.min(snapshot ?? latest, latest);
    const rows = this.db.prepare(`SELECT ${columns} ${tables} WHERE d.shelf_id = ? AND d.rowid <= ?
      AND (? IS NULL OR m.video_id = ?) AND (? IS NULL OR m.type = ?)
      ORDER BY d.created_at DESC, d.rowid DESC LIMIT 26 OFFSET ?`)
      .all(shelf, boundary, videoId, videoId, type, type, (page - 1) * 25) as unknown as SummaryRow[];
    return { items: rows.slice(0, 25).map(summary), hasNext: rows.length > 25, snapshot: boundary };
  }

  videos(shelf: string): TestbenchVideo[] {
    const rows = this.db.prepare(`SELECT i.video, max(d.created_at) AS recent ${tables}
      WHERE d.shelf_id = ? GROUP BY m.video_id ORDER BY recent DESC`).all(shelf);
    return rows.map(row => JSON.parse(row.video as string));
  }

  find(id: string) {
    const row = this.db.prepare(`SELECT ${columns} ${tables} WHERE m.id = ? AND i.status = 'complete'`).get(id);
    if (row) return summary(row as unknown as SummaryRow);
  }

  lineage(ids: string[]): PlanLineage[] {
    if (!ids.length) return [];
    const rows = this.db.prepare(`WITH RECURSIVE links(id) AS (
        SELECT value FROM json_each(?)
        UNION
        SELECT b.material_id FROM links l JOIN testbench_material_inputs b ON b.item_id = l.id
      )
      SELECT ${columns}, COALESCE(rec.sha256, json_extract(i.video, '$.sourceSha256'),
          CASE WHEN evidence.item_id IS NOT NULL AND json_valid(d.text) THEN json_extract(d.text, '$.sourceSha256') END) AS sha256,
        pr.id AS planRun, v.plan_id AS planId, v.name AS planName, v.version AS planVersion,
        (SELECT json_group_object(input_key, material_id) FROM testbench_material_inputs WHERE item_id = m.id) AS inputs
      ${tables} JOIN links l ON m.id = l.id
      LEFT JOIN testbench_material_recordings rec ON rec.material_id = m.id
      LEFT JOIN testbench_recognitions evidence ON evidence.item_id = m.id
      LEFT JOIN analysis_plan_items pi ON pi.run_id = r.id
      LEFT JOIN analysis_plan_runs pr ON pr.id = pi.plan_run_id
      LEFT JOIN analysis_plan_versions v ON v.plan_id = pr.plan_id AND v.version = pr.version
      ORDER BY m.rowid`).all(JSON.stringify(ids)) as unknown as (SummaryRow & {
        sha256: string | null; inputs: string; planRun: string | null; planId: string; planName: string; planVersion: number;
      })[];
    return rows.map(({ sha256, inputs, planRun, planId, planName, planVersion, ...row }) => ({
      material: summary(row), inputs: row.legacy ? null : JSON.parse(inputs),
      ...(sha256 ? { sourceSha256: sha256 } : {}),
      ...(planRun ? { plan: { planId, name: planName, version: planVersion, runId: planRun } } : {}),
    }));
  }

  newer(id: string) {
    const row = this.db.prepare(`SELECT ${columns} ${tables} JOIN testbench_materials source
      ON source.series = m.series AND source.version < m.version WHERE source.id = ? ORDER BY m.version DESC LIMIT 1`).get(id);
    if (row) return summary(row as unknown as SummaryRow);
  }

  history(id: string) {
    const rows = this.db.prepare(`SELECT ${columns} ${tables}
      WHERE m.series = (SELECT series FROM testbench_materials WHERE id = ?) ORDER BY m.version DESC`)
      .all(id) as unknown as SummaryRow[];
    return rows.map(summary);
  }

  resolve(flow: TestbenchFlow, config: TestbenchConfig, videos: TestbenchVideo[], value: unknown) {
    const choices = value === undefined ? {} : record(value);
    const ids = new Set(videos.map(video => video.id));
    if (!choices || Object.keys(choices).some(id => !ids.has(id))) throw new InputError('物料与所选录像不匹配。');
    const ports = flow.inputs.filter(port => port.type !== 'video');
    const fields = flow.validateMaterials ? 'm.id, m.version, d.text' : '1';
    const lookup = this.db.prepare(`SELECT ${fields} ${tables} WHERE m.id = ? AND m.video_id = ? AND m.type = ?
      AND d.shelf_id = ? AND i.status = 'complete'`);
    return videos.map(video => {
      const selected = choices[video.id] === undefined ? {} : record(choices[video.id]);
      if (!selected || Object.keys(selected).some(key => !ports.some(port => port.key === key))) {
        throw new InputError('物料用途与测试项不匹配。');
      }
      const bindings: Binding[] = [];
      const sources: MaterialSources = {};
      for (const { key, purpose, type, required } of ports) {
        const materialId = selected[key];
        if (materialId === undefined && !required) continue;
        const shelf = config.inputShelves?.[key];
        const source = shelf && typeof materialId === 'string' && lookup.get(materialId, video.id, type, shelf);
        if (!source) {
          throw new InputError(`请为「${video.alias || video.fileName}」选择对应录像、类型和货架的「${purpose}」版本。`);
        }
        if (flow.validateMaterials) sources[key] = source as MaterialSources[string];
        bindings.push({ key, purpose, type, materialId });
      }
      flow.validateMaterials?.(video, sources);
      return { video, bindings };
    });
  }

  pin(runId: string, flow: TestbenchDefinition, config: TestbenchConfig, items: { id: string; bindings: Binding[] }[]) {
    const inputs = flow.inputs.map(port => ({
      ...port, shelfId: port.type === 'video' ? config.inputShelf : config.inputShelves?.[port.key],
    }));
    this.db.prepare('INSERT INTO testbench_run_io (run_id, inputs, output_type) VALUES (?, ?, ?)')
      .run(runId, JSON.stringify(inputs), flow.outputType);
    const insert = this.db.prepare('INSERT INTO testbench_material_inputs (item_id, input_key, purpose, material_id) VALUES (?, ?, ?, ?)');
    for (const item of items) {
      for (const binding of item.bindings) insert.run(item.id, binding.key, binding.purpose, binding.materialId);
    }
  }

  snapshot(runId: string): TestbenchRunIO | null {
    const row = this.db.prepare('SELECT inputs, output_type AS outputType FROM testbench_run_io WHERE run_id = ?').get(runId) as
      { inputs: string; outputType: TestbenchRunIO['outputType'] } | undefined;
    return row ? { inputs: JSON.parse(row.inputs), outputType: row.outputType } : null;
  }

  dependencies(runId: string, itemId?: string) {
    const rows = this.db.prepare(`SELECT b.item_id AS itemId, b.input_key AS key, b.purpose, ${columns} ${tables}
      JOIN testbench_material_inputs b ON b.material_id = m.id JOIN testbench_run_items target ON target.id = b.item_id
      WHERE target.run_id = ? AND (? IS NULL OR target.id = ?) ORDER BY b.rowid`)
      .all(runId, itemId ?? null, itemId ?? null) as unknown as (SummaryRow & Pick<Binding, 'key' | 'purpose'> & { itemId: string })[];
    const byItem = new Map<string, TestbenchDependency[]>();
    for (const { itemId, key, purpose, ...row } of rows) {
      const dependencies = byItem.get(itemId) ?? [];
      dependencies.push({ key, purpose, material: summary(row) });
      byItem.set(itemId, dependencies);
    }
    return byItem;
  }

  async verifyRecording(path: string, videoId: string, materialId: string, signal: AbortSignal) {
    const row = this.db.prepare(`SELECT d.text, c.hashes, m.type FROM testbench_materials m
      JOIN testbench_descriptions d ON m.id = d.id LEFT JOIN testbench_recognitions c ON m.id = c.item_id
      LEFT JOIN testbench_gameplay_revisions rev ON m.id = rev.item_id
      WHERE m.id = ? AND m.video_id = ? AND (c.item_id IS NOT NULL OR (m.type = 'gameplay' AND rev.item_id IS NOT NULL))`)
      .get(materialId, videoId);
    const material: EvidenceMaterial | undefined = row ? JSON.parse(row.text as string) : undefined;
    if (!material || material.type !== row?.type || material.videoId !== videoId
      || ((material.type === 'elements' || material.type === 'interface') && withholdUnsupportedQuotes(material))) {
      throw new InputError('物料缺少可核对的录像或文字依据，请重新生成后再选择。');
    }
    requireCurrentResearch(material);
    if (!await matchingRecording(path, material, parseRecord(row?.hashes) ?? {}, signal)) {
      throw new InputError('所选物料与当前录像的内容不匹配，请选择对应版本或重新生成。');
    }
  }

  async load(runId: string, itemId: string, videoId: string, flow: TestbenchDefinition, path: string, signal: AbortSignal) {
    const materials = this.pinned(runId, itemId, videoId, flow);
    for (const material of Object.values(materials)) {
      if (hasFrameEvidence(material.type)) await this.verifyRecording(path, videoId, material.id, signal);
    }
    return materials;
  }

  pinned(runId: string, itemId: string, videoId: string, flow: TestbenchDefinition) {
    const snapshot = this.snapshot(runId);
    const materials: Record<string, Material> = {};
    const invalid = new InputError('无法按原运行的输入和版本执行，请新建运行。');
    if (snapshot && snapshot.outputType !== flow.outputType) throw invalid;
    const rows = this.db.prepare(`SELECT b.input_key AS key, b.purpose, d.text, ${columns} ${tables}
      JOIN testbench_material_inputs b ON b.material_id = m.id WHERE b.item_id = ?`)
      .all(itemId) as unknown as (SummaryRow & { key: string; text: string; purpose: string })[];
    for (const { key, text, purpose, ...row } of rows) {
      const material = summary(row);
      const port = snapshot?.inputs.find(input => input.key === key);
      if (material.video.id !== videoId || material.shelfId !== port?.shelfId || material.type !== port.type
        || !flow.inputs.some(input => input.key === key && input.type === material.type)) throw invalid;
      materials[key] = { ...material, text: material.type === 'events' ? eventTextForRead(text) : text, purpose };
    }
    const inputs = [...(snapshot?.inputs ?? []), ...flow.inputs];
    if (inputs.some(port => port.type !== 'video' && port.required && !materials[port.key])) throw invalid;
    return materials;
  }
}
