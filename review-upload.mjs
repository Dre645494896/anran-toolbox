import { createWriteStream } from 'node:fs';
import { chmod, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import Busboy from 'busboy';
import { FILE_BYTES, MAX_FILES, REQUEST_BYTES, VIDEO_BYTES } from './review-limits.mjs';

const META_BYTES = 96 * 1024;
const genericMime = 'application/octet-stream';
const types = new Map([
  ['.docx', ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'zip']],
  ['.xlsx', ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'zip']],
  ['.pptx', ['application/vnd.openxmlformats-officedocument.presentationml.presentation', 'zip']],
  ['.pdf', ['application/pdf', 'pdf']],
  ['.png', ['image/png', 'png']],
  ['.jpg', ['image/jpeg', 'jpeg']],
  ['.jpeg', ['image/jpeg', 'jpeg']],
  ['.webp', ['image/webp', 'webp']],
]);
// Only identify the outer format here; downstream readers still validate structure.
const signatures = {
  zip: [[0, Buffer.from('PK\x03\x04')]],
  pdf: [[0, Buffer.from('%PDF-')]],
  png: [[0, Buffer.from('89504e470d0a1a0a', 'hex')]],
  jpeg: [[0, Buffer.from('ffd8ff', 'hex')]],
  webp: [[0, Buffer.from('RIFF')], [8, Buffer.from('WEBP')]],
};
const videoTypes = new Map([['.mp4', 'video/mp4'], ['.mov', 'video/quicktime']]);
signatures.video = [[4, Buffer.from('ftyp')]];
const fail = (status, message) => Object.assign(new Error(message), { status });
const invalidForm = () => fail(400, '上传表单不完整或格式不正确。');
const invalidSignature = () => fail(422, '附件内容与扩展名不符，或附件为空。');
const bodyTooLarge = () => fail(413, '上传请求不能超过 501 MiB。');
const fileTooLarge = () => fail(413, '每个附件不能超过 100 MiB。');
const storageError = () => fail(500, '无法暂存审核附件，请稍后重试。');
const transportError = () => fail(400, '未能接收完整的附件。');

const videoTooLarge = limit => fail(413, `视频不能超过 ${limit / 1024 ** 2} MiB。`);

function verifyFile(file, kind, limit, stop) {
  const checks = signatures[kind];
  const prefix = Buffer.alloc(Math.max(...checks.map(([offset, bytes]) => offset + bytes.length)));
  let length = 0;
  const invalid = done => {
    const error = invalidSignature();
    stop(error);
    done(error);
  };
  return new Transform({
    transform(chunk, _encoding, done) {
      file.size += chunk.length;
      if (file.size > limit) {
        const error = kind === 'video' ? videoTooLarge(limit) : fileTooLarge();
        stop(error);
        return done(error);
      }
      if (length === prefix.length) return done(null, chunk);
      const count = Math.min(prefix.length - length, chunk.length);
      chunk.copy(prefix, length, 0, count);
      length += count;
      // Check partial signatures as soon as their bytes are available.
      for (const [offset, bytes] of checks) {
        const available = Math.min(bytes.length, length - offset);
        if (available > 0 && !prefix.subarray(offset, offset + available).equals(bytes.subarray(0, available))) {
          return invalid(done);
        }
      }
      if (length < prefix.length) return done();
      this.push(prefix);
      done(null, chunk.subarray(count));
    },
    flush(done) {
      if (length !== prefix.length) return invalid(done);
      done();
    },
  });
}

