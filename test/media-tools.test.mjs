import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { mediaBuild, mediaTool, toolStatus, verifiedBinary } from '../scripts/media-tools.mjs';
import { installMediaTool, prepareMedia } from '../scripts/prepare-media.mjs';

const digest = data => createHash('sha256').update(data).digest('hex');
const quiet = () => {};

async function sandbox(t) {
  const root = await mkdtemp(join(tmpdir(), 'playfeel tools-'));
  const original = { ...process.env };
  const fetch = globalThis.fetch;
  t.after(async () => {
    globalThis.fetch = fetch;
    for (const key of ['TOTOLOOK_FFMPEG', 'TOTOLOOK_FFPROBE', 'PLAYFEEL_SKIP_MEDIA_DOWNLOAD']) delete process.env[key];
    Object.assign(process.env, original);
    await rm(root, { force: true, recursive: true, maxRetries: 5 });
  });
  delete process.env.TOTOLOOK_FFMPEG;
  delete process.env.TOTOLOOK_FFPROBE;
  delete process.env.PLAYFEEL_SKIP_MEDIA_DOWNLOAD;
  globalThis.fetch = () => assert.fail('Unexpected network request.');
  return root;
}

test('every supported platform has pinned npm archives and binary hashes', () => {
  for (const os of ['win32', 'darwin', 'linux']) {
    for (const arch of ['arm64', 'x64']) {
      for (const name of ['ffmpeg', 'ffprobe']) {
        const build = mediaBuild(name, '.', os, arch);
        assert.equal(build.file, name + (os === 'win32' ? '.exe' : ''));
        assert.equal(new URL(build.url).origin, 'https://registry.npmjs.org');
        assert.ok(build.url.endsWith('-9.0.2.tgz'));
        assert.ok(build.size > 0 && build.binarySize > build.size);
        for (const sha of [build.sha256, build.binarySha256]) assert.match(sha, /^[a-f0-9]{64}$/);
      }
    }
  }
  assert.deepEqual(mediaBuild('ffmpeg', '.', 'win32', 'arm64'), mediaBuild('ffmpeg', '.', 'win32', 'x64'));
  assert.equal(mediaBuild('ffprobe', '.', 'linux', 'riscv64'), undefined);
});

test('manual paths take priority, skip mode stays offline and corrupt private tools never execute', async t => {
  const root = await sandbox(t);
  const { directory, target } = mediaBuild('ffmpeg', root);
  await mkdir(directory, { recursive: true });
  await writeFile(target, 'incorrect file');
  assert.equal(mediaTool('ffmpeg', root), 'ffmpeg');
  process.env.TOTOLOOK_FFMPEG = join(root, 'custom encoder');
  process.env.TOTOLOOK_FFPROBE = join(root, 'custom probe');
  assert.equal(mediaTool('ffmpeg', root), process.env.TOTOLOOK_FFMPEG);
  assert.equal(await prepareMedia({ root, report: quiet }), 'ffmpeg');
  delete process.env.TOTOLOOK_FFMPEG;
  delete process.env.TOTOLOOK_FFPROBE;
  process.env.PATH = root;
  assert.equal(await prepareMedia({ root, report: quiet, download: false }), 'ffmpeg');
  assert.equal(await readFile(target, 'utf8'), 'incorrect file');
});

test('network interruption retries once and a bad archive leaves no executable', async t => {
  const root = await sandbox(t);
  const build = mediaBuild('ffmpeg', root);
  let requests = 0;
  globalThis.fetch = async url => {
    assert.equal(url, build.url);
    if (++requests === 1) throw new TypeError('connection reset');
    return new Response('wrong file');
  };
  await assert.rejects(installMediaTool('ffmpeg', build, quiet), /SHA-256/);
  assert.equal(requests, 2);
  assert.deepEqual(await readdir(build.directory), []);
  globalThis.fetch = async () => new Response('error', { status: 503 });
  process.env.PATH = root;
  assert.equal(await prepareMedia({ root, report: quiet }), 'ffmpeg');
  assert.equal(existsSync(build.target), false);
});

test('archive and executable checks are independent and a rejected binary leaves prior files intact', async t => {
  const root = await sandbox(t);
  const build = mediaBuild('ffprobe', root);
  const binary = join(root, 'package', 'bin', build.file);
  await mkdir(join(root, 'package', 'bin'), { recursive: true });
  await mkdir(build.directory, { recursive: true });
  await writeFile(build.target, 'old');
  await writeFile(binary, 'invalid');
  await writeFile(join(root, 'package', 'LICENSE'), 'license');
  await writeFile(join(root, 'package', 'BUILDINFO.json'), '{}');
  const sample = { binarySize: 7, binarySha256: digest('invalid') };
  assert.equal(verifiedBinary(binary, sample), true);
  await writeFile(binary, 'changed');
  assert.equal(verifiedBinary(binary, sample), false);
  execFileSync('tar', ['-czf', 'test.tgz', 'package'], { cwd: root });
  const data = await readFile(join(root, 'test.tgz'));
  globalThis.fetch = async () => new Response(data);
  await assert.rejects(installMediaTool('ffprobe', { ...build, size: data.length, sha256: digest(data) }, quiet), /可执行文件 SHA-256/);
  assert.equal(await readFile(build.target, 'utf8'), 'old');
  assert.deepEqual(await readdir(build.directory), [build.file]);
  assert.equal(await toolStatus('ffprobe', process.execPath), 'ffprobe');
});
