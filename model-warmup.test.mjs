import test from 'node:test';
import assert from 'node:assert/strict';
import { createModelWarmup } from './model-warmup.mjs';

test('warmup coalesces, uses no user data and yields to a real request', async () => {
  let calls = 0, signal, payload;
  const warm = createModelWarmup({ key: 'mock', fetchUpstream: async (_, options) => {
    calls++; signal = options.signal; payload = JSON.parse(options.body);
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  } });
  warm.start(); warm.start();
  assert.equal(calls, 1);
  assert.equal(payload.model, 'gpt-6-luna');
  assert.deepEqual(payload.messages, [{ role: 'user', content: 'Reply only OK.' }]);
  warm.yieldToUser();
  assert.equal(signal.aborted, true);
  await Promise.resolve();
  warm.start();
  assert.equal(calls, 1);
});

test('warmup never calls upstream without configuration', () => {
  createModelWarmup({ fetchUpstream: () => assert.fail('No key') }).start();
});
