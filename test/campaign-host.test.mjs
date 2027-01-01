import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

const run = promisify(execFile);
const python = process.env.TOTOLOOK_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');

test('campaign helpers select local voices and fonts without requiring macOS tools', async t => {
  const script = `
import json
from unittest.mock import patch
import host

def sample(platform, font, **env):
    with patch.object(host.sys, "platform", platform), patch.dict(host.os.environ, env, clear=True):
        with patch.object(host.Path, "is_file", lambda path: path.name == font):
            file, args = host.narration(4, False)
            return [host.chinese_font().name, str(file), list(map(str, args))]

print(json.dumps([
    sample("darwin", "PingFang.ttc"),
    sample("linux", "NotoSansCJK-Regular.ttc"),
    sample("win32", "msyh.ttc"),
    sample("darwin", "", TOTOLOOK_CAMPAIGN_FONT="custom.ttf", TOTOLOOK_ESPEAK="custom voice"),
]))
`;
  const cwd = join(import.meta.dirname, '../scripts/campaign');
  let result;
  try {
    result = await run(python, ['-B', '-c', script], { cwd });
  } catch (error) {
    if (error.code === 'ENOENT') return t.skip('Python is an optional campaign dependency');
    throw error;
  }
  const [mac, linux, windows, override] = JSON.parse(result.stdout);
  assert.deepEqual(mac, ['PingFang.ttc', 'speech-4.aiff', ['/usr/bin/say', '-v', 'Tingting', '-r', '207', '-o', 'speech-4.aiff']]);
  const voice = ['espeak-ng', '-v', 'cmn', '-s', '165', '-b', '1', '-w', 'speech-4.wav', '--stdin'];
  assert.deepEqual(linux, ['NotoSansCJK-Regular.ttc', 'speech-4.wav', voice]);
  assert.deepEqual(windows, ['msyh.ttc', 'speech-4.wav', voice]);
  assert.deepEqual(override, ['custom.ttf', 'speech-4.wav', ['custom voice', ...voice.slice(1)]]);
});
