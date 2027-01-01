import assert from 'node:assert/strict';
import { link, mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createMaterialReader } from '../scripts/testbench-material-reader.mjs';

const index = 'INDEX.md';
const segments = 'materials/segments.json';
const notes = 'materials/notes.md';
const manifest = JSON.stringify([index, segments, notes]);
const body = JSON.stringify({ segments: [{ startMs: 0, endMs: 900, title: '起点', summary: '显示开始提示。' }] });

async function workspace(t) {
  const dir = await mkdtemp(join(tmpdir(), 'totolook-reader-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'materials'));
  await writeFile(join(dir, index), '# 物料目录\n' + segments);
  await writeFile(join(dir, segments), body);
  return { dir, reader: createMaterialReader(dir, manifest) };
}

test('testbench read returns only pinned text, reports actual tool outcomes and preserves Unicode across pages', async t => {
  const { dir, reader } = await workspace(t);
  assert.equal((await reader.read({ path: index })).content[0].text, '# 物料目录\n' + segments);
  const input = { path: segments };
  const result = await reader.read(input, new AbortController().signal);
  assert.deepEqual(result.content, [{ type: 'text', text: body }]);
  const event = { toolName: 'read', toolCallId: 'call-1', input };
  assert.deepEqual(reader.result({ ...event, ...result, isError: false }),
    { type: 'totolook_material_read', path: segments, success: true, callId: 'call-1', page: 1, pages: 1 });
  assert.equal(reader.result({ ...event, isError: true }).success, false);
  assert.equal(reader.result({ ...event, ...result, content: [] }).success, false);
  assert.equal(reader.result({ ...event, input: { path: 'upload.mp4' } }), undefined);
  assert.equal(reader.result({ ...event, input: { path: '../other/INDEX.md' } }), undefined);
  const long = '果'.repeat(11999) + '🍇迷宫';
  await writeFile(join(dir, notes), long);
  const first = await reader.read({ path: notes });
  const second = await reader.read({ path: notes, page: 2 });
  assert.match(first.content[1].text, /page=2/);
  assert.equal(second.content[0].text, '🍇迷宫');
  assert.deepEqual(reader.result({ ...event, ...second, input: { path: notes, page: 2 } }),
    { type: 'totolook_material_read', path: notes, success: true, callId: 'call-1', page: 2, pages: 2 });
  assert.equal(first.content[0].text + second.content[0].text, long);
  await assert.rejects(reader.read({ path: notes, page: 3 }), /没有内容/);
});

test('testbench read fails closed on invalid manifests, unavailable files and symlinked files or folders', async t => {
  const { dir, reader } = await workspace(t);
  for (const invalid of [null, {}, [], [index, null], [index, 'materials/../notes.md'], [index, 'upload.mp4'],
    [index, 'materials\\notes.md'], [index, 'materials/NUL.md'], [index, 'materials/CoM1.json'], [index, 'materials/notes.md:stream']]) {
    assert.throws(() => createMaterialReader(dir, JSON.stringify(invalid)), /物料目录无效/);
  }
  await assert.rejects(reader.read({ path: notes }), /无法读取选定的本次运行物料。$/);
  await link(join(dir, segments), join(dir, notes));
  await assert.rejects(reader.read({ path: notes }), /无法读取选定/);
  await rm(join(dir, notes));
  await symlink(join(dir, segments), join(dir, notes));
  await assert.rejects(reader.read({ path: notes }), /无法读取选定/);
  await rename(join(dir, 'materials'), join(dir, 'other'));
  await symlink(join(dir, 'other'), join(dir, 'materials'));
  await assert.rejects(reader.read({ path: segments }), /无法读取选定/);
});

test('OMP extension exposes material reads only for explicitly scoped testbench workspaces', async t => {
  const { dir } = await workspace(t);
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier !== '@oh-my-pi/pi-coding-agent') return next(specifier, context);
      return { shortCircuit: true, url: 'data:text/javascript,export const createReadTool = () => ({execute: (_, input) => input.path})' };
    },
  });
  t.after(() => hooks.deregister());
  const { default: extension } = await import('../scripts/omp-experiment-video-read.mjs');
  const env = process.env;
  t.after(() => { process.env = env; });
  const video = join(dir, 'upload.mp4');
  process.env = { ...env, TOTOLOOK_OMP_VIDEO: video };
  delete process.env.TOTOLOOK_OMP_MATERIAL_PATHS;
  let tool;
  const omp = { registerTool(reader) { tool = reader; } };
  extension(omp);
  assert.doesNotMatch(tool.description, /INDEX/);
  assert.match(tool.description, /frames/);
  assert.deepEqual(tool.parameters.properties.frames.items, { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
  assert.equal(tool.parameters.properties.frames.minItems, 1);
  assert.equal(tool.parameters.properties.frames.maxItems, 12);
  assert.equal(tool.parameters.properties.page, undefined);
  await assert.rejects(tool.execute('test', { path: index }), /MP4/);
  assert.equal(await tool.execute('test', { path: 'upload.mp4' }), video);
  process.env.TOTOLOOK_OMP_MATERIAL_PATHS = manifest;
  extension(omp);
  assert.match(tool.description, /INDEX/);
  assert.equal((await tool.execute('test', { path: segments })).content[0].text, body);
  assert.equal(await tool.execute('test', { path: 'upload.mp4:transcript' }), video + ':transcript');
  for (const path of [join(dir, segments), './INDEX.md', 'materials/../INDEX.md', 'materials/other.md', segments + ':2s',
    '../upload.mp4', video, 'materials/../upload.mp4', 'materials//segments.json']) {
    await assert.rejects(tool.execute('test', { path }), /仅可读取/);
  }
  await assert.rejects(tool.execute('test', { path: segments, times: ['0s'] }), /取帧参数/);
  await assert.rejects(tool.execute('test', { path: index, frames: [1] }), /取帧参数/);
  await assert.rejects(tool.execute('test', { path: index, range: {} }), /取帧参数/);
  await assert.rejects(tool.execute('test', { path: 'upload.mp4', page: 1 }), /仅可读取/);
});
