import { test } from 'node:test';
import assert from 'node:assert/strict';
import { crc32, deflateRawSync, deflateSync } from 'node:zlib';
import { extractAttachments } from './review-attachments.mjs';

// Small ZIP and PDF fixtures constructed in memory; no Office application or fixture files.
function zip(entries) {
  const local = [];
  const central = [];
  let offset = 0;
  for (const [name, content, options = {}] of entries) {
    const filename = Buffer.from(name);
    const bytes = Buffer.from(content);
    const compressed = options.compress ? deflateRawSync(bytes) : bytes;
    const method = options.compress ? 8 : 0;
    const inflated = options.inflated ?? bytes.length;
    const crc = options.crc ?? crc32(bytes);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x800, 6);
    header.writeUInt16LE(method, 8);
    header.writeUInt32LE(crc, 14);
    header.writeUInt32LE(compressed.length, 18);
    header.writeUInt32LE(inflated, 22);
    header.writeUInt16LE(filename.length, 26);
    local.push(header, filename, compressed);
    const directory = Buffer.alloc(46);
    directory.writeUInt32LE(0x02014b50);
    directory.writeUInt16LE(20, 4);
    directory.writeUInt16LE(20, 6);
    directory.writeUInt16LE(0x800, 8);
    directory.writeUInt16LE(method, 10);
    directory.writeUInt32LE(crc, 16);
    directory.writeUInt32LE(compressed.length, 20);
    directory.writeUInt32LE(inflated, 24);
    directory.writeUInt16LE(filename.length, 28);
    directory.writeUInt32LE(offset, 42);
    central.push(directory, filename);
    offset += header.length + filename.length + compressed.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(central.reduce((n, part) => n + part.length, 0), 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, ...central, end]);
}

