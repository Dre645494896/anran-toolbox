import assert from 'node:assert/strict';
import { mkdtemp, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { degrees, PDFDict, PDFDocument, PDFName, PDFRawStream, StandardFonts } from 'pdf-lib';
import sharp from 'sharp';
import { imagePdf, pdfBatches } from './review-visual.mjs';

const MiB = 1024 * 1024;
const name = PDFName.of;
const sample = (width, height) => sharp({ create: { width, height, channels: 4, background: '#f0a020a0' } });

async function sourcePdf(pageSizes, options = {}) {
  const pdf = await PDFDocument.create({ updateMetadata: false });
  for (let i = 0; i < pageSizes.length; i++) {
    const page = pdf.addPage([300 + i, 500]);
    if (pageSizes[i]) {
      const content = new Uint8Array(pageSizes[i]).fill(32);
      content[0] = 'q'.charCodeAt(0);
      content[content.length - 1] = 'Q'.charCodeAt(0);
      const stream = pdf.context.register(pdf.context.stream(content));
      page.node.set(name('Contents'), stream);
    }
  }
  if (options.encrypted) {
    pdf.context.trailerInfo.Encrypt = pdf.context.register(pdf.context.obj({ Filter: 'Standard', V: 4, R: 4 }));
  }
  return Buffer.from(await pdf.save({ useObjectStreams: options.objectStreams ?? true }));
}

async function allBatches(source, options) {
  const out = [];
  for await (const row of pdfBatches(source, options)) out.push(row);
  return out;
}

async function normalizedImage(pdf) {
  const source = await PDFDocument.load(pdf);
  assert.equal(source.getPageCount(), 1);
  const page = source.getPage(0);
  const resources = page.node.Resources().lookup(name('XObject'), PDFDict);
  assert.equal(resources.keys().length, 1);
  const embedded = resources.lookup(resources.keys()[0], PDFRawStream);
  assert.equal(embedded.dict.lookup(name('Filter')), name('DCTDecode'));
  return { page, metadata: await sharp(embedded.getContents()).metadata() };
}

test('wraps PNG, JPEG and WebP as EXIF-free one-page PDFs and orients JPEG pixels', async () => {
  const fixtures = [
    [await sample(90, 30).png().toBuffer(), 'image/png', [90, 30]],
    [await sample(90, 30).jpeg().withMetadata({ orientation: 6 }).toBuffer(), 'image/jpeg', [30, 90]],
    [await sample(90, 30).webp().toBuffer(), 'image/webp', [90, 30]],
  ];
  for (const [buffer, mime, dimensions] of fixtures) {
    const output = await imagePdf({ buffer, mime });
    assert(Buffer.isBuffer(output));
    assert.equal(output.toString('ascii', 0, 5), '%PDF-');
    assert(output.length < 12 * MiB);
    const { page, metadata } = await normalizedImage(output);
    assert.deepEqual([metadata.width, metadata.height], dimensions);
    assert.equal(metadata.orientation, undefined);
    assert.equal(metadata.exif, undefined);
    assert.equal(metadata.icc, undefined);
    assert.equal(metadata.hasAlpha, false);
    assert(Math.abs(page.getWidth() / page.getHeight() - dimensions[0] / dimensions[1]) < 1e-6);
  }
});

test('caps image dimensions and rejects mislabeled, corrupt and excessive images', async () => {
  const large = await sample(3000, 1200).webp().toBuffer();
  const { metadata } = await normalizedImage(await imagePdf(large));
  assert.deepEqual([metadata.width, metadata.height], [2400, 960]);
  const tooManyPixels = await sample(4200, 4200).png().toBuffer();
  for (const image of [Buffer.alloc(100 * MiB + 1), Buffer.from('not an image'), tooManyPixels,
    { buffer: large, mime: 'image/png' }, large.subarray(0, 30)]) {
    await assert.rejects(() => imagePdf(image), { code: 'VISUAL_IMAGE' });
  }
});

test('keeps physical page count/order, original text, rotation and inherited boxes', async () => {
  const source = await PDFDocument.create();
  const font = await source.embedFont(StandardFonts.Helvetica);
  for (let i = 0; i < 9; i++) {
    const page = source.addPage([315, 500]);
    page.drawText(`Physical page ${i + 1}`, { font, x: 10, y: 10 });
    page.setRotation(degrees(i % 2 * 90));
  }
  const pageTree = source.catalog.Pages();
  pageTree.set(name('MediaBox'), source.context.obj([0, 0, 315, 500]));
  source.getPages().forEach(page => page.node.delete(name('MediaBox')));
  const batches = await allBatches(Buffer.from(await source.save()));
  assert.deepEqual(batches.map(row => row.pages), [[1, 2, 3, 4], [5, 6, 7, 8], [9]]);
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  for (const batch of batches) {
    assert.equal(batch.total, 9);
    const task = getDocument({ data: new Uint8Array(batch.buffer), useSystemFonts: true });
    try {
      const output = await task.promise;
      assert.equal(output.numPages, batch.pages.length);
      for (let index = 0; index < batch.pages.length; index++) {
        const physical = batch.pages[index];
        const page = await output.getPage(index + 1);
        assert.equal((await page.getTextContent()).items.map(item => item.str).join(''), `Physical page ${physical}`);
        assert.deepEqual(page.view, [0, 0, 315, 500]);
        assert.equal(page.rotate, (physical - 1) % 2 * 90);
      }
    } finally {
      await task.destroy();
    }
  }
});

test('rescans smaller prefixes by serialized size and explicitly reports an oversized page', async () => {
  const pdf = await sourcePdf([7 * MiB, 7 * MiB, 13 * MiB, 0, 0]);
  const batches = await allBatches(pdf);
  assert.deepEqual(batches.map(row => row.pages), [[1], [2], [3], [4, 5]]);
  assert.deepEqual(batches.map(row => row.buffer === null), [false, false, true, false]);
  for (const row of batches) {
    assert.equal(row.total, 5);
    if (row.buffer) {
      assert(row.buffer.length <= 12 * MiB);
      const subset = await PDFDocument.load(row.buffer);
      assert.equal(subset.getPageCount(), row.pages.length);
      assert.deepEqual(subset.getPages().map(page => page.getWidth()), row.pages.map(page => 299 + page));
    }
  }
});

test('reads a bounded local PDF path and rejects overlimit, malformed and encrypted inputs', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'review-visual-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'synthetic.pdf');
  const bytes = await sourcePdf([0, 0], { objectStreams: false });
  await writeFile(path, bytes);
  assert.deepEqual((await allBatches(path)).map(row => row.pages), [[1, 2]]);
  await truncate(path, 100 * MiB + 1);
  for (const input of [path, directory, Buffer.alloc(0), bytes.subarray(0, bytes.length - 6),
    Buffer.from('%PDF-1.7\nnot a real PDF'), await sourcePdf([0], { encrypted: true })]) {
    await assert.rejects(() => allBatches(input), { code: 'VISUAL_PDF' });
  }
});

