import { randomUUID } from 'node:crypto';
import Busboy from 'busboy';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, rm, stat, statfs } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { compressFile, pdfAvailable } from './compress-engine.mjs';

import { compressionLimits } from './compress-limits.mjs';

const MiB = 1024 ** 2;
const multipartOverhead = 64 * 1024;
const diskHeadroom = 256 * MiB;
const formats = ['docx', 'pptx', 'xlsx', 'jpg', 'png', 'webp'];
const TIERS = ['preserve', 'standard', 'extreme'];
const MODES = [...TIERS, 'smaller', 'target'];
const DISPLAY_MODES = [...TIERS, 'target'];
const HOLD_MS = 10 * 60_000;
const types = { pdf: 'application/pdf', jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' };
const fail = (status, message) => Object.assign(new Error(message), { status });
const invalid = () => fail(400, '请提交一个文件和有效的压缩方式。');
const oversized = (maxBytes, kind) => fail(413, `${kind ? kind.toUpperCase() + ' 文件' : '单文件'}不能超过 ${maxBytes / MiB} MiB。`);
const diskError = () => fail(507, '本机暂存空间不足，请释放空间后重试。');

function json(res, status, value) {
  if (res.destroyed) return;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(value));
}

async function receive(req, dir, signal, limits) {
  const maxBytes = Math.max(...Object.values(limits).map(budget => budget.maxBytes));
  const bodyBytes = maxBytes + multipartOverhead;
  const maxUploadMs = Math.max(...Object.values(limits).map(budget => budget.uploadMs));
  const start = Date.now();
  const length = Number(req.headers['content-length']);
  if (length > bodyBytes) throw oversized(maxBytes);
  const space = await statfs(dir);
  const reservation = Math.min(Number.isSafeInteger(length) && length > 0 ? length : bodyBytes, bodyBytes);
  if (space.bavail * space.bsize < diskHeadroom + 4 * reservation + 32 * MiB) throw diskError();
  let parser;
  try {
    parser = Busboy({ headers: req.headers, defParamCharset: 'utf8', preservePath: true,
      limits: { files: 1, fields: 2, parts: 4, fieldSize: 32, fileSize: maxBytes + 1 } });
  } catch { throw invalid(); }
  let upload, mode, targetBytes, name, kind, size = 0, failure, total = 0;
  const controller = new AbortController();
  const writing = AbortSignal.any([signal, controller.signal]);
  let finish, uploadTimer;
  const parsed = new Promise(resolve => { finish = resolve; });
  function stop(error) {
    if (failure) return;
    failure = error;
    finish();
    queueMicrotask(() => controller.abort(error));
  }
  const onAbort = () => stop(signal.reason);
  const uploadTimeout = () => stop(fail(408, '文件上传超时，请重新上传。'));
  uploadTimer = setTimeout(uploadTimeout, maxUploadMs);
  const onClose = () => { if (!req.readableEnded) stop(invalid()); };
  const onError = () => stop(invalid());
  const count = new Transform({ transform(chunk, encoding, next) {
    total += chunk.length;
    if (total > bodyBytes) { const error = oversized(maxBytes); stop(error); return next(error); }
    next(null, chunk);
  } });
  count.on('error', onError);
  parser.on('error', onError);
  parser.on('close', finish);
  for (const limit of ['fieldsLimit', 'filesLimit', 'partsLimit']) parser.on(limit, onError);
  parser.on('field', (field, value, info) => {
    if (info.valueTruncated) return stop(invalid());
    if (field === 'mode' && !mode && MODES.includes(value)) mode = value;
    else if (field === 'targetBytes' && targetBytes === undefined && /^\d{1,10}$/u.test(value)) targetBytes = Number(value);
    else stop(invalid());
  });
  parser.on('file', (field, stream, info) => {
    stream.on('error', onError);
    if (field !== 'file' || !info.filename || info.filename.length > 180 || /[\p{Cc}\p{Cf}\\/]/u.test(info.filename)) return stop(invalid());
    name = info.filename;
    const ext = extname(name).toLowerCase().slice(1);
    kind = ext === 'jpeg' ? 'jpg' : ext;
    if (!Object.hasOwn(types, kind)) return stop(fail(415, '此格式暂不支持压缩。'));
    const budget = limits[kind];
    clearTimeout(uploadTimer);
    uploadTimer = setTimeout(uploadTimeout, Math.max(0, budget.uploadMs - (Date.now() - start)));
    const tooLarge = () => oversized(budget.maxBytes, kind);
    if (length > budget.maxBytes + multipartOverhead) return stop(tooLarge());
    stream.on('limit', () => stop(tooLarge()));
    const fileCount = new Transform({ transform(chunk, encoding, next) {
      size += chunk.length;
      if (size > budget.maxBytes) { const error = tooLarge(); stop(error); return next(error); }
      next(null, chunk);
    } });
    upload = pipeline(stream, fileCount, createWriteStream(join(dir, `input.${kind}`), { flags: 'wx', mode: 0o600 }), { signal: writing })
      .catch(error => stop(error.code === 'ENOSPC' ? diskError() : fail(500, '无法暂存文件，请重试。')));
  });
  signal.addEventListener('abort', onAbort, { once: true });
  req.on('close', onClose);
  req.on('error', onError);
  try {
    if (signal.aborted) onAbort();
    else req.pipe(count).pipe(parser);
    await parsed;
    if (failure) {
      req.unpipe(count);
      count.destroy();
      parser.destroy();
    }
    await upload;
    if (failure) throw failure;
    if (!mode || !name || !size) throw invalid();
    if (mode === 'smaller' && !['jpg', 'webp', 'docx', 'pptx', 'xlsx'].includes(kind)) throw invalid();
    return { mode, targetBytes, name, kind, size };

  } finally {
    clearTimeout(uploadTimer);
    signal.removeEventListener('abort', onAbort);
    req.removeListener('close', onClose);
    if (req.complete || req.destroyed) req.removeListener('error', onError);
  }
}

