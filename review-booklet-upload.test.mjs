import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import test from 'node:test';
import { receiveBooklet } from './review-booklet-upload.mjs';

const boundary = 'review-test-boundary';
const type = `multipart/form-data; boundary=${boundary}`;
const MiB = 1024 * 1024;
const pdf = Buffer.from('%PDF-1.7\nexample\n%%EOF\n');
const metaPart = (value = '{}', field = 'meta') => Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${field}"\r\n\r\n${value}\r\n`);
const filePart = (name = '手册.pdf', mime = 'application/pdf', field = 'files') => Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${field}"; filename="${name}"\r\nContent-Type: ${mime}\r\n\r\n`);
const line = Buffer.from('\r\n');
const end = Buffer.from(`--${boundary}--\r\n`);
const body = (...parts) => [metaPart(), filePart(), pdf, line, ...parts, end];
function request(chunks, headers = {}) {
  return Object.assign(Readable.from(chunks, { objectMode: false }), { headers: { 'content-type': type, ...headers } });
}
function pendingRequest() {
  return Object.assign(new PassThrough(), { headers: { 'content-type': type } });
}
const rejectWith = (operation, status) => assert.rejects(operation, error => {
  assert.equal(error.status, status);
  assert.ok(error.message);
  assert.doesNotMatch(error.message, /private|Unexpected end|ENOENT/i);
  return true;
});

