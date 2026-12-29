import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { get } from 'node:http';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import sharp from 'sharp';
import { createApp } from './server.mjs';
import { createSiteAuth } from './site-auth.mjs';

const standards = { version: 'test', notes: 'test', rules: [{ id: 'S', text: '检查', source: '测试', excerpt: '', required: true, appliesTo: '样例' }] };
const endpointFile = fileURLToPath(new URL('./server.mjs', import.meta.url));
const exec = promisify(execFile);
const cookie = response => response.headers.get('set-cookie')?.split(';')[0];
const mockSse = content => new Response(`data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`, { headers: { 'Content-Type': 'text/event-stream' } });

async function serve(t, options, bind = '127.0.0.1') {
  const server = createApp({ local: true, ...options });
  await new Promise(resolve => server.listen(0, bind, resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return `http://127.0.0.1:${server.address().port}`;
}

function jsonPost(origin, body) {
  return { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
}

test('explicit local app serves passwordless UI only at the exact loopback Host and checks all writes', async t => {
  const base = await serve(t);
  const page = await fetch(base);
  assert.equal(page.status, 200);
  assert.doesNotMatch(await page.text(), /id="site-logout"|action="\/api\/login"/);
  assert.match(page.headers.get('set-cookie'), /^anran_local_compress=.+; Path=\/; HttpOnly; SameSite=Strict$/);
  assert.equal((await fetch(`${base}/api/health`)).headers.get('x-anran-site-gate'), null);
  const wrongHost = await new Promise((resolve, reject) => {
    get(base, { headers: { Host: `localhost:${new URL(base).port}` } }, response => {
      response.resume();
      resolve(response.statusCode);
    }).once('error', reject);
  });
  assert.equal(wrongHost, 403);
  const wrongBind = await serve(t, {}, '::');
  assert.equal((await fetch(wrongBind)).status, 403); // IPv4-mapped IPv6 socket is not the intended listener.
  for (const path of ['/api/review', '/api/review/booklet', '/api/review/video', '/api/translate', '/api/compress', '/api/compress/stage', '/api/compress/estimate', '/api/compress/run', '/api/logout', '/api/assistant/chat']) {
    for (const headers of [{}, { Origin: 'https://example.invalid' }, { Origin: base, 'Sec-Fetch-Site': 'same-site' }]) {
      assert.equal((await fetch(`${base}${path}`, { method: 'POST', headers })).status, 403, path);
    }
  }
  assert.equal((await fetch(`${base}/api/logout`, { method: 'POST', headers: { Origin: base } })).status, 404);
  assert.equal((await fetch(`${base}/api/compress/unsupported`, jsonPost(base, {}))).status, 404);
});

test('assistant uses the shared site login and keeps its capability probe private', async t => {
  const site = { origin: 'https://toolbox.example', password: 'assistant-test-password', sessionSecret: 'assistant-test-signing-secret-12345' };
  const base = await serve(t, { local: false, site });
  const request = (path, cookie) => new Promise((resolve, reject) => {
    const headers = { Host: new URL(site.origin).host, ...(cookie && { Cookie: cookie }) };
    get(`${base}${path}`, { headers }, async response => {
      try {
        const chunks = [];
        for await (const chunk of response) chunks.push(chunk);
        resolve({ status: response.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
      } catch (error) { reject(error); }
    }).once('error', reject);
  });
  assert.equal((await request('/api/assistant')).status, 401);
  assert.equal((await request('/assistant-ui.mjs')).status, 401);
  const cookie = createSiteAuth(site).setCookie().split(';')[0];
  assert.deepEqual(await request('/api/assistant', cookie), {
    status: 200, body: { chat: false, search: false, image: false },
  });
});

test('the public product-price page exposes only its own assets without a site session', async t => {
  const site = { origin: 'https://toolbox.example', password: 'product-price-test-password', sessionSecret: 'product-price-test-signing-secret-12345' };
  const base = await serve(t, { local: false, site });
  // Use http.request so the test can send the exact virtual Host and raw request path.
  const getPath = (path, host = new URL(site.origin).host) => new Promise((resolve, reject) => {
    get(base, { path, headers: { Host: host } }, async response => {
      const chunks = [];
      for await (const chunk of response) chunks.push(chunk);
      resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) });
    }).once('error', reject);
  });
  assert.equal((await getPath('/product-prices')).headers.location, '/product-prices/');
  const page = await getPath('/product-prices/?from=recommend');
  assert.equal(page.status, 200);
  assert.match(page.body.toString(), /安然纳米 · 产品价格表/);
  assert.equal(page.headers['set-cookie'], undefined);
  for (const [file, type] of [
    ['price-data.js', /^text\/javascript/],
    ['images/category-0.webp', /^image\/webp/],
    ['fonts/source-han-sans-sc.woff2', /^font\/woff2/],
  ]) {
    const asset = await getPath('/product-prices/' + file);
    assert.equal(asset.status, 200);
    assert.match(asset.headers['content-type'], type);
  }
  assert.match((await getPath('/')).body.toString(), /type="password"/);
  assert.equal((await getPath('/recommend-data.mjs')).status, 401);
  assert.equal((await getPath('/api/assistant')).status, 401);
  assert.equal((await getPath('/product-prices/%2e%2e/server.mjs')).status, 404);
  assert.equal((await getPath('/price-sync/poster-products.json')).status, 404);
  assert.equal((await getPath('/product-prices/', 'example.invalid')).status, 403);
});

test('local app enables staged multipart review and keeps translation rate limits', async t => {
  let translationCalls = 0;
  const base = await serve(t, {
    key: 'mock', review: { standards, directPdf: true },
    fetchUpstream: async (_, options) => {
      const { messages } = JSON.parse(options.body);
      if (Array.isArray(messages[1].content)) {
        assert.equal(messages[1].content[1].type, 'file');
        return mockSse(JSON.stringify({ scope: 'test', findings: [], manualChecks: [] }));
      }
      translationCalls++;
      return mockSse('Hello');
    },
  });
  const caps = await (await fetch(`${base}/api/review`)).json();
  assert.equal(caps.enabled, true);
  const linuxVideo = process.platform === 'linux' && (await (await import('./review-video-linux.mjs')).getLinuxVideoCapability()).available;
  assert.equal(Boolean(caps.video), process.platform === 'darwin' || linuxVideo);
  if (caps.video) assert.equal(caps.videoMaxBytes / 1024 ** 2, linuxVideo ? 50 : 500);
  const image = await sharp({ create: { width: 160, height: 160, channels: 3, background: '#455466' } }).png().toBuffer();
  const form = new FormData();
  form.set('meta', '{"text":"请检查图像"}');
  form.set('files', new Blob([image], { type: 'image/png' }), 'sample.png');
  const review = await fetch(`${base}/api/review`, { method: 'POST', headers: { Origin: base }, body: form });
  assert.equal(review.status, 200);
  const report = await review.text();
  assert.match(report, /event: done/);
  assert.match(report, /1\/1 页/);
  if (caps.video) {
    const videoForm = new FormData();
    videoForm.set('meta', '{"text":"请检查视频"}');
    const videoBase = await serve(t, { key: 'mock', review: { standards, directPdf: true } });
    const video = await fetch(`${videoBase}/api/review/video`, { method: 'POST', headers: { Origin: videoBase }, body: videoForm });
    assert.equal(video.status, 400); // Reached the gated multipart handler, which requires a video.
  }
  for (let i = 0; i < 20; i++) {
    const response = await fetch(`${base}/api/translate`, jsonPost(base, { text: '测试', target: 'en' }));
    assert.equal(response.status, 200);
    assert.match(await response.text(), /event: done/);
  }
  const last = await fetch(`${base}/api/translate`, jsonPost(base, { text: '测试' }));
  assert.equal(last.status, 429);
  assert.equal(translationCalls, 20);
});

test('staged compression requires a verified independent owner and cannot cross browsers', async t => {
  const base = await serve(t);
  const one = cookie(await fetch(base));
  const caps = await fetch(`${base}/api/compress`);
  const two = cookie(caps);
  assert.notEqual(one, two);
  assert.ok((await caps.json()).formats.includes('png'));
  assert.equal(cookie(await fetch(`${base}/api/compress`, { headers: { Cookie: one } })), undefined);
  assert.equal(cookie(await fetch(base, { headers: { 'Sec-Fetch-Site': 'cross-site' } })), undefined);
  const call = (path, token, session, method = 'POST') => fetch(`${base}/api/compress/${path}`, {
    ...jsonPost(base, { token, mode: 'preserve' }), method,
    headers: { Origin: base, 'Content-Type': 'application/json', ...(session ? { Cookie: session } : {}) },
  });
  for (const untrusted of [null, `${one}x`, `anran_local_session=${one.split('=')[1]}`, `${one}; ${one}`]) {
    assert.equal((await call('run', 'untrusted', untrusted)).status, 401);
  }
  const image = await sharp({ create: { width: 120, height: 120, channels: 4, background: '#77553388' } }).png({ compressionLevel: 0 }).toBuffer();
  const form = new FormData();
  form.set('mode', 'preserve');
  form.set('file', new Blob([image], { type: 'image/png' }), 'sample.png');
  const staged = await fetch(`${base}/api/compress/stage`, { method: 'POST', headers: { Origin: base, Cookie: one }, body: form });
  assert.equal(staged.status, 200);
  const { token } = await staged.json();
  try {
    assert.equal((await call('estimate', token, two)).status, 404);
    assert.equal((await call('stage', token, two, 'DELETE')).status, 404);
    const estimate = await call('estimate', token, one);
    assert.equal(estimate.status, 200);
    assert.ok((await estimate.json()).estimatedBytes < image.length);
    const result = await call('run', token, one);
    assert.equal(result.status, 200);
    assert.match(result.headers.get('content-type'), /^image\/png/);
    assert.ok((await result.arrayBuffer()).byteLength < image.length);
  } finally {
    await call('stage', token, one, 'DELETE');
  }
});

test('CLI defaults to loopback without credentials and cannot fall back from production or nonloopback config', { timeout: 12_000 }, async t => {
  const socket = createServer();
  await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve));
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  const base = `http://127.0.0.1:${port}`;
  const env = { PATH: process.env.PATH, PORT: String(port) };
  const child = spawn(process.execPath, [endpointFile], { env });
  t.after(() => { child.kill(); });
  await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', code => reject(new Error(`local CLI exited: ${code}`)));
    child.stdout.once('data', chunk => { try { assert.match(chunk.toString(), new RegExp(port)); resolve(); } catch (error) { reject(error); } });
  });
  const page = await fetch(base);
  assert.equal(page.status, 200);
  assert.doesNotMatch(await page.text(), /action="\/api\/login"/);
  for (const values of [
    { NODE_ENV: 'production' }, { RENDER: 'true', DEPLOY_MODE: 'local' },
    { DEPLOY_MODE: 'cloud' }, { SITE_ORIGIN: 'https://toolbox.example' },
    { DEPLOY_MODE: 'local', SITE_ORIGIN: 'https://toolbox.example' },
    { SITE_ORIGIN: 'http://0.0.0.0:3000' },
  ]) {
    await assert.rejects(exec(process.execPath, [endpointFile], { env: { ...env, ...values }, timeout: 4000 }),
      error => error.code === 1 && /SITE_ORIGIN|ACCESS_PASSWORD|本机免登录模式/.test(error.stderr));
  }
});
