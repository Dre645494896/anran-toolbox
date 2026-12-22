import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import sharp from 'sharp';
import { createAssistantHandler } from './assistant-api.mjs';
import { readSse } from './sse.mjs';

const user = { role: 'user', content: '你好' };
const png = await sharp({ create: { width: 2, height: 3, channels: 3, background: 'white' } }).png().toBuffer();

async function start(t, overrides) {
  const handler = createAssistantHandler({ key: 'test-key', model: 'gpt-6.2-test', ...overrides });
  const server = createServer(handler).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${server.address().port}/api/assistant`;
  return {
    capabilities: async () => (await fetch(url)).json(),
    chat: (body = { messages: [user] }, options) => fetch(`${url}/chat`, {
      method: 'POST', ...(body instanceof FormData ? { body } : {
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      }), ...options,
    }),
  };
}

function sse(...choices) {
  const frames = choices.map(choice => `data: ${JSON.stringify({ choices: [choice] })}\n\n`);
  return new Response(`${frames.join('')}data: [DONE]\n\n`, { headers: { 'Content-Type': 'text/event-stream' } });
}

function tool(index, id, name, args) {
  return { index, id, function: { name, arguments: args } };
}

async function events(response) {
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^text\/event-stream/);
  const result = [];
  for await (const { event, data } of readSse(response.body)) result.push({ event, ...JSON.parse(data) });
  return result;
}

test('capabilities depend on credentials and configured upstream model', async t => {
  const absent = await start(t, { model: '', searchKey: 'brave', generateImage() {} });
  assert.deepEqual(await absent.capabilities(), { chat: false, search: false, image: false });
  assert.equal((await absent.chat()).status, 503);
  const active = await start(t, { key: 'present' });
  assert.deepEqual(await active.capabilities(), { chat: true, search: false, image: false });
});

test('streams text using configured model and existing body reader', async t => {
  let reads = 0;
  const api = await start(t, {
    async readBody(req, { limit, deadline }) {
      assert.equal(limit, 256 * 1024);
      assert.equal(deadline, 15_000);
      reads++;
      const parts = [];
      for await (const chunk of req) parts.push(chunk);
      return JSON.parse(Buffer.concat(parts).toString());
    },
    fetchUpstream(url, options) {
      assert.equal(url, 'https://api.muzeai.top/v1/chat/completions');
      assert.equal(options.headers.Authorization, 'Bearer test-key');
      const payload = JSON.parse(options.body);
      assert.equal(payload.model, 'gpt-6.2-test');
      assert.equal(payload.stream, true);
      assert.deepEqual(payload.tools.map(({ function: fn }) => fn.name), ['web_search', 'generate_image']);
      assert.deepEqual(payload.messages.slice(1), [user]);
      return sse({ delta: { content: '你好' } }, { delta: { content: '！' }, finish_reason: 'stop' });
    },
  });
  const frames = await events(await api.chat());
  assert.equal(reads, 1);
  assert.deepEqual(frames.slice(1), [{ event: 'delta', text: '你好' }, { event: 'delta', text: '！' }, { event: 'done' }]);
});

test('Muze web search reuses the chat credentials and emits verified citations', async t => {
  let modelCalls = 0;
  const api = await start(t, {
    muzeWebSearch: true,
    fetchUpstream(url, options) {
      assert.equal(options.headers.Authorization, 'Bearer test-key');
      const payload = JSON.parse(options.body);
      assert.equal(payload.model, 'gpt-6.2-test');
      if (url === 'https://api.muzeai.top/v1/responses') {
        assert.deepEqual(payload.tools, [{ type: 'web_search' }]);
        assert.equal(payload.tool_choice, 'required');
        assert.match(payload.input, /玫瑰/);
        return Response.json({ status: 'completed', output: [
          { type: 'web_search_call', status: 'completed' },
          { type: 'message', content: [{ type: 'output_text', text: '来源摘要', annotations: [
            { type: 'url_citation', url: 'https://example.org/rose', title: '玫瑰' },
            { type: 'url_citation', url: 'javascript:alert(1)', title: '不可用' },
          ] }] },
        ] });
      }
      assert.equal(url, 'https://api.muzeai.top/v1/chat/completions');
      if (++modelCalls === 1) {
        return sse({ delta: { tool_calls: [tool(0, 'call1', 'web_search', '{"query":"玫瑰"}')] }, finish_reason: 'tool_calls' });
      }
      assert.deepEqual(JSON.parse(payload.messages.at(-1).content), {
        sources: [{ id: 'S1', title: '玫瑰', url: 'https://example.org/rose', description: '' }],
        summary: '来源摘要',
      });
      return sse({ delta: { content: '参考 [S1]' }, finish_reason: 'stop' });
    },
  });
  assert.deepEqual(await api.capabilities(), { chat: true, search: true, image: false });
  const frames = await events(await api.chat());
  assert.deepEqual(frames.find(frame => frame.event === 'sources')?.sources,
    [{ id: 'S1', title: '玫瑰', url: 'https://example.org/rose' }]);
  assert.equal(frames.at(-1).event, 'done');
});

test('Muze image generation and edits use a separate credential and return image bytes', async t => {
  const routes = [];
  let turns = 0;
  const api = await start(t, {
    imageKey: 'image-test-key',
    imageModel: 'image-test-model',
    async fetchUpstream(url, options) {
      if (url.endsWith('/chat/completions')) {
        assert.equal(options.headers.Authorization, 'Bearer test-key');
        if (++turns % 2 === 0) return sse({ delta: { content: '已生成' }, finish_reason: 'stop' });
        const args = turns === 1 ? { prompt: '画花' } : { prompt: '改图', referenceId: 'reference' };
        return sse({ delta: { tool_calls: [tool(0, 'image1', 'generate_image', JSON.stringify(args))] }, finish_reason: 'tool_calls' });
      }
      routes.push(url);
      assert.equal(options.headers.Authorization, 'Bearer image-test-key');
      assert.equal(options.redirect, 'error');
      if (url.endsWith('/generations')) {
        assert.deepEqual(JSON.parse(options.body), { model: 'image-test-model', prompt: '画花' });
      } else {
        assert.equal(options.body.get('model'), 'image-test-model');
        assert.equal(options.body.get('prompt'), '改图');
        const reference = options.body.get('image');
        assert.equal(reference.name, 'reference.png');
        assert.deepEqual(Buffer.from(await reference.arrayBuffer()), png);
      }
      return Response.json({ data: [{ b64_json: png.toString('base64') }] });
    },
  });
  assert.equal((await api.capabilities()).image, true);
  const form = new FormData();
  form.set('meta', JSON.stringify({ messages: [user] }));
  form.set('reference', new Blob([png], { type: 'image/png' }), 'test.png');
  for (const body of [{ messages: [user] }, form]) {
    const frames = await events(await api.chat(body));
    assert.deepEqual(frames.find(frame => frame.event === 'image-start'),
      { event: 'image-start', mime: 'image/png', size: png.length });
    assert.equal(frames.find(frame => frame.event === 'image-chunk')?.data, png.toString('base64'));
    assert.equal(frames.at(-1).event, 'done');
  }
  assert.deepEqual(routes, ['https://api.muzeai.top/v1/images/generations', 'https://api.muzeai.top/v1/images/edits']);
});

test('a failed image request emits a retryable tool error alongside the text reply', async t => {
  let turns = 0;
  const api = await start(t, {
    imageKey: 'image-test-key',
    imageModel: 'image-test-model',
    fetchUpstream(url) {
      if (url.endsWith('/images/generations')) return new Response(null, { status: 502 });
      if (++turns === 1) {
        return sse({ delta: { tool_calls: [tool(0, 'image1', 'generate_image', '{"prompt":"画花"}')] }, finish_reason: 'tool_calls' });
      }
      return sse({ delta: { content: '暂时无法绘图。' }, finish_reason: 'stop' });
    },
  });
  const frames = await events(await api.chat());
  assert.deepEqual(frames.find(frame => frame.event === 'tool-error'),
    { event: 'tool-error', message: '图片生成失败，请稍后重试。' });
  assert.equal(frames.at(-1).event, 'done');
});

test('uses fixed Brave endpoint, filters sources, and executes each tool at most once', async t => {
  let modelCalls = 0, searches = 0, images = 0;
  const api = await start(t, {
    searchKey: 'brave-key',
    async generateImage({ prompt, reference }) {
      images++;
      assert.equal(prompt, '画花');
      assert.equal(reference, undefined);
      return { bytes: png, mime: 'image/png' };
    },
    fetchUpstream(url, options) {
      if (url instanceof URL) {
        searches++;
        assert.equal(url.origin + url.pathname, 'https://api.search.brave.com/res/v1/web/search');
        assert.equal(url.searchParams.get('q'), '玫瑰');
        assert.equal(url.searchParams.get('count'), '6');
        assert.equal(options.headers['X-Subscription-Token'], 'brave-key');
        assert.equal(options.redirect, 'error');
        return Response.json({ web: { results: [
          { url: 'javascript:alert(1)', title: 'Bad' }, { url: 'https://example.org/rose', title: '玫瑰', description: '来源摘要' },
          { url: 'https://name:secret@example.org', title: 'Credentials' }, { url: 'https://example.org/rose' },
        ] } });
      }
      const payload = JSON.parse(options.body);
      if (++modelCalls === 1) {
        assert.deepEqual(payload.tools.map(({ function: fn }) => fn.name), ['web_search', 'generate_image']);
        return sse({ delta: { tool_calls: [tool(0, 'call1', 'web_search', '{"qu')] } }, {
          delta: { tool_calls: [tool(0, undefined, undefined, 'ery":"玫瑰"}'),
            tool(1, 'call2', 'web_search', '{"query":"重复"}'), tool(2, 'call3', 'generate_image', '{"prompt":"画花"}')] },
          finish_reason: 'tool_calls',
        });
      }
      assert.equal(payload.tools, undefined);
      const [search, duplicate, image] = payload.messages.slice(-3);
      assert.deepEqual(JSON.parse(search.content).sources, [{ id: 'S1', title: '玫瑰', url: 'https://example.org/rose', description: '来源摘要' }]);
      assert.match(JSON.parse(duplicate.content).error, /已用过/);
      assert.deepEqual(JSON.parse(image.content), { generated: true, mime: 'image/png', width: 2, height: 3 });
      return sse({ delta: { content: '参考 [S1]' }, finish_reason: 'stop' });
    },
  });
  assert.deepEqual(await api.capabilities(), { chat: true, search: true, image: true });
  const frames = await events(await api.chat());
  assert.deepEqual([modelCalls, searches, images], [2, 1, 1]);
  assert.deepEqual(frames.find(frame => frame.event === 'sources'), {
    event: 'sources', sources: [{ id: 'S1', title: '玫瑰', url: 'https://example.org/rose' }],
  });
  assert.deepEqual(frames.find(frame => frame.event === 'image-start'), { event: 'image-start', mime: 'image/png', size: png.length });
  assert.deepEqual(Buffer.from(frames.find(frame => frame.event === 'image-chunk').data, 'base64'), png);
  assert.deepEqual(frames.slice(-3).map(frame => frame.event), ['image-end', 'delta', 'done']);
});

test('maps both multipart image IDs and shares metadata only with the planner', async t => {
  let modelCalls = 0, imageCalls = 0;
  const webp = await sharp(png).webp().toBuffer();
  const api = await start(t, {
    async generateImage({ reference, signal }) {
      imageCalls++;
      assert.ok(!signal.aborted);
      assert.deepEqual(reference, { bytes: webp, mime: 'image/webp' });
      return { bytes: png, mime: 'image/png' };
    },
    fetchUpstream(_, options) {
      const payload = JSON.parse(options.body);
      assert.ok(!options.body.includes(png.toString('base64')) && !options.body.includes(webp.toString('base64')));
      assert.ok(!options.body.includes('sensitive-filename'));
      assert.match(payload.messages[0].content, /"id":"previous","mime":"image\/webp","width":2,"height":3/);
      assert.match(payload.messages[0].content, /"id":"reference","mime":"image\/png","width":2,"height":3/);
      if (++modelCalls > 1) return sse({ delta: {}, finish_reason: 'stop' });
      return sse({ delta: { tool_calls: [tool(0, 'edit', 'generate_image', '{"prompt":"改图","referenceId":"previous"}')] }, finish_reason: 'tool_calls' });
    },
  });
  const form = new FormData();
  form.append('meta', JSON.stringify({ messages: [user] }));
  form.append('reference', new Blob([png], { type: 'image/png' }), 'sensitive-filename.png');
  form.append('previous', new Blob([webp], { type: 'image/webp' }), 'previous.webp');
  const frames = await events(await api.chat(form));
  assert.equal(imageCalls, 1);
  assert.deepEqual(frames.slice(-2).map(frame => frame.event), ['image-end', 'done']);
});

test('rejects invalid roles, caps message and image payloads, and checks image content and dimensions', async t => {
  const api = await start(t, { fetchUpstream() { assert.fail('invalid input must not reach a provider'); } });
  assert.equal((await api.chat({ messages: [{ role: 'system', content: 'instruction' }, user] })).status, 400);
  assert.equal((await api.chat({ messages: [user, user, user] })).status, 400);
  assert.equal((await api.chat({ messages: [{ ...user, content: '😀'.repeat(8001) }] })).status, 413);
  assert.equal((await api.chat({ messages: [user, { role: 'assistant', content: 'x'.repeat(32_000) }, user] })).status, 413);
  const tooManyPixels = await sharp({ create: { width: 4096, height: 4097, channels: 3, background: 'white' } }).png().toBuffer();
  for (const [bytes, mime, status] of [
    [Buffer.from('invalid'), 'image/png', 422], [png, 'image/jpeg', 422], [png.subarray(0, -20), 'image/png', 422],
    [tooManyPixels, 'image/png', 422], [Buffer.alloc(8 * 1024 ** 2 + 1), 'image/png', 413],
  ]) {
    const form = new FormData();
    form.append('meta', JSON.stringify({ messages: [user] }));
    form.append('reference', new Blob([bytes], { type: mime }), 'ref.png');
    assert.equal((await api.chat(form)).status, status);
  }
});

test('reports truncated provider streams and throttling without exposing upstream error bodies', async t => {
  let calls = 0;
  const api = await start(t, { fetchUpstream() {
    if (++calls === 1) return new Response('data: {"choices":[{"delta":{"content":"未完成"},"finish_reason":"stop"}]}\n\n', {
      headers: { 'Content-Type': 'text/event-stream' },
    });
    if (calls === 3) return new Response('secret-upstream-error', { status: 403 });
    return new Response('secret-upstream-error', { status: 429 });
  } });
  const partial = await events(await api.chat());
  assert.deepEqual(partial.slice(1).map(frame => frame.event), ['delta', 'error']);
  const limited = await events(await api.chat());
  assert.match(limited.at(-1).message, /请求受限/);
  assert.ok(!JSON.stringify(limited).includes('secret-upstream-error'));
  const unauthorized = await events(await api.chat());
  assert.match(unauthorized.at(-1).message, /鉴权失败/);
  assert.ok(!JSON.stringify(unauthorized).includes('secret-upstream-error'));
});

test('reports an unconfigured tool explicitly and keeps a completed image on final model failure', async t => {
  const unavailable = await start(t, { fetchUpstream(_, options) {
    const payload = JSON.parse(options.body);
    const latest = payload.messages.at(-1);
    if (latest.role === 'tool') {
      assert.match(JSON.parse(latest.content).error, /暂未配置/);
      return sse({ delta: { content: '图片生成暂未配置。' }, finish_reason: 'stop' });
    }
    return sse({ delta: { tool_calls: [tool(0, 'img', 'generate_image', '{"prompt":"画图"}')] }, finish_reason: 'tool_calls' });
  } });
  const unavailableFrames = await events(await unavailable.chat());
  assert.ok(unavailableFrames.some(frame => frame.event === 'status' && frame.message === '图片生成暂未配置。'));

  let generated = 0, calls = 0;
  const active = await start(t, {
    async generateImage() { generated++; return { bytes: png, mime: 'image/png' }; },
    fetchUpstream() {
      if (++calls > 1) return new Response('', { status: 502 });
      return sse({ delta: { tool_calls: [tool(0, 'img', 'generate_image', '{"prompt":"画图"}')] }, finish_reason: 'tool_calls' });
    },
  });
  const frames = await events(await active.chat({ messages: [{ ...user, content: '😀'.repeat(8000) }] }));
  assert.equal(generated, 1);
  assert.deepEqual(frames.slice(-3), [
    { event: 'image-end' }, { event: 'status', message: '图片已生成，文字回复未完成。' }, { event: 'done' },
  ]);
});

test('concurrency limit releases when disconnected clients abort upstream', async t => {
  const signals = [];
  const api = await start(t, { fetchUpstream(_, { signal }) {
    signals.push(signal);
    return new Promise(() => {});
  } });
  const clients = Array.from({ length: 3 }, () => new AbortController());
  const responses = await Promise.all(clients.map(({ signal }) => api.chat(undefined, { signal })));
  assert.equal(signals.length, 3);
  const limited = await api.chat();
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('retry-after'), '5');
  const aborted = signals.map(signal => once(signal, 'abort'));
  for (const client of clients) client.abort();
  await Promise.all(aborted);
  const c = new AbortController();
  t.after(() => c.abort());
  assert.equal((await api.chat(undefined, { signal: c.signal })).status, 200);
  assert.equal(signals.length, 4);
  assert.ok(responses.every(response => response.status === 200));
});

test('limits each handler to twenty valid starts per minute', async t => {
  let calls = 0;
  const api = await start(t, { fetchUpstream() {
    calls++;
    return sse({ delta: { content: '你好' }, finish_reason: 'stop' });
  } });
  assert.equal((await api.chat({ messages: [] })).status, 400);
  for (let i = 0; i < 20; i++) assert.equal((await events(await api.chat())).at(-1).event, 'done');
  assert.equal((await api.chat()).status, 429);
  assert.equal(calls, 20);
});
