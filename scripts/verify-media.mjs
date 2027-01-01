import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { mediaBuild, mediaStatus, mediaTool, verifiedBinary } from './media-tools.mjs';
import { prepareMedia } from './prepare-media.mjs';

for (const name of ['TOTOLOOK_FFMPEG', 'TOTOLOOK_FFPROBE', 'PLAYFEEL_SKIP_MEDIA_DOWNLOAD']) delete process.env[name];
process.env.PATH = join(import.meta.dirname, 'without-system-media');
assert.equal(await prepareMedia(), 'ok');
for (const name of ['ffmpeg', 'ffprobe']) {
  const build = mediaBuild(name);
  assert.equal(mediaTool(name), build.target);
  assert.ok(verifiedBinary(build.target, build));
  assert.match(await readFile(join(build.directory, 'LICENSE'), 'utf8'), /GNU GENERAL PUBLIC LICENSE/i);
  JSON.parse(await readFile(join(build.directory, 'BUILDINFO.json'), 'utf8'));
}
globalThis.fetch = () => assert.fail('A valid private installation should work offline.');
assert.equal(await prepareMedia(), 'ok');
assert.equal(await mediaStatus(), 'ok');
console.log('Verified downloaded tools and offline reuse on ' + process.platform + ' ' + process.arch);
