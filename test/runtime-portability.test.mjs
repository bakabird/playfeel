import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { stopInstances } from '../dist/server/windows-runtime.js';
import { ompCommand, terminalCommand } from '../dist/tuning/omp-command.js';

async function sandbox(t) {
  const directory = await mkdtemp(join(tmpdir(), "游感 test's "));
  t.after(() => rm(directory, { force: true, recursive: true, maxRetries: 3 }));
  return directory;
}

test('OMP launches a JavaScript entry point directly without shims or shell expansion', async t => {
  const directory = await sandbox(t);
  const script = join(directory, '模型 $arg.mjs');
  await writeFile(script, "process.stdout.write(JSON.stringify(process.argv.slice(2)))");
  const [exe, ...args] = ompCommand(script);
  const values = ['--model', 'sample/model', 'x ; & $var', directory];
  const result = spawnSync(exe, [...args, ...values], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), values);
  assert.deepEqual(ompCommand('omp'), ['omp']);
  assert.deepEqual(ompCommand('omp.exe'), ['omp.exe']);
  assert.deepEqual(ompCommand('./my tools/omp.exe'), [resolve('my tools/omp.exe')]);
});

test('PowerShell replay commands quote paths, scope variables and restore the previous environment', () => {
  const argv = [String.raw`C:\Program Files\node.exe`, "C:\\User's data\\游感.mjs", '--mode'];
  const env = { TOTOLOOK_OMP: "C:\\Tools & Notes\\$literal's\\omp.exe" };
  const command = terminalCommand(argv, env, 'ask', 'win32');
  assert.ok(command.includes("& 'C:\\Program Files\\node.exe' 'C:\\User''s data\\游感.mjs' '--mode' ask"));
  assert.ok(command.includes("$env:TOTOLOOK_OMP='C:\\Tools & Notes\\$literal''s\\omp.exe'"));
  assert.ok(command.includes('finally { $env:TOTOLOOK_OMP = $old_TOTOLOOK_OMP }'));
  assert.equal(terminalCommand(['omp', '--resume', 'report 1'], {}, undefined, 'win32'), "& 'omp' '--resume' 'report 1'");
});

test('the host shell runs the replay command without expanding the original values', async t => {
  const directory = await sandbox(t);
  const script = join(directory, 'model.mjs');
  await writeFile(script, "process.stdout.write(JSON.stringify([process.env.TOTOLOOK_OMP, ...process.argv.slice(2)]))");
  const arg = "literal $a and 'quotes' ; (&)";
  const command = terminalCommand([process.execPath, script, arg], { TOTOLOOK_OMP: arg }, 'original');
  const windows = process.platform === 'win32';
  const result = windows
    ? spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { encoding: 'utf8' })
    : spawnSync('/bin/sh', ['-c', command], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), [arg, arg, 'original']);
});

test('Windows stop requests only reach registered instances of the selected user and project', async t => {
  const directory = await sandbox(t);
  const own = join(directory, 'my project');
  const other = join(directory, 'other project');
  const module = new URL('../dist/server/windows-runtime.js', import.meta.url).href;
  for (const project of [own, other]) {
    await mkdir(join(project, 'dist/server'), { recursive: true });
    await writeFile(join(project, 'dist/server/index.js'), `
      import { listenForStop } from ${JSON.stringify(module)};
      const timer = setTimeout(() => process.exit(1), 15000);
      listenForStop(${JSON.stringify(directory)}, () => clearTimeout(timer));
      process.stdout.write('ready');
    `);
  }
  const previous = process.env.LOCALAPPDATA;
  t.after(() => {
    if (previous === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = previous;
  });
  process.env.LOCALAPPDATA = join(directory, 'my local data');
  async function launch(root, local = process.env.LOCALAPPDATA) {
    const child = spawn(process.execPath, ['dist/server/index.js'], {
      cwd: root, env: { ...process.env, LOCALAPPDATA: local }, stdio: ['ignore', 'pipe', 'inherit'],
    });
    const exit = once(child, 'exit');
    t.after(async () => {
      if (child.exitCode === null && !child.signalCode) child.kill();
      await exit;
    });
    const result = await Promise.race([once(child.stdout, 'data'), exit]);
    assert.equal(String(result[0]), 'ready');
    return { child, exit };
  }
  const a = await launch(own);
  const b = await launch(own);
  const separate = await launch(other);
  const secondUser = await launch(own, join(directory, 'other local data'));
  assert.equal(await stopInstances(own), 2);
  assert.equal(await stopInstances(own), 0);
  assert.equal((await a.exit)[0], 0);
  assert.equal((await b.exit)[0], 0);
  assert.equal(separate.child.exitCode, null);
  assert.equal(secondUser.child.exitCode, null);
  assert.equal(await stopInstances(other), 1);
  process.env.LOCALAPPDATA = join(directory, 'other local data');
  assert.equal(await stopInstances(own), 1);
  assert.equal((await separate.exit)[0], 0);
  assert.equal((await secondUser.exit)[0], 0);
});
