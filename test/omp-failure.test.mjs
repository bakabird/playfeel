import assert from 'node:assert/strict';
import test from 'node:test';
import { promptFailure } from '../dist/tuning/omp-failure.js';

test('provider failures retain status codes without exposing provider response bodies', () => {
  for (const [httpStatus, reason] of [[401, /认证/], [403, /权限/], [429, /受限/], [502, /网关/], [503, /暂不可用/], [504, /504/]]) {
    const result = promptFailure({ error: { httpStatus, message: 'PRIVATE_VALUE: connection lost' } });
    assert.deepEqual(result.failure, { kind: 'http', httpStatus });
    assert.match(result.message, reason);
    assert.doesNotMatch(result.message, /PRIVATE_VALUE/);
  }
});

test('WebSocket disconnect, explicit timeout, cancellation and unknown errors stay distinct', () => {
  const detail = 'server_error: ChatGPT: connection lost mid-reply (codex websocket: the connection went silent (no pong))';
  for (const error of [detail, { message: detail }, { cause: { code: 'ECONNRESET' } }]) {
    assert.equal(promptFailure({ error }).failure.kind, 'connection');
  }
  for (const error of [{ code: 'ETIMEDOUT' }, { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } }, { name: 'TimeoutError' }]) {
    assert.equal(promptFailure({ error }).failure.kind, 'timeout');
  }
  assert.equal(promptFailure({ status: 'aborted' }, detail).failure.kind, 'cancelled');
  const unknown = promptFailure({ error: { httpStatus: 2, message: 'unavailable PRIVATE_VALUE' } });
  assert.equal(unknown.failure.kind, 'unknown');
  assert.doesNotMatch(unknown.message, /PRIVATE_VALUE|登录|模型设置/);
});
