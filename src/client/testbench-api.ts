import { TESTBENCH_PATH } from '../contracts.js';
import { showLine } from './dom.js';
import { ApiError, fetchJson, isConnectionError, readJson, retryDelay } from './http.js';

export const loadError = '无法读取测试台数据。';
export const writeError = '无法保存测试台数据。';

export const errorLine = (target: HTMLElement, error: unknown) => showLine(target, error instanceof ApiError ? error.message : loadError);

export const shelfPath = (id: string) => '/shelves/' + encodeURIComponent(id);
export const read = <T>(path: string) => readJson<T>(TESTBENCH_PATH + path, loadError);
export const write = <T>(path: string, method: string, data?: unknown) => fetchJson<T>(TESTBENCH_PATH + path, writeError, {
  method, signal: AbortSignal.timeout(25_000),
  ...(data === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) }),
});

export async function submitJob(path: string, data: unknown) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await write(path, 'PUT', data);
    } catch (error) {
      if (!isConnectionError(error) || attempt === 3) throw error;
      await retryDelay(attempt);
    }
  }
}
