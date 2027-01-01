import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { MediaCheck } from '../contracts.js';
import { config } from './config.js';
import { discoverModels } from './omp.js';

const run = promisify(execFile);
const options = { timeout: 6000, windowsHide: true, killSignal: 'SIGKILL' } as const;

export async function checkMedia(tools: Pick<typeof config, 'ffmpeg' | 'ffprobe'> = config): Promise<MediaCheck['media']> {
  const [encoders, probe] = await Promise.allSettled([
    run(tools.ffmpeg, ['-hide_banner', '-encoders'], options),
    run(tools.ffprobe, ['-version'], options),
  ]);
  if (encoders.status === 'rejected') return 'ffmpeg';
  if (probe.status === 'rejected' || !probe.value.stdout.includes('ffprobe version')) return 'ffprobe';
  const { stdout } = encoders.value;
  return /\blibx264\b/.test(stdout) && /\baac\b/.test(stdout) ? 'ok' : 'encoders';
}

async function inspect(): Promise<MediaCheck> {
  const { platform } = process;
  return { platform: platform === 'darwin' || platform === 'win32' || platform === 'linux' ? platform : 'other',
    media: await checkMedia() };
}

function share<T>(run: () => Promise<T>) {
  let pending: Promise<T> | undefined;
  return () => pending ??= run().finally(() => { pending = undefined; });
}

export const checkSetup = share(inspect);
export const checkModels = share(() => discoverModels(config.omp));
