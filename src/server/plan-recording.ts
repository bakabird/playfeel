import { constants } from 'node:fs';
import { chmod, copyFile, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { recordingDigest } from './archive.js';
import { InputError } from './process.js';

export interface PlanRecording {
  path: string;
  sourceSha256: string;
  remove(): Promise<void>;
}

export async function pinRecording(directory: string, source: (directory: string) => Promise<string | undefined>,
  signal: AbortSignal): Promise<PlanRecording> {
  const path = join(directory, 'recording.mp4');
  const remove = () => rm(directory, { recursive: true, force: true });
  signal.throwIfAborted();
  try {
    const original = await source(directory);
    if (!original) throw new InputError('无法暂存本轮录像，请检查原片。');
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await copyFile(original, path, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL);
    await chmod(path, 0o400);
    const sourceSha256 = await recordingDigest(path, signal);
    signal.throwIfAborted();
    return { path, sourceSha256, remove };
  } catch (error) {
    await remove().catch(() => {});
    signal.throwIfAborted();
    if (error instanceof InputError) throw error;
    throw new InputError('无法暂存本轮录像，请检查原片。');
  }
}
