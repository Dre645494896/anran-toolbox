import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createReviewHandler } from './review-api.mjs';
import { readSse } from './sse.mjs';

const standards = { version: 'timeout', notes: '', rules: [{ id: 'TEST', text: 'check', appliesTo: 'sample', required: true, source: 'fictitious', excerpt: '' }] };

async function fixture(t, options = {}) {
  const cloud = { origin: 'https://sample.github.io' };
  const handler = createReviewHandler({ key: 'mock-only', cloud, review: { standards, password: 'sample-review-password-123' }, ...options });
  const server = createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return (signal, text = '测试') => {
    const body = new FormData();
    body.set('meta', JSON.stringify({ text, history: [] }));
    return fetch(`http://127.0.0.1:${server.address().port}/api/review`, { method: 'POST', body, headers: { Origin: cloud.origin, Authorization: 'Bearer sample-review-password-123' }, signal });
  };
}

const waitForAbort = signal => new Promise((_, reject) => {
  if (signal.aborted) reject(signal.reason);
  else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
});

test('review time to first model content is bounded, with a safe incomplete status', async t => {
  const request = await fixture(t, { firstTimeout: 30, fetchUpstream: (_, { signal }) => waitForAbort(signal) });
  const response = await request();
  const result = [];
  for await (const frame of readSse(response.body)) result.push(frame);
  assert.equal(result.at(-1).event, 'error');
  assert.match(result.at(-1).data, /超时/);
});

test('review allows one in-flight request, and disconnect aborts its upstream', async t => {
  let started, ended;
  const waiting = new Promise(resolve => { started = resolve; });
  const stopped = new Promise(resolve => { ended = resolve; });
  const request = await fixture(t, { fetchUpstream: (_, { signal }) => {
    started();
    return waitForAbort(signal).finally(ended);
  } });
  const controller = new AbortController();
  const response = await request(controller.signal);
  await waiting;
  assert.equal((await request()).status, 429);
  controller.abort();
  await stopped;
  await assert.rejects(response.text(), { name: 'AbortError' });
});

test('review fixed-window quota rejects the seventh authorized request', async t => {
  const request = await fixture(t);
  for (let i = 0; i < 6; i++) {
    // No upstream invocation; this multipart request still consumes a dedicated review slot.
    const res = await request(undefined, '');
    assert.equal(res.status, 400);
    await res.text();
  }
  assert.equal((await request(undefined, '')).status, 429);
});
