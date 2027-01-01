import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { config } from '../dist/server/config.js';
import { isolated } from './fixtures/home-plan.mjs';

const report = {
  kind: 'commentary', reviewFrameTimesUs: { 0: 0, 10: 1_000_000, 20: 2_000_000 },
  evidence: [{ id: 'a1', kind: 'sound', startMs: 500, endMs: 600, observation: '内部声音证据' }],
  commentary: { status: 'complete', version: 3, modelId: 'mock/private', overview: '- 概述中的隐藏线索。',
    problems: [
      { id: 'p1', title: '种子图标相似', type: '信息辨识', description: '- 两种种子的颜色接近。',
        evidenceKind: 'visual', videoFrames: [20], citations: [], evidenceIds: [] },
      { id: 'p2', title: '计时提示过早', type: '挑战节奏', description: '- 进场就开始倒计时。',
        evidenceKind: 'sequence', videoFrames: [10, 0], citations: [{ materialId: 'private-material', version: 1,
          entryId: 'ui-1', frame: 10, quote: '内部引用原文' }], evidenceIds: ['a1'] },
    ] },
};

function add(db, result = report, status = 'complete') {
  const id = randomUUID();
  db.prepare('INSERT INTO analysis_history (id, file_name, status, started_at, finished_at, duration_ms) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, '海岛.mp4', status, 1000, 5000, 3000);
  db.prepare('INSERT INTO analysis_results (job_id, report) VALUES (?, ?)').run(id, JSON.stringify(result));
  return '/api/issue-pages/' + id;
}

const create = { method: 'POST' };
const write = (revision, items) => ({ method: items ? 'PUT' : 'DELETE',
  headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ revision, items }) });
const changes = page => page.items.map(({ id, selected, note }) => ({ id, selected, note }));

async function addRecording(dir, db, path, expected) {
  const job = path.split('/').at(-1);
  const folder = join(dir, 'analysis-videos');
  const file = join(folder, job + '.video');
  await mkdir(folder, { recursive: true });
  const scenes = [['red', 0.5], ['yellow', 0.5], ['lime', 1], ['blue', 1]];
  execFileSync(config.ffmpeg, ['-nostdin', '-v', 'error', ...scenes.flatMap(([color, duration]) =>
    ['-f', 'lavfi', '-i', `color=c=${color}:s=128x96:r=10:d=${duration}`]),
    '-filter_complex', 'concat=n=4:v=1:a=0', '-c:v', 'libx264', '-f', 'mp4', file]);
  const sourceSha256 = expected ?? createHash('sha256').update(await readFile(file)).digest('hex');
  db.prepare("UPDATE analysis_results SET video_mime = 'video/mp4' WHERE job_id = ?").run(job);
  db.prepare('INSERT INTO analysis_inputs (job_id, settings) VALUES (?, ?)').run(job, JSON.stringify({ research: { sourceSha256 } }));
  return file;
}

