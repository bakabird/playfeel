import { record } from './record.js';

export type OmpFailure = { kind: 'http'; httpStatus: number }
  | { kind: 'timeout' | 'cancelled' | 'configuration' | 'invalid-output' | 'connection' | 'unknown' };

const disconnected = /connection (?:lost|reset|closed|went silent)|websocket.*(?:closed|disconnect|no pong)|socket hang up|(?:ECONNRESET|EPIPE|UND_ERR_SOCKET)\b/i;
const timedOut = /\b(?:ETIMEDOUT|UND_ERR_(?:CONNECT|HEADERS|BODY)_TIMEOUT|TimeoutError)\b|(?:request|connection|keepalive).*?timed out/i;

function httpMessage(status: number, detail: string) {
  switch (status) {
    case 401: return '模型认证失败（HTTP 401），请检查 OMP 登录状态或凭据。';
    case 403: return '模型访问被拒绝（HTTP 403），请检查模型权限。';
    case 429: return '模型请求受限，请稍后重试。';
    case 502: return /keepalive.*timed out/i.test(detail)
      ? '模型连接保活超时（HTTP 502），请稍后重试。' : '模型网关返回 HTTP 502，请稍后重试。';
    case 503: return '模型服务暂不可用（HTTP 503），请稍后重试。';
    default: return '模型请求失败（HTTP ' + status + '）。';
  }
}

export function promptFailure(frame: Record<string, unknown>, lastError?: string): { message: string; failure: OmpFailure } {
  const error = record(frame.error);
  const cause = record(error?.cause);
  const detail = [frame.error, error?.message, error?.errorMessage, error?.code, error?.name, cause?.message, cause?.code, frame.errorMessage, lastError]
    .filter((part): part is string => typeof part === 'string').map(part => part.slice(0, 2048)).join('\n');
  const httpStatus = [error?.httpStatus, error?.statusCode, error?.status, cause?.httpStatus]
    .find((value): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 400 && value <= 599);
  if (httpStatus !== undefined) return { message: httpMessage(httpStatus, detail), failure: { kind: 'http', httpStatus } };
  if (frame.status === 'aborted' || frame.status === 'cancelled') return { message: 'OMP 请求已取消。', failure: { kind: 'cancelled' } };
  if (disconnected.test(detail)) return { message: '模型连接中断，请检查网络或网关后重试。', failure: { kind: 'connection' } };
  if (timedOut.test(detail)) return { message: '模型请求超时，请稍后重试。', failure: { kind: 'timeout' } };
  return { message: '模型请求失败，未能确定原因。请查看 OMP 会话记录。', failure: { kind: 'unknown' } };
}
