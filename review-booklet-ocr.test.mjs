import assert from 'node:assert/strict';
import { mkdtemp, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { getBookletOcrCapability, ocrBooklet } from './review-booklet-ocr.mjs';

const macOS = process.platform === 'darwin';

async function collect(path, options) {
  const pages = [];
  for await (const page of ocrBooklet(path, options)) pages.push(page);
  return pages;
}

// Purely synthetic monochrome raster spelling HELLO; no PDF text layer or fonts.
function sampleRaster() {
  const letters = {
    H: ['10001', '10001', '10001', '11111', '10001', '10001', '10001'],
    E: ['11111', '10000', '10000', '11110', '10000', '10000', '11111'],
    L: ['10000', '10000', '10000', '10000', '10000', '10000', '11111'],
    O: ['01110', '10001', '10001', '10001', '10001', '10001', '01110'],
  };
  const rows = letters.H.map((_, index) => [...'HELLO'].map((ch) => letters[ch][index]).join('0'));
  return rows.map((row) => [...row].map((bit) => bit === '1' ? '00' : 'FF').join('')).join('');
}

function syntheticPDF(pageKinds) {
  const objects = ['', '']; // Catalog and page tree filled after page objects.
  const add = (data) => objects.push(data);
  const stream = (data, dictionary = '') => `<< /Length ${Buffer.byteLength(data)} ${dictionary} >>\nstream\n${data}\nendstream`;
  const image = add(stream(`${sampleRaster()}>`,
    '/Type /XObject /Subtype /Image /Width 29 /Height 7 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /ASCIIHexDecode'));
  const kids = [];
  for (const kind of pageKinds) {
    const content = add(stream(kind === 'blank' ? '' : kind === 'rotated'
      ? 'q 0 464 -112 0 256 80 cm /Im Do Q'
      : 'q 464 0 0 112 74 340 cm /Im Do Q'));
    kids.push(add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] ${kind === 'rotated' ? '/Rotate 90 ' : ''}` +
      `/Resources << /XObject << /Im ${image} 0 R >> >> /Contents ${content} 0 R >>`));
  }
  objects[0] = '<< /Type /Catalog /Pages 2 0 R >>';
  objects[1] = `<< /Type /Pages /Count ${kids.length} /Kids [${kids.map((id) => `${id} 0 R`).join(' ')}] >>`;
  let pdf = '%PDF-1.4\n';
  const xref = ['0000000000 65535 f \n'];
  for (const [index, object] of objects.entries()) {
    xref.push(`${String(Buffer.byteLength(pdf)).padStart(10, '0')} 00000 n \n`);
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const offset = Buffer.byteLength(pdf);
  return pdf + `xref\n0 ${xref.length}\n${xref.join('')}trailer\n<< /Size ${xref.length} /Root 1 0 R >>\nstartxref\n${offset}\n%%EOF\n`;
}

async function fixture(t, content) {
  const directory = await mkdtemp(join(tmpdir(), 'review-booklet-ocr-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, '册 "quote"; $echo.pdf');
  await writeFile(file, content);
  return file;
}

test('returns an unavailable capability on unsupported platforms', { skip: macOS }, async () => {
  assert.deepEqual(await getBookletOcrCapability(), {
    available: false,
    reason: 'Booklet OCR requires macOS 13+, Apple Vision, and Xcode or its Command Line Tools with Swift.',
  });
});

test('pre-aborted calls reject with the original abort reason', async () => {
  const controller = new AbortController();
  const reason = new Error('cancel test');
  controller.abort(reason);
  await assert.rejects(collect('ignored', { signal: controller.signal }), (error) => error === reason);
  await assert.rejects(getBookletOcrCapability({ signal: controller.signal }), (error) => error === reason);
});

test('rejects invalid paths and files larger than 100 MiB before using Swift', async (t) => {
  await assert.rejects(collect(''), { code: 'BOOKLET_OCR_INVALID_PATH' });
  const file = await fixture(t, 'test');
  await truncate(file, 100 * 1024 * 1024 + 1);
  await assert.rejects(collect(file), { code: 'BOOKLET_OCR_INVALID_PDF' });
});

test('Apple Vision reads synthetic raster and rotated pages, keeps blank pages, and enforces the cap',
  { skip: !macOS, timeout: 180_000 }, async (t) => {
    const capability = await getBookletOcrCapability();
    if (!capability.available) return t.skip(capability.reason);
    const file = await fixture(t, syntheticPDF(['raster', 'blank', 'rotated']));
    const pages = await collect(file);
    assert.deepEqual(pages.map(({ page, total }) => [page, total]), [[1, 3], [2, 3], [3, 3]]);
    assert.match(pages[0].text, /hello/i);
    assert.equal(pages[1].text, '');
    assert.match(pages[2].text, /hello/i);

    const controller = new AbortController();
    const cancellable = ocrBooklet(file, { signal: controller.signal });
    try {
      assert.equal((await cancellable.next()).value.page, 1);
      controller.abort();
      await assert.rejects(cancellable.next(), { name: 'AbortError' });
    } finally {
      await cancellable.return();
    }

    const overCap = await fixture(t, syntheticPDF(Array(121).fill('blank')));
    await assert.rejects(collect(overCap), { code: 'BOOKLET_OCR_PAGE_LIMIT' });
  });
