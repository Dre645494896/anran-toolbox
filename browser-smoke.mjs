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
let endStream, finishReview, reviewAborted = false;
const reviewSubmissions = [];
const reviewRule = { id: 'TEST-DATE', text: '物料应注明活动日期。', required: true, appliesTo: '测试物料', source: '虚构测试指南 · §1', excerpt: '' };
const reservation = await new Promise(resolve => {
  const s = createApp();
  s.listen(0, '127.0.0.1', () => resolve(s));
});
const port = reservation.address().port;
await new Promise(resolve => reservation.close(resolve));
const url = `http://127.0.0.1:${port}`;
const password = 'browser-gate-test-password';
const server = createApp({ site: { origin: url, password, sessionSecret: 'browser-test-random-signing-secret-only' }, key: 'browser-test-only', review: { images: true, standards: { version: 'smoke-v1', notes: '非正式，仅用于测试', rules: [reviewRule] } }, fetchUpstream: async (_url, { body, signal }) => {
  const [system, user] = JSON.parse(body).messages;
  if (!user) return new Response('data: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
  const input = user.content;
  if (system.content.includes('安然物料审核助理')) {
    const submission = JSON.parse(Array.isArray(input) ? input[0].text : input);
    reviewSubmissions.push(submission);
    const hasImage = submission.material.some(item => item.visual);
    const report = { scope: '核对本次提交的材料。', findings: [{ severity: '一般', materialId: submission.material[0].id, ruleId: 'TEST-DATE', observation: '未提供日期。', suggestion: '补上起止日期。' }], manualChecks: [] };
    const frame = JSON.stringify({ choices: [{ delta: { content: JSON.stringify(report) }, finish_reason: 'stop' }] });
    const done = () => new Response(`data: ${frame}\n\ndata: [DONE]\n\n`, { headers: { 'Content-Type': 'text/event-stream' } });
    if (hasImage) return new Promise((resolve, reject) => {
      finishReview = () => resolve(done());
      signal.addEventListener('abort', () => { reviewAborted = true; reject(signal.reason); }, { once: true });
    });
    return done();
  }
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
await new Promise((resolve, reject) => server.once('error', reject).listen(port, '127.0.0.1', resolve));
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
  await eventually(() => evaluate("document.readyState === 'complete' && !!document.querySelector('input[name=password]')"));
  assert.equal(await evaluate("!!document.querySelector('#translate')"), false);
  assert.ok(await evaluate(`Math.abs(document.querySelector('main').getBoundingClientRect().top + document.querySelector('main').offsetHeight / 2 - innerHeight / 2) < 2`));
  await evaluate(`document.querySelector('input[name=password]').value = ${JSON.stringify(password)}; document.querySelector('form').requestSubmit()`);
  await eventually(() => evaluate("document.readyState === 'complete' && !!document.querySelector('#translate')"));
  await eventually(() => evaluate(`document.querySelector('#review-view').classList.contains('review-idle') && !document.querySelector('#review-new').disabled`));
  assert.equal(await evaluate(`document.querySelector('#translation-view').hidden`), true);
  await evaluate(`document.querySelector('[data-category=translate]').click()`);
  assert.equal(await evaluate(`document.querySelector('[data-tool=en]').getAttribute('aria-current')`), 'page');
  assert.equal(await evaluate(`document.querySelector('#output').lang`), 'en');
  await evaluate(`document.querySelector('[data-tool=mn]').click()`);
  const columns = () => evaluate("getComputedStyle(document.querySelector('.panels')).gridTemplateColumns.split(' ').length");
  assert.equal(await columns(), 2);
  const desktopCopyAligned = () => evaluate(`(() => {
    const buttons = ['#translate', '#copy'].map(selector => document.querySelector(selector));
    const [translateRect, copyRect] = buttons.map(button => button.getBoundingClientRect());
    const [sourceFooter, resultFooter] = buttons.map(button => button.parentElement.getBoundingClientRect());
    const centerY = rect => rect.top + rect.height / 2;
    return buttons.every(button => button.parentElement.classList.contains('panel-foot'))
      && Math.abs(centerY(translateRect) - centerY(copyRect)) < 1
      && Math.abs(sourceFooter.height - resultFooter.height) < 1
      && Math.abs(resultFooter.right - copyRect.right - 20) < 1
      && document.documentElement.scrollWidth <= innerWidth;
  })()`);
  assert.ok(await desktopCopyAligned());
  await start('您好');
  assert.ok(await desktopCopyAligned());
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
  await cdp('Emulation.setDeviceMetricsOverride', { width: 761, height: 800, deviceScaleFactor: 1, mobile: false });
  await eventually(desktopCopyAligned);
  const previousStatus = await status();
  await evaluate("document.querySelector('#status').textContent = '请手动复制已选中的译文。'.repeat(12)");
  assert.ok(await desktopCopyAligned());
  await evaluate(`document.querySelector('#status').textContent = ${JSON.stringify(previousStatus)}; document.querySelector('#copy').focus()`);
  await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: false });
  await eventually(() => evaluate("document.querySelector('#copy').parentElement.classList.contains('panel-head')"));
  assert.equal(await evaluate("document.activeElement.id"), 'copy');
  assert.equal(await columns(), 1);
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await eventually(desktopCopyAligned);
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1100, height: 800, deviceScaleFactor: 1, mobile: false });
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
  const reviewToggle = `document.querySelector('[data-category=review]')`;
  const translationToggle = `document.querySelector('[data-category=translate]')`;
  await evaluate(`${reviewToggle}.click()`);
  assert.equal(await evaluate(`document.querySelector('#translation-view').hidden`), true);
  assert.equal(await evaluate(`document.querySelector('#review-view').hidden`), false);
  await eventually(() => evaluate(`!document.querySelector('#review-new').disabled && Boolean(document.querySelector('.review-idle'))`));
  assert.ok(await evaluate(`document.querySelector('#review-sessions').hidden && !document.querySelector('#review-clear-history') && document.querySelector('#review-files').hidden && !document.querySelector('#review-attach').disabled`));
  await evaluate(`document.querySelector('#review-new').click()`);
  await evaluate(`(() => {
    const input = document.querySelector('#review-text');
    input.value = '示例活动 · 请审核海报文案';
    input.dispatchEvent(new InputEvent('input', { bubbles: true }));
    document.querySelector('#review-submit').click();
  })()`);
  try { await eventually(() => evaluate(`document.querySelector('#review-messages').textContent.includes('TEST-DATE')`)); }
  catch (error) {
    error.message += ` Review debug: ${JSON.stringify(await evaluate(`['review-status','review-settings','review-messages','review-storage'].map(id => document.getElementById(id).textContent)`))}`;
    throw error;
  }
  assert.ok(await evaluate(`document.querySelector('#review-messages').textContent.includes('smoke-v1')`));
  const saved = `new Promise(resolve => {
    const req = indexedDB.databases();
    req.then(rows => resolve(rows.length > 0));
  })`;
  await eventually(() => evaluate(saved));
  await evaluate(`${translationToggle}.click()`);
  assert.equal(await evaluate("document.querySelector('#source').value"), '鉴权测试');
  await cdp('Page.reload');
  await eventually(() => evaluate(`document.readyState === 'complete' && !!${reviewToggle} && document.querySelector('#review-view').classList.contains('review-idle') && !document.querySelector('#review-new').disabled`));
  await eventually(async () => {
    await evaluate(`${reviewToggle}.click()`);
    return evaluate(`!document.querySelector('#review-view').hidden`);
  });
  await eventually(() => evaluate(`Boolean(document.querySelector('.session-select'))`));
  await evaluate(`document.querySelector('.session-select').click()`);
  assert.ok(await evaluate(`document.querySelector('#review-messages').textContent.includes('TEST-DATE')`));
  assert.equal(await evaluate(`getComputedStyle(document.querySelector('.review-composer')).position`), 'sticky');
  await evaluate(`(() => {
    const transfer = new DataTransfer();
    const bytes = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jReUAAAAASUVORK5CYII='), ch => ch.charCodeAt(0));
    transfer.items.add(new File([bytes], '示例附件.png', { type: 'image/png' }));
    document.querySelector('#review-text').dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
  })()`);
  assert.match(await evaluate(`document.querySelector('#review-selected-files').textContent`), /示例附件\.png/);
  assert.ok(await evaluate(`document.querySelector('#review-selected-files').getBoundingClientRect().bottom <= document.querySelector('#review-text').getBoundingClientRect().top`));
  const progress = `document.querySelector('#review-messages .review-activity')`;
  const sendReview = `document.querySelector('#review-submit').click()`;
  assert.ok(await evaluate(`${sendReview}; document.querySelector('#review-selected-files').hidden && ${progress}.dataset.stage === 'connecting' && document.querySelector('.review-message-user:last-of-type').textContent.includes('示例附件.png') && !document.querySelector('.review-incomplete')`));
  await eventually(() => evaluate(`${progress}.dataset.stage === 'model' && !document.querySelector('#review-status').textContent`));
  await evaluate(`document.querySelector('#review-new').click()`);
  assert.ok(await evaluate(`!${progress}`));
  await evaluate(`document.querySelector('.session-select').click()`);
  assert.equal(await evaluate(`${progress}.dataset.stage`), 'model');
  await evaluate(sendReview);
  await eventually(() => reviewAborted);
  assert.match(await evaluate(`${progress}.textContent`), /已停止/);
  assert.ok(await evaluate(`document.querySelector('.review-incomplete') && !document.querySelector('#review-retry').disabled`));
  await evaluate(`document.querySelector('#review-retry').click()`);
  await eventually(() => reviewSubmissions.filter(item => item.material.some(material => material.visual)).length === 2);
  finishReview();
  await eventually(() => evaluate(`${progress}.hidden && document.querySelectorAll('.review-result').length === 2`));
  assert.equal(await evaluate(`document.querySelectorAll('.review-message-files').length`), 1);
  await evaluate(`const input = document.querySelector('#review-text'); input.value = '下一轮纯文字测试'; input.dispatchEvent(new InputEvent('input', { bubbles: true })); ${sendReview}`);
  await eventually(() => evaluate(`document.querySelectorAll('.review-result').length === 3`));
  assert.ok(reviewSubmissions.at(-1).material.every(item => !item.visual));
  await evaluate(`window.confirm = () => true; document.querySelector('.session-delete').click()`);
  await eventually(() => evaluate(`document.querySelector('#review-sessions').hidden && Boolean(document.querySelector('.review-idle'))`));
  await evaluate(`${translationToggle}.click()`);
  await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: false });
  assert.equal(await columns(), 1);
  assert.ok(await evaluate('document.documentElement.scrollWidth <= innerWidth'));
  await evaluate(`document.querySelector('#drawer-toggle').click()`);
  assert.equal(await evaluate(`document.querySelector('#drawer-toggle').getAttribute('aria-expanded')`), 'true');
  await evaluate(`${reviewToggle}.click()`);
  assert.ok(await evaluate('document.documentElement.scrollWidth <= innerWidth'));
  await eventually(() => evaluate(`document.querySelector('#review-selected-files').previousElementSibling.classList.contains('review-form-input')`));
  await evaluate(`document.querySelector('#drawer-close').click(); document.querySelector('#site-logout').click();`);
  await eventually(() => evaluate(`Boolean(document.querySelector('input[name=password]')) && !document.querySelector('#translate')`));
  console.log('Browser checks passed: site login and logout, translation, review, browser history, and mobile drawer.');
  await cdp('Browser.close').catch(() => {});
} finally {
  socket?.close();
  if (browser.exitCode === null && browser.signalCode === null) browser.kill();
  await browserExit.catch(() => {});
  await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  // Remove only the unique directory returned by mkdtemp above.
  if (profile.startsWith(join(tmpdir(), 'mongolian-browser-'))) await rm(profile, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
}