async function readControl(req, signal) {
  if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') throw invalid();
  const pieces = [];
  let length = 0;
  await new Promise((resolve, reject) => {
    const finish = error => {
      req.off('data', data).off('end', end).off('error', bad).off('close', bad);
      signal.removeEventListener('abort', abort);
      if (error) { req.pause(); reject(error); } else resolve();
    };
    const data = chunk => {
      length += chunk.length;
      if (length > 1024) return finish(invalid());
      pieces.push(chunk);
    };
    const end = () => finish();
    const bad = () => finish(invalid());
    const abort = () => finish(fail(408, '操作请求超时或已取消。'));
    if (signal.aborted) return abort();
    req.on('data', data).once('end', end).once('error', bad).once('close', bad);
    signal.addEventListener('abort', abort, { once: true });
  });
  try { return JSON.parse(Buffer.concat(pieces).toString()); } catch { throw invalid(); }
}

export function createCompressHandler({ local = false, limits = compressionLimits(process.env, { local }) } = {}) {
  let busy = false;
  const stages = new Map();
  async function discard(item) {
    if (!item) return;
    clearTimeout(item.timer);
    stages.delete(item.token);
    await rm(item.dir, { recursive: true, force: true }).catch(() => {});
  }
  function refresh(item) {
    clearTimeout(item.timer);
    item.timer = setTimeout(() => { void discard(item); }, HOLD_MS);
    item.timer.unref();
  }
  return async (req, res, { owner } = {}) => {
    const route = req.url;
    const isStage = route === '/api/compress/stage';
    const isEstimate = route === '/api/compress/estimate';
    const isRun = route === '/api/compress/run';
    const isControl = isEstimate || isRun || (isStage && req.method === 'DELETE');
    if (route === '/api/compress' && req.method === 'GET') {
      const supported = await pdfAvailable() ? ['pdf', ...formats] : formats;
      return json(res, 200, { formats: supported, maxBytes: Math.max(...supported.map(kind => limits[kind].maxBytes)),
        limits: Object.fromEntries(supported.map(kind => [kind, { ...limits[kind], modes: DISPLAY_MODES }])) });
    }
    if (req.method !== 'POST' && !(isStage && req.method === 'DELETE')) return json(res, 405, { message: '请求方法不正确。' });
    if ((isStage || isControl) && !owner) {
      if (!req.complete) res.setHeader('Connection', 'close');
      return json(res, 403, { message: '请刷新工具箱页面后重试。' });
    }
    if (busy) {
      res.setHeader('Connection', 'close');
      return json(res, 429, { message: '正在压缩另一个文件，请稍后再试。' });
    }
    busy = true;
    const controller = new AbortController();
    const cancel = () => controller.abort(fail(408, '文件压缩已取消。'));
    res.once('close', cancel);
    let dir, workSignal, item, keep = false;
    try {
      let fields;
      if (isControl) {
        fields = await readControl(req, AbortSignal.any([controller.signal, AbortSignal.timeout(8_000)]));
        item = fields && typeof fields.token === 'string' ? stages.get(fields.token) : null;
        if (!item || item.owner !== owner) throw fail(404, '临时文件已失效，请重新选择或上传文件。');
        if (req.method === 'DELETE') { await discard(item); return json(res, 200, { outcome: 'removed' }); }
        clearTimeout(item.timer);
        dir = item.dir;
        keep = true;
      } else {
        if (isStage) {
          const previous = [...stages.values()].find(stage => stage.owner === owner);
          if (previous) await discard(previous);
          if (stages.size >= 2) throw fail(429, '本机暂存已满，请稍后重试。');
        }
        dir = await mkdtemp(join(tmpdir(), 'anran-compress-'));
        fields = await receive(req, dir, controller.signal, limits);
        if (isStage) {
          controller.signal.throwIfAborted();
          item = { ...fields, dir, owner, token: randomUUID() };
          stages.set(item.token, item);
          keep = true;
          return json(res, 200, { token: item.token });
        }
        item = { ...fields, dir };
      }
      const { name, kind, size } = item;
      const { mode, targetBytes } = fields;
      if (!MODES.includes(mode) ||
          (mode === 'target' && (!Number.isSafeInteger(targetBytes) || targetBytes < 1 || targetBytes > limits[kind].maxBytes))) throw invalid();
      const budget = { ...limits[kind], maxOutputBytes: Math.min(limits[kind].maxOutputBytes, size + 8 * MiB) };
      const space = await statfs(dir);
      if (space.bavail * space.bsize < diskHeadroom + 3 * budget.maxOutputBytes) throw diskError();
      workSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(budget.processMs)]);
      const alone = mode !== 'target';
      const candidates = alone ? [mode] : TIERS;
      let best;
      // An actual trial yields an exact estimate. Reuse it rather than encoding again.
      const cacheKey = alone ? mode : `target:${targetBytes}`;
      if (item.cached?.cacheKey === cacheKey) best = item.cached;
      else {
        if (item.cached) {
          await rm(item.cached.output, { force: true });
          delete item.cached;
        }
        for (const candidate of candidates) {
          const output = join(dir, `output-${candidate}.${kind}`);
          try {
            const metadata = await compressFile({ input: join(dir, `input.${kind}`), kind, mode: candidate, output, signal: workSignal, budget });
            const compressed = (await stat(output)).size;
            if (!compressed) throw fail(422, '没有生成可用的压缩文件。');
            const repaired = metadata?.repaired === true;
            if (!best || compressed < best.compressed) {
              if (best) await rm(best.output, { force: true });
              best = { cacheKey, mode: candidate, output, compressed, repaired };
            } else await rm(output, { force: true });
            if (!alone && ((size <= targetBytes && !repaired) || best.compressed <= targetBytes)) break;
          } catch (error) {
            await rm(output, { force: true }).catch(() => {});
            controller.signal.throwIfAborted();
            if (!best || alone || (error.status !== 408 && !workSignal.aborted)) throw error;
            break;
          }
        }
      }
      if (!best) throw fail(422, '没有生成可用的压缩文件。');
      if (item.token) item.cached = best;
      if (isEstimate) {
        const estimatedBytes = best.repaired ? best.compressed : Math.min(size, best.compressed);
        return json(res, 200, { estimatedBytes, lowerBytes: estimatedBytes, upperBytes: estimatedBytes, message: !alone && estimatedBytes > targetBytes ? '已试压，当前预算内未达到目标。' : '已试压，结果可直接使用。' });
      }
      keep = false;
      const { output, compressed, repaired } = best;
      const targetMet = !alone && (compressed <= targetBytes || (size <= targetBytes && !repaired));
      if (compressed >= size && !repaired) return json(res, 200, { outcome: 'unchanged', originalBytes: size, targetMet,
        message: targetMet ? '原文件已满足目标大小。' : alone ? '未找到更小的结果，请继续使用原文件。' : '未达到目标大小，原文件已是本次最小结果。' });
      const ext = extname(name);
      const filename = `${name.slice(0, -ext.length)}${repaired && compressed >= size ? '-已修复' : '-压缩'}${ext}`;
      const encoded = encodeURIComponent(filename).replace(/['()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
      res.writeHead(200, { 'Content-Type': types[kind], 'Content-Length': compressed,
        'Content-Disposition': `attachment; filename="compressed.${kind}"; filename*=UTF-8''${encoded}`,
        'X-Compressed-Bytes': compressed, ...(repaired ? { 'X-Repaired': '1' } : {}),
        ...(alone ? {} : { 'X-Target-Met': targetMet ? '1' : '0' }) });
      await pipeline(createReadStream(output), res, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(300_000)]) });
    } catch (error) {
      if (res.headersSent || res.destroyed) { if (!res.destroyed) res.destroy(); return; }
      if (!req.complete) res.setHeader('Connection', 'close');
      if (workSignal?.reason?.name === 'TimeoutError') return json(res, 504, { message: '压缩处理超时。请尝试简化文件或分成较小的文件。' });
      if (error.code === 'ENOSPC') return json(res, 507, { message: diskError().message });
      return json(res, error.status || 500, { message: error.status ? error.message : '未能完成压缩，请检查文件后重试。' });
    } finally {
      if (dir && (!keep || controller.signal.aborted)) {
        if (item?.token) await discard(item);
        else await rm(dir, { recursive: true, force: true }).catch(() => {});
      } else if (item?.token && keep) refresh(item);
      busy = false;
      res.removeListener('close', cancel);
    }
  };
}
