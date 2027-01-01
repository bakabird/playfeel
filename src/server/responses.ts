import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { brotliCompress, constants, createGzip, gzip } from 'node:zlib';

const compressBrotli = promisify(brotliCompress);
const compressGzip = promisify(gzip);
const importPath = /(?<=\bfrom ['"])(?:\.\/|\.\.\/)([\w-]+\.js)(?=['"])/g;
const versioned = (path: string, version: string) => path + '?v=' + version;

export function encoding(res: ServerResponse, available: readonly string[]) {
  const choices = new Map(res.req.headers['accept-encoding']?.toLowerCase().split(',').map(item => {
    const [name, quality] = item.trim().split(/\s*;\s*q=/);
    const weight = quality === undefined ? 1 : Number(quality);
    return [name, weight >= 0 && weight <= 1 ? weight : 0];
  }));
  const weight = (name: string) => choices.get(name) ?? choices.get('*') ?? 0;
  return available.filter(name => weight(name) > 0).sort((a, b) => weight(b) - weight(a))[0];
}

function write(res: ServerResponse, status: number, type: string, content: Buffer, codec?: string) {
  if (codec) res.setHeader('Content-Encoding', codec);
  res.writeHead(status, { 'Content-Type': type, 'Content-Length': content.length });
  res.end(res.req.method === 'HEAD' ? undefined : content);
}

export function respond(res: ServerResponse, type: string, value: string | Buffer, status = 200) {
  const content = Buffer.isBuffer(value) ? value : Buffer.from(value);
  if (content.length >= 1024 && /^(text\/|application\/json)/.test(type)) {
    res.setHeader('Vary', 'Accept-Encoding');
    if (encoding(res, ['gzip'])) {
      gzip(content, { level: 3 }, (error, compressed) => {
        if (!res.destroyed) write(res, status, type, error ? content : compressed, error ? undefined : 'gzip');
      });
      return;
    }
  }
  write(res, status, type, content);
}

export async function serveWasm(res: ServerResponse, path: string, size: number) {
  const compressed = encoding(res, ['gzip']) === 'gzip';
  res.writeHead(200, {
    'Cache-Control': 'private, max-age=31536000, immutable',
    'Content-Type': 'application/wasm', 'Vary': 'Accept-Encoding',
    ...(compressed ? { 'Content-Encoding': 'gzip' } : { 'Content-Length': size }),
  });
  if (res.req.method === 'HEAD') res.end();
  else if (compressed) await pipeline(createReadStream(path), createGzip({ level: 4 }), res);
  else await pipeline(createReadStream(path), res);
}

type Asset = { type: string; original: Buffer; etag: string; br?: Buffer; gzip?: Buffer; imports: string[]; vendor?: boolean };

export async function loadAssets(root: string, files: ReadonlyMap<string, { file: string; type: string; vendor?: boolean }>) {
  const sources = await Promise.all([...files].map(async ([path, { file, type, vendor }]) => ({
    path, type, vendor, original: await readFile(join(root, file)),
  })));
  const hash = createHash('sha256');
  for (const { path, original } of sources) hash.update(path).update(original);
  const version = hash.digest('hex').slice(0, 16);
  const assets = new Map(await Promise.all(sources.map(async ({ path, type, vendor, original }) => {
    const imports: string[] = [];
    if (!vendor && type.startsWith('application/javascript')) {
      const source = original.toString().replace(importPath, (_, name: string) => {
        const dependency = '/' + name;
        if (!files.has(dependency)) throw new Error('找不到前端模块 ' + dependency);
        imports.push(dependency);
        return versioned(dependency, version);
      });
      original = Buffer.from(source);
    }
    const etag = 'W/"' + createHash('sha256').update(original).digest('hex').slice(0, 24) + '"';
    const asset: Asset = { type, original, etag, imports, vendor };
    if (original.length >= 512 && /^(application\/javascript|text\/css)/.test(type)) {
      [asset.br, asset.gzip] = await Promise.all([
        compressBrotli(original, { params: { [constants.BROTLI_PARAM_QUALITY]: 6 } }),
        compressGzip(original, { level: 6 }),
      ]);
    }
    return [path, asset] as const;
  })));

  return {
    markup(html: string, entry: string) {
      const imports = new Set<string>();
      function collect(path: string) {
        if (imports.has(path)) return;
        imports.add(path);
        for (const dependency of assets.get(path)?.imports ?? []) collect(dependency);
      }
      collect(entry);
      const links = [...imports].map(path => `  <link rel="modulepreload" href="${path}">`).join('\n');
      return html.replace('  <script src=', links + '\n  <script src=')
        .replace(/((?:src|href)=")(\/[^"?]+)(?=")/g, (attribute, start: string, path: string) =>
          assets.has(path) ? start + versioned(path, version) : attribute);
    },

    serve(res: ServerResponse, url: URL) {
      const asset = assets.get(url.pathname);
      if (!asset) return false;
      res.setHeader('Cache-Control', asset.vendor || url.searchParams.get('v') === version
        ? 'private, max-age=31536000, immutable' : 'private, no-cache');
      res.setHeader('ETag', asset.etag);
      if (asset.br) res.setHeader('Vary', 'Accept-Encoding');
      if (res.req.headers['if-none-match']?.split(/\s*,\s*/).some(tag => tag === '*' || tag === asset.etag)) {
        res.writeHead(304).end();
        return true;
      }
      const codec = asset.br ? encoding(res, ['br', 'gzip']) : undefined;
      write(res, 200, asset.type, codec === 'br' ? asset.br! : codec === 'gzip' ? asset.gzip! : asset.original, codec);
      return true;
    },
  };
}
