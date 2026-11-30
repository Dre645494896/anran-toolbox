import { FILE_BYTES } from './review-limits.mjs';
import { Worker } from 'node:worker_threads';
import { resolve } from 'node:path';

const MiB = 1024 * 1024;
const MAX_IMAGE_BYTES = FILE_BYTES;
const MAX_PDF_BYTES = FILE_BYTES;
const WORK_TIMEOUT_MS = 20_000;
const IDLE_TIMEOUT_MS = 5 * 60_000;
const BATCH_BYTES = 12 * MiB;

const messages = {
  IMAGE: '图片无法解码、类型不符或超过处理上限。',
  PDF: '无法读取 PDF；文件无效、已加密或超过 100 MiB。',
  PAGE_LIMIT: 'PDF 超过 500 个物理页。',
  TIMEOUT: '视觉文件处理超过时限。',
  WORKER: '视觉文件处理失败或超过资源限制。',
  BUSY: '已有视觉文件正在处理，请稍后重试。',
};
const failure = (kind, status) => Object.assign(new Error(messages[kind]), { code: `VISUAL_${kind}`, status });
let active = false;

function start(input, signal) {
  signal?.throwIfAborted();
  if (active) throw failure('BUSY', 429);

  // Own only the exact bytes in transit; don't transfer the caller's backing buffer.
  const bytes = input.buffer && Uint8Array.from(input.buffer);
  const worker = new Worker(new URL('./review-visual-worker.mjs', import.meta.url), {
    workerData: { kind: input.kind, path: input.path, mime: input.mime, bytes },
    transferList: bytes ? [bytes.buffer] : [],
    execArgv: [], env: {}, stdout: true, stderr: true,
    resourceLimits: { maxOldGenerationSizeMb: 96, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 },
  });
  active = true;
  // Don't forward parser diagnostics, which may contain uploaded data.
  worker.stdout.resume();
  worker.stderr.resume();
  let pending, stopped, disposed, timeout;

  function dispose(error) {
    if (disposed) return disposed;
    stopped = error ?? failure('WORKER', 422);
    clearTimeout(timeout);
    signal?.removeEventListener('abort', abort);
    pending?.reject(stopped);
    pending = undefined;
    disposed = worker.terminate().catch(() => {}).finally(() => { active = false; });
    return disposed;
  }
  const abort = () => { void dispose(signal.reason); };
  worker.on('error', () => { void dispose(); });
  worker.on('exit', () => { void dispose(); });
  worker.on('message', reply => {
    if (!pending) return;
    if (reply?.error) {
      const kind = ['IMAGE', 'PDF', 'PAGE_LIMIT'].includes(reply.error) ? reply.error : 'WORKER';
      void dispose(failure(kind, 422));
      return;
    }
    clearTimeout(timeout);
    timeout = setTimeout(() => { void dispose(failure('TIMEOUT', 504)); }, IDLE_TIMEOUT_MS);
    timeout.unref();
    worker.unref();
    pending.resolve(reply);
    pending = undefined;
  });
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();

  return {
    next() {
      signal?.throwIfAborted();
      if (stopped) throw stopped;
      clearTimeout(timeout);
      worker.ref();
      return new Promise((resolve, reject) => {
        pending = { resolve, reject };
        timeout = setTimeout(() => { void dispose(failure('TIMEOUT', 504)); }, WORK_TIMEOUT_MS);
        worker.postMessage('next');
      });
    },
    dispose,
  };
}

const asBuffer = bytes => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);

/** Decode, orient and re-encode one image, then wrap it in a one-page PDF. */
export async function imagePdf(image, { signal } = {}) {
  signal?.throwIfAborted();
  const buffer = Buffer.isBuffer(image) ? image : image?.buffer;
  const path = Buffer.isBuffer(image) ? undefined : image?.path;
  const mime = Buffer.isBuffer(image) || image?.mime === 'application/octet-stream' ? undefined : image?.mime;
  if ((!path && (!Buffer.isBuffer(buffer) || !buffer.length || buffer.length > MAX_IMAGE_BYTES)) || (path && typeof path !== 'string') ||
      (mime !== undefined && !['image/png', 'image/jpeg', 'image/jpg', 'image/webp'].includes(mime))) {
    throw failure('IMAGE', 422);
  }
  const task = start({ kind: 'image', buffer, path, mime }, signal);
  try {
    const { bytes } = await task.next();
    signal?.throwIfAborted();
    if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > BATCH_BYTES) throw failure('WORKER', 422);
    return asBuffer(bytes);
  } finally {
    await task.dispose();
  }
}

/** Yield ordered batches of physical, 1-based PDF pages. An oversized page has a null buffer. */
export async function* pdfBatches(input, { signal } = {}) {
  signal?.throwIfAborted();
  let task;
  if (Buffer.isBuffer(input) && input.length > 0 && input.length <= MAX_PDF_BYTES) {
    task = start({ kind: 'pdf', buffer: input }, signal);
  } else if (typeof input === 'string' && input.length && !input.includes('\0')) {
    task = start({ kind: 'pdf', path: resolve(input) }, signal);
  } else {
    throw failure('PDF', 422);
  }
  let expected = 1;
  let total;
  try {
    for (;;) {
      const { bytes, pages, total: pageCount } = await task.next();
      signal?.throwIfAborted();
      total ??= pageCount;
      if (!Array.isArray(pages) || pages.length < 1 || pages.length > 4 ||
          !Number.isSafeInteger(total) || total < 1 || total !== pageCount || pages.at(-1) > total ||
          !pages.every((page, index) => page === expected + index) ||
          (bytes === null ? pages.length !== 1 : !(bytes instanceof Uint8Array) || !bytes.length || bytes.length > BATCH_BYTES)) {
        throw failure('WORKER', 422);
      }
      expected += pages.length;
      // End the worker before yielding the last batch; callers can start other
      // visual work while they hand this final batch to the upstream service.
      if (expected > total) await task.dispose();
      signal?.throwIfAborted();
      yield { buffer: bytes === null ? null : asBuffer(bytes), pages, total };
      signal?.throwIfAborted();
      if (expected > total) break;
    }
  } finally {
    await task.dispose();
  }
}
