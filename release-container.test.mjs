import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { Readable } from 'node:stream';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { PDFDocument } from 'pdf-lib';
import sharp from 'sharp';
import { getLinuxVideoCapability } from './review-video-linux.mjs';
import { createApp } from './server.mjs';
import { readSse } from './sse.mjs';

const exec = promisify(execFile);
const MiB = 1024 ** 2;
const origin = 'https://release-check.example.com';
const password = 'release-check-fixture-password';
const localHeaders = { Host: new URL(origin).host, Origin: origin };

test('Linux Docker image serves authenticated compression and video evidence', {
  skip: process.env.ANRAN_RELEASE_CONTAINER_TEST !== '1', timeout: 90_000,
}, async t => {
  assert.equal(process.platform, 'linux');
  const capability = await getLinuxVideoCapability();
  assert.equal(capability.available, true);
  assert.equal(capability.speech, false);
  const directory = await mkdtemp(join(tmpdir(), 'anran-release-check-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const frame = join(directory, 'frame.png');
  const sample = join(directory, 'sample.mp4');
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><rect width="640" height="360" fill="white"/><text x="45" y="180" font-family="DejaVu Sans" font-size="55">SAMPLE 2026</text></svg>');
  await sharp(svg).png({ compressionLevel: 0 }).toFile(frame);
  await exec('ffmpeg', ['-v', 'error', '-loop', '1', '-i', frame, '-f', 'lavfi', '-i', 'sine=frequency=600',
    '-t', '3', '-c:v', 'libx264', '-threads', '1', '-pix_fmt', 'yuv420p', '-c:a', 'aac', sample]);

  const evidence = [];
  const server = createApp({ production: true, key: 'synthetic-fixture-key',
    site: { origin, password, sessionSecret: 'synthetic-release-session-32-bytes-minimum' },
    review: { directPdf: true, standards: { version: 'test-v1', notes: '合成样本验证', rules: [
      { id: 'TEST', text: '检查示例年份。', source: '合成样本', excerpt: '', required: true, appliesTo: '物料' },
    ] } },
    async fetchUpstream(_url, options) {
      const { messages } = JSON.parse(options.body);
      if (Array.isArray(messages[1].content)) evidence.push(messages[1].content);
      const report = JSON.stringify({ scope: '已核对合成取证样例', findings: [], manualChecks: [] });
      return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: report }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`, {
        headers: { 'Content-Type': 'text/event-stream' },
      });
    },
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  let cookies = [];
  const request = async (path, { headers, body, method = 'GET' } = {}) => {
    const outgoing = new Request(base + path, { method, headers, body });
    // Use HTTP transport to emulate Render forwarding the verified public Host.
    const incoming = await new Promise((resolve, reject) => {
      const client = httpRequest(base + path, { method, headers: {
        ...Object.fromEntries(outgoing.headers), ...localHeaders, ...(cookies.length ? { Cookie: cookies.join('; ') } : {}),
      } }, resolve);
      client.on('error', reject);
      if (outgoing.body) Readable.fromWeb(outgoing.body).on('error', reject).pipe(client);
      else client.end();
    });
    for (const cookie of (incoming.headers['set-cookie'] ?? []).map(value => value.split(';')[0])) {
      if (!cookies.includes(cookie)) cookies.push(cookie);
    }
    return new Response(Readable.toWeb(incoming), { status: incoming.statusCode, headers: incoming.headers });
  };
  assert.match(await (await request('/')).text(), /type="password"/u);
  for (const path of ['/api/review', '/api/review/video', '/api/compress', '/api/compress/stage', '/api/compress/estimate', '/api/compress/run']) {
    assert.equal((await request(path)).status, 401, path);
  }
  assert.equal((await request('/api/login', { method: 'POST', body: new URLSearchParams({ password }) })).status, 303);
  assert.match(await (await request('/')).text(), /id="compress-view"/u);
  const caps = await (await request('/api/review')).json();
  assert.equal(caps.video, true);
  assert.equal(caps.videoSpeech, false);
  assert.equal(caps.videoMaxBytes, 50 * MiB);
  const compression = await (await request('/api/compress')).json();
  assert.deepEqual(compression.formats.sort(), ['docx', 'jpg', 'pdf', 'png', 'pptx', 'webp', 'xlsx']);
  assert.ok(Object.values(compression.limits).every(limit => limit.maxBytes === 50 * MiB));

  const pdf = await PDFDocument.create();
  const photo = await pdf.embedJpg(await sharp(frame).resize(1800).jpeg({ quality: 100 }).toBuffer());
  const page = pdf.addPage([1800, 1012]);
  page.drawImage(photo, { width: 1800, height: 1012 });
  const pdfData = await pdf.save({ useObjectStreams: false });
  const control = (action, token, mode) => request(`/api/compress/${action}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token, mode }),
  });
  for (const [file, input, mime, mode] of [
    ['sample.png', await readFile(frame), 'image/png', 'preserve'], ['sample.pdf', pdfData, 'application/pdf', 'extreme'],
  ]) {
    const form = new FormData();
    form.set('mode', 'preserve');
    form.set('file', new Blob([input], { type: mime }), file);
    const staged = await request('/api/compress/stage', { method: 'POST', body: form });
    assert.equal(staged.status, 200);
    const { token } = await staged.json();
    const estimate = await control('estimate', token, mode);
    assert.equal(estimate.status, 200, await estimate.clone().text());
    const { estimatedBytes } = await estimate.json();
    assert.ok(estimatedBytes > 0 && estimatedBytes < input.length, `${file} estimated ${estimatedBytes} from ${input.length}`);
    const download = await control('run', token, mode);
    assert.equal(download.status, 200);
    assert.equal(download.headers.get('content-type'), mime);
    assert.match(download.headers.get('content-disposition'), /^attachment;/u);
    const output = Buffer.from(await download.arrayBuffer());
    assert.equal(output.byteLength, estimatedBytes);
    if (mime === 'application/pdf') assert.equal((await PDFDocument.load(output)).getPageCount(), 1);
    else assert.deepEqual(await sharp(output).raw().toBuffer(), await sharp(input).raw().toBuffer());
  }

  const videoForm = new FormData();
  videoForm.set('meta', JSON.stringify({ text: '核对合成样片画面和文字。' }));
  videoForm.set('files', new Blob([await readFile(sample)], { type: 'video/mp4' }), 'sample.mp4');
  const video = await request('/api/review/video', { method: 'POST', body: videoForm });
  assert.equal(video.status, 200);
  let report;
  for await (const event of readSse(video.body)) {
    if (event.event === 'error') assert.fail(event.data);
    if (event.event === 'done') report = JSON.parse(event.data);
  }
  assert.ok(report);
  assert.match(report.coverage.join('\n'), /已审核画面时间点.*00:00/u);
  assert.match(report.coverage.join('\n'), /模型核对已识别的画面文字/u);
  assert.match(report.coverage.join('\n'), /口播未审核.*00:00.*00:03/u);
  assert.ok(evidence.some(batch => /^data:application\/pdf;base64,/u.test(batch[1].file.file_data)));
  assert.ok(evidence.some(batch => /SAMPLE\s+2026/u.test(batch[0].text)));

  const oversize = Buffer.alloc(50 * MiB + 1);
  Buffer.from('0000ftyp').copy(oversize);
  const largeVideo = new FormData();
  largeVideo.set('meta', '{}');
  largeVideo.set('files', new Blob([oversize], { type: 'video/mp4' }), 'large.mp4');
  // The report connection can finish before the server releases its slot after file cleanup.
  let rejected = await request('/api/review/video', { method: 'POST', body: largeVideo });
  for (let attempt = 0; rejected.status === 429 && attempt < 8; attempt++) {
    await rejected.arrayBuffer();
    await delay(50);
    rejected = await request('/api/review/video', { method: 'POST', body: largeVideo });
  }
  assert.equal(rejected.status, 413);
  assert.match((await rejected.json()).message, /50 MiB/u);
  const largeImage = new FormData();
  largeImage.set('mode', 'preserve');
  largeImage.set('file', new Blob([oversize], { type: 'image/png' }), 'large.png');
  assert.equal((await request('/api/compress/stage', { method: 'POST', body: largeImage })).status, 413);
});
