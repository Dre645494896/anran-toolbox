import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './server.mjs';
import { englishTerms } from './english-prompt.mjs';

test('English uses the supplied twelve terms and normalizes loose plant casing', async t => {
  assert.equal(englishTerms.length, 12);
  assert.deepEqual(englishTerms.filter(([, , sensitive]) => !sensitive).map(([, en]) => en), ['Plant cell', 'Plant stem cells']);
  let calls = 0;
  const text = '人参百龄因和百龄因、PLANT STEM CELLS、植物细胞以及安然品牌。';
  const server = createApp({ key: 'test', fetchUpstream: async (_url, { body }) => {
    calls++;
    const { messages, stream } = JSON.parse(body);
    assert.equal(stream, true);
    assert.equal(messages[1].content, text);
    for (const [zh, en, sensitive] of englishTerms) assert.ok(messages[0].content.includes(`${zh} | ${en} | ${sensitive ? '是' : '否'}`));
    return new Response('data: {"choices":[{"delta":{"content":"Ultragins, PLANT STEM CELLS, plant cell, and Anran."},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
  } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const send = target => fetch(`${origin}/api/translate`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ text, target }) });
  assert.equal((await send('de')).status, 400);
  const response = await send('en');
  assert.equal(response.status, 200);
  assert.match(await response.text(), /event: done\ndata: \{"text":"Ultragins, Plant stem cells, Plant cell, and Anran\."\}/);
  assert.equal(calls, 1);
});
