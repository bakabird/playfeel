import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const windows = process.platform === 'win32';
const root = join(import.meta.dirname, '..');

async function sandbox(t) {
  const cwd = await mkdtemp(join(tmpdir(), 'playfeel-entry-'));
  t.after(() => rm(cwd, { recursive: true, force: true, maxRetries: 3 }));
  const project = join(cwd, '游感 & Playfeel');
  await mkdir(join(project, 'scripts'), { recursive: true });
  for (const name of ['setup', 'run', 'setup.cmd', 'run.cmd', 'Playfeel.cmd', 'Playfeel.command', 'Playfeel.sh', 'scripts/entry.sh']) {
    await copyFile(join(root, name), join(project, name));
  }
  await writeFile(join(project, 'package.json'), JSON.stringify({
    name: 'playfeel-test', scripts: { wizard: 'node probe.mjs', launch: 'node probe.mjs' },
  }));
  await writeFile(join(project, 'probe.mjs'), `
    import { readFileSync } from 'node:fs';
    const pkg = JSON.parse(readFileSync('package.json'));
    console.log(JSON.stringify([pkg.name, process.env.npm_lifecycle_event, ...process.argv.slice(2)]));
    process.exitCode = Number(process.env.PROBE_EXIT || 0);
  `);
  const invoke = (name, args = [], extra = {}) => {
    const path = join(project, name);
    const env = { ...process.env, DISPLAY: '', WAYLAND_DISPLAY: '', PROBE_EXIT: '', ...extra };
    const opts = { cwd, env, encoding: 'utf8', timeout: 15000 };
    if (!windows) return spawnSync(path, args, opts);
    const command = [path, ...args].map(arg => '"' + arg + '"').join(' ');
    return spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', '"' + command + '"'], {
      ...opts, windowsVerbatimArguments: true,
    });
  };
  return { cwd, invoke };
}

test('setup and run preserve arguments and exit status from outside the project', async t => {
  const { invoke } = await sandbox(t);
  for (const [name, action] of [['setup', 'wizard'], ['run', 'launch']]) {
    const args = ['--port', '4001', 'two words & literal'];
    const result = invoke(windows ? name + '.cmd' : name, args);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), ['playfeel-test', action, ...args]);
  }
  const failed = invoke(windows ? 'run.cmd' : 'run', [], { PROBE_EXIT: '1' });
  assert.equal(failed.status, 1);
});

test('a desktop launcher enters desktop mode without taking untrusted arguments', async t => {
  const { invoke } = await sandbox(t);
  for (const name of windows ? ['Playfeel.cmd'] : ['Playfeel.sh', 'Playfeel.command']) {
    const result = invoke(name, ['--port', '4321']);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), ['playfeel-test', 'launch', '--desktop']);
  }
});

if (windows) test('Windows reports a missing Node installation before starting npm', async t => {
  const { invoke } = await sandbox(t);
  const result = invoke('setup.cmd', [], { PATH: join(process.env.SystemRoot, 'System32') });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Node.js 24/);
});

if (!windows) test('graphical sessions find NVM and local executables without loading a shell profile', async t => {
  const { cwd, invoke } = await sandbox(t);
  const bin = join(cwd, '.nvm/versions/node/v24.0.0/bin');
  const local = join(cwd, '.local/bin');
  await mkdir(bin, { recursive: true });
  await mkdir(local, { recursive: true });
  await writeFile(join(cwd, '.profile'), 'exit 1\n');
  await symlink(process.execPath, join(bin, 'node'));
  await writeFile(join(bin, 'npm'), '#!/bin/sh\nplayfeel-probe "$@"\n', { mode: 0o755 });
  await writeFile(join(local, 'playfeel-probe'), '#!/bin/sh\nprintf "%s" "$*"\n', { mode: 0o755 });
  await symlink('/usr/bin/false', join(cwd, 'node'));
  const result = invoke('Playfeel.command', [], { PATH: cwd + ':/bin:/usr/bin', HOME: cwd, NVM_DIR: '' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'run --silent launch -- --desktop');
});

if (!windows) test('the Linux file manager opens an available terminal with the launcher as a separate argument', async t => {
  const { cwd, invoke } = await sandbox(t);
  await writeFile(join(cwd, 'x-terminal-emulator'), '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o755 });
  const result = invoke('Playfeel.sh', [], { PATH: cwd + ':/bin:/usr/bin', DISPLAY: ':0' });
  assert.equal(result.status, 0, result.stderr);
  const [option, shell, script, mode] = result.stdout.trim().split('\n');
  assert.deepEqual([option, shell, mode], ['-e', 'sh', 'desktop']);
  assert.ok(script.endsWith('/游感 & Playfeel/scripts/entry.sh'));
});
