import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './server.mjs';

const cloud = { origin: 'https://example.github.io', password: 'test-access-password-only' };
test('cloud configuration fails closed without valid secrets and origin', () => {
  assert.throws(() => createApp({ cloud }));
  assert.throws(() => createApp({ key: 'test', cloud: { ...cloud, password: 'short' } }));
  assert.throws(() => createApp({ key: 'test', cloud: { ...cloud, origin: `${cloud.origin}/anran-toolbox` } }));
});

test('cloud CORS, password gate, upstream secret isolation and quota', async t => {
  let calls = 0;
  const server = createApp({ cloud, key: 'upstream-test-only', fetchUpstream: async (_url, options) => {
    calls++;
    assert.equal(options.headers.Authorization, 'Bearer upstream-test-only');
    const isEnglish = JSON.parse(options.body).messages[0].content.includes('中文到英文');
    const end = { choices: [{ delta: { content: isEnglish ? 'Hello' : 'Сайн' }, finish_reason: 'stop' }] };
    return new Response(`data: ${JSON.stringify(end)}\n\ndata: [DONE]\n\n`, { headers: { 'Content-Type': 'text/event-stream' } });
  } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const url = `http://127.0.0.1:${server.address().port}`;
  const endpoint = `${url}/api/translate`;
  const health = await fetch(`${url}/api/health`);
  assert.equal(health.status, 200);
  assert.equal(health.headers.get('x-anran-translation-targets'), 'mn, en');
  assert.equal((await fetch(`${url}/.env`)).status, 404);
  const options = await fetch(endpoint, { method: 'OPTIONS', headers: { Origin: cloud.origin } });
  assert.equal(options.status, 204);
  assert.equal(options.headers.get('access-control-allow-origin'), cloud.origin);
  const post = (password, origin = cloud.origin, target = 'mn') => fetch(endpoint, { method: 'POST', headers: {
    Origin: origin, 'Content-Type': 'application/json', ...(password && { Authorization: `Bearer ${password}` }),
  }, body: JSON.stringify({ text: '你好', target }) });
  const disallowed = await post(cloud.password, 'https://other.example');
  assert.equal(disallowed.status, 403);
  assert.equal(disallowed.headers.get('access-control-allow-origin'), null);
  assert.equal((await post()).status, 401);
  assert.equal((await post('wrong')).status, 401);
  assert.equal(calls, 0);
  for (let i = 0; i < 20; i++) {
    const valid = await post(cloud.password, cloud.origin, i === 0 ? 'en' : 'mn');
    assert.equal(valid.status, 200);
    const output = await valid.text();
    assert.match(output, /event: done/);
    assert.ok(output.includes(i === 0 ? 'Hello' : 'Сайн'));
    assert.doesNotMatch(output, /test-only|test-access-password/);
  }
  assert.equal((await post(cloud.password)).status, 429);
  assert.equal(calls, 20);
});
