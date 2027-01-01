import { spawn } from 'node:child_process';
import { resolve, join } from 'node:path';
import { promptfooAssertion, promptfooProjectEnv, promptfooProvider } from '../../dist/tuning/promptfoo.js';

export const repository = resolve(import.meta.dirname, '../..');
export const historyPath = resolve(repository, process.env.TOTOLOOK_HISTORY_PATH || '.cache/history.sqlite');

export function videoCase(video, path, providers, assertions) {
  return { description: video.alias || video.fileName || video.id, providers, vars: { material: video.id },
    metadata: { video: path, materialVideo: video }, assert: assertions };
}

export function videoAssertion(scorers, { scorer, questions }, threshold, directory) {
  const definition = scorers.find(item => item.name === scorer);
  if (!definition) throw Error('找不到打分器 ' + scorer);
  return promptfooAssertion({ ...definition, questions }, threshold, directory);
}

export function videoProvider({ id, model }, { system, testId, values }, directory) {
  return promptfooProvider(id, model, system, directory, testId ? { testId, values } : undefined);
}

export function evaluate(filename, { output, signal, onSpawn } = {}) {
  const cli = join(repository, 'node_modules/promptfoo/dist/src/entrypoint.js');
  const args = ['eval', '-c', filename, '--no-cache', '--max-concurrency', '1'];
  if (output) args.push('--output', output, '--no-table', '--no-progress-bar', '--no-share');
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const child = spawn(process.execPath, [cli, ...args], {
      cwd: repository, stdio: ['ignore', output ? 2 : 'inherit', 'inherit'],
      env: { ...promptfooProjectEnv(historyPath), PROMPTFOO_DISABLE_UPDATE: 'true',
        ...(output ? { PROMPTFOO_DISABLE_TELEMETRY: 'true', PROMPTFOO_FAILED_TEST_EXIT_CODE: '100', PROMPTFOO_PASS_RATE_THRESHOLD: '100',
          PROMPTFOO_STRIP_RESPONSE_OUTPUT: 'false', PROMPTFOO_STRIP_METADATA: 'false',
          PROMPTFOO_STRIP_GRADING_RESULT: 'false', PROMPTFOO_SHORT_CIRCUIT_TEST_FAILURES: 'false' } : {}) },
    });
    const cancel = () => child.kill('SIGINT');
    let spawnError;
    signal?.addEventListener('abort', cancel, { once: true });
    child.on('error', reject);
    child.on('close', (code, killedBy) => {
      signal?.removeEventListener('abort', cancel);
      if (spawnError) reject(spawnError);
      else resolve({ code, signal: killedBy });
    });
    try {
      if (child.pid) onSpawn?.(child.pid);
    } catch (error) {
      spawnError = error;
      cancel();
    }
  });
}
