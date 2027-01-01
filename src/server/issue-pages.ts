import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { ISSUE_NOTE_LIMIT, isProblemVersion, problemTimeline } from '../contracts.js';
import type { IssueEditorItem, Report } from '../contracts.js';
import { InputError, record } from './process.js';

export const invalidPage = '问题页内容无效，请检查后重试。';
type StoredItem = Omit<IssueEditorItem, 'images' | 'missingImages'> & { times: number[] };
export type StoredPage = { jobId: string; token: string; revision: number; title: string; updatedAt: number; items: StoredItem[] };

function revisionOf(body: Record<string, unknown> | undefined) {
  const revision = body?.revision;
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1) throw new InputError(invalidPage);
  return revision;
}

function edit(items: StoredItem[], changes: unknown) {
  if (!Array.isArray(changes) || changes.length !== items.length) throw new InputError(invalidPage);
  const byId = new Map<string, { selected: boolean; note: string }>();
  for (const value of changes) {
    const change = record(value);
    if (!change || Object.keys(change).length !== 3) throw new InputError(invalidPage);
    const { id, selected, note } = change;
    if (typeof id !== 'string' || typeof selected !== 'boolean' || typeof note !== 'string' || byId.has(id)) {
      throw new InputError(invalidPage);
    }
    if (note.length > ISSUE_NOTE_LIMIT) throw new InputError('每条补充说明最多 2000 个字符。');
    byId.set(id, { selected, note });
  }
  const next = items.map(item => {
    const change = byId.get(item.id);
    if (!change) throw new InputError(invalidPage);
    return { ...item, ...change };
  });
  if (!next.some(item => item.selected)) throw new InputError('请至少选择一个问题。');
  return next;
}

function sourceItems(report: Report) {
  if (report.kind !== 'commentary' || report.comparison) return;
  const { commentary, reviewFrameTimesUs, evidence } = report;
  if (commentary.status !== 'complete' || !('version' in commentary) || !isProblemVersion(commentary.version)
    || !Array.isArray(commentary.problems) || !commentary.problems.length) return;
  const timeline = problemTimeline(commentary.problems, reviewFrameTimesUs, new Map(evidence?.map(item => [item.id, item])));
  return timeline.flatMap(group => group.rows.map(({ item, times }) => ({
    id: item.id,
    scope: group.scope,
    title: 'title' in item ? item.title : '体验问题',
    type: 'type' in item ? item.type : item.importance === 'major' ? '重点问题' : '一般问题',
    description: item.description, times, selected: true, note: '',
  })));
}

export class IssuePages {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS issue_pages (
      job_id TEXT PRIMARY KEY REFERENCES analysis_results(job_id) ON DELETE CASCADE,
      token TEXT UNIQUE, revision INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      title TEXT NOT NULL, items TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS issue_images (
      token TEXT NOT NULL REFERENCES issue_pages(token) ON DELETE CASCADE,
      time_us INTEGER NOT NULL, jpeg BLOB NOT NULL, PRIMARY KEY (token, time_us)
    ) WITHOUT ROWID;
    CREATE TRIGGER IF NOT EXISTS issue_images_revoke BEFORE UPDATE OF token ON issue_pages WHEN OLD.token IS NOT NULL
    BEGIN DELETE FROM issue_images WHERE token = OLD.token; END;`);
  }

  private find(key: 'job_id' | 'token', value: string): StoredPage | undefined {
    const row = this.db.prepare(`SELECT job_id, token, revision, title, updated_at, items FROM issue_pages
      WHERE ${key} = ? AND token IS NOT NULL`).get(value);
    if (row) return { jobId: String(row.job_id), token: String(row.token), revision: Number(row.revision), title: String(row.title),
      updatedAt: Number(row.updated_at), items: JSON.parse(String(row.items)) };
  }

  current(id: string) {
    return this.find('job_id', id);
  }

  open(id: string) {
    const current = this.current(id);
    if (current) return current;
    const row = this.db.prepare(`SELECT h.file_name, r.report FROM analysis_history h JOIN analysis_results r ON r.job_id = h.id
      WHERE h.id = ? AND h.status = 'complete'`).get(id);
    if (!row) return;
    const items = sourceItems(JSON.parse(String(row.report)));
    if (!items) return;
    const name = String(row.file_name).split(/[\\/]/).at(-1) ?? '';
    const title = name.replace(/\.(?:mp4|webm|mov|m4v|mkv)$/i, '').trim() || '游戏录像';
    this.db.prepare(`INSERT INTO issue_pages (job_id, token, revision, updated_at, title, items) VALUES (?, ?, 1, ?, ?, ?)
      ON CONFLICT(job_id) DO UPDATE SET token = excluded.token, revision = revision + 1, updated_at = excluded.updated_at,
      title = excluded.title, items = excluded.items WHERE token IS NULL`).run(id, randomUUID(), Date.now(), title, JSON.stringify(items));
    return this.current(id);
  }

  update(id: string, body: Record<string, unknown> | undefined) {
    if (!body || Object.keys(body).length !== 2) throw new InputError(invalidPage);
    const revision = revisionOf(body);
    const page = this.current(id);
    if (!page || page.revision !== revision) return;
    const items = edit(page.items, body.items);
    const result = this.db.prepare(`UPDATE issue_pages SET revision = revision + 1, updated_at = ?, items = ?
      WHERE job_id = ? AND revision = ? AND token IS NOT NULL`).run(Date.now(), JSON.stringify(items), id, revision);
    if (result.changes) return this.current(id);
  }

  revoke(id: string, body: Record<string, unknown> | undefined) {
    if (!body || Object.keys(body).length !== 1) throw new InputError(invalidPage);
    const result = this.db.prepare(`UPDATE issue_pages SET token = NULL, revision = revision + 1, updated_at = ?, title = '', items = '[]'
      WHERE job_id = ? AND revision = ? AND token IS NOT NULL`).run(Date.now(), id, revisionOf(body));
    return Boolean(result.changes);
  }

  shared(token: string) {
    const page = this.find('token', token);
    if (page) return { ...page, items: page.items.filter(item => item.selected) };
  }

  positions(token: string) {
    const rows = this.db.prepare('SELECT time_us FROM issue_images WHERE token = ?').all(token);
    return new Set(rows.map(row => Number(row.time_us)));
  }

  storeImage(token: string, timeUs: number, image: Buffer) {
    const result = this.db.prepare(`INSERT OR IGNORE INTO issue_images(token, time_us, jpeg)
      SELECT token, ?, ? FROM issue_pages WHERE token = ?`).run(timeUs, image, token);
    return Boolean(result.changes);
  }

  image(token: string, timeUs: number) {
    const row = this.db.prepare('SELECT jpeg FROM issue_images WHERE token = ? AND time_us = ?').get(token, timeUs);
    if (row?.jpeg instanceof Uint8Array) return Buffer.from(row.jpeg);
  }
}
