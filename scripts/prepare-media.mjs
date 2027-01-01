import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { mediaBuild, mediaTool, mediaVersion, toolStatus, verifiedBinary } from './media-tools.mjs';

const run = promisify(execFile);
const tar = process.platform === 'win32' ? join(process.env.SystemRoot, 'System32', 'tar.exe') : '/usr/bin/tar';

async function downloadPackage(name, { url, size, sha256 }, archive, report) {
  const controller = new AbortController();
  const idle = setTimeout(() => controller.abort(), 60_000);
  try {
    const response = await fetch(url, { redirect: 'error', signal: controller.signal });
    if (!response.ok || !response.body) throw new Error('下载失败，HTTP ' + response.status);
    const hash = createHash('sha256');
    let received = 0;
    let previous = 0;
    await pipeline(response.body, async function* (body) {
      for await (const chunk of body) {
        idle.refresh();
        received += chunk.length;
        if (received > size) throw new Error('下载包超过预期大小。');
        hash.update(chunk);
        const progress = Math.floor(received / size * 100);
        if (progress >= previous + 20) {
          previous = progress;
          report(name + ' · ' + progress + '%');
        }
        yield chunk;
      }
    }, createWriteStream(archive, { flags: 'wx', mode: 0o600 }));
    if (received !== size || hash.digest('hex') !== sha256) throw new Error('下载包 SHA-256 校验失败。');
  } finally {
    clearTimeout(idle);
  }
}

export async function installMediaTool(name, build, report = console.log) {
  if (!build) throw new Error('当前系统或架构没有预设下载包。');
  const { directory, file, target, size } = build;
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const stage = await mkdtemp(join(directory, '.install-'));
  try {
    const archive = join(stage, 'tool.tgz');
    report('正在下载 ' + name + ' ' + mediaVersion + ' · ' + Math.ceil(size / 1024 ** 2) + ' MiB · registry.npmjs.org');
    try {
      await downloadPackage(name, build, archive, report);
    } catch (error) {
      if (!(error instanceof TypeError || error.name === 'AbortError' || error.cause?.code)) throw error;
      report(name + ' 连接中断，正在重试…');
      await rm(archive, { force: true });
      await downloadPackage(name, build, archive, report);
    }
    await run(tar, ['-xzf', 'tool.tgz', 'package/bin/' + file, 'package/LICENSE', 'package/BUILDINFO.json'], {
      cwd: stage, windowsHide: true, timeout: 90_000,
      env: process.platform === 'win32' ? process.env : { ...process.env, PATH: '/usr/bin:/bin' },
    });
    const binary = join(stage, 'package', 'bin', file);
    if (!verifiedBinary(binary, build)) throw new Error('可执行文件 SHA-256 校验失败。');
    if (process.platform !== 'win32') await chmod(binary, 0o700);
    if (await toolStatus(name, binary) !== 'ok') throw new Error('下载的工具无法运行或缺少所需编码器。');
    for (const note of ['LICENSE', 'BUILDINFO.json']) await copyFile(join(stage, 'package', note), join(directory, note));
    await rename(binary, target);
    report(name + ' 校验通过，保存在项目的 .cache/runtime 目录。');
  } finally {
    await rm(stage, { recursive: true, force: true, maxRetries: 3 });
  }
}

export async function prepareMedia({ root, report = console.log, download = process.env.PLAYFEEL_SKIP_MEDIA_DOWNLOAD !== '1' } = {}) {
  const statuses = await Promise.all(['ffmpeg', 'ffprobe'].map(async name => {
    const path = mediaTool(name, root);
    const status = await toolStatus(name, path);
    if (status === 'ok' || !download) return status;
    const key = 'TOTOLOOK_' + name.toUpperCase();
    if (process.env[key]) {
      report('请检查指定的 ' + key + ' 或清除该变量后重试。');
      return status;
    }
    try {
      await installMediaTool(name, mediaBuild(name, root), report);
      return 'ok';
    } catch (error) {
      report(name + ' 准备失败。' + (error.cause?.code ?? error.message));
      return status;
    }
  }));
  return statuses.find(status => status !== 'ok') ?? 'ok';
}
