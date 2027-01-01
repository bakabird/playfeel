import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFile, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), '游感 bootstrap '));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  await mkdir(join(root, 'scripts'));
  await mkdir(join(root, 'src/server'), { recursive: true });
  await writeFile(join(root, 'src/server/index.ts'), 'export const sample = 1;');
  await writeFile(join(root, 'src/types.d.ts'), 'declare const value: number;');
  for (const name of ['package-lock.json', 'package.json', 'tsconfig.json', 'scripts/experiment-video-frames.d.mts', 'scripts/bootstrap.mjs']) {
    await copyFile(new URL('../' + name, import.meta.url), join(root, name));
  }
  const cli = join(root, 'mock npm.mjs');
  await writeFile(cli, `
    import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
    appendFileSync('log', process.argv.slice(2).join(' ') + '\\n');
    if (process.argv[2] === 'ci') {
      if (process.env.FAIL_INSTALL) process.exit(1);
      const { packages } = JSON.parse(readFileSync('package-lock.json'));
      for (const [path, pkg] of Object.entries(packages)) {
        if (!path || pkg.dev) continue;
        mkdirSync(path, { recursive: true });
        writeFileSync(path + '/package.json', JSON.stringify({ version: pkg.version }));
      }
    }
    if (process.argv[2] === 'run') {
      if (process.env.FAIL_BUILD) process.exit(1);
      mkdirSync('dist/server', { recursive: true });
      writeFileSync('dist/server/index.js', readFileSync('src/server/index.ts'));
    }
  `);
  const run = (args = [], env = {}) => spawnSync(process.execPath, ['scripts/bootstrap.mjs', ...args], {
    cwd: root, encoding: 'utf8', env: { ...process.env, npm_execpath: cli, FAIL_INSTALL: '', FAIL_BUILD: '', ...env },
  });
  const log = () => readFile(join(root, 'log'), 'utf8').catch(() => '');
  return { root, run, log };
}

test('first start installs only runtime and build tools, then rebuilds offline without reinstalling', async t => {
  const { root, run, log } = await fixture(t);
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = run();
    assert.equal(result.status, 0, result.stderr);
  }
  assert.equal(await log(), 'ci --omit=dev --no-audit --no-fund\nrun build\nrun build\n');
  for (const name of ['typescript', '@types/node', 'undici-types']) {
    await readFile(join(root, 'node_modules', name, 'package.json'));
  }
  await assert.rejects(readFile(join(root, 'node_modules/promptfoo/package.json')), { code: 'ENOENT' });
  const dev = run(['dev']);
  assert.equal(dev.status, 1);
  assert.match(dev.stderr, /Promptfoo.*npm ci --include=dev/);
});

test('a failed download gives a recovery command and stops before compiling', async t => {
  const { run, log } = await fixture(t);
  const result = run([], { FAIL_INSTALL: '1' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /npm ci --omit=dev/);
  assert.equal(await log(), 'ci --omit=dev --no-audit --no-fund\n');
});

test('an incomplete or outdated installation never triggers automatic removal of installed packages', async t => {
  const { root, run, log } = await fixture(t);
  const custom = join(root, 'node_modules/custom');
  await mkdir(custom, { recursive: true });
  assert.match(run().stderr, /npm ci --omit=dev/);
  assert.equal(await log(), '');
  await rm(join(root, 'node_modules'), { recursive: true });
  assert.equal(run().status, 0);
  await mkdir(join(root, 'node_modules/promptfoo'));
  await writeFile(join(root, 'node_modules/typescript/package.json'), '{"version":"0.0.1"}');
  const mismatch = run();
  assert.equal(mismatch.status, 1);
  assert.match(mismatch.stderr, /typescript.*npm ci --include=dev/);
  assert.equal(await log(), 'ci --omit=dev --no-audit --no-fund\nrun build\n');
});

test('importing bootstrap is inert and run never implicitly installs dependencies', async t => {
  const { root, run, log } = await fixture(t);
  const imported = spawnSync(process.execPath, ['--input-type=module', '-e',
    "import { bootstrap } from './scripts/bootstrap.mjs'; if (typeof bootstrap !== 'function') process.exit(1);"],
  { cwd: root, encoding: 'utf8' });
  assert.equal(imported.status, 0, imported.stderr);
  assert.equal(imported.stdout + imported.stderr, '');
  const result = run(['run']);
  assert.equal(result.status, 1);
  assert.ok(result.stderr.includes(process.platform === 'win32' ? 'setup.cmd' : './setup'));
  assert.equal(await log(), '');
  await assert.rejects(readFile(join(root, 'dist/server/index.js')), { code: 'ENOENT' });
});

test('setup, run and the desktop launcher reuse the same build across unchanged launches', async t => {
  const { root, run, log } = await fixture(t);
  for (const mode of ['desktop', 'setup', 'run', 'desktop']) {
    const result = run([mode], mode === 'desktop' ? {} : { npm_execpath: '' });
    assert.equal(result.status, 0, result.stderr);
  }
  assert.equal(await log(), 'ci --omit=dev --no-audit --no-fund\nrun build\n');
  await mkdir(join(root, 'src/tuning/dist'), { recursive: true });
  await writeFile(join(root, 'src/tuning/dist/ignored.d.ts'), '');
  assert.equal(run(['run'], { npm_execpath: '' }).status, 0);
  await appendFile(join(root, 'src/server/index.ts'), '\nexport const version = 2;');
  const failed = run(['run'], { FAIL_BUILD: '1' });
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /编译失败/);
  assert.equal(run(['run']).status, 0);
  assert.match(await readFile(join(root, 'dist/server/index.js'), 'utf8'), /version = 2/);
  for (const path of ['package-lock.json', 'tsconfig.json', 'src/types.d.ts', 'dist/server/index.js']) {
    await appendFile(join(root, path), '\n');
    assert.equal(run(['run']).status, 0);
  }
  await rm(join(root, 'dist/server/index.js'));
  assert.equal(run(['run']).status, 0);
  assert.equal(await log(), 'ci --omit=dev --no-audit --no-fund\n' + 'run build\n'.repeat(8));
});
