import { FILE_BYTES } from './review-limits.mjs';
import { Worker } from 'node:worker_threads';

const MiB = 1024 * 1024;
const MAX_FILES = 12;
const MAX_DOCUMENT_BYTES = FILE_BYTES;
const MAX_IMAGE_BYTES = FILE_BYTES;
const MAX_IMAGE_PIXELS = 16_000_000;
const MAX_TEXT = 30_000;
const FILE_TIMEOUT_MS = 4_000;
const REQUEST_TIMEOUT_MS = 12_000;

const kinds = new Map([
  ['.docx', ['docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document']],
  ['.xlsx', ['xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet']],
  ['.pptx', ['pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation']],
  ['.pdf', ['pdf', 'application/pdf']],
  ['.png', ['png', 'image/png']], ['.jpg', ['jpeg', 'image/jpeg']],
  ['.jpeg', ['jpeg', 'image/jpeg']], ['.webp', ['webp', 'image/webp']],
]);
const pngMagic = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const markerIsSOF = marker => [0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker);
const textAt = (buffer, offset, text) => buffer.toString('latin1', offset, offset + text.length) === text;

function pngSize(buffer) {
  if (buffer.length < 45 || !buffer.subarray(0, 8).equals(pngMagic) ||
      buffer.readUInt32BE(8) !== 13 || !textAt(buffer, 12, 'IHDR')) return;
  let hasData = false;
  for (let pos = 33, count = 0; pos + 12 <= buffer.length && count++ < 4096;) {
    const length = buffer.readUInt32BE(pos);
    if (pos + 12 + length > buffer.length || textAt(buffer, pos + 4, 'acTL') ||
        textAt(buffer, pos + 4, 'fcTL') || textAt(buffer, pos + 4, 'fdAT') ||
        textAt(buffer, pos + 4, 'IHDR')) return;
    if (textAt(buffer, pos + 4, 'IDAT') && length > 0) hasData = true;
    if (textAt(buffer, pos + 4, 'IEND')) {
      if (length === 0 && hasData && pos + 12 === buffer.length) {
        return [buffer.readUInt32BE(16), buffer.readUInt32BE(20)];
      }
      return;
    }
    pos += 12 + length;
  }
}

function jpegSize(buffer) {
  if (buffer[0] !== 255 || buffer[1] !== 216 || buffer.at(-2) !== 255 || buffer.at(-1) !== 217) return;
  let size;
  let scanning = false;
  let hasScan = false;
  for (let pos = 2, count = 0; pos < buffer.length && count++ < 4096;) {
    if (scanning) pos = buffer.indexOf(255, pos);
    if (pos < 0 || buffer[pos++] !== 255) return;
    while (buffer[pos] === 255) pos++;
    const marker = buffer[pos++];
    if (scanning && (marker === 0 || (marker >= 0xd0 && marker <= 0xd7))) {
      // Stuffed bytes and restart markers can occur anywhere in a normal scan.
      count--;
      continue;
    }
    if (marker === 0xd9) return hasScan && pos === buffer.length ? size : undefined;
    scanning = false;
    if (!marker || marker === 0xd8 || marker === 1 || (marker >= 0xd0 && marker <= 0xd7) ||
        pos + 2 > buffer.length) return;
    const length = buffer.readUInt16BE(pos);
    if (length < 2 || pos + length > buffer.length) return;
    if (markerIsSOF(marker)) {
      if (size || length < 11 || length !== 8 + 3 * buffer[pos + 7]) return;
      size = [buffer.readUInt16BE(pos + 5), buffer.readUInt16BE(pos + 3)];
    }
    if (marker === 0xda) {
      if (!size || length < 8 || length !== 6 + 2 * buffer[pos + 2]) return;
      scanning = true;
      hasScan = true;
    }
    pos += length;
  }
}

function webpSize(buffer) {
  if (buffer.length < 20 || !textAt(buffer, 0, 'RIFF') || !textAt(buffer, 8, 'WEBP') ||
      buffer.readUInt32LE(4) + 8 !== buffer.length) return;
  let canvas;
  let size;
  let pos = 12;
  for (let count = 0; pos + 8 <= buffer.length && count++ < 4096;) {
    const chunk = buffer.toString('latin1', pos, pos + 4);
    const length = buffer.readUInt32LE(pos + 4);
    const data = pos + 8;
    const next = data + length + (length & 1);
    if (next > buffer.length || chunk === 'ANIM' || chunk === 'ANMF') return;
    if (chunk === 'VP8X') {
      if (pos !== 12 || length !== 10 || (buffer[data] & 2)) return;
      canvas = [1 + buffer.readUIntLE(data + 4, 3), 1 + buffer.readUIntLE(data + 7, 3)];
    } else if (chunk === 'VP8 ') {
      if (size || length <= 10 || (buffer[data] & 1) || !textAt(buffer, data + 3, '\x9d\x01\x2a')) return;
      size = [buffer.readUInt16LE(data + 6) & 16383, buffer.readUInt16LE(data + 8) & 16383];
    } else if (chunk === 'VP8L') {
      if (size || length <= 5 || buffer[data] !== 47) return;
      const bits = buffer.readUInt32LE(data + 1);
      if (bits >>> 29) return;
      size = [1 + (bits & 16383), 1 + ((bits >>> 14) & 16383)];
    }
    pos = next;
  }
  if (pos === buffer.length && size && (!canvas || (canvas[0] === size[0] && canvas[1] === size[1]))) return size;
}