test('screenshots follow verified frame and sound references and export only the selected pixels', async t => {
  const { server, db, dir, start } = await isolated(t);
  const path = add(db);
  const video = await addRecording(dir, db, path);
  const page = await server.json(path, create);
  const url = new URL(page.url);
  const positions = ['p2/0', 'p2/1', 'p2/2', 'p1/0'];
  const images = positions.map(position => url.pathname + '/images/' + position + '.jpg');
  const editorImages = page.items.flatMap(item => item.images);
  assert.deepEqual(editorImages, positions.map(position => path + '/images/' + position + '.jpg'));
  assert.ok(page.items.every(item => item.missingImages === 0 && !('times' in item)));
  const html = await (await fetch(page.url)).text();
  assert.doesNotMatch(html, /录像时间|00:00|00:01|00:02|\/api\//);
  assert.deepEqual([...html.matchAll(/<img\b[^>]*\bsrc="([^"]+\.jpg)"/g)].map(match => match[1]), images);
  const colors = [[255, 0, 0], [255, 255, 0], [0, 255, 0], [0, 0, 255]];
  const pictures = [];
  for (const [index, image] of images.entries()) {
    const response = await server.request(image);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'image/jpeg');
    assert.match(response.headers.get('cache-control'), /no-store/);
    const jpeg = Buffer.from(await response.arrayBuffer());
    assert.deepEqual(jpeg, Buffer.from(await (await server.request(editorImages[index])).arrayBuffer()));
    const rgb = execFileSync(config.ffmpeg, ['-v', 'error', '-i', 'pipe:0', '-frames:v', '1', '-vf',
      'scale=1:1:flags=area,format=rgb24', '-f', 'rawvideo', 'pipe:1'], { input: jpeg });
    assert.ok(colors[index].every((channel, i) => Math.abs(rgb[i] - channel) < 16), image + ' ' + [...rgb]);
    pictures.push(jpeg.toString('base64'));
  }
  const items = changes(page);
  items[0].note = '请先看倒计时。';
  items[1].selected = false;
  const saved = await server.json(path, write(page.revision, items));
  assert.equal((await server.request(editorImages.at(-1))).status, 200);
  for (const image of [images.at(-1), url.pathname + '/images/p2/3.jpg', url.pathname + '/images/p3/0.jpg']) {
    assert.equal((await server.request(image)).status, 404);
  }
  const markdown = await (await fetch(page.url + '.md')).text();
  assert.match(markdown, /请先看倒计时/);
  assert.doesNotMatch(markdown, /截图|<img|!\[|\.jpg|data:image|录像时间|00:00|00:01|00:02/);
  const download = await fetch(page.url + '.html');
  assert.equal(download.status, 200);
  assert.match(download.headers.get('content-disposition'), /^attachment;.*\.html/);
  assert.match(download.headers.get('content-security-policy'), /img-src data:/);
  const offline = await download.text();
  assert.match(offline, /<style>/);
  assert.match(offline, /请先看倒计时/);
  assert.doesNotMatch(offline, /<script|(?:src|href)="(?!#|data:)|种子图标|录像时间/);
  assert.ok(!offline.includes(url.pathname));
  assert.ok(!offline.includes(pictures.at(-1)));
  assert.deepEqual([...offline.matchAll(/<img\b[^>]*\bsrc="data:image\/jpeg;base64,([^"]+)"/g)].map(match => match[1]), pictures.slice(0, 3));
  await server.stop();
  await rename(video, video + '.moved');
  const restarted = await start('normal');
  assert.equal((await restarted.request(url.pathname + '.html')).status, 200);
  const picture = await restarted.request(images[0]);
  assert.equal(Buffer.from(await picture.arrayBuffer()).toString('base64'), pictures[0]);
  await restarted.json(path, write(saved.revision));
  assert.equal((await restarted.request(images[0])).status, 404);
  assert.equal((await restarted.request(url.pathname + '.html')).status, 404);
  assert.equal(db.prepare('SELECT count(*) AS n FROM issue_images').get().n, 0);
});

test('archived issue links keep their selections and notes but reject screenshots from a different recording', async t => {
  const { server, db, dir } = await isolated(t);
  const path = add(db);
  await addRecording(dir, db, path, 'f'.repeat(64));
  const token = randomUUID();
  const stored = report.commentary.problems.map(({ id, title, type, description }, i) => ({
    id, title, type, description, times: i ? [0, 500, 1000] : [2000], selected: i === 0, note: '保留说明',
  }));
  db.prepare('INSERT INTO issue_pages (job_id, token, revision, updated_at, title, items) VALUES (?, ?, 2, 1000, ?, ?)')
    .run(path.split('/').at(-1), token, '海岛', JSON.stringify(stored));
  const page = await server.json(path, create);
  assert.equal(page.url, server.base + '/issues/' + token);
  assert.equal(page.revision, 2);
  assert.deepEqual(changes(page), changes({ items: stored }));
  assert.ok(page.items.every(item => !item.images.length && item.missingImages > 0));
  assert.equal((await fetch(page.url + '/images/p1/0.jpg')).status, 404);
  const offline = await (await fetch(page.url + '.html')).text();
  assert.match(offline, /保留说明/);
  assert.doesNotMatch(offline, /data:image\/jpeg|计时提示过早|录像时间/);
});

test('issue links show only selected feedback and notes, survive restart and can be revoked', async t => {
  const { server, db, start } = await isolated(t);
  const path = add(db);
  const jobId = path.split('/').at(-1);
  const page = await server.json(path, create);
  const link = new URL(page.url);
  assert.equal(page.title, '海岛');
  assert.equal(link.origin, server.base);
  assert.match(link.pathname, /^\/issues\/[a-f0-9-]{36}$/);
  assert.ok(!page.url.includes(jobId));
  assert.equal((await server.request('/issues/' + jobId)).status, 404);
  assert.equal((await server.request('/api/issue-pages/' + link.pathname.split('/').at(-1), create)).status, 404);
  assert.deepEqual(page.items.map(item => [item.id, item.selected, item.note, item.images, item.missingImages]),
    [['p2', true, '', [], 3], ['p1', true, '', [], 1]]);
  assert.match(await (await fetch(page.url)).text(), /种子图标相似/);
  const items = changes(page);
  items[0].note = '优先检查出生点。\n对照第一关。';
  items[1].selected = false;
  items[1].note = '仅编辑者可见';
  const saved = await server.json(path, write(page.revision, items.toReversed()));
  assert.notEqual(saved.revision, page.revision);
  assert.equal(saved.url, page.url);
  assert.deepEqual(changes(saved), items);
  for (const [suffix, type] of [['', 'text/html'], ['.md', 'text/markdown'], ['.html', 'text/html']]) {
    const response = await fetch(page.url + suffix);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type').split(';')[0], type);
    assert.match(response.headers.get('cache-control'), /no-store/);
    const text = await response.text();
    for (const field of ['计时提示过早', '挑战节奏', '进场就开始倒计时', '优先检查出生点', '对照第一关']) assert.ok(text.includes(field));
    assert.doesNotMatch(text, /种子图标相似|两种种子|仅编辑者可见|概述中的隐藏线索|mock\/private|private-material|内部引用原文|内部声音证据/);
    assert.ok(!text.includes(jobId));
    const head = await fetch(page.url + suffix, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), '');
  }
  await server.stop();
  const restarted = await start('normal');
  const restored = await restarted.json(path, create);
  assert.equal(new URL(restored.url).pathname, link.pathname);
  assert.equal(restored.revision, saved.revision);
  assert.deepEqual(changes(restored), items);
  assert.equal((await restarted.request(path, write(restored.revision))).status, 200);
  const next = await restarted.json(path, create);
  assert.notEqual(new URL(next.url).pathname, link.pathname);
  assert.deepEqual(changes(next), changes(page));
  for (const suffix of ['', '.md', '.html']) assert.equal((await restarted.request(link.pathname + suffix)).status, 404);
  assert.equal((await restarted.request(path, write(page.revision, items))).status, 409);
  assert.equal(db.prepare('SELECT report FROM analysis_results WHERE job_id = ?').get(jobId).report, JSON.stringify(report));
});

test('issue editors reject forged, incomplete, stale and cross-origin changes without touching the shared feedback', async t => {
  const { server, db } = await isolated(t);
  const path = add(db);
  const page = await server.json(path, create);
  const { revision } = page;
  const items = changes(page);
  assert.equal((await server.request(path)).ok, false);
  for (const request of [create, write(revision, items), write(revision)]) {
    const headers = { ...request.headers, Origin: 'https://example.com' };
    assert.equal((await server.request(path, { ...request, headers })).status, 403);
    assert.equal((await fetch(page.url, request)).ok, false);
  }
  const [first, second] = items;
  for (const invalid of [[first], [first, first], items.map(item => ({ ...item, selected: false })),
    ...[{ id: 'p3' }, { note: '字'.repeat(2001) }, { selected: 'false' }, { note: {} }, { title: '改写原文' }, { images: ['/other.jpg'] }]
      .map(change => [{ ...first, ...change }, second])]) {
    assert.equal((await server.request(path, write(revision, invalid))).status, 400);
  }
  assert.deepEqual(await server.json(path, create), page);
  const saved = await server.json(path, write(revision, [{ ...first, note: '字'.repeat(2000) }, second]));
  assert.equal(saved.items[0].note.length, 2000);
  for (const request of [write(revision, items), write(revision)]) {
    assert.equal((await server.request(path, request)).status, 409);
  }
  assert.deepEqual(await server.json(path, create), saved);
});

test('sharing keeps the two review scopes in order and hides deselected feedback in every format', async t => {
  const { server, db } = await isolated(t);
  const problems = report.commentary.problems.map((item, i) => ({ ...item, scope: i ? 'overall' : 'local' }));
  const path = add(db, { ...report, commentary: { ...report.commentary, problems } });
  const page = await server.json(path, create);
  assert.deepEqual(page.items.map(item => [item.id, item.scope]), [['p1', 'local'], ['p2', 'overall']]);
  for (const suffix of ['', '.html', '.md']) {
    assert.match(await (await fetch(page.url + suffix)).text(), /局部体验.*整体体验/s);
  }
  const items = changes(page);
  items[0].selected = false;
  items[1].note = '请核对结算前后的变化。';
  await server.json(path, write(page.revision, items));
  for (const suffix of ['', '.html', '.md']) {
    const text = await (await fetch(page.url + suffix)).text();
    assert.doesNotMatch(text, /局部体验|种子图标相似/);
    assert.match(text, /整体体验.*请核对结算前后的变化。/s);
  }
});

test('reports must be complete and contain issues, including archived issues without video timestamps', async t => {
  const { server, db } = await isolated(t);
  const legacy = { id: 'p1', importance: 'major', description: '提示很短。容易错过。',
    evidenceKind: 'visual', videoFrames: [], citations: [], evidenceIds: [] };
  const old = add(db, { ...report, commentary: { ...report.commentary, version: 2, problems: [legacy] } });
  const page = await server.json(old, create);
  assert.deepEqual(page.items[0].images, []);
  assert.equal(page.items[0].missingImages, 0);
  assert.match(await (await fetch(page.url)).text(), /容易错过/);
  const problems = Array.from({ length: 12 }, (_, i) => ({
    ...report.commentary.problems[0], id: 'p' + (i + 1), title: '界面位置 ' + (i + 1),
  }));
  const long = add(db, { ...report, commentary: { ...report.commentary, problems } });
  const full = await server.json(long, create);
  assert.equal(full.items.length, problems.length);
  assert.ok(full.items.every(item => item.selected));
  assert.match(await (await fetch(full.url + '.md')).text(), /界面位置 12/);
  for (const path of ['/api/issue-pages/' + randomUUID(), add(db, report, 'failed'), add(db, { kind: 'angle', reviews: [] }),
    add(db, { ...report, commentary: { ...report.commentary, problems: [] } }),
    add(db, { ...report, commentary: { version: 3, status: 'failed' } })]) {
    assert.equal((await server.request(path, create)).status, 404);
  }
});
