import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { createServer } from 'node:http';
import { createReviewHandler } from './review-api.mjs';
import { readSse } from './sse.mjs';

test('authenticated staged PNG larger than the previous per-format limit reaches the model', async t => {
  const width = 1550, height = 1150;
  const pixels = Buffer.alloc(width * height * 3);
  let rng = 2;
  for (let i = 0; i < pixels.length; i++) { rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0; pixels[i] = rng >>> 24; }
  const png = await sharp(pixels, { raw: { width, height, channels: 3 } }).png({ compressionLevel: 0 }).toBuffer();
  assert.ok(png.length > 4 * 1024 * 1024);
  const standards = { version:'test',notes:'test',rules:[{id:'S',text:'检查',source:'测试',excerpt:'',required:true,appliesTo:'样例'}] };
  let calls = 0;
  const handler = createReviewHandler({ key:'mock', authorized:true, localOcr:false, review:{ standards, directPdf:true }, fetchUpstream: async (_, options) => {
    calls++; const content = JSON.parse(options.body).messages[1].content;
    assert.equal(content[1].type, 'file');
    const response = { scope:'test', findings:[], manualChecks:[] };
    return new Response(`data: ${JSON.stringify({choices:[{delta:{content:JSON.stringify(response)},finish_reason:'stop'}]})}\n\ndata: [DONE]\n\n`, {headers:{'Content-Type':'text/event-stream'}});
  } });
  const server = createServer(handler);
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const form = new FormData();
  form.set('meta', '{"text":"请检查图像"}');
  form.set('files', new Blob([png], {type:'image/png'}), 'synthetic.png');
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/review`, {method:'POST',body:form});
  let report;
  for await(const frame of readSse(response.body)) if(frame.event === 'done') report=JSON.parse(frame.data);
  assert.equal(calls,1);
  assert.match(report?.scope,/1\/1 页/);
});
