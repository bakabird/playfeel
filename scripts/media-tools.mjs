import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, lstatSync, openSync, readSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import pins from './media-pins.json' with { type: 'json' };

const run = promisify(execFile);
const verified = new Map();
const home = resolve(import.meta.dirname, '..');
export const mediaVersion = '9.0.2';

export function mediaBuild(name, root = home, os = process.platform, arch = process.arch) {
  const platform = os + '-' + (os === 'win32' && arch === 'arm64' ? 'x64' : arch);
  const pin = pins[platform]?.[name];
  if (!pin) return;
  const file = name + (os === 'win32' ? '.exe' : '');
  const directory = join(root, '.cache', 'runtime', 'ffmpeg-' + mediaVersion, platform, name);
  const pkg = name + '-' + platform;
  const url = 'https://registry.npmjs.org/@seankit/' + pkg + '/-/' + pkg + '-' + mediaVersion + '.tgz';
  return { ...pin, file, directory, target: join(directory, file), url };
}

export function verifiedBinary(path, pin) {
  try {
    const info = lstatSync(path, { bigint: true });
    if (!info.isFile() || info.size !== BigInt(pin.binarySize)) return false;
    const key = [info.dev, info.ino, info.ctimeNs, info.mtimeNs, pin.binarySha256].join('/');
    if (verified.get(path) === key) return true;
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    const fd = openSync(path, 'r');
    try {
      let bytes;
      while ((bytes = readSync(fd, buffer))) hash.update(buffer.subarray(0, bytes));
    } finally {
      closeSync(fd);
    }
    if (hash.digest('hex') !== pin.binarySha256) return false;
    verified.set(path, key);
    return true;
  } catch {
    return false;
  }
}

export function mediaTool(name, root = home) {
  const override = process.env['TOTOLOOK_' + name.toUpperCase()];
  if (override) return /[\\/]/.test(override) ? resolve(override) : override;
  const build = mediaBuild(name, root);
  return build && verifiedBinary(build.target, build) ? build.target : name;
}

export async function toolStatus(name, file) {
  try {
    const args = name === 'ffmpeg' ? ['-hide_banner', '-encoders'] : ['-version'];
    const { stdout } = await run(file, args, { timeout: 10_000, windowsHide: true, killSignal: 'SIGKILL' });
    if (name === 'ffprobe') return stdout.includes('ffprobe version') ? 'ok' : name;
    return /\blibx264\b/.test(stdout) && /\baac\b/.test(stdout) ? 'ok' : 'encoders';
  } catch {
    return name;
  }
}

export async function mediaStatus(tools) {
  const [encoder, probe] = await Promise.all(['ffmpeg', 'ffprobe'].map(name => toolStatus(name, tools?.[name] ?? mediaTool(name))));
  return encoder === 'ffmpeg' ? encoder : probe === 'ok' ? encoder : probe;
}
