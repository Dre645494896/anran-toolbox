import { createWriteStream } from 'node:fs';
import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import Busboy from 'busboy';

const MiB = 1024 * 1024;
const FILE_LIMIT = 100 * MiB;
const BODY_LIMIT = 101 * MiB;
const META_LIMIT = 96 * 1024;
const MAGIC = Buffer.from('%PDF-');
const fail = (status, message) => Object.assign(new Error(message), { status });
const invalidForm = () => fail(400, '请提交一份 PDF 手册及审核信息。');
const invalidPdf = () => fail(422, '文件开头不是有效的 PDF 签名。');
const bodyTooLarge = () => fail(413, '上传请求不能超过 101 MiB。');
const storageError = () => fail(500, '无法暂存 PDF 手册，请稍后重试。');
const transportError = () => fail(400, '未能接收完整的 PDF 手册。');

function pdfSignature(onInvalid) {
  const prefix = Buffer.alloc(MAGIC.length);
  let length = 0;
  return new Transform({
    transform(chunk, _encoding, done) {
      if (length === MAGIC.length) return done(null, chunk);
      const count = Math.min(MAGIC.length - length, chunk.length);
      chunk.copy(prefix, length, 0, count);
      length += count;
      if (!prefix.subarray(0, length).equals(MAGIC.subarray(0, length))) {
        onInvalid();
        return done(invalidPdf());
      }
      if (length < MAGIC.length) return done();
      this.push(prefix);
      done(null, chunk.subarray(count));
    },
    flush(done) {
      if (length === MAGIC.length) return done();
      onInvalid();
      done(invalidPdf());
    },
  });
}

/** Receive one PDF to private temporary storage. The caller owns cleanup on success. */
export async function receiveBooklet(req, signal) {
  const cancellation = () => signal?.reason?.status === 504 || signal?.reason?.name === 'TimeoutError'
    ? fail(504, '接收 PDF 手册超时，请重试。')
    : fail(408, '已取消接收 PDF 手册。');
  if (signal?.aborted) throw cancellation();
  if (!/^multipart\/form-data\s*;/i.test(req.headers['content-type'] || '')) throw fail(415, '请通过 PDF 手册审核表单提交。');
  if (Number(req.headers['content-length']) > BODY_LIMIT) throw bodyTooLarge();

  let parser;
  try {
    parser = Busboy({
      headers: req.headers,
      defParamCharset: 'utf8',
      // Reject path-like input rather than silently taking its basename.
      preservePath: true,
      limits: { files: 1, fields: 1, parts: 3, fileSize: FILE_LIMIT + 1, fieldSize: META_LIMIT + 1 },
    });
  } catch { throw invalidForm(); }

  let dir, path, name, meta, writeTask, cleanupTask;
  const cleanup = async () => {
    if (!dir) return;
    cleanupTask ??= rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {
      cleanupTask = undefined;
      throw storageError();
    });
    await cleanupTask;
  };

  let bodyBytes = 0;
  const counter = new Transform({
    transform(chunk, _encoding, done) {
      bodyBytes += chunk.length;
      if (bodyBytes > BODY_LIMIT) {
        stop(bodyTooLarge());
        return done(bodyTooLarge());
      }
      done(null, chunk);
    },
  });
  const writeAbort = new AbortController();
  let failure, resolveParse;
  const parsed = new Promise(resolve => { resolveParse = resolve; });
  const stop = error => {
    if (failure) return;
    failure = error;
    writeAbort.abort();
    resolveParse();
  };
  const onAbort = () => stop(cancellation());
  const onTransportError = () => stop(transportError());
  const onTransportClose = () => {
    if (!req.readableEnded) onTransportError();
    req.removeListener('error', onTransportError);
  };

  req.once('error', onTransportError);
  req.once('close', onTransportClose);
  signal?.addEventListener('abort', onAbort, { once: true });
  counter.on('error', onTransportError);
  parser.on('error', () => stop(invalidForm()));
  parser.once('close', resolveParse);
  for (const event of ['filesLimit', 'fieldsLimit', 'partsLimit']) parser.on(event, () => stop(invalidForm()));
  parser.on('field', (field, value, { nameTruncated, valueTruncated }) => {
    if (field !== 'meta' || typeof value !== 'string' || nameTruncated) return stop(invalidForm());
    if (valueTruncated) return stop(fail(413, '审核信息不能超过 96 KiB。'));
    meta = value;
  });
  parser.on('file', (field, stream, { filename, mimeType }) => {
    // Busboy can destroy its active file stream before the disk pipeline starts.
    stream.on('error', () => stop(invalidForm()));
    if (failure) return;
    if (field !== 'files') return stop(invalidForm());
    if (typeof filename !== 'string' || filename.length > 180 || !/\.pdf$/i.test(filename)
        || !filename.slice(0, -4).trim() || /[\x00-\x1f\x7f-\x9f/\\]/.test(filename)) {
      return stop(fail(400, '请使用带 .pdf 扩展名的有效文件名。'));
    }
    if (mimeType !== 'application/pdf' && mimeType !== 'application/octet-stream') {
      return stop(fail(415, '仅支持 PDF 格式的手册。'));
    }
    name = filename;
    stream.once('limit', () => stop(fail(413, 'PDF 手册不能超过 100 MiB。')));
    writeTask = (async () => {
      dir = await mkdtemp(join(tmpdir(), 'review-booklet-'));
      await chmod(dir, 0o700);
      if (failure) return;
      path = join(dir, 'booklet.pdf');
      const output = createWriteStream(path, { flags: 'wx', mode: 0o600 });
      // Record storage errors before pipeline destroys the source stream as a side effect.
      output.once('error', () => stop(storageError()));
      await pipeline(stream, pdfSignature(() => stop(invalidPdf())), output, { signal: writeAbort.signal });
      if (!failure) await chmod(path, 0o600);
    })().catch(() => stop(storageError()));
  });

  if (signal?.aborted) onAbort();
  else if (req.destroyed || req.readableEnded) onTransportError();
  else req.pipe(counter).pipe(parser);

  try {
    await parsed;
    if (!failure && (!writeTask || meta === undefined)) stop(invalidForm());
    if (failure) {
      req.unpipe(counter);
      counter.destroy();
      parser.destroy();
    }
    await writeTask;
    if (failure) {
      await cleanup();
      throw failure;
    }
    return { path, name, meta, cleanup };
  } finally {
    signal?.removeEventListener('abort', onAbort);
    // On an incomplete request leave the transport listener in place until close,
    // so a later disconnect cannot become an unhandled stream error.
    if (req.readableEnded || req.closed) {
      req.removeListener('close', onTransportClose);
      req.removeListener('error', onTransportError);
    }
  }
}
