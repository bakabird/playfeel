import type { DatabaseSync } from 'node:sqlite';
import { TESTBENCH_MATERIALS } from '../contracts.js';
import type { TestbenchVideo } from '../contracts.js';

export const interrupted = '服务重启前未完成，可重新运行。';
export const itemModel = "COALESCE(i.model, json_extract(r.config, '$.model')) AS model";

const scoresTable = `CREATE TABLE IF NOT EXISTS testbench_scores (
  id TEXT PRIMARY KEY, item_id TEXT NOT NULL REFERENCES testbench_run_items(id),
  batch_id TEXT REFERENCES testbench_rescore_batches(id), snapshot TEXT,
  name TEXT NOT NULL, model_id TEXT NOT NULL, status TEXT NOT NULL, score INTEGER,
  result TEXT, error TEXT, native_file TEXT
)`;
const promptScoresTable = `CREATE TABLE IF NOT EXISTS testbench_prompt_scores (
  id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES testbench_runs(id),
  snapshot TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL, model_id TEXT,
  status TEXT NOT NULL, score INTEGER, result TEXT, error TEXT, native_file TEXT
)`;

export function videoRow(video: string): TestbenchVideo {
  return JSON.parse(video);
}

export function transaction<T>(db: DatabaseSync, write: () => T): T {
  db.exec('BEGIN');
  try {
    const value = write();
    db.exec('COMMIT');
    return value;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function initializeTestbench(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS testbench_shelves (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE);
    CREATE TABLE IF NOT EXISTS testbench_video_refs (
      shelf_id TEXT NOT NULL REFERENCES testbench_shelves(id),
      video_id TEXT NOT NULL REFERENCES library_videos(id) ON DELETE CASCADE,
      PRIMARY KEY (shelf_id, video_id)
    );
    CREATE TABLE IF NOT EXISTS testbench_configs (test_id TEXT PRIMARY KEY, config TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS testbench_runs (
      id TEXT PRIMARY KEY, test_id TEXT NOT NULL, output_shelf TEXT NOT NULL REFERENCES testbench_shelves(id),
      config TEXT NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS testbench_run_items (
      id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES testbench_runs(id), video TEXT NOT NULL,
      status TEXT NOT NULL, error TEXT, native_file TEXT, model TEXT
    );
    CREATE INDEX IF NOT EXISTS testbench_run_items_run ON testbench_run_items(run_id);
    CREATE TABLE IF NOT EXISTS testbench_run_retries (
      id TEXT PRIMARY KEY, item_id TEXT NOT NULL REFERENCES testbench_run_items(id), native_file TEXT
    );
    CREATE INDEX IF NOT EXISTS testbench_run_retries_item ON testbench_run_retries(item_id);
    CREATE TABLE IF NOT EXISTS testbench_descriptions (
      id TEXT PRIMARY KEY REFERENCES testbench_run_items(id), shelf_id TEXT NOT NULL REFERENCES testbench_shelves(id),
      created_at INTEGER NOT NULL, text TEXT NOT NULL, effective_thinking_level TEXT
    );
    CREATE INDEX IF NOT EXISTS testbench_descriptions_shelf ON testbench_descriptions(shelf_id, created_at);
    CREATE TABLE IF NOT EXISTS testbench_recognitions (
      item_id TEXT PRIMARY KEY REFERENCES testbench_descriptions(id),
      session_id TEXT NOT NULL REFERENCES testbench_workspaces(session_id), reply TEXT NOT NULL, hashes TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS testbench_rescore_batches (
      id TEXT PRIMARY KEY, item_id TEXT NOT NULL REFERENCES testbench_descriptions(id),
      created_at INTEGER NOT NULL
    );
    ${scoresTable};
    ${promptScoresTable};
  `);
  if (!db.prepare("SELECT 1 FROM pragma_table_info('testbench_run_items') WHERE name = 'native_file'").get()) {
    db.exec('ALTER TABLE testbench_run_items ADD COLUMN native_file TEXT');
  }
  if (!db.prepare("SELECT 1 FROM pragma_table_info('testbench_run_items') WHERE name = 'model'").get()) {
    db.exec('ALTER TABLE testbench_run_items ADD COLUMN model TEXT');
  }
  if (!db.prepare("SELECT 1 FROM pragma_table_info('testbench_scores') WHERE name = 'batch_id'").get()) {
    transaction(db, () => db.exec(`
      ALTER TABLE testbench_scores RENAME TO testbench_original_scores;
      ${scoresTable};
      INSERT INTO testbench_scores (id, item_id, name, model_id, status, score, result, error, native_file)
        SELECT id, item_id, name, model_id, status, score, result, error, native_file
        FROM testbench_original_scores ORDER BY rowid;
      DROP TABLE testbench_original_scores;
    `));
  }
  db.exec('CREATE INDEX IF NOT EXISTS testbench_scores_item ON testbench_scores(item_id)');
  db.exec('CREATE INDEX IF NOT EXISTS testbench_prompt_scores_run ON testbench_prompt_scores(run_id)');
  const defaultShelves = new Map<string, string>();
  const ensure = db.prepare('INSERT OR IGNORE INTO testbench_shelves (id, name) VALUES (?, ?)');
  const find = db.prepare('SELECT id FROM testbench_shelves WHERE name = ?');
  for (const { name, shelf, test } of Object.values(TESTBENCH_MATERIALS)) {
    ensure.run(shelf, name);
    defaultShelves.set(test, find.get(name)!.id as string);
  }
  return defaultShelves;
}
