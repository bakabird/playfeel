import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);

export function run(command: string, args: string[], signal: AbortSignal, timeout: number) {
  return exec(command, args, {
    signal,
    timeout,
    maxBuffer: 12 * 1024 * 1024,
    encoding: 'utf8',
  });
}

export class InputError extends Error {}

export { parseRecord, record } from '../tuning/record.js';
