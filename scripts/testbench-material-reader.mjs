import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { hasBatchSelectors } from '../src/tuning/frame-selectors.mjs';

const pageSize = 36_000;

function characterStart(bytes, index) {
  while (index > 0 && (bytes[index] & 0xc0) === 0x80) index--;
  return index;
}

async function readPage(file, size, page, signal) {
  const pages = Math.ceil(size / pageSize);
  if (page > pages) return;
  const start = (page - 1) * pageSize;
  const offset = Math.max(0, start - 3);
  const end = Math.min(size, start + pageSize);
  const bytes = Buffer.alloc(Math.min(size, end + 1) - offset);
  let length = 0;
  while (length < bytes.length) {
    signal?.throwIfAborted();
    const { bytesRead } = await file.read(bytes, length, bytes.length - length, offset + length);
    if (!bytesRead) throw new Error();
    length += bytesRead;
  }
  const text = bytes.toString('utf8', characterStart(bytes, start - offset), characterStart(bytes, end - offset));
  return { text, pages };
}

export function createMaterialReader(directory, manifest) {
  if (manifest === undefined) return;
  const paths = JSON.parse(manifest);
  if (!Array.isArray(paths) || !paths.includes('INDEX.md') || paths.some(path => typeof path !== 'string'
    || /^materials\/(?:con|prn|aux|nul|com\d|lpt\d)\./i.test(path)
    || !/^(?:INDEX\.md|materials\/[A-Za-z0-9_-]+\.(?:md|json))$/.test(path))) {
    throw new Error('本次运行的物料目录无效。');
  }
  const allowed = new Set(paths);

  async function load(path, page, signal) {
    try {
      if (!(await lstat(directory)).isDirectory()) throw new Error();
      const root = await realpath(directory);
      if (path !== 'INDEX.md' && !(await lstat(join(root, 'materials'))).isDirectory()) throw new Error();
      const target = join(root, path);
      const expected = await lstat(target, { bigint: true });
      if (!expected.isFile() || expected.nlink !== 1n) throw new Error();
      const file = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      try {
        const opened = await file.stat({ bigint: true });
        if (!opened.isFile() || opened.dev !== expected.dev || opened.ino !== expected.ino || await realpath(target) !== target) throw new Error();
        return await readPage(file, Number(opened.size), page, signal);
      } finally {
        await file.close();
      }
    } catch {
      signal?.throwIfAborted();
      throw new Error('无法读取选定的本次运行物料。');
    }
  }

  return {
    has: path => allowed.has(path),
    async read(input, signal) {
      const { path, page = 1 } = input;
      if (!allowed.has(path)) throw new Error('请使用 INDEX.md 中的物料相对路径。');
      if (hasBatchSelectors(input)) throw new Error('物料不支持录像取帧参数。');
      if (!Number.isSafeInteger(page) || page < 1) throw new Error('物料页码从 1 开始。');
      const result = await load(path, page, signal);
      if (!result) throw new Error('所选物料页没有内容。');
      const { text, pages } = result;
      const content = [{ type: 'text', text }];
      if (page < pages) content.push({ type: 'text', text: `\n物料共 ${pages} 页。使用原路径和 page=${page + 1} 继续读取。` });
      return { content, details: { totolookMaterial: { path, page, pages } } };
    },
    result(event) {
      const material = event.details?.totolookMaterial;
      const path = material?.path ?? event.input?.path;
      if (event.toolName !== 'read' || !allowed.has(path)) return;
      const success = !event.isError && Boolean(material && event.content?.some(item => item.type === 'text' && item.text));
      return { type: 'totolook_material_read', path, success, callId: event.toolCallId,
        ...(success ? { page: material.page, pages: material.pages } : {}) };
    },
  };
}
