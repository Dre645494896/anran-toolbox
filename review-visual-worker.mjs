import { FILE_BYTES } from './review-limits.mjs';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { parentPort, workerData } from 'node:worker_threads';
import {
  PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFPageLeaf, PDFPageTree,
  PDFRawStream, PDFRef, PDFStream, PDFWriter,
} from 'pdf-lib';
import ByteStream from 'pdf-lib/cjs/core/parser/ByteStream.js';
import DecodeStream from 'pdf-lib/cjs/core/streams/DecodeStream.js';

const MiB = 1024 * 1024;
const MAX_PDF_BYTES = FILE_BYTES;
const MAX_BATCH_BYTES = 12 * MiB;
const MAX_PAGES = 500;
const MAX_IMAGE_PIXELS = 16_000_000;
const MAX_IMAGE_SIDE = 2400;
const name = PDFName.of;
const { kind, path, mime } = workerData;

// These internals are scoped to this isolated worker and pinned to pdf-lib 1.17.1.
// V8's old-space cap does not cover ArrayBuffers. Bound the expanded structural
// streams (e.g. object and xref streams); page content/image streams stay encoded.
let decodedBudget = 48 * MiB;
const originalEnsure = DecodeStream.default.prototype.ensureBuffer;
DecodeStream.default.prototype.ensureBuffer = function (requested) {
  if (requested > 16 * MiB) throw new Error('PDF structural stream too large');
  if (requested > this.buffer.byteLength) {
    let size = this.minBufferLength;
    while (size < requested) size *= 2;
    decodedBudget -= size;
    if (decodedBudget < 0) throw new Error('PDF structural stream budget exhausted');
  }
  return originalEnsure.call(this, requested);
};
// Compressed stream contents are read-only here. Retain views rather than copy
// possibly large streams into the parsed PDF or while measuring candidate batches.
ByteStream.default.prototype.slice = function (from, to) { return this.bytes.subarray(from, to); };
PDFRawStream.prototype.clone = function (context) {
  return PDFRawStream.of(this.dict.clone(context), this.contents);
};

function imageFormat(bytes) {
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpeg';
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'webp';
}

async function wrapImage() {
  const bytes = await pdfInput();
  const format = imageFormat(bytes);
  if (!format || (mime && mime.replace('image/jpg', 'image/jpeg') !== `image/${format}`)) return { error: 'IMAGE' };
  const { default: sharp } = await import('sharp');
  sharp.cache(false);
  sharp.concurrency(1);
  const pipeline = sharp(bytes, { limitInputPixels: MAX_IMAGE_PIXELS, failOn: 'warning' });
  const metadata = await pipeline.metadata();
  if (metadata.format !== format || (metadata.pages ?? 1) !== 1 || metadata.pageHeight && metadata.pageHeight !== metadata.height) {
    return { error: 'IMAGE' };
  }
  // Sharp's PNG loader may expose only the first frame of an APNG. Its acTL
  // chunk must precede IDAT, so reject that explicitly instead of losing frames.
  if (format === 'png') {
    for (let offset = 8; offset + 12 <= bytes.length;) {
      const chunk = bytes.toString('ascii', offset + 4, offset + 8);
      if (chunk === 'acTL') return { error: 'IMAGE' };
      if (chunk === 'IDAT') break;
      offset += 12 + bytes.readUInt32BE(offset);
    }
  }
  // Re-encode in sRGB with no EXIF/IPTC/XMP metadata. Transparent pixels are
  // composited onto white, like ordinary paper supplied to the visual model.
  const normalized = await pipeline.timeout({ seconds: 10 }).autoOrient()
    .resize({ width: MAX_IMAGE_SIDE, height: MAX_IMAGE_SIDE, fit: 'inside', withoutEnlargement: true })
    .flatten({ background: '#ffffff' }).toColourspace('srgb')
    .jpeg({ quality: 90, chromaSubsampling: '4:4:4' }).toBuffer();
  const doc = await PDFDocument.create({ updateMetadata: false });
  const image = await doc.embedJpg(normalized);
  // Keep the PDF's long edge paper-sized; keep all the normalized image pixels.
  const { width, height } = image.scale(792 / Math.max(image.width, image.height));
  const page = doc.addPage([width, height]);
  page.drawImage(image, { x: 0, y: 0, width, height });
  return { bytes: await doc.save({ useObjectStreams: false, updateFieldAppearances: false }) };
}

async function pdfInput() {
  if (workerData.bytes) return Buffer.from(workerData.bytes.buffer);
  // Opening nonblocking before fstat prevents a non-regular path such as a FIFO
  // from hanging the worker. Read at most the original bounded file size.
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_PDF_BYTES) throw new Error('Invalid PDF path');
    const bytes = Buffer.allocUnsafeSlow(stat.size);
    for (let offset = 0; offset < stat.size;) {
      const { bytesRead } = await handle.read(bytes, offset, stat.size - offset, offset);
      if (!bytesRead) throw new Error('Incomplete PDF');
      offset += bytesRead;
    }
    if ((await handle.stat()).size !== stat.size) throw new Error('PDF changed during read');
    return bytes;
  } finally {
    await handle.close();
  }
}

const pageKeys = new Set([
  '/Type', '/Resources', '/MediaBox', '/CropBox', '/BleedBox', '/TrimBox', '/ArtBox',
  '/Rotate', '/Group', '/Contents', '/UserUnit', '/Annots',
]);
const annotKeys = new Set(['/Type', '/Subtype', '/Rect', '/AP', '/AS', '/F', '/C', '/CA', '/MK', '/BS', '/Border', '/QuadPoints']);