const typesXml = (name, type) => `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/${name}" ContentType="${type}"/></Types>`;
const office = (...parts) => {
  const [name] = parts[0];
  const type = name === 'xl/workbook.xml' ? 'spreadsheetml.sheet' : name === 'ppt/presentation.xml' ? 'presentationml.presentation' : 'wordprocessingml.document';
  return zip([['[Content_Types].xml', typesXml(name, `application/vnd.openxmlformats-officedocument.${type}.main+xml`)], ...parts]);
};
const file = (name, buffer, type = 'application/octet-stream') => ({ name, type, buffer });
const word = text => office(['word/document.xml', `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${text}</w:body></w:document>`, { compress: true }]);
const para = text => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`;
const relType = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
function pdfFixture(command) {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R /OpenAction << /S /JavaScript /JS (throw new Error\u0021) >> >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 400] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${command.length} >>\nstream\n${command}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let pdf = '%PDF-1.7\n';
  const offsets = [];
  for (const [i, object] of objects.entries()) {
    offsets.push(pdf.length);
    pdf += `${i + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) pdf += `${String(offset).padStart(10, '0')} 00000 n \n`;
  return Buffer.from(`${pdf}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
}

function pngFixture(width = 1, height = 1) {
  function chunk(kind, data = Buffer.alloc(0)) {
    const bytes = Buffer.alloc(data.length + 12);
    bytes.writeUInt32BE(data.length);
    bytes.write(kind, 4, 'ascii');
    data.copy(bytes, 8);
    bytes.writeUInt32BE(crc32(bytes.subarray(4, bytes.length - 4)), bytes.length - 4);
    return bytes;
  }
  const model = Buffer.alloc(13);
  model.writeUInt32BE(width);
  model.writeUInt32BE(height, 4);
  model[8] = 8;
  model[9] = 2;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', model), chunk('IDAT', deflateSync(Buffer.alloc(4))), chunk('IEND')]);
}

const jpeg = Buffer.from('ffd8ffc0000b080001000101011100ffda0008010100003f0040ffd9', 'hex');
const webp = Buffer.from('5249464612000000574542505650384c060000002f0000000000', 'hex');

test('extracts Word headings, text, and tables in scoped order with stable IDs', async () => {
  const body = `<w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t> Heading &amp; title </w:t></w:r></w:p>
    <w:p><w:del><w:r><w:delText>excluded</w:delText></w:r></w:del><w:r><w:t>Open</w:t><w:tab/><w:t>items &#x1F680;</w:t></w:r></w:p>
    <w:tbl><w:tr><w:tc>${para('Left')}</w:tc><w:tc>${para('Right')}</w:tc></w:tr></w:tbl>`;
  const result = await extractAttachments([file('spec.docx', word(body))]);
  assert.deepEqual(result.units, [
    { id: 'A1-p1', location: 'spec.docx · 标题 2（段落 1）', text: 'Heading & title' },
    { id: 'A1-p2', location: 'spec.docx · 段落 2', text: 'Open\titems 🚀' },
    { id: 'A1-t1-r1', location: 'spec.docx · 表格 1 第 1 行', text: 'Left | Right' },
  ]);
  assert.match(result.limitations.join('\n'), /页眉.*批注/u);
});

test('resolves worksheet order, strings, stored formulas and caches without external fetches', async () => {
  const result = await extractAttachments([file('plan.xlsx', office(
    ['xl/workbook.xml', '<workbook><sheets><sheet name="Totals &amp; more" r:id="r2"/><sheet name="Remote" r:id="r1"/></sheets></workbook>'],
    ['xl/_rels/workbook.xml.rels', `<Relationships><Relationship Id="r1" Type="${relType}/worksheet" Target="https://example.invalid/data" TargetMode="External"/><Relationship Id="r2" Type="${relType}/worksheet" Target="worksheets/sheet2.xml"/></Relationships>`],
    ['xl/sharedStrings.xml', '<sst><si><r><t>Rich</t></r><r><t> text</t></r></si></sst>'],
    ['xl/worksheets/sheet2.xml', '<worksheet><sheetData><row r="4"><c r="A4" t="s"><v>0</v></c><c r="B4" t="inlineStr"><is><t>Input</t></is></c><c r="C4"><f>SUM(1,2)</f><v>99</v></c><c r="D4"><f>2+3</f></c></row></sheetData></worksheet>'],
  ))]);
  assert.deepEqual(result.units, [{ id: 'A1-s1-r1', location: 'plan.xlsx · 工作表「Totals & more」第 4 行', text: 'A4: Rich text | B4: Input | C4: =SUM(1,2) → 99 | D4: =2+3' }]);
  assert.match(result.limitations.join('\n'), /外部.*工作表/u);
  assert.match(result.limitations.join('\n'), /公式未执行/u);
});

test('extracts PowerPoint slide text in deck order, excluding notes and hidden slides', async () => {
  const slide = (label, attrs = '') => `<p:sld ${attrs}><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>${label}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`;
  const result = await extractAttachments([file('deck.pptx', office(
    ['ppt/presentation.xml', '<p:presentation><p:sldIdLst><p:sldId r:id="rel2"/><p:sldId r:id="rel1"/></p:sldIdLst></p:presentation>'],
    ['ppt/_rels/presentation.xml.rels', `<Relationships><Relationship Id="rel1" Type="${relType}/slide" Target="slides/slide1.xml"/><Relationship Id="rel2" Type="${relType}/slide" Target="/ppt/slides/slide2.xml"/></Relationships>`],
    ['ppt/slides/slide1.xml', slide('Hidden', 'show="0"')],
    ['ppt/slides/slide2.xml', slide('First &lt; visible')],
    ['ppt/notesSlides/notesSlide1.xml', slide('Notes')],
  ))]);
  assert.deepEqual(result.units, [{ id: 'A1-slide1', location: 'deck.pptx · 幻灯片 1', text: 'First < visible' }]);
  assert.match(result.limitations.join('\n'), /不读取演讲者备注/u);
  assert.match(result.limitations.join('\n'), /隐藏/u);
});

test('streams PDF text without rendering and reports pages without embedded text', async () => {
  const result = await extractAttachments([
    file('text.pdf', pdfFixture('BT /F1 18 Tf 20 350 Td (A scoped PDF) Tj ET'), 'application/pdf'),
    file('empty.pdf', pdfFixture('q Q'), 'application/pdf'),
  ]);
  assert.deepEqual(result.units, [{ id: 'A1-page1', location: 'text.pdf · 第 1 页', text: 'A scoped PDF' }]);
  assert.match(result.limitations.join('\n'), /empty\.pdf.*不执行 OCR/u);
});

test('validates image sizes and kind without copying buffers, decoding, or accepting animation', async () => {
  const png = pngFixture();
  const animated = Buffer.from(png);
  animated.write('acTL', 37);
  const result = await extractAttachments([
    file('x.png', png, 'image/png'), file('y.jpg', jpeg, 'image/jpeg'), file('z.webp', webp, 'image/webp'),
    file('wrong.png', jpeg), file('big.png', pngFixture(4000, 4001)), file('huge.png', Buffer.alloc(100 * 1024 * 1024 + 1)),
    file('animated.png', animated), file('type.png', png, 'image/svg+xml'), file('fake.svg', png),
    file('trailing.jpg', Buffer.concat([jpeg, Buffer.from('trailer'), Buffer.from([255, 217])])),
  ]);
  assert.deepEqual(result.images.map(({ id, mime }) => [id, mime]), [['A1-image', 'image/png'], ['A2-image', 'image/jpeg'], ['A3-image', 'image/webp']]);
  assert.equal(result.images[0].buffer, png);
  assert.equal(result.images[1].buffer, jpeg);
  assert.equal(result.images[2].buffer, webp);
  assert.equal(result.limitations.length, 7);
  assert.match(result.limitations.join('\n'), /1600 万像素[\s\S]*100 MiB/u);
});

test('enforces XML, archive and path bounds while still extracting a later file', async () => {
  const result = await extractAttachments([
    file('entity.docx', office(['word/document.xml', '<!DOCTYPE w:document [<!ENTITY ex SYSTEM "file:///private/key">]><w:document><w:body>&ex;</w:body></w:document>'])),
    file('too-big.docx', office(['word/document.xml', 'x', { compress: true, inflated: 4 * 1024 * 1024 + 1 }])),
    file('bomb.docx', office(['word/document.xml', 'x', { compress: true, inflated: 65 * 1024 * 1024 }])),
    file('overflow.docx', office(['word/document.xml', 'too long', { compress: true, inflated: 1 }])),
    file('crc.docx', office(['word/document.xml', 'text', { crc: 0 }])),
    file('path.docx', office(['../escaped', 'x'])),
    file('many.docx', office(...Array.from({ length: 1500 }, (_, i) => [`a/${i}.txt`, 'x']))),
    file('invalid.docx', word('<w:p>Unclosed')),
    file('macro.docx', zip([
      ['[Content_Types].xml', typesXml('word/document.xml', 'application/vnd.ms-word.document.macroEnabled.main+xml')],
      ['word/document.xml', '<w:document><w:body><w:p><w:r><w:t>Not extracted</w:t></w:r></w:p></w:body></w:document>'],
    ])),
    file('good.docx', word(para('A later valid file'))),
  ]);
  assert.deepEqual(result.units.map(({ id, text }) => [id, text]), [['A10-p1', 'A later valid file']]);
  assert.match(result.limitations.join('\n'), /不受支持的声明[\s\S]*XML 大小[\s\S]*解压大小[\s\S]*压缩数据已损坏[\s\S]*条目过多[\s\S]*包含宏/u);
});

test('applies a shared UTF-16-safe budget, preserves independent image and caller buffer, and can abort', async () => {
  const doc = word(para('ab🚀cd'));
  const image = pngFixture();
  const result = await extractAttachments([file('a.docx', doc), file('b.docx', word(para('x!'))), file('p.png', image)], { textBudget: 3 });
  assert.deepEqual(result.units.map(({ id, text }) => [id, text]), [['A1-p1', 'ab'], ['A2-p1', 'x']]);
  assert.equal(doc.subarray(0, 2).toString(), 'PK');
  assert.equal(result.images.length, 1);
  assert.match(result.limitations.join('\n'), /提取额度/u);
  const signal = AbortSignal.abort();
  await assert.rejects(extractAttachments([], { signal }), { name: 'AbortError' });
  const controller = new AbortController();
  const running = extractAttachments([file('a.docx', doc)], { signal: controller.signal });
  controller.abort();
  await assert.rejects(running, { name: 'AbortError' });
});
