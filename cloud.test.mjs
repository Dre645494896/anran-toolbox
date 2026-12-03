import test from 'node:test';
import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { readFile } from 'node:fs/promises';
import { createApp } from './server.mjs';

const site = { origin: 'https://toolbox.example', password: 'test-access-password-only', sessionSecret: 'standalone-test-session-secret-32+' };

test('site configuration fails closed and old cloud cannot run in production', () => {
  assert.throws(() => createApp({ production: true }), /站点访问保护/);
  assert.throws(() => createApp({ production: true, cloud: { password: site.password, origin: 'https://example.github.io' } }));
  assert.throws(() => createApp({ site: { ...site, password: 'short' } }), /ACCESS_PASSWORD/);
  assert.throws(() => createApp({ site: { ...site, sessionSecret: '' } }), /SITE_SESSION_SECRET/);
  assert.throws(() => createApp({ site: { ...site, origin: `${site.origin}/anran-toolbox` } }), /SITE_ORIGIN/);
  assert.throws(() => createApp({ production: true, site: { ...site, origin: 'http://127.0.0.1:3000' } }), /SITE_ORIGIN/);
});

test('site gate protects assets, review capability and translation without CORS or bearer auth', async t => {
  let calls = 0, warmups = 0;
  const timing = [];
  const alternateOrigin = 'https://custom.example';
  const alternateHost = new URL(alternateOrigin).host;
  const server = createApp({ site: { ...site, alternateOrigin }, production: true, key: 'upstream-test-only', onTranslationTiming: value => timing.push(value), fetchUpstream: async (_url, options) => {
    assert.equal(options.headers.Authorization, 'Bearer upstream-test-only');
    const body = JSON.parse(options.body);
    if (body.messages.length === 1) {
      warmups++;
      return new Response('data: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
    }
    calls++;
    const isEnglish = body.messages[0].content.includes('中文到英文');
    const end = { choices: [{ delta: { content: isEnglish ? 'Hello' : 'Сайн' }, finish_reason: 'stop' }] };
    return new Response(`data: ${JSON.stringify(end)}\n\ndata: [DONE]\n\n`, { headers: { 'Content-Type': 'text/event-stream' } });
  } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const url = `http://127.0.0.1:${server.address().port}`;
  const request = (path, { method = 'GET', headers, body } = {}) => new Promise((resolve, reject) => {
    const form = body instanceof URLSearchParams;
    const req = httpRequest(`${url}${path}`, { method, headers: {
      Host: 'toolbox.example', ...(form && { 'Content-Type': 'application/x-www-form-urlencoded' }), ...headers,
    } }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => resolve(new Response(res.statusCode === 204 || method === 'HEAD' ? null : Buffer.concat(chunks), {
        status: res.statusCode, headers: res.headers,
      })));
    });
    req.on('error', reject);
    req.end(form ? body.toString() : body);
  });
  const health = await request('/api/health');
  assert.equal(health.status, 200);
  assert.equal(health.headers.get('x-anran-site-gate'), '1');
  assert.deepEqual(await health.json(), { message: 'ok' });
  assert.equal((await fetch(`${url}/`)).status, 403);
  for (const path of ['/', '/index.html', '/login']) {
    const login = await request(path);
    assert.equal(login.status, 200);
    assert.match(login.headers.get('content-security-policy'), /form-action 'self'/);
    assert.match(login.headers.get('content-security-policy'), /img-src 'self'/);
    assert.match(login.headers.get('cache-control'), /no-store/);
    const html = await login.text();
    assert.match(html, /action="\/api\/login"/);
    assert.match(html, /<link rel="icon" type="image\/png" href="\/anran-icon\.png">/);
    assert.doesNotMatch(html, /app\.mjs|review-ui\.mjs/);
  }
  assert.equal((await request('/login.css')).status, 200);
  assert.equal((await request('/.env')).status, 404);
  const icon = await request('/anran-icon.png');
  assert.equal(icon.status, 200);
  assert.equal(icon.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await icon.arrayBuffer()), await readFile(new URL('./anran-icon.png', import.meta.url)));
  const iconHead = await request('/anran-icon.png', { method: 'HEAD' });
  assert.equal(iconHead.status, 200);
  assert.equal(iconHead.headers.get('content-type'), 'image/png');
  assert.equal((await fetch(`${url}/anran-icon.png`)).status, 403);
  assert.equal((await request('/anran-icon.png', { method: 'POST', headers: { Origin: site.origin } })).status, 401);
  for (const path of ['/app.mjs', '/style.css', '/review-ui.mjs', '/review-history.mjs', '/review-limits.mjs', '/sse.mjs', '/api/review', '/api/review/booklet']) {
    assert.equal((await request(path)).status, 401, path);
  }
  const login = (password, origin = site.origin) => request('/api/login', { method: 'POST', headers: { Origin: origin }, body: new URLSearchParams({ password }) });
  assert.equal((await login(site.password, 'https://other.example')).status, 403);
  assert.equal((await login('wrong')).status, 401);
  assert.equal(warmups, 0);
  const validLogin = await login(site.password);
  assert.equal(validLogin.status, 303);
  assert.equal(validLogin.headers.get('location'), '/');
  const setCookie = validLogin.headers.get('set-cookie');
  assert.match(setCookie, /^__Host-anran_session=/);
  for (const flag of ['HttpOnly', 'Secure', 'Path=/', 'SameSite=Strict', 'Max-Age=28800']) assert.ok(setCookie.includes(`; ${flag}`), flag);
  const cookie = setCookie.split(';')[0];
  assert.equal((await request('/app.mjs', { headers: { Cookie: cookie } })).status, 200);
  assert.equal((await request('/review-limits.mjs', { headers: { Cookie: cookie } })).status, 200);
  assert.equal((await request('/app.mjs', { method: 'HEAD', headers: { Cookie: `${cookie}X` } })).status, 401);
  assert.equal((await request('/', { headers: { Cookie: cookie } })).status, 200);
  assert.equal((await request('/api/review', { headers: { Cookie: cookie } })).status, 200);
  assert.equal((await request('/', { headers: { Host: alternateHost } })).status, 200);
  assert.equal((await request('/app.mjs', { headers: { Host: alternateHost, Cookie: cookie } })).status, 401);
  assert.equal((await request('/api/login', { method: 'POST', headers: { Host: alternateHost, Origin: site.origin }, body: new URLSearchParams({ password: site.password }) })).status, 403);
  const alternateLogin = await request('/api/login', { method: 'POST', headers: { Host: alternateHost, Origin: alternateOrigin }, body: new URLSearchParams({ password: site.password }) });
  assert.equal(alternateLogin.status, 303);
  const alternateCookie = alternateLogin.headers.get('set-cookie').split(';')[0];
  assert.equal((await request('/app.mjs', { headers: { Host: alternateHost, Cookie: alternateCookie } })).status, 200);
  assert.equal((await request('/app.mjs', { headers: { Cookie: alternateCookie } })).status, 401);
  assert.equal(warmups, 1);
  const options = await request('/api/translate', { method: 'OPTIONS', headers: { Origin: 'https://other.example' } });
  assert.equal(options.status, 403);
  assert.equal(options.headers.get('access-control-allow-origin'), null);
  const post = (headers, target = 'mn') => request('/api/translate', { method: 'POST', headers: {
    'Content-Type': 'application/json', ...headers,
  }, body: JSON.stringify({ text: '你好', target }) });
  assert.equal((await post({ Cookie: cookie })).status, 403);
  assert.equal((await post({ Cookie: cookie, Origin: 'https://other.example' })).status, 403);
  assert.equal((await post({ Cookie: cookie, Origin: site.origin, 'Sec-Fetch-Site': 'same-site' })).status, 403);
  assert.equal((await post({ Origin: site.origin, Authorization: `Bearer ${site.password}` })).status, 401);
  for (const path of ['/api/review', '/api/review/booklet', '/api/logout']) {
    assert.equal((await request(path, { method: 'POST', headers: { Cookie: cookie } })).status, 403, path);
  }
  assert.equal(calls, 0);
  for (let i = 0; i < 20; i++) {
    const valid = await post({ Origin: site.origin, Cookie: cookie }, i === 0 ? 'en' : 'mn');
    assert.equal(valid.status, 200);
    assert.match(valid.headers.get('server-timing'), /upstream;dur=[\d.]+, first-delta;dur=[\d.]+/);
    const output = await valid.text();
    assert.match(output, /event: done/);
    assert.ok(output.includes(i === 0 ? 'Hello' : 'Сайн'));
    assert.doesNotMatch(output, /test-only|test-access-password/);
  }
  assert.equal((await post({ Origin: site.origin, Cookie: cookie })).status, 429);
  assert.equal(calls, 20);
  assert.equal(timing.length, calls);
  for (const sample of timing) {
    assert.deepEqual(Object.keys(sample).sort(), ['durationMs', 'firstDeltaMs', 'outcome', 'upstreamHeadersMs']);
    assert.equal(sample.outcome, 'done');
    assert.ok(sample.durationMs >= sample.firstDeltaMs && sample.firstDeltaMs >= sample.upstreamHeadersMs);
  }
  const logout = await request('/api/logout', { method: 'POST', headers: { Cookie: cookie, Origin: site.origin } });
  assert.equal(logout.status, 204);
  assert.match(logout.headers.get('set-cookie'), /^__Host-anran_session=; Max-Age=0;/);
});