function keepKeys(dict, keys) {
  for (const key of dict.keys()) if (!keys.has(key.asString())) dict.delete(key);
}

function limitAnnotations(node) {
  // Keep appearance streams (e.g. handwritten marks), not linked files,
  // page links, form parents, popup contents, or interactive actions.
  const key = name('Annots');
  const source = node.lookup(key);
  if (source === undefined) return;
  if (!(source instanceof PDFArray) || source.size() > 2000) throw new Error('Invalid annotations');
  const annotations = node.context.obj([]);
  for (let i = 0; i < source.size(); ++i) {
    const entry = source.lookup(i);
    if (!(entry instanceof PDFDict)) throw new Error('Invalid annotation');
    if (entry.lookup(name('AP')) instanceof PDFDict) {
      const clone = entry.clone();
      keepKeys(clone, annotKeys);
      annotations.push(clone);
    }
  }
  if (annotations.size()) node.set(key, annotations);
  else node.delete(key);
}

function validatePages(doc) {
  const seen = new Set();
  const rootRef = doc.catalog.get(name('Pages'));
  const context = doc.context;
  const nodes = [];
  let outOfLimit = false;
  function visit(ref, parent, depth) {
    if (!(ref instanceof PDFRef) || seen.has(ref) || depth > 64 || seen.size > 2000) throw new Error('Invalid page tree');
    seen.add(ref);
    const node = context.lookup(ref);
    if (!(node instanceof PDFPageTree || node instanceof PDFPageLeaf) || node.get(name('Parent')) !== parent) {
      throw new Error('Invalid page tree');
    }
    if (node instanceof PDFPageLeaf) {
      if (nodes.length >= MAX_PAGES) { outOfLimit = true; return 0; }
      // Validate the required inherited page size and optional crop box.
      for (const box of [node.MediaBox(), node.CropBox()]) {
        if (!box) continue;
        const { x, y, width, height } = box.asRectangle();
        if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) throw new Error('Invalid page box');
      }
      const contents = node.lookup(name('Contents'));
      if (contents !== undefined && !(contents instanceof PDFStream || (contents instanceof PDFArray &&
          contents.asArray().every(item => context.lookup(item) instanceof PDFStream)))) throw new Error('Invalid page contents');
      limitAnnotations(node);
      for (const key of node.keys()) if (key !== name('Parent') && !pageKeys.has(key.asString())) node.delete(key);
      nodes.push(node);
      return 1;
    }
    const kids = node.Kids();
    const claimed = node.lookup(name('Count'), PDFNumber).asNumber();
    if (claimed > MAX_PAGES) { outOfLimit = true; return 0; }
    let count = 0;
    for (let i = 0; i < kids.size() && !outOfLimit; ++i) count += visit(kids.get(i), ref, depth + 1);
    if (!outOfLimit && count !== claimed) throw new Error('Incorrect page count');
    return count;
  }
  const count = visit(rootRef, undefined, 0);
  if (outOfLimit) return { error: 'PAGE_LIMIT' };
  if (!(context.lookup(rootRef) instanceof PDFPageTree) || count < 1 || doc.getPages().length !== count) {
    throw new Error('Invalid PDF pages');
  }
  return { total: count };
}

async function* batches() {
  const bytes = await pdfInput();
  const tail = /(?:^|[\r\n])startxref[\t\r\n ]+(\d+)[\t\r\n ]+%%EOF[\t\f\r\n ]*$/u
    .exec(bytes.subarray(-2048).toString('latin1'));
  const xref = Number(tail?.[1]);
  if (!/^%PDF-[12]\.\d[\r\n]/u.test(bytes.toString('latin1', 0, 10)) || !Number.isSafeInteger(xref) || xref < 8 ||
      !/^(?:xref[\t\r\n ]|\d+[\t ]+\d+[\t ]+obj\b)/u.test(bytes.toString('latin1', xref, xref + 64))) {
    yield { error: 'PDF' };
    return;
  }
  const source = await PDFDocument.load(bytes, { updateMetadata: false, throwOnInvalidObject: true });
  const validation = validatePages(source);
  if (validation.error) { yield validation; return; }
  const { total } = validation;
  for (let first = 0; first < total;) {
    let bytes = null;
    let count = Math.min(4, total - first);
    // Rebuild decreasing prefixes to retain PDF resource sharing when a group
    // doesn't fit. Check PDFWriter's exact serialized size before allocation.
    for (; count > 0; --count) {
      const subset = await PDFDocument.create({ updateMetadata: false });
      const indices = Array.from({ length: count }, (_, offset) => first + offset);
      for (const page of await subset.copyPages(source, indices)) subset.addPage(page);
      const writer = PDFWriter.forContext(subset.context, Infinity);
      if ((await writer.computeBufferSize()).size > MAX_BATCH_BYTES) continue;
      bytes = await writer.serializeToBuffer();
      if (bytes.length > MAX_BATCH_BYTES) throw new Error('PDF size changed after preflight');
      break;
    }
    count = Math.max(count, 1);
    const pages = Array.from({ length: count }, (_, offset) => first + offset + 1);
    first += count;
    yield { bytes, pages, total };
  }
}

const iterator = kind === 'pdf' ? batches() : null;
// Respond only to explicit demand: at most one batch can be in flight.
parentPort.on('message', async (message) => {
  if (message !== 'next') return;
  try {
    const reply = iterator ? (await iterator.next()).value : await wrapImage();
    parentPort.postMessage(reply, reply?.bytes ? [reply.bytes.buffer] : []);
  } catch {
    parentPort.postMessage({ error: kind === 'pdf' ? 'PDF' : 'IMAGE' });
  }
});
