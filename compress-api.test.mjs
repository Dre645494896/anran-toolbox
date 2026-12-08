import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import sharp from 'sharp';
import { createApp } from './server.mjs';
import { createCompressHandler } from './compress-api.mjs';

test('compression requires login and returns a smaller same-format PNG', async t => {
  const password = 'compression-test-password';
  const server = createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const app = createApp({ site: { origin: base, password, sessionSecret: 'test-compress-session-secret-at-least-32' } });
  server.on('request', app.listeners('request')[0]);
  const routing = { Origin: base };
  assert.equal((await fetch(`${base}/api/compress`, { headers: routing })).status, 401);
  const login = await fetch(`${base}/api/login`, { method: 'POST', headers: routing, body: new URLSearchParams({ password }), redirect: 'manual' });
  assert.equal(login.status, 303);
  const headers = { ...routing, Cookie: login.headers.get('set-cookie').split(';')[0] };
  const capabilities = await fetch(`${base}/api/compress`, { headers });
  const capability = await capabilities.json();
  assert.ok(capability.formats.includes('png'));
  assert.equal(capability.limits.png.maxBytes, 80 * 1024 ** 2);
  assert.equal(capability.limits.pptx.maxBytes, 500 * 1024 ** 2);
  assert.equal(capability.limits.png.maxPixels, 24_000_000);
  assert.equal(capability.limits.pptx.maxArchiveBytes, 768 * 1024 ** 2);
  const image = await sharp({ create: { width: 120, height: 120, channels: 4, background: '#77553388' } }).png({ compressionLevel: 0 }).toBuffer();
  const form = new FormData();
  form.set('mode', 'preserve');
  form.set('file', new Blob([image], { type: 'image/png' }), '样件.png');
  const response = await fetch(`${base}/api/compress`, { method: 'POST', headers, body: form });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-disposition'), /filename\*=UTF-8''/);
  const output = Buffer.from(await response.arrayBuffer());
  assert.ok(output.length < image.length);
  assert.equal(Number(response.headers.get('x-compressed-bytes')), output.length);
  assert.deepEqual(await sharp(output).ensureAlpha().raw().toBuffer(), await sharp(image).ensureAlpha().raw().toBuffer());
});

test('compression trials are owner-bound and return the exact cached result', async t => {
  const handler = createCompressHandler({ local: true });
  const server = createServer((req, res) => handler(req, res, { owner: req.headers['x-test-owner'] }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const url = `http://127.0.0.1:${server.address().port}/api/compress`;
  const png = await sharp({create:{width:256,height:256,channels:3,background:'#334455'}}).png({compressionLevel:0}).toBuffer();
  const stage = async () => {
    const body = new FormData();
    body.set('mode', 'preserve');
    body.set('file', new Blob([png]), '样件.png');
    const response = await fetch(`${url}/stage`, { method:'POST', body, headers:{'x-test-owner':'a'} });
    assert.equal(response.status, 200);
    return (await response.json()).token;
  };
  const control = (route, fields, owner = 'a') => fetch(`${url}/${route}`, {method:'POST', body:JSON.stringify(fields), headers:{'content-type':'application/json','x-test-owner':owner}});
  const token = await stage();
  assert.equal((await control('estimate', {token, mode:'preserve'}, 'b')).status, 404);
  const trial = await control('estimate', {token, mode:'preserve'});
  assert.equal(trial.status, 200);
  const {estimatedBytes} = await trial.json();
  assert.ok(estimatedBytes > 0 && estimatedBytes < png.length);
  const result = await control('run', {token, mode:'preserve'});
  assert.equal(result.status, 200);
  assert.equal((await result.arrayBuffer()).byteLength, estimatedBytes);
  let consumed;
  for (let attempt = 0; attempt < 10; attempt++) {
    consumed = await control('estimate', {token, mode:'preserve'});
    if (consumed.status !== 429) break;
    await consumed.body.cancel();
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(consumed.status, 404);
  const smaller = await stage();
  const unmet = await control('run', {token:smaller, mode:'target', targetBytes:1});
  assert.equal(unmet.status, 200);
  assert.equal(unmet.headers.get('x-target-met'), '0');
  assert.ok((await unmet.arrayBuffer()).byteLength < png.length);
});
