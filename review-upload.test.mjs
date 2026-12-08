import assert from 'node:assert/strict';
import { lstat, mkdtemp, readFile, readdir, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { FILE_BYTES, MAX_FILES, REQUEST_BYTES } from './review-limits.mjs';
import { receiveReviewUpload } from './review-upload.mjs';

const boundary = 'review-test-boundary';
const contentType = `multipart/form-data; boundary=${boundary}`;
const meta = (value = '{}', field = 'meta') => Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${field}"\r\n\r\n${value}\r\n`);
const file = (name = '手册.pdf', type = 'application/pdf', field = 'files') => Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${field}"; filename="${name}"\r\nContent-Type: ${type}\r\n\r\n`);
const line = Buffer.from('\r\n');
const end = Buffer.from(`--${boundary}--\r\n`);
const pdf = Buffer.from('%PDF-1.7\nexample\n%%EOF\n');
const pdfPart = [file(), pdf, line];
const validBody = [meta(), ...pdfPart, end];
const request = (chunks, headers = {}) => Object.assign(Readable.from(chunks, { objectMode: false }), {
  headers: { 'content-type': contentType, ...headers },
});
const pending = () => Object.assign(new PassThrough(), { headers: { 'content-type': contentType } });
const rejectWith = (operation, status) => assert.rejects(operation, error => {
  assert.equal(error.status, status);
  assert.ok(error.message);
  assert.doesNotMatch(error.message, /secret|unexpected end|review-upload-|ENOENT/i);
  return true;
});

const parent = await mkdtemp(join(tmpdir(), 'review-upload-test-'));
const originalTmp = process.env.TMPDIR;
process.env.TMPDIR = parent;
test.after(async () => {
  if (originalTmp === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = originalTmp;
  await rm(parent, { recursive: true, force: true });
});
const assertClean = async () => assert.deepEqual(await readdir(parent), []);

const zip = Buffer.from('504b03040a', 'hex');
const formats = [
  ['审阅.DOCX', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', zip],
  ['review.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', zip],
  ['review.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation', zip],
  ['review.pdf', 'application/pdf', pdf],
  ['review.png', 'image/png', Buffer.from('89504e470d0a1a0aff', 'hex')],
  ['review.jpg', 'image/jpeg', Buffer.from('ffd8ffe0', 'hex')],
  ['review.jpeg', 'image/jpg', Buffer.from('ffd8ffe0', 'hex')],
  ['review.webp', 'image/webp', Buffer.from('RIFF\x00\x00\x00\x00WEBP')],
];

for (const group of [formats.slice(0, MAX_FILES), formats.slice(MAX_FILES)]) {
  test(`stages ${group.map(([name]) => name).join(', ')} without altering bytes`, async t => {
    const raw = '  intentionally not JSON 中文  ';
    const parts = group.flatMap(([name, type, bytes]) => [file(name, type), ...[...bytes].map(byte => Buffer.from([byte])), line]);
    const result = await receiveReviewUpload(request([...parts, meta(raw), end]));
    t.after(result.cleanup);
    assert.equal(result.meta, raw);
    assert.equal(result.files.length, group.length);
    const root = dirname(result.files[0].path);
    assert.equal((await lstat(root)).mode & 0o777, 0o700);
    for (const [i, { name, path, type, size, ...rest }] of result.files.entries()) {
      const [filename, mime, bytes] = group[i];
      assert.deepEqual({ name, type, size }, { name: filename, type: mime, size: bytes.length });
      assert.deepEqual(rest, {});
      assert.equal(dirname(path), root);
      assert.notEqual(basename(path), filename);
      assert.equal((await lstat(path)).mode & 0o777, 0o600);
      assert.deepEqual(await readFile(path), bytes);
    }
    await Promise.all([result.cleanup(), result.cleanup()]);
    await assertClean();
  });
}

test('accepts generic MIME, duplicate display names, and exact metadata size; text-only stages nothing', async t => {
  const raw = 'x'.repeat(96 * 1024);
  const generic = [file('same.pdf', 'application/octet-stream'), pdf, line];
  const result = await receiveReviewUpload(request([meta(raw), ...generic, ...generic, end]));
  t.after(result.cleanup);
  assert.equal(result.meta, raw);
  assert.equal(result.files[0].type, 'application/octet-stream');
  assert.equal(result.files[0].name, result.files[1].name);
  assert.notEqual(result.files[0].path, result.files[1].path);
  await result.cleanup();
  const textOnly = await receiveReviewUpload(request([meta(), end]));
  assert.deepEqual(textOnly.files, []);
  await textOnly.cleanup();
  await assertClean();
});

test('video multipart is opt-in and permits one MP4 alongside an ordinary attachment', async t => {
  const video = [file('样片.mp4', 'video/mp4'), Buffer.from('\0\0\0\x18ftypisom'), line];
  const chunks = [meta(), ...video, ...pdfPart, end];
  await rejectWith(receiveReviewUpload(request(chunks)), 415);
  const staged = await receiveReviewUpload(request(chunks), undefined, { video: true });
  t.after(staged.cleanup);
  assert.deepEqual(staged.files.map(it => it.name), ['样片.mp4', '手册.pdf']);
  await staged.cleanup();
  await rejectWith(receiveReviewUpload(request([meta(), ...video, ...video, end]), undefined, { video: true }), 413);
  await assertClean();
});

const invalidInputs = [
  ['wrong media type', 415, validBody, { 'content-type': 'application/json' }],
  ['missing boundary', 400, validBody, { 'content-type': 'multipart/form-data; x=y' }],
  ['missing metadata', 400, [...pdfPart, end]],
  ['duplicate metadata', 400, [meta(), ...pdfPart, meta(), end]],
  ['unexpected field', 400, [meta('{}', 'other'), end]],
  ['unexpected file field', 400, [meta(), file('secret.pdf', 'application/pdf', 'other'), pdf, line, end]],
  ['oversized metadata', 413, [...pdfPart, meta('x'.repeat(96 * 1024 + 1)), end]],
  ['unsupported extension', 415, [meta(), file('secret.svg'), pdf, line, end]],
  ['mismatched MIME', 415, [meta(), file('secret.pdf', 'image/jpeg'), pdf, line, end]],
  ['path-like name', 400, [meta(), file('../secret.pdf'), pdf, line, end]],
  ['empty filename stem', 400, [meta(), file('.pdf'), pdf, line, end]],
  ['invalid second signature', 422, [meta(), ...pdfPart, file('secret.webp', 'image/webp'), Buffer.from('RIFF\0\0\0\0WAVE'), line, end]],
  ['partial signature', 422, [meta(), file(), Buffer.from('%PDF'), line, end]],
  ['empty file', 422, [meta(), file(), line, end]],
  ['sixth file', 413, [meta(), ...Array.from({ length: MAX_FILES + 1 }, () => pdfPart).flat(), end]],
  ['interrupted form', 400, [meta(), file(), pdf]],
  ['oversized declared body', 413, validBody, { 'content-length': String(REQUEST_BYTES + 1) }],
];
for (const [reason, status, chunks, headers] of invalidInputs) {
  test(`rejects ${reason} and removes temporary data`, async () => {
    const req = request(chunks, headers);
    try { await rejectWith(receiveReviewUpload(req), status); }
    finally { req.destroy(); }
    await assertClean();
  });
}

function* pad(bytes) {
  const block = Buffer.alloc(256 * 1024, 'x');
  while (bytes > 0) {
    yield block.subarray(0, Math.min(bytes, block.length));
    bytes -= block.length;
  }
}
function* largeFile(bytes) {
  yield meta();
  yield file();
  yield pdf;
  yield* pad(bytes - pdf.length);
  yield line;
  yield end;
}
function* largeRequest(bytes) {
  yield* validBody;
  yield* pad(bytes - validBody.reduce((sum, chunk) => sum + chunk.length, 0));
}

test('accepts exactly 100 MiB and rejects one additional streamed file byte', async t => {
  assert.equal(FILE_BYTES, 100 * 1024 * 1024);
  const result = await receiveReviewUpload(request(largeFile(FILE_BYTES)));
  t.after(result.cleanup);
  assert.equal(result.files[0].size, FILE_BYTES);
  assert.equal((await stat(result.files[0].path)).size, FILE_BYTES);
  await result.cleanup();
  const req = request(largeFile(FILE_BYTES + 1));
  try { await rejectWith(receiveReviewUpload(req), 413); }
  finally { req.destroy(); }
  await assertClean();
});

test('counts multipart framing and epilogue against the streamed 501 MiB cap', async t => {
  assert.equal(MAX_FILES, 5);
  assert.equal(REQUEST_BYTES, 501 * 1024 * 1024);
  const result = await receiveReviewUpload(request(largeRequest(REQUEST_BYTES)));
  t.after(result.cleanup);
  assert.equal(result.files[0].size, pdf.length);
  await result.cleanup();
  const req = request(largeRequest(REQUEST_BYTES + 1));
  try { await rejectWith(receiveReviewUpload(req), 413); }
  finally { req.destroy(); }
  await assertClean();
});

test('aborts an in-progress disk write without destroying the request', { timeout: 5000 }, async () => {
  const req = pending();
  const controller = new AbortController();
  const rejected = rejectWith(receiveReviewUpload(req, controller.signal), 408);
  req.write(Buffer.concat([meta(), file(), pdf, Buffer.alloc(256 * 1024)]));
  try {
    let size = 0;
    for (let attempt = 0; attempt < 100 && !size; attempt++) {
      const [root] = await readdir(parent);
      if (root) size = (await stat(join(parent, root, '1.pdf')).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      }))?.size;
      if (!size) await delay(5);
    }
    assert.ok(size > 0);
    controller.abort(new Error('secret cancellation reason'));
    await rejected;
    assert.equal(req.destroyed, false);
    await assertClean();
  } finally {
    controller.abort();
    req.destroy();
    await rejected;
  }
});

test('cleans up after transport disconnect and handles pre-aborted timeout', async () => {
  const req = pending();
  const rejected = rejectWith(receiveReviewUpload(req), 400);
  req.write(Buffer.concat([meta(), file(), pdf]));
  req.destroy(new Error('secret disconnect reason'));
  await rejected;
  await rejectWith(receiveReviewUpload(request(validBody), AbortSignal.abort(new DOMException('secret timeout', 'TimeoutError'))), 504);
  await assertClean();
});

test('does not follow a leaf or root symlink during cleanup', async t => {
  const target = await mkdtemp(join(parent, 'symlink-target-'));
  const targetFile = join(target, 'keep');
  await writeFile(targetFile, 'safe');
  const first = await receiveReviewUpload(request(validBody));
  t.after(first.cleanup);
  await symlink(target, join(dirname(first.files[0].path), 'dir-link'), 'dir');
  await symlink(targetFile, join(dirname(first.files[0].path), 'file-link'), 'file');
  await first.cleanup();
  assert.equal(await readFile(targetFile, 'utf8'), 'safe');

  const second = await receiveReviewUpload(request(validBody));
  t.after(second.cleanup);
  const root = dirname(second.files[0].path);
  await rename(root, join(target, 'moved'));
  await symlink(target, root, 'dir');
  await second.cleanup();
  assert.equal(await readFile(targetFile, 'utf8'), 'safe');
  assert.deepEqual(await readdir(parent), [basename(target)]);
  await rm(target, { recursive: true });
  await assertClean();
});
