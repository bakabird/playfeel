import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { discoverModels } from '../dist/tuning/omp.js';

async function fixture(t, body) {
  const dir = await mkdtemp(join(tmpdir(), 'playfeel models '));
  t.after(() => rm(dir, { force: true, recursive: true, maxRetries: 3 }));
  const script = join(dir, 'mock omp.mjs');
  await writeFile(script, `
    import assert from 'node:assert/strict';
    import { createInterface } from 'node:readline';
    const args = process.argv.slice(2);
    for (const option of ['--no-session', '--offline', '--no-tools', '--no-extensions', '--no-skills',
      '--no-context-files', '--no-lsp', '--no-title', '--no-ui']) assert.ok(args.includes(option));
    assert.equal(args[args.indexOf('--mode') + 1], 'rpc');
    assert.equal(args[args.indexOf('--only-mcp') + 1], '<none>');
    assert.ok(!args.includes('--model'));
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, type } = JSON.parse(line);
      assert.equal(type, 'get_available_models');
      const reply = fields => JSON.stringify({ type: 'response', id, success: true, ...fields });
      ${body}
    }
  `);
  return script;
}

test('OMP discovery only exposes distinct valid image and text model IDs from the matching RPC response', async t => {
  const path = await fixture(t, `
    console.error('private path');
    console.log('noise');
    console.log(reply({ id: 'different', data: { models: [] } }));
    const model = { provider: 'studio', id: 'group/visual', input: ['image', 'text'], token: 'secret' };
    const response = reply({ data: { private: 'hidden', models: [
      model, model, null, { ...model, id: 'only-image', input: ['image'] },
      { ...model, id: 'only-text', input: ['text'] }, { ...model, input: 'image,text' },
      { ...model, id: 'bad id' }, { ...model, id: 'etc/../file' }, { ...model, provider: 'bad/path' },
      { ...model, provider: 'studio-b', id: 'visual:v3' },
    ] } });
    process.stdout.write(response.slice(0, 35));
    setTimeout(() => console.log(response.slice(35)), 5);
  `);
  assert.deepEqual(await discoverModels(path), { status: 'ok', models: ['studio/group/visual', 'studio-b/visual:v3'] });
});

test('OMP discovery distinguishes an empty catalogue, a missing executable and unsupported RPC', async t => {
  const empty = await fixture(t, 'console.log(reply({ data: { models: [] } }));');
  const unsupported = await fixture(t, "console.log(reply({ success: false, error: 'private data' }));");
  const malformed = await fixture(t, 'console.log(reply({ data: {} }));');
  assert.deepEqual(await discoverModels(empty), { status: 'ok', models: [] });
  assert.deepEqual(await discoverModels(empty + '.missing'), { status: 'missing', models: [] });
  assert.deepEqual(await discoverModels(unsupported), { status: 'unavailable', models: [] });
  assert.deepEqual(await discoverModels(malformed), { status: 'unavailable', models: [] });
});

test('a stalled OMP cannot indefinitely block discovery', { timeout: 10_000 }, async t => {
  const stalled = await fixture(t, 'setInterval(() => {}, 30000);');
  assert.deepEqual(await discoverModels(stalled, 500), { status: 'unavailable', models: [] });
});
