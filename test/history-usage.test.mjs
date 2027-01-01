import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { loadUsageOnOpen } from '../dist/client/history-usage.js';

function toggle(panel, open) {
  panel.open = open;
  panel.dispatchEvent(new Event('toggle'));
}

test('usage panels retry unavailable reads and refresh active attempts until the first settled response', async () => {
  for (const status of ['complete', 'failed', 'interrupted']) {
    const panel = new EventTarget();
    const replies = [undefined, 'running', 'saving', status];
    let calls = 0;
    loadUsageOnOpen(panel, async () => replies[calls++]);
    for (let i = 0; i < 5; i++) {
      toggle(panel, true);
      await setImmediate();
      toggle(panel, false);
      assert.equal(calls, Math.min(i + 1, 4));
    }
  }
});

test('rapidly reopening a usage panel shares the in-flight request, a new panel loads independently', async () => {
  const panel = new EventTarget();
  const pending = Promise.withResolvers();
  let calls = 0;
  const load = () => {
    calls++;
    return pending.promise;
  };
  loadUsageOnOpen(panel, load);
  toggle(panel, true);
  toggle(panel, false);
  toggle(panel, true);
  assert.equal(calls, 1);
  pending.resolve('complete');
  await setImmediate();
  toggle(panel, false);
  toggle(panel, true);
  assert.equal(calls, 1);
  const fresh = new EventTarget();
  loadUsageOnOpen(fresh, load);
  toggle(fresh, true);
  assert.equal(calls, 2);
});
