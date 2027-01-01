import { constants } from 'node:fs';
import { copyFile, link, mkdir, mkdtemp, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';

const databasePath = resolve(process.argv[2] ?? process.env.TOTOLOOK_HISTORY_PATH ?? '.cache/history.sqlite');
const root = dirname(databasePath);
const db = new DatabaseSync(databasePath, { open: false });
const table = name => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
const column = (name, key) => Boolean(db.prepare('SELECT 1 FROM pragma_table_info(?) WHERE name = ?').get(name, key));
const oldFrameExperiments = [
  'frame-inspection-v1', 'frame-inspection-recommendations-v1', 'frame-query-only-v1', 'frame-query-only-recommendations-v1',
];
const choiceTables = ['analysis_experiments', 'analysis_experiment_choices'];

async function archiveVideo(id, archive) {
  const file = id + '.video';
  const source = join(root, 'analysis-videos', file);
  const target = join(archive, 'analysis-videos', file);
  const original = await stat(source).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!original) return false;
  await link(source, target).catch(async error => {
    if (error.code !== 'EXDEV') throw error;
    await copyFile(source, target, constants.COPYFILE_EXCL);
  });
  if ((await stat(target)).size !== original.size) throw new Error('录像存档大小校验失败。');
  return true;
}

function moveAttachments(source) {
  if (!column(source, 'images')) return;
  const save = db.prepare('INSERT INTO omp_attachments (request_id, ordinal, image) VALUES (?, ?, ?)');
  for (const { id, images } of db.prepare(`SELECT id, images FROM ${source} WHERE image_count > 0`).iterate()) {
    for (const [index, image] of JSON.parse(images).entries()) {
      if (image.mimeType !== 'image/jpeg' || typeof image.data !== 'string') throw new Error('历史图片格式无效。');
      save.run(id, index, Buffer.from(image.data, 'base64'));
    }
  }
  db.exec(`ALTER TABLE ${source} DROP COLUMN images`);
}

async function migrate() {
  await stat(databasePath);
  db.open();
  db.exec('PRAGMA busy_timeout = 5000');
  if (!table('analysis_history')) throw new Error('找不到分析历史表。');
  const legacyChoices = choiceTables.filter(table);
  if (!legacyChoices.length && !table('frame_sampling_settings') && !column('omp_sessions', 'images')) {
    console.log('历史已完成迁移。');
    return;
  }
  const archive = await mkdtemp(join(root, 'query-history-archive-'));
  await backup(db, join(archive, 'history.sqlite'));
  await mkdir(join(archive, 'analysis-videos'), { mode: 0o700 });
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(`CREATE TEMP TABLE archived_jobs (id TEXT PRIMARY KEY);
      INSERT OR IGNORE INTO archived_jobs
      SELECT j.id FROM analysis_history j LEFT JOIN analysis_results r ON r.job_id = j.id
      WHERE (j.status = 'complete' AND COALESCE(json_extract(r.report, '$.kind'), '') <> 'angle')
         OR json_type(r.report, '$.frameComparison') = 'object'
         OR json_type(r.report, '$.frameQueryComparison') = 'object'
         OR json_type(r.report, '$.combinedComparison') = 'object';`);
    for (const name of legacyChoices) {
      db.prepare(`INSERT OR IGNORE INTO archived_jobs SELECT job_id FROM ${name}
        WHERE experiment IN (?,?,?,?)`).run(...oldFrameExperiments);
    }
    const rows = db.prepare('SELECT id FROM archived_jobs ORDER BY id').all();
    let recordings = 0;
    for (const { id } of rows) {
      if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)) throw new Error('历史记录编号无效。');
      if (await archiveVideo(id, archive)) recordings++;
    }
    db.exec(`DELETE FROM omp_frame_tool_calls WHERE turn_id IN (
        SELECT t.id FROM omp_session_turns t JOIN omp_sessions s ON s.id = t.session_id
        WHERE s.job_id IN archived_jobs OR s.stage NOT IN ('observing', 'reviewing', 'synthesizing'));
      DELETE FROM omp_session_turns WHERE session_id IN (
        SELECT id FROM omp_sessions WHERE job_id IN archived_jobs OR stage NOT IN ('observing', 'reviewing', 'synthesizing'));
      DELETE FROM omp_sessions WHERE job_id IN archived_jobs OR stage NOT IN ('observing', 'reviewing', 'synthesizing');
      DELETE FROM analysis_results WHERE job_id IN archived_jobs;
      CREATE TABLE recommendation_choices (
        job_id TEXT PRIMARY KEY REFERENCES analysis_history(id),
        preferred_variant TEXT CHECK (preferred_variant IN ('A', 'B')), preferred_at INTEGER
      );
      CREATE TABLE omp_attachments (
        request_id TEXT NOT NULL, ordinal INTEGER NOT NULL, image BLOB NOT NULL, PRIMARY KEY (request_id, ordinal)
      );
      CREATE TABLE observation_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1), revision INTEGER NOT NULL, segment_seconds INTEGER NOT NULL
      );`);
    for (const name of legacyChoices.reverse()) {
      db.exec(`INSERT OR IGNORE INTO recommendation_choices
        SELECT job_id, preferred_variant, preferred_at FROM ${name}
        WHERE experiment = 'review-recommendations-v1' AND job_id NOT IN archived_jobs;
        DROP TABLE ${name};`);
    }
    db.exec('DELETE FROM analysis_history WHERE id IN archived_jobs');
    const settings = table('frame_sampling_settings') && db.prepare(
      "SELECT revision, json_extract(parameters, '$.windowSeconds') AS seconds FROM frame_sampling_settings WHERE id = 1",
    ).get();
    const seconds = settings?.seconds;
    db.prepare('INSERT INTO observation_settings VALUES (1, ?, ?)')
      .run(settings?.revision ?? 1, Number.isInteger(seconds) && seconds >= 15 && seconds <= 600 ? seconds : 120);
    db.exec('DROP TABLE IF EXISTS frame_sampling_settings');
    if (column('omp_sessions', 'observation_mode')) {
      db.exec(`UPDATE omp_sessions SET label = CASE observation_mode
        WHEN 'initial' THEN '初始抽帧观察' WHEN 'interactive' THEN '抽帧加查询观察' ELSE label END
        WHERE stage = 'observing';
        ALTER TABLE omp_sessions DROP COLUMN observation_mode;`);
    }
    moveAttachments('omp_session_turns');
    moveAttachments('omp_sessions');
    if (db.prepare('PRAGMA foreign_key_check').get()) throw new Error('历史记录关联校验失败。');
    db.exec('COMMIT');
    console.log(JSON.stringify({ archive, archivedJobs: rows.length, archivedRecordings: recordings }));
  } finally {
    if (db.isTransaction) db.exec('ROLLBACK');
  }
}

try {
  await migrate();
} finally {
  if (db.isOpen) db.close();
}
