import { mkdirSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function lockDataDirectory(historyPath: string) {
  const directory = dirname(resolve(historyPath));
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const lock = new DatabaseSync(join(realpathSync(directory), '.totolook-lock.sqlite'));
  try {
    lock.exec('PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE');
  } catch (error) {
    lock.close();
    if (typeof error === 'object' && error !== null && 'errcode' in error && (error.errcode === 5 || error.errcode === 6)) {
      throw new Error('这份游感数据正在使用。请停止当前实例，再切换 pub 或 dev。');
    }
    throw error;
  }
  process.once('exit', () => lock.close());
}
