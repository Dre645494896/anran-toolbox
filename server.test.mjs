import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './server.mjs';
import { readSse } from './sse.mjs';

const encoder = new TextEncoder();
const frame = (content, finish_reason = null) => `data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason }] })}\r\n\r\n`;
const end = 'data: [DONE]\r\n\r\n';
const headers = { 'Content-Type': 'text/event-stream' };
const stream = text => new Response(new ReadableStream({ start(controller) {
  const bytes = encoder.encode(text);
  for (let offset = 0; offset < bytes.length; offset += 3) controller.enqueue(bytes.slice(offset, offset + 3));
  controller.close();
} }), { headers });

async function app(t, fetchUpstream, overrides = {}) {
  const server = createApp({ key: 'test-only-key', fetchUpstream, ...overrides });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const url = `http://127.0.0.1:${server.address().port}`;
  return { url, translate: (text, origin = url) => fetch(`${url}/api/translate`, {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ text }),
  }) };
}

async function events(response) {
  const result = [];
  for await (const { event, data } of readSse(response.body)) result.push([event, JSON.parse(data)]);
  return result;
}

test('sends fixed endpoint and separate instructions, then relays fragmented Mongolian SSE', async t => {
  const text = '人参百龄因和百龄因。\nPLANT STEM CELLS、plant CELL。安然无恙，25 克。';
  let call;
  const { translate } = await app(t, (url, options) => {
    call = { url, options };
    return stream(frame('Ультрагинс\n') + frame('УРГАМЛЫН ҮҮДЭЛ ') + frame('ЭС') + frame(undefined, 'stop') + end);
  });
  const response = await translate(text);
  assert.equal(response.status, 200);
  assert.deepEqual(await events(response), [['delta', { text: 'Ультрагинс\n' }], ['delta', { text: 'УРГАМЛЫН ҮҮДЭЛ ' }], ['delta', { text: 'ЭС' }], ['done', { text: 'Ультрагинс\nургамлын үүдэл эс' }]]);
  assert.equal(call.url, 'https://api.muzeai.top/v1/chat/completions');
  assert.equal(call.options.headers.Authorization, 'Bearer test-only-key');
  const payload = JSON.parse(call.options.body);
  assert.equal(payload.stream, true);
  assert.equal(payload.model, 'gpt-6-luna');
  assert.equal(payload.messages[0].role, 'system');
  const instructions = payload.messages[0].content;
  assert.equal(instructions.split('\n').filter(line => line.includes(' | ') && !line.endsWith('）：')).length, 12);
  for (const expected of ['人参百龄因 | Ultragins | Ультрагинс', 'Plant stem cells | ургамлын үүдэл эс', '不区分大小写', '普通词义']) assert.ok(instructions.includes(expected));
  assert.deepEqual(payload.messages[1], { role: 'user', content: text });
});

test('does not expose private files, forward cross-origin requests, or truncate oversized text', async t => {
  const { url, translate } = await app(t, () => assert.fail('upstream should not be called'));
  for (const path of ['/.env', '/.env.example', '/server.mjs', '/prompt.mjs']) assert.equal((await fetch(url + path)).status, 404);
  assert.equal((await translate('你好', 'https://example.com')).status, 403);
  assert.equal((await translate('  ')).status, 400);
  assert.equal((await translate('蒙'.repeat(20_001))).status, 413);
  const homepage = await (await fetch(url)).text();
  assert.match(homepage, /中蒙翻译/);
  assert.doesNotMatch(homepage, /test-only-key/);
});

test('missing key and provider failures have safe error messages', async t => {
  const missing = await app(t, () => assert.fail('request without key'), { key: '' });
  assert.equal((await missing.translate('你好')).status, 503);
  for (const [upstream, local, message] of [[401, 502, /鉴权失败/], [429, 429, /请求受限/]]) {
    const { translate } = await app(t, () => new Response('private test-only-key', { status: upstream }));
    const response = await translate('你好');
    assert.equal(response.status, local);
    const body = await response.text();
    assert.match(body, message);
    assert.doesNotMatch(body, /private|test-only-key/);
  }
});

test('partial and truncated output are errors, not completed translations', async t => {
  for (const sequence of [frame('Сайн'), frame('Сайн') + frame(undefined, 'stop'), frame('Сайн') + frame(undefined, 'length') + end, frame('Сайн') + end]) {
    const { translate } = await app(t, () => stream(sequence));
    const translated = await events(await translate('你好'));
    assert.deepEqual(translated.map(([event]) => event), ['delta', 'error']);
  }
  const empty = await app(t, () => stream(frame(' ') + frame(undefined, 'stop') + end));
  assert.equal((await events(await empty.translate('你好'))).at(-1)[0], 'error');
});

test('time to first text and mid-stream stalls are distinguished', async t => {
  const timeout = (text = '') => (_url, { signal }) => new Response(new ReadableStream({ start(controller) {
    if (text) controller.enqueue(encoder.encode(text));
    signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
  } }), { headers });
  const first = await app(t, timeout(), { firstTimeout: 35 });
  const response = await first.translate('你好');
  assert.equal(response.status, 504);
  assert.match((await response.json()).message, /首段/);
  const mid = await app(t, timeout(frame('Сайн')), { idleTimeout: 35 });
  const translated = await events(await mid.translate('你好'));
  assert.equal(translated.at(-1)[0], 'error');
  assert.match(translated.at(-1)[1].message, /中途超时/);
});
