import { mediaStatus } from '../../scripts/media-tools.mjs';
import type { MediaCheck } from '../contracts.js';
import { config } from './config.js';
import { discoverModels } from './omp.js';

export function checkMedia(tools: Pick<typeof config, 'ffmpeg' | 'ffprobe'> = config): Promise<MediaCheck['media']> {
  return mediaStatus(tools);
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