const imageSizes = { png: pngSize, jpeg: jpegSize, webp: webpSize };
const defaultMime = 'application/octet-stream';
const labelFor = (name, index) => {
  if (typeof name !== 'string') return `附件 ${index}`;
  const label = name.slice(-300).split(/[\\/]/u).pop()
    .replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, 180);
  return label || `附件 ${index}`;
};

const abortError = () => new DOMException('Attachment extraction was aborted', 'AbortError');
const checkAbort = signal => { if (signal?.aborted) throw abortError(); };

async function runWorker(buffer, kind, textBudget, timeout, signal) {
  checkAbort(signal);
  // Do not detach the caller's Buffer or clone unrelated bytes from its backing slab.
  const bytes = new Uint8Array(buffer.length);
  bytes.set(buffer);
  const worker = new Worker(new URL('./review-extract-worker.mjs', import.meta.url), {
    workerData: { bytes, kind, textBudget }, transferList: [bytes.buffer],
    resourceLimits: { maxOldGenerationSizeMb: 96, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 },
    // Do not inherit inspector/require flags or environment secrets in the parser worker.
    execArgv: [], env: {}, stdout: true, stderr: true,
  });
  worker.stdout.resume();
  worker.stderr.resume();
  let timer;
  let onAbort;
  try {
    return await new Promise((resolve, reject) => {
      onAbort = () => reject(abortError());
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) return onAbort();
      timer = setTimeout(() => resolve({ error: '超过文档解析时限。' }), timeout);
      worker.once('message', resolve);
      worker.once('error', () => resolve({ error: '文档解析中止（文件异常或超过资源限制）。' }));
      worker.once('exit', () => resolve({ error: '文档解析未能完成。' }));
    });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    await worker.terminate();
  }
}

/** Extract only scoped attachment data. Image buffers are borrowed, not copied or decoded. */
export async function extractAttachments(files, { signal, textBudget = MAX_TEXT } = {}) {
  checkAbort(signal);
  const units = [];
  const images = [];
  const limitations = [];
  let budget = Number.isFinite(textBudget) ? Math.max(0, Math.min(MAX_TEXT, Math.floor(textBudget))) : MAX_TEXT;
  const deadline = performance.now() + REQUEST_TIMEOUT_MS;
  for (let i = 0; i < Math.min(files.length, MAX_FILES); i++) {
    checkAbort(signal);
    const file = files[i];
    const label = labelFor(file?.name, i + 1);
    const note = message => limitations.push(`${label}：${message}`);
    const id = `A${i + 1}`;
    const extension = typeof file?.name === 'string' ? /\.[A-Za-z0-9]{2,4}$/u.exec(file.name)?.[0].toLowerCase() : '';
    const known = kinds.get(extension);
    if (!known) { note('不支持的附件格式。'); continue; }
    const [kind, mime] = known;
    const buffer = file.buffer;
    if (!Buffer.isBuffer(buffer) || !buffer.length) { note('附件为空或内容无效。'); continue; }
    const declaredMime = typeof file.type === 'string' ? file.type.slice(0, 200).split(';', 1)[0].trim().toLowerCase() : '';
    if (declaredMime && declaredMime !== mime && declaredMime !== defaultMime &&
        !(kind === 'jpeg' && declaredMime === 'image/jpg')) {
      note('声明的文件类型与扩展名不符。'); continue;
    }
    if (Object.hasOwn(imageSizes, kind)) {
      if (buffer.length > MAX_IMAGE_BYTES) { note('图片超过 100 MiB。'); continue; }
      const size = imageSizes[kind](buffer);
      if (!size || !size[0] || !size[1]) { note('图片标头无效、格式不符或为动画。'); continue; }
      if (size[0] * size[1] > MAX_IMAGE_PIXELS) { note('图片超过 1600 万像素。'); continue; }
      images.push({ id: `${id}-image`, location: label, mime, buffer });
      continue;
    }
    if (buffer.length > MAX_DOCUMENT_BYTES) { note('文档超过 100 MiB。'); continue; }
    if (!textAt(buffer, 0, kind === 'pdf' ? '%PDF-' : 'PK\x03\x04')) {
      note('文档标头与文件格式不符。'); continue;
    }
    if (!budget) { note('文字提取额度已用完，未读取此文档。'); continue; }
    const time = Math.min(FILE_TIMEOUT_MS, deadline - performance.now());
    if (time <= 0) { note('总解析时间已用完，未读取此文档。'); continue; }
    try {
      const extracted = await runWorker(buffer, kind, budget, time, signal);
      checkAbort(signal);
      if (extracted.error) { note(extracted.error); continue; }
      for (const item of extracted.units) {
        units.push({ id: `${id}-${item.key}`, location: `${label} · ${item.location}`, text: item.text });
        budget -= item.text.length;
      }
      for (const message of extracted.limitations) note(message);
    } catch {
      checkAbort(signal);
      note('无法启动或完成文档解析。');
    }
  }
  if (files.length > MAX_FILES) limitations.push(`附件数量超过 ${MAX_FILES} 件，未读取其余附件。`);
  checkAbort(signal);
  return { units, images, limitations };
}
