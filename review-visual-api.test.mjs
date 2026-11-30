import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './server.mjs';
import { readSse } from './sse.mjs';
import { imagePdf } from './review-visual.mjs';
import sharp from 'sharp';

const rule = { id: 'TEST', text: '测试示例要求注明日期。', source: '测试资料', excerpt: '', required: true, appliesTo: '测试' };
const standards = { version: 'visual-test', notes: 'test', rules: [rule] };

test('PDF transport, image wrapping, and validated physical page citations', async t => {
  const image = await sharp({ create: { width: 16, height: 16, channels: 3, background: '#4444ff' } }).png().toBuffer();
  const jpeg = await sharp(image).jpeg().toBuffer();
  const webp = await sharp(image).webp().toBuffer();
  const pdf = await imagePdf({ buffer: image, mime: 'image/png' });
  let calls = 0;
  const server = createApp({ key: 'fake-visual-key', review: { standards, directPdf: true }, fetchUpstream: async (_, { body }) => {
    calls++;
    const content = JSON.parse(body).messages[1].content;
    assert.equal(content[1].type, 'file');
    assert.match(content[1].file.file_data, /^data:application\/pdf;base64,JVBERi0/);
    const material = JSON.parse(content[0].text.split('\n')[0]).material;
    const report = { scope: '示例', findings: [{ severity: '一般', materialId: material[0].id, ruleId: 'TEST', observation: '未见日期。', suggestion: '请补日期。' }], manualChecks: [] };
    return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: JSON.stringify(report) }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`, { headers: { 'Content-Type': 'text/event-stream' } });
  } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  for (const [route, bytes, type, name, location] of [
    ['', image, 'image/png', 'sample.png', 'sample.png'],
    ['', jpeg, 'image/jpeg', 'sample.jpg', 'sample.jpg'],
    ['', webp, 'image/webp', 'sample.webp', 'sample.webp'],
    ['/booklet', pdf, 'application/pdf', 'sample.pdf', 'sample.pdf · PDF 第 1 页'],
  ]) {
    const form = new FormData();
    form.set('meta', '{"text":"请检查日期"}');
    form.set('files', new Blob([bytes], { type }), name);
    const response = await fetch(`${origin}/api/review${route}`, { method: 'POST', body: form, headers: { Origin: origin } });
    let done;
    for await (const frame of readSse(response.body)) if (frame.event === 'done') done = JSON.parse(frame.data);
    assert.equal(done?.findings[0]?.location, location);
    assert.match(done.scope, /完成视觉审核 1\/1 页/);
    assert.equal(done.version, 'visual-test');
  }
  assert.equal(calls, 4);
});