/** Receive a multipart review form to private temporary storage. Caller owns cleanup on success. */
export async function receiveReviewUpload(req, signal, { video = false, videoBytes = VIDEO_BYTES } = {}) {
  const requestBytes = REQUEST_BYTES + (video ? videoBytes - FILE_BYTES : 0);
  const tooLarge = () => video ? fail(413, '视频和其他附件合计超过本轮上传上限。') : bodyTooLarge();
  let videoCount = 0;
  const cancellation = () => signal?.reason?.status === 504 || signal?.reason?.name === 'TimeoutError'
    ? fail(504, '接收审核附件超时，请重试。')
    : fail(408, '已取消接收审核附件。');
  if (signal?.aborted) throw cancellation();
  if (!/^multipart\/form-data\s*;/i.test(req.headers['content-type'] || '')) throw fail(415, '请以审核表单重新提交。');
  if (Number(req.headers['content-length']) > requestBytes) throw tooLarge();

  let parser;
  try {
    parser = Busboy({
      headers: req.headers,
      defParamCharset: 'utf8',
      preservePath: true,
      limits: {
        files: MAX_FILES, fields: 1, parts: MAX_FILES + 2,
        // Busboy truncates at (rather than above) a file/field size limit.
        fileSize: (video ? Math.max(videoBytes, FILE_BYTES) : FILE_BYTES) + 1, fieldSize: META_BYTES + 1,
      },
    });
  } catch { throw invalidForm(); }

  let dir, dirTask, cleanupTask;
  const getDir = () => dirTask ??= (async () => {
    dir = await mkdtemp(join(await realpath(tmpdir()), 'review-upload-'));
    await chmod(dir, 0o700);
    return dir;
  })();
  const cleanup = async () => {
    if (!dir) return;
    // The root is a private, server-created directory. rm unlinks symlinks rather
    // than following them; neither directory nor leaf names come from the request.
    cleanupTask ??= rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {
      cleanupTask = undefined;
      throw storageError();
    });
    await cleanupTask;
  };

  let bodyBytes = 0, meta, failure, resolveParse;
  const files = [], writes = [];
  const parsed = new Promise(resolve => { resolveParse = resolve; });
  const writeAbort = new AbortController();
  const stop = error => {
    if (failure) return;
    failure = error;
    resolveParse();
    // Busboy may be in the middle of a write/limit callback on this stack.
    queueMicrotask(() => writeAbort.abort());
  };
  const counter = new Transform({
    transform(chunk, _encoding, done) {
      bodyBytes += chunk.length;
      if (bodyBytes > requestBytes) {
        const error = tooLarge();
        stop(error);
        return done(error);
      }
      done(null, chunk);
    },
  });
  const onAbort = () => stop(cancellation());
  const onTransportError = () => stop(transportError());
  const onTransportClose = () => {
    if (!req.readableEnded) onTransportError();
    req.removeListener('error', onTransportError);
  };

  req.on('error', onTransportError);
  req.once('close', onTransportClose);
  signal?.addEventListener('abort', onAbort, { once: true });
  counter.on('error', onTransportError);
  parser.on('error', () => stop(invalidForm()));
  parser.once('close', resolveParse);
  parser.once('filesLimit', () => stop(fail(413, `最多上传 ${MAX_FILES} 个附件。`)));
  for (const event of ['fieldsLimit', 'partsLimit']) parser.once(event, () => stop(invalidForm()));
  parser.on('field', (field, value, { nameTruncated, valueTruncated }) => {
    if (field !== 'meta' || meta !== undefined || typeof value !== 'string' || nameTruncated) return stop(invalidForm());
    if (valueTruncated) return stop(fail(413, '审核信息不能超过 96 KiB。'));
    meta = value;
  });
  parser.on('file', (field, stream, { filename, mimeType }) => {
    // Install before awaiting a temp directory: parser errors can end this stream first.
    stream.on('error', () => stop(invalidForm()));
    if (failure) return;
    if (field !== 'files') return stop(invalidForm());
    if (typeof filename !== 'string' || filename.length > 180 || /[\p{Cc}\p{Cf}/\\]/u.test(filename)) {
      return stop(fail(400, '请使用有效的附件文件名。'));
    }
    const ext = extname(filename);
    if (!ext || !filename.slice(0, -ext.length).trim()) return stop(fail(400, '请使用带扩展名的有效附件文件名。'));
    const extension = ext.toLowerCase();
    const videoMime = video && videoTypes.get(extension);
    const known = videoMime ? [videoMime, 'video'] : types.get(extension);
    if (!known) return stop(fail(415, '不支持此附件格式。'));
    const [mime, kind] = known;
    if (mimeType !== mime && mimeType !== genericMime && !(kind === 'jpeg' && mimeType === 'image/jpg')) {
      return stop(fail(415, '声明的附件类型与扩展名不符。'));
    }

    if (videoMime && ++videoCount > 1) return stop(fail(413, '每轮最多上传一个视频。'));
    const file = { name: filename, type: mimeType, path: undefined, size: 0 };
    const index = files.push(file);
    const fileLimit = videoMime ? videoBytes : FILE_BYTES;
    stream.once('limit', () => stop(videoMime ? videoTooLarge(fileLimit) : fileTooLarge()));
    writes.push((async () => {
      const location = await getDir();
      if (failure) return;
      file.path = join(location, `${index}${extension}`);
      const output = createWriteStream(file.path, { flags: 'wx', mode: 0o600 });
      output.once('error', () => stop(storageError()));
      await pipeline(stream, verifyFile(file, kind, fileLimit, stop), output, { signal: writeAbort.signal });
    })().catch(() => stop(storageError())));
  });

  if (signal?.aborted) onAbort();
  else if (req.destroyed || req.readableEnded) onTransportError();
  else req.pipe(counter).pipe(parser);

  try {
    await parsed;
    if (!failure && meta === undefined) stop(invalidForm());
    if (failure) {
      req.unpipe(counter);
      counter.destroy();
      parser.destroy();
    }
    await Promise.all(writes);
    if (failure) {
      await cleanup();
      throw failure;
    }
    return { meta, files, cleanup };
  } finally {
    signal?.removeEventListener('abort', onAbort);
    // An incompletely consumed HTTP request may still emit a disconnect error.
    if (req.readableEnded || req.closed) {
      req.removeListener('close', onTransportClose);
      req.removeListener('error', onTransportError);
    }
  }
}
