import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { PDFDocument, PDFName, PDFString } from 'pdf-lib';
import sharp from 'sharp';
import { compressFile, pdfAvailable } from './compress-engine.mjs';

const exec = promisify(execFile);
const qpdf = (file, ...args) => exec(process.env.QPDF_PATH || 'qpdf', [file, '--suppress-recovery', ...args],
  { encoding: 'buffer', maxBuffer: 8 * 1024 ** 2 });

async function fixture(t, pdf, damage = text => text) {
  const dir = await mkdtemp(path.join(tmpdir(), 'anran-pdf-engine-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const input = path.join(dir, 'source.pdf');
  const original = Buffer.from(await pdf.save({ useObjectStreams: false }));
  const bytes = Buffer.from(damage(original.toString('latin1')), 'latin1');
  await writeFile(input, bytes);
  return { run: async (mode = 'preserve', budget) => {
    const output = path.join(dir, `${mode}.pdf`);
    return { output, metadata: await compressFile({ input, kind: 'pdf', mode, output, budget }) };
  }, dir, input, bytes };
}

const badXref = text => text.replace(/startxref\s+\d+/u, 'startxref\n1');
const emptyXrefSection = text => text.replace(/\nxref\n0 \d+\n/u, '\nxref\n');

async function pagePdf() {
  const pdf = await PDFDocument.create();
  pdf.addPage([300, 200]).drawText('First page');
  pdf.addPage([200, 300]).drawText('Second page');
  return pdf;
}

test('qpdf reports only successful xref repairs and validates a separate published copy', async t => {
  if (!await pdfAvailable()) return t.skip('qpdf >=11 unavailable');
  for (const repair of [false, true, 'empty xref']) {
    const f = await fixture(t, await pagePdf(), repair === 'empty xref' ? emptyXrefSection : repair ? badXref : undefined);
    if (repair) await assert.rejects(qpdf(f.input, '--check'), { code: 2 });
    const run = await f.run();
    assert.deepEqual(run.metadata, { repaired: Boolean(repair) });
    await qpdf(run.output, '--check');
    assert.deepEqual((await PDFDocument.load(await readFile(run.output))).getPages().map(p => p.getSize()),
      [{ width: 300, height: 200 }, { width: 200, height: 300 }]);
    assert.deepEqual(await readFile(f.input), f.bytes);
    assert.deepEqual((await readdir(f.dir)).sort(), ['preserve.pdf', 'source.pdf']);
  }
});

test('qpdf does not repair missing xref markers or PDFs with additional damage or prohibited features', async t => {
  if (!await pdfAvailable()) return t.skip('qpdf >=11 unavailable');
  const basic = await pagePdf();
  const badStream = text => text.replace(/(\/Length \d+\n>>\nstream\n)[^\n]/u, '$1X');
  for (const damage of [badStream, text => badXref(badStream(text)),
    text => badXref(text).replace(/\/Root \d+ 0 R/u, '/Root 999 0 R'),
    text => text.replace('startxref', 'startXXXX')]) {
    const f = await fixture(t, basic, damage);
    assert.notDeepEqual(f.bytes, Buffer.from(await basic.save({ useObjectStreams: false })));
    await assert.rejects(qpdf(f.input, '--check'), error => {
      assert.equal(error.code, 2);
      const diagnostic = error.stderr.toString('utf8');
      assert.doesNotMatch(diagnostic, /permission denied|operation not permitted|unable to open/iu);
      assert.match(diagnostic, /xref|trailer|stream/iu);
      return true;
    });
    await assert.rejects(f.run(), { status: 415 });
    assert.deepEqual(await readdir(f.dir), ['source.pdf']);
  }
  const budgeted = await fixture(t, basic, badXref);
  await assert.rejects(budgeted.run('preserve', { maxPdfPages: 1 }), { status: 413 });
  const interactive = await pagePdf();
  interactive.catalog.set(PDFName.of('Custom'), interactive.context.register(interactive.context.obj({
    Type: 'Action', S: 'JavaScript', JS: PDFString.of('test'),
  })));
  await assert.rejects((await fixture(t, interactive, badXref)).run(), { status: 415, message: /交互/u });
  const signed = await pagePdf();
  signed.catalog.set(PDFName.of('Custom'), signed.context.register(signed.context.obj({
    FT: 'Sig', ByteRange: [0, 0, 0, 0],
  })));
  await assert.rejects((await fixture(t, signed, badXref)).run(), { status: 415, message: /数字签名/u });
});

async function images(file) {
  const { stdout } = await qpdf(file, '--json=2', '--json-key=qpdf', '--decode-level=none');
  const [, objects] = JSON.parse(stdout).qpdf;
  const result = {};
  for (const [key, object] of Object.entries(objects)) {
    const dict = object.stream?.dict;
    if (dict?.['/Subtype'] !== '/Image') continue;
    const [id, generation] = key.slice(4).split(' ');
    const { stdout: bytes } = await qpdf(file, `--show-object=${id},${generation}`, '--raw-stream-data');
    result[dict['/Interpolate'] ? 'protected' : 'plain'] = { dict, bytes };
  }
  return result;
}

async function pageStreams(file) {
  const { stdout } = await qpdf(file, '--json=2', '--json-key=pages');
  const { pages } = JSON.parse(stdout);
  return Promise.all(pages.map(page => Promise.all(page.contents.map(async content => {
    const [id, generation] = content.split(' ');
    const { stdout: bytes } = await qpdf(file, `--show-object=${id},${generation}`, '--filtered-stream-data');
    return bytes;
  }))));
}

test('PDF tiers resize only ordinary JPEG streams, retain special JPEGs and leave page operators intact', async t => {
  if (!await pdfAvailable()) return t.skip('qpdf >=11 unavailable');
  const pdf = await pagePdf();
  const image = await sharp({ create: { width: 3200, height: 2000, channels: 3, background: '#988c51', noise: { type: 'gaussian' } } })
    .jpeg({ quality: 97 }).toBuffer();
  const standardImage = await pdf.embedJpg(image);
  const protectedImage = await pdf.embedJpg(image);
  await protectedImage.embed();
  const special = pdf.context.lookup(protectedImage.ref).dict;
  special.set(PDFName.of('Interpolate'), pdf.context.obj(true));
  special.set(PDFName.of('Decode'), pdf.context.obj([0, 1, 0, 1, 0, 1]));
  const [first, second] = pdf.getPages();
  first.drawImage(standardImage, { width: 160, height: 100 });
  second.drawImage(protectedImage, { width: 160, height: 100 });
  const f = await fixture(t, pdf);
  const original = await images(f.input);
  const originalPages = await pageStreams(f.input);
  let last;
  let standard;
  for (const [mode, width] of [['preserve', 3200], ['standard', 3000], ['extreme', 1800], ['smaller', 3000]]) {
    const { output, metadata } = await f.run(mode);
    assert.deepEqual(metadata, { repaired: false });
    await qpdf(output, '--check');
    const result = await images(output);
    assert.equal(result.plain.dict['/Width'], width);
    assert.equal(result.plain.dict['/Height'], Math.round(width * 2000 / 3200));
    assert.deepEqual(result.protected, original.protected);
    assert.deepEqual(await pageStreams(output), originalPages);
    const doc = await PDFDocument.load(await readFile(output));
    assert.deepEqual(doc.getPages().map(p => p.getSize()), [{ width: 300, height: 200 }, { width: 200, height: 300 }]);
    if (mode === 'preserve') assert.deepEqual(result, original);
    else if (mode === 'smaller') assert.deepEqual(result, standard);
    else assert.ok(result.plain.bytes.length < last);
    if (mode === 'standard') standard = result;
    last = result.plain.bytes.length;
  }
  assert.deepEqual(await readFile(f.input), f.bytes);
});
