import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { FULL_ANALYSIS_TIER } from '../dist/contracts.js';
import { benchmarkRow, reportSignals, run, summarizeRows, targetMinutes } from '../scripts/benchmark-timing.mjs';

function settings(planId, targetMinutesValue) {
  return JSON.stringify({ research: { targetMinutes: targetMinutesValue, snapshot: { planId } } });
}

function report() {
  return JSON.stringify({ commentary: {
    overview: '- 一\n- 二',
    problems: [{ videoFrames: [1, 2] }],
    omitted: [{}],
    readVideo: true,
  } });
}

function database() {
  const path = join(mkdtempSync(join(tmpdir(), 'totolook-benchmark-')), 'history.sqlite');
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE analysis_history (id TEXT PRIMARY KEY, file_name TEXT, status TEXT, started_at INTEGER, finished_at INTEGER);
    CREATE TABLE analysis_inputs (job_id TEXT, settings TEXT);
    CREATE TABLE analysis_results (job_id TEXT, report TEXT);
    CREATE TABLE analysis_usage (job_id TEXT, processing_at INTEGER, snapshot TEXT);
  `);
  db.prepare('INSERT INTO analysis_history VALUES (?, ?, ?, ?, ?)').run('quick', 'quick.mp4', 'complete', 1000, 301000);
  db.prepare('INSERT INTO analysis_inputs VALUES (?, ?)').run('quick', settings('25c4f947-bc9e-4418-aa57-d74abf0f1535', undefined));
  db.prepare('INSERT INTO analysis_results VALUES (?, ?)').run('quick', report());
  db.prepare('INSERT INTO analysis_usage VALUES (?, ?, ?)').run('quick', 2000, JSON.stringify([
    { role: 'research', durationMs: 10000 }, { role: 'author', durationMs: 20000 }, { role: 'review', durationMs: 30000 },
  ]));
  db.prepare('INSERT INTO analysis_history VALUES (?, ?, ?, ?, ?)').run('max', 'max.mp4', 'complete', 4000, 124000);
  db.prepare('INSERT INTO analysis_inputs VALUES (?, ?)').run('max', settings('5aec00e1-d5b0-4d3f-ac24-a07788e602f3', null));
  db.prepare('INSERT INTO analysis_results VALUES (?, ?)').run('max', JSON.stringify({ commentary: { overview: 'single', problems: [], readVideo: false } }));
  db.prepare('INSERT INTO analysis_usage VALUES (?, ?, ?)').run('max', 5000, JSON.stringify([]));
  db.close();
  return path;
}

test('target minutes fall back to the tier and preserve Max as null', () => {
  assert.equal(targetMinutes({ research: { snapshot: { planId: '25c4f947-bc9e-4418-aa57-d74abf0f1535' } } }), 10);
  assert.equal(targetMinutes({ research: { targetMinutes: null, snapshot: { planId: '5aec00e1-d5b0-4d3f-ac24-a07788e602f3' } } }), null);
  assert.equal(targetMinutes({ research: { snapshot: { planId: '5aec00e1-d5b0-4d3f-ac24-a07788e602f3' } } }), null);
  assert.equal(targetMinutes({ research: { snapshot: { planId: 'f9f7e8fc-69d8-4b2a-824a-eacf8e13136a' } } }), 60);
  assert.equal(targetMinutes({ research: { snapshot: { planId: FULL_ANALYSIS_TIER.planId } } }), 60);
  assert.equal(targetMinutes({}), undefined);
});

test('benchmark groups keep retired and current deep reviews separate even when names match', () => {
  const previous = 'fa859239-c529-41af-94dd-fe453fd40d52';
  const rows = [[previous, 30], [previous], [FULL_ANALYSIS_TIER.planId, 60], [FULL_ANALYSIS_TIER.planId]].map(
    ([planId, targetMinutes], id) => benchmarkRow({
      id, file_name: 'same.mp4', status: 'complete', started_at: 0, finished_at: 900000,
      settings: JSON.stringify({ research: { targetMinutes, snapshot: { planId, name: '深评' } } }),
    }));
  assert.deepEqual(summarizeRows(rows).map(({ targetMinutes, count, averageUtilization }) =>
    [targetMinutes, count, averageUtilization]), [[30, 2, 0.5], [60, 2, 0.25]]);
});

test('report signals count evidence and bullet lines', () => {
  assert.deepEqual(reportSignals(JSON.parse(report())), {
    overviewItems: 2, problemCount: 1, problemEvidenceFrames: 2, omittedCount: 1, readVideo: true,
  });
  assert.deepEqual(reportSignals(undefined), {});
});

test('benchmark rows measure processing time and quality signals', () => {
  const row = benchmarkRow({ id: 'x', file_name: 'x.mp4', status: 'complete', started_at: 1000, finished_at: 301000,
    processing_at: 2000, settings: settings('25c4f947-bc9e-4418-aa57-d74abf0f1535', undefined), report: report(),
    snapshot: JSON.stringify([{ role: 'author', durationMs: 10 }]) });
  assert.equal(row.targetMinutes, 10);
  assert.equal(row.runMs, 299000);
  assert.equal(row.utilization, 299000 / 600000);
  assert.equal(row.authorMs, 10);
  assert.equal(row.signals.problemEvidenceFrames, 2);
});

test('benchmark CLI returns rows and grouped summary', () => {
  const path = database();
  const output = JSON.parse(run([path, '--limit', '2', '--json']));
  assert.equal(output.rows.length, 2);
  assert.equal(output.rows[0].targetMinutes, null);
  assert.equal(output.rows[1].targetMinutes, 10);
  assert.equal(output.summary.length, 2);
  const rows = output.rows;
  assert.equal(summarizeRows(rows).reduce((sum, group) => sum + group.count, 0), 2);
});
