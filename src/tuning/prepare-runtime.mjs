import { copyFile, mkdir } from 'node:fs/promises';
const target = new URL('./scripts/', import.meta.url);
await mkdir(target, { recursive: true });
await copyFile(new URL('../../scripts/omp-video-read.mjs', import.meta.url), new URL('omp-video-read.mjs', target));