test('preflight rejects empty and over-limit page trees', async () => {
  const empty = await PDFDocument.create();
  const emptyBytes = Buffer.from(await empty.save({ addDefaultPage: false }));
  await assert.rejects(() => allBatches(emptyBytes), { code: 'VISUAL_PDF' });
  const tooManyPages = await sourcePdf(Array(501).fill(0));
  await assert.rejects(() => allBatches(tooManyPages), { code: 'VISUAL_PAGE_LIMIT' });
});

test('abort and early iterator return release the worker slot without modifying borrowed buffers', async () => {
  const bytes = await sourcePdf(Array(8).fill(0));
  const original = Buffer.from(bytes);
  const paused = pdfBatches(bytes);
  assert.deepEqual((await paused.next()).value.pages, [1, 2, 3, 4]);
  await assert.rejects(() => allBatches(bytes), { code: 'VISUAL_BUSY' });
  await paused.return();
  const controller = new AbortController();
  const active = allBatches(bytes, { signal: controller.signal });
  setImmediate(() => controller.abort());
  await assert.rejects(active, { name: 'AbortError' });
  const fixture = await sample(40, 40).png().toBuffer();
  await assert.rejects(() => imagePdf(fixture, { signal: controller.signal }), { name: 'AbortError' });
  assert.equal((await allBatches(bytes)).length, 2);
  assert.deepEqual(bytes, original);
});
