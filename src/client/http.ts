import { MODEL_THINKING_LEVELS_PATH } from '../contracts.js';
import type { ModelCapabilities } from '../contracts.js';

export class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export function requestId() {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

export async function fetchJson<T>(endpoint: string, fallback: string, init?: RequestInit): Promise<T> {
  const response = await fetch(endpoint, init);
  if (!response.ok) {
    const value = await response.json().catch(() => undefined);
    throw new ApiError(value?.error || fallback, response.status);
  }
  return await response.json() as T;
}

export function retryDelay(attempt: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal?.throwIfAborted();
    const delay = Math.min(12_000, 500 * 2 ** (attempt - 1));
    const wake = () => {
      cleanup();
      resolve();
    };
    const timer = typeof navigator !== 'undefined' && !navigator.onLine
      ? undefined : setTimeout(wake, delay * (.8 + Math.random() * .2));
    function cleanup() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (typeof window !== 'undefined') window.removeEventListener('online', wake);
    }
    function abort() {
      cleanup();
      reject(signal?.reason);
    }
    if (typeof window !== 'undefined') window.addEventListener('online', wake, { once: true });
    signal?.addEventListener('abort', abort, { once: true });
  });
}

export function isConnectionError(error: unknown) {
  return error instanceof TypeError || (error instanceof Error && error.name === 'TimeoutError')
    || (error instanceof ApiError && [408, 429, 502, 503, 504].includes(error.status));
}

export async function readJson<T>(endpoint: string, fallback: string, signal?: AbortSignal) {
  for (let attempt = 1; ; attempt++) {
    try {
      const timeout = AbortSignal.timeout(20_000);
      return await fetchJson<T>(endpoint, fallback, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    } catch (error) {
      signal?.throwIfAborted();
      if (!isConnectionError(error) || attempt >= 5) throw error;
      await retryDelay(attempt, signal);
    }
  }
}

export function modelCapabilities(modelId: string, signal?: AbortSignal) {
  const endpoint = MODEL_THINKING_LEVELS_PATH + '?' + new URLSearchParams({ modelId });
  return fetchJson<ModelCapabilities>(endpoint, 'OMP 无法读取此模型的能力。请检查模型 ID 和 OMP 配置。', { signal });
}
