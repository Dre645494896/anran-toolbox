import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { PDFDocument, PDFName, PDFString } from 'pdf-lib';
import sharp from 'sharp';
import yauzl from 'yauzl';
import yazl from 'yazl';
import { compressFile, pdfAvailable } from './compress-engine.mjs';

async function job(t, bytes, kind, mode = 'preserve') {
  const dir = await mkdtemp(path.join(tmpdir(), 'anran-compress-engine-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const input = path.join(dir, kind === 'pdf' ? 'source.pdf' : 'source');
  const output = path.join(dir, kind === 'pdf' ? 'result.pdf' : 'result');
  await writeFile(input, bytes);
  const run = overrides => compressFile({ input, output, kind, mode, ...overrides });
  return { run, dir, input, output, result: () => readFile(output) };
}

const pixels = Buffer.alloc(180 * 120 * 4);
for (let i = 0; i < pixels.length; i += 4) {
  pixels[i] = 180;
  pixels[i + 1] = (i / 16) % 180;
  pixels[i + 2] = 80;
  pixels[i + 3] = (i / 8) % 256;
}
const raw = () => sharp(pixels, { raw: { width: 180, height: 120, channels: 4 } });

for (const kind of ['png', 'webp']) {
  test(`${kind} preserve retains pixels and alpha`, async t => {
    const src = kind === 'png' ? await raw().png({ compressionLevel: 0 }).toBuffer() :
      await raw().webp({ lossless: true, exact: true, effort: 0 }).toBuffer();
    const work = await job(t, src, kind);
    await work.run();
    const result = await work.result();
    assert.ok(result.length <= src.length);
    if (kind === 'png') assert.ok(result.length < src.length);
    assert.deepEqual(await sharp(result).raw().toBuffer({ resolveWithObject: true }),
      await sharp(src).raw().toBuffer({ resolveWithObject: true }));
  });
}

test('JPEG preserves source bytes and smaller retains dimensions and orientation', async t => {
  const src = await raw().removeAlpha().withMetadata({ orientation: 6 }).jpeg({ quality: 100 }).toBuffer();
  const preserve = await job(t, src, 'jpg');
  await preserve.run();
  assert.deepEqual(await preserve.result(), src);
  const smaller = await job(t, src, 'jpg', 'smaller');
  await smaller.run();
  const result = await smaller.result();
  const metadata = await sharp(result).metadata();
  assert.ok(result.length < src.length);
  assert.deepEqual([metadata.width, metadata.height, metadata.orientation], [180, 120, 6]);
});

test('wrong format, in-place input and cancellation are refused safely', async t => {
  const src = await raw().png().toBuffer();
  const jobInfo = await job(t, src, 'jpg');
  await assert.rejects(jobInfo.run(), { status: 415 });
  await assert.rejects(jobInfo.run({ output: jobInfo.input }), { status: 400 });
  await assert.rejects(jobInfo.run({ signal: AbortSignal.abort() }), { status: 408 });
  assert.deepEqual(await readFile(jobInfo.input), src);
  await assert.rejects(jobInfo.result(), { code: 'ENOENT' });
});

test('image budgets cap bytes, pixels and final output without publishing failed results', async t => {
  const src = await raw().removeAlpha().jpeg().toBuffer();
  const work = await job(t, src, 'jpg');
  for (const budget of [{ maxBytes: src.length - 1 }, { maxPixels: 180 * 120 - 1 }, { maxOutputBytes: src.length - 1 }]) {
    await assert.rejects(work.run({ budget }), { status: 413 });
    assert.deepEqual(await readdir(work.dir), ['source']);
  }
  await work.run({ budget: { maxBytes: src.length, maxPixels: 180 * 120, maxOutputBytes: src.length } });
  await assert.rejects(work.run(), { status: 400 });
  assert.deepEqual(await work.result(), src);
  assert.deepEqual((await readdir(work.dir)).sort(), ['result', 'source']);
});

const base = 'http://schemas.openxmlformats.org';
const types = `<?xml version="1.0"?><Types xmlns="${base}/package/2006/content-types">
  <Default Extension="png" ContentType="image/png"/>
  <Default Extension="bin" ContentType="application/octet-stream"/>
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  EXTRA_TYPES</Types>`;
const relationships = contents => `<Relationships xmlns="${base}/package/2006/relationships">${contents}</Relationships>`;
const rel = (id, type, target) => `<Relationship Id="${id}" Type="${base}/officeDocument/2006/relationships/${type}" Target="${target}"/>`;
const officeEntries = extraTypes => [
  ['[Content_Types].xml', Buffer.from(types.replace('EXTRA_TYPES', extraTypes ?? ''))],
  ['_rels/.rels', Buffer.from(relationships(rel('rId1', 'officeDocument', 'word/document.xml')))],
  ['word/document.xml', Buffer.from(`<w:document xmlns:w="${base}/wordprocessingml/2006/main"><w:body/></w:document>`)],
  ['word/_rels/document.xml.rels', Buffer.from(relationships(rel('rId1', 'image', 'media/inline.png')))],
  ['word/embeddings/archive.bin', Buffer.from([0, 43, 213, 234, 128])],
];

async function makeZip(entries) {
  const zip = new yazl.ZipFile();
  const result = zip.outputStream.toArray().then(chunks => Buffer.concat(chunks));
  for (const [name, bytes, compress = false] of entries) zip.addBuffer(bytes, name, { compress });
  zip.end();
  return result;
}

async function readZip(bytes) {
  const zip = await yauzl.fromBufferPromise(bytes, { lazyEntries: true });
  const contents = new Map();
  for await (const entry of zip.eachEntry()) {
    const input = await zip.openReadStreamPromise(entry);
    contents.set(entry.fileName, Buffer.concat(await input.toArray()));
  }
  return contents;
}

test('Office only changes eligible inline media with opt-in and retains every original part', async t => {
  const image = await raw().png({ compressionLevel: 0 }).toBuffer();
  const entries = [...officeEntries(), ['word/media/inline.png', image], ['word/media/unreferenced.png', image],
    ['docProps/thumbnail.png', image]];
  const bytes = await makeZip(entries);
  const preserved = await job(t, bytes, 'docx');
  await preserved.run();
  assert.deepEqual(await readZip(await preserved.result()), new Map(entries));
  const smaller = await job(t, bytes, 'docx', 'smaller');
  await smaller.run();
  const contents = await readZip(await smaller.result());
  const encoded = contents.get('word/media/inline.png');
  assert.ok(encoded.length < image.length);
  assert.deepEqual(await sharp(encoded).raw().toBuffer(), await sharp(image).raw().toBuffer());
  contents.set('word/media/inline.png', image);
  assert.deepEqual(contents, new Map(entries));
});

test('Office rejects ambiguous paths, signatures, macro content types, and wrong kinds', async t => {
  for (const entries of [
    [...officeEntries(), ['WORD/document.xml', Buffer.from('duplicate')]],
    [...officeEntries(), ['_xmlsignatures/sig1.xml', Buffer.from('<Signature/>')]],
    officeEntries('<Default Extension="custom" ContentType="application/vnd.ms-office.vba&#80;roject"/>'),
  ]) {
    const work = await job(t, await makeZip(entries), 'docx');
    await assert.rejects(work.run(), { status: 415 });
    await assert.rejects(work.result(), { code: 'ENOENT' });
  }
  const wrongKind = await job(t, await makeZip(officeEntries()), 'xlsx');
  await assert.rejects(wrongKind.run(), { status: 415 });
});

test('Office rejects excessive expansion and detects corrupt untouched entries', async t => {
  const excessive = await makeZip([...officeEntries(), ['word/embeddings/large.bin', Buffer.alloc(2 * 1024 * 1024), true]]);
  const large = await job(t, excessive, 'docx');
  await assert.rejects(large.run(), { status: 413 });
  await assert.rejects(large.result(), { code: 'ENOENT' });

  const entries = officeEntries();
  const unique = Buffer.from('unique CRC fixture contents');
  const corrupt = await makeZip([...entries, ['word/embeddings/crc.bin', unique]]);
  const index = corrupt.indexOf(unique);
  assert.ok(index > 0);
  corrupt[index] ^= 1;
  const bad = await job(t, corrupt, 'docx');
  await assert.rejects(bad.run(), { status: 415, message: /数据已损坏/u });
});

test('Office bounds archive expansion and streamed output and can deflate stored PNG bytes', async t => {
  const image = await raw().png({ compressionLevel: 0 }).toBuffer();
  const entries = [...officeEntries(), ['word/media/inline.png', image]];
  const archive = await makeZip(entries);
  const expandedBytes = entries.reduce((total, [, bytes]) => total + bytes.length, 0);
  const work = await job(t, archive, 'docx');
  for (const budget of [{ maxArchiveBytes: expandedBytes - 1 }, { maxEntryBytes: image.length - 1 }, { maxOutputBytes: 64 }]) {
    await assert.rejects(work.run({ budget }), { status: 413 });
    assert.deepEqual(await readdir(work.dir), ['source']);
  }
  await work.run({ budget: { maxArchiveBytes: expandedBytes, maxEntryBytes: image.length } });
  const result = await work.result();
  assert.ok(result.length < archive.length);
  assert.deepEqual(await readZip(result), new Map(entries));
});

test('qpdf preserves page count and rejects PDF features found in parsed object streams', async t => {
  if (!await pdfAvailable()) return t.skip('qpdf v11+ is unavailable');
  const pdf = await PDFDocument.create();
  pdf.addPage().drawText('First page');
  pdf.addPage().drawText('Second page');
  const plain = await job(t, await pdf.save(), 'pdf');
  await plain.run();
  assert.equal((await PDFDocument.load(await plain.result())).getPageCount(), 2);
  const bounded = await job(t, await pdf.save(), 'pdf');
  await assert.rejects(bounded.run({ budget: { maxPdfPages: 1 } }), { status: 413, message: /页数/u });
  await assert.rejects(bounded.run({ budget: { maxPdfPages: 2, maxOutputBytes: 64 } }), { status: 413 });
  await assert.rejects(bounded.run({ budget: { phaseMs: 1 } }), { status: 408 });
  assert.deepEqual(await readdir(bounded.dir), ['source.pdf']);
  const dangerous = pdf.context.register(pdf.context.obj({ Type: 'Action', S: 'JavaScript', JS: PDFString.of('test') }));
  pdf.catalog.set(PDFName.of('Custom'), dangerous);
  const interactive = await job(t, await pdf.save({ useObjectStreams: true }), 'pdf');
  await assert.rejects(interactive.run(), { status: 415, message: /交互/u });
  pdf.catalog.delete(PDFName.of('Custom'));
  pdf.context.delete(dangerous);
  const signature = pdf.context.register(pdf.context.obj({ FT: 'Sig', ByteRange: [0, 0, 0, 0] }));
  pdf.catalog.set(PDFName.of('Custom'), signature);
  const signed = await job(t, await pdf.save({ useObjectStreams: true }), 'pdf');
  await assert.rejects(signed.run(), { status: 415, message: /数字签名/u });
});