const tmp = await mkdtemp(join(tmpdir(), 'booklet-upload-test-'));
const originalTmp = process.env.TMPDIR;
process.env.TMPDIR = tmp;
test.after(async () => {
  if (originalTmp === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = originalTmp;
  await rm(tmp, { recursive: true, force: true });
});

for (const mime of ['application/pdf', 'application/octet-stream']) {
  test(`streams a split PDF signature for ${mime} and returns raw meta`, async t => {
    const raw = '  intentionally not JSON 中文  ';
    const req = request([filePart('校样.PDF', mime), pdf.subarray(0, 2), pdf.subarray(2, 4), pdf.subarray(4), line, metaPart(raw), end]);
    const result = await receiveBooklet(req, new AbortController().signal);
    t.after(result.cleanup);
    assert.deepEqual(await readFile(result.path), pdf);
    assert.equal(result.name, '校样.PDF');
    assert.equal(result.meta, raw);
    assert.equal((await stat(dirname(result.path))).mode & 0o777, 0o700);
    assert.equal((await stat(result.path)).mode & 0o777, 0o600);
    await Promise.all([result.cleanup(), result.cleanup()]);
    assert.deepEqual(await readdir(tmp), []);
  });
}

const invalidInputs = [
  ['wrong media type', 415, () => request(body(), { 'content-type': 'application/json' })],
  ['missing boundary', 400, () => request(body(), { 'content-type': 'multipart/form-data; x=y' })],
  ['missing file', 400, () => request([metaPart(), end])],
  ['missing meta', 400, () => request([filePart(), pdf, line, end])],
  ['duplicate meta', 400, () => request(body(metaPart()))],
  ['unknown field', 400, () => request([metaPart('{}', 'private'), filePart(), pdf, line, end])],
  ['wrong file field', 400, () => request([metaPart(), filePart('valid.pdf', 'application/pdf', 'private'), pdf, line, end])],
  ['duplicate file', 400, () => request(body(filePart(), pdf, line))],
  ['interrupted form', 400, () => request([metaPart(), filePart(), pdf])],
  ['bad MIME', 415, () => request([metaPart(), filePart('valid.pdf', 'text/plain'), pdf, line, end])],
  ['path-like name', 400, () => request([metaPart(), filePart('private/valid.pdf'), pdf, line, end])],
  ['wrong extension', 400, () => request([metaPart(), filePart('private.jpg'), pdf, line, end])],
  ['empty filename stem', 400, () => request([metaPart(), filePart('.pdf'), pdf, line, end])],
  ['leading garbage before magic', 422, () => request([metaPart(), filePart(), Buffer.from(' '), pdf, line, end])],
  ['short magic', 422, () => request([metaPart(), filePart(), Buffer.from('%PDF'), line, end])],
  ['oversized metadata', 413, () => request([metaPart('x'.repeat(96 * 1024 + 1)), filePart(), pdf, line, end])],
  ['oversized declared body', 413, () => request(body(), { 'content-length': String(101 * MiB + 1) })],
];
for (const [reason, status, createRequest] of invalidInputs) {
  test(`rejects ${reason} and removes any temporary data`, async () => {
    const req = createRequest();
    try { await rejectWith(receiveBooklet(req), status); }
    finally { req.destroy(); }
    assert.deepEqual(await readdir(tmp), []);
  });
}

function* largeBody(limit, { epilogue = false } = {}) {
  yield metaPart();
  yield filePart();
  yield pdf;
  if (epilogue) { yield line; yield end; }
  const block = Buffer.alloc(256 * 1024, 'x');
  let remaining = epilogue ? limit : limit - pdf.length;
  while (remaining > 0) {
    yield block.subarray(0, Math.min(remaining, block.length));
    remaining -= block.length;
  }
  if (!epilogue) { yield line; yield end; }
}

test('accepts exactly 100 MiB without accumulating the PDF in memory', async t => {
  const result = await receiveBooklet(request(largeBody(100 * MiB)));
  t.after(result.cleanup);
  assert.equal((await stat(result.path)).size, 100 * MiB);
  await result.cleanup();
  assert.deepEqual(await readdir(tmp), []);
});

test('rejects an unannounced file one byte above 100 MiB', async () => {
  const req = request(largeBody(100 * MiB + 1));
  try { await rejectWith(receiveBooklet(req), 413); }
  finally { req.destroy(); }
  assert.deepEqual(await readdir(tmp), []);
});

test('enforces the streamed body limit including multipart epilogue bytes', async () => {
  const req = request(largeBody(101 * MiB, { epilogue: true }));
  try { await rejectWith(receiveBooklet(req), 413); }
  finally { req.destroy(); }
  assert.deepEqual(await readdir(tmp), []);
});

test('abort cleans up a partially uploaded PDF without destroying the HTTP request', { timeout: 5000 }, async () => {
  const req = pendingRequest();
  const controller = new AbortController();
  const result = receiveBooklet(req, controller.signal);
  const rejected = rejectWith(result, 408);
  req.write(Buffer.concat([metaPart(), filePart(), pdf]));
  req.write(Buffer.alloc(512 * 1024, 'x'));
  try {
    // Wait for real disk state before aborting, while leaving the request open.
    let size = 0;
    for (let attempt = 0; attempt < 100 && !size; attempt++) {
      const [dir] = await readdir(tmp);
      if (dir) size = await stat(join(tmp, dir, 'booklet.pdf')).then(info => info.size, error => {
        if (error.code !== 'ENOENT') throw error;
        return 0;
      });
      if (!size) await delay(5);
    }
    assert.ok(size > 0);
    controller.abort(new Error('private cancellation reason'));
    await rejected;
    assert.equal(req.destroyed, false);
    assert.deepEqual(await readdir(tmp), []);
  } finally {
    controller.abort();
    req.destroy();
    await rejected;
  }
});

test('transport disconnect cleans up, and an already timed-out signal is safe', async () => {
  const req = pendingRequest();
  const result = rejectWith(receiveBooklet(req), 400);
  req.write(Buffer.concat([metaPart(), filePart(), pdf]));
  req.destroy(new Error('private network details'));
  await result;
  assert.deepEqual(await readdir(tmp), []);
  await rejectWith(receiveBooklet(request(body()), AbortSignal.abort(Object.assign(new Error('private reason'), { status: 504 }))), 504);
});
