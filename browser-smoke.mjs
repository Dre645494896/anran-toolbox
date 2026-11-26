// Run: node --experimental-websocket browser-smoke.mjs "<path to Chrome or Edge>"
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createApp } from './server.mjs';

if (!process.argv[2] || !globalThis.WebSocket) throw new Error('Pass the browser path and enable the Node WebSocket API.');
const profile = await mkdtemp(join(tmpdir(), 'mongolian-browser-'));
const encoder = new TextEncoder();
let endStream;
const server = createApp({ key: 'browser-test-only', fetchUpstream: async (_url, { body }) => {
  const [system, user] = JSON.parse(body).messages;
  const input = user.content;
  const content = system.content.includes('中文到英文') ? 'Hello, Anran!' : 'Сайн байна уу?\n';
  if (input === '鉴权测试') return new Response(null, { status: 401 });
  return new Response(new ReadableStream({ start(controller) {
    controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`));
    endStream = () => {
      if (input !== '断流测试') controller.enqueue(encoder.encode('data: {"choices":[{"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'));
      controller.close();
    };
  } }), { headers: { 'Content-Type': 'text/event-stream' } });
} });
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${server.address().port}`;
const browser = spawn(process.argv[2], ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
const browserExit = once(browser, 'exit');
browserExit.catch(() => {});
let socket;
async function eventually(fn) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const value = await fn();
    if (value) return value;
    await sleep(50);
  }
  throw new Error('Browser check timed out.');
}
try {
  const port = await eventually(async () => (await readFile(join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '')).split('\n')[0].trim());
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  socket = new WebSocket(targets.find(target => target.type === 'page').webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  const pending = new Map();
  let id = 0;
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    const callback = pending.get(message.id);
    if (callback) callback(message);
  };
  const cdp = (method, params = {}) => new Promise((resolve, reject) => {
    const current = ++id;
    const timer = setTimeout(() => { pending.delete(current); reject(new Error(`CDP timeout: ${method}`)); }, 5000);
    pending.set(current, message => {
      clearTimeout(timer);
      pending.delete(current);
      if (message.error) reject(new Error(message.error.message));
      else resolve(message.result);
    });
    socket.send(JSON.stringify({ id: current, method, params }));
  });
  const evaluate = async expression => {
    const result = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? 'Browser evaluation failed.');
    return result.result.value;
  };
  const start = text => evaluate(`(() => {
    const source = document.querySelector('#source');
    source.value = ${JSON.stringify(text)};
    source.dispatchEvent(new InputEvent('input', { inputType: 'insertFromPaste', bubbles: true }));
    document.querySelector('#translate').click();
  })()`);
  const status = () => evaluate("document.querySelector('#status').textContent");
  const disabled = () => evaluate("document.querySelector('#copy').disabled");
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1100, height: 800, deviceScaleFactor: 1, mobile: false });
  await cdp('Page.navigate', { url });
  await eventually(() => evaluate("document.readyState === 'complete' && !!document.querySelector('#translate')"));
  const columns = () => evaluate("getComputedStyle(document.querySelector('.panels')).gridTemplateColumns.split(' ').length");
  assert.equal(await columns(), 2);
  await start('您好');
  await eventually(async () => (await status()) === '正在翻译…');
  assert.equal(await disabled(), true);
  assert.equal(await evaluate("document.querySelector('#output').value"), 'Сайн байна уу?\n');
  endStream();
  await eventually(async () => (await status()) === '翻译完成');
  assert.equal(await disabled(), false);
  // Headless Windows may refuse native clipboard access. Verify the text passed to the API with a stub.
  await evaluate("navigator.clipboard.writeText = async text => { window.copiedText = text; }; document.querySelector('#copy').click();");
  await eventually(async () => (await status()) === '已复制译文');
  assert.equal(await evaluate('window.copiedText'), 'Сайн байна уу?\n');
  await evaluate("navigator.clipboard.writeText = async () => { throw new Error('clipboard denied'); }; document.querySelector('#copy').click();");
  await eventually(async () => (await status()).includes('手动复制'));
  assert.ok(await evaluate("document.querySelector('#output').selectionEnd > 0"));
  await evaluate(`document.querySelector('[data-tool=en]').click()`);
  assert.equal(await evaluate("document.querySelector('#output').lang"), 'en');
  await start('你好，安然！');
  await eventually(async () => (await status()) === '正在翻译…');
  await evaluate(`document.querySelector('[data-tool=mn]').click()`);
  assert.equal(await evaluate("document.querySelector('#output').value"), 'Сайн байна уу?\n');
  endStream();
  await evaluate(`document.querySelector('[data-tool=en]').click()`);
  await eventually(async () => (await status()) === '翻译完成');
  assert.equal(await evaluate("document.querySelector('#output').value"), 'Hello, Anran!');
  await evaluate(`document.querySelector('[data-tool=mn]').click()`);
  await start('断流测试');
  await eventually(async () => (await status()) === '正在翻译…');
  endStream();
  await eventually(async () => (await status()).includes('译文未完成'));
  assert.equal(await disabled(), true);
  assert.equal(await evaluate("document.querySelector('#source').value"), '断流测试');
  await start('鉴权测试');
  await eventually(async () => (await status()).includes('鉴权失败'));
  assert.equal(await disabled(), true);
  await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: false });
  assert.equal(await columns(), 1);
  assert.ok(await evaluate('document.documentElement.scrollWidth <= innerWidth'));
  console.log('Browser checks passed: paste, streamed text before completion, copy, interrupted translation, authentication error, and responsive layout.');
  await cdp('Browser.close').catch(() => {});
} finally {
  socket?.close();
  if (browser.exitCode === null && browser.signalCode === null) browser.kill();
  await browserExit.catch(() => {});
  await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  // Remove only the unique directory returned by mkdtemp above.
  if (profile.startsWith(join(tmpdir(), 'mongolian-browser-'))) await rm(profile, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
}
