import path from 'node:path';
import { crc32 } from 'node:zlib';
import { parentPort, workerData } from 'node:worker_threads';
import { XMLParser, XMLValidator } from 'fast-xml-parser';
import yauzl from 'yauzl';

const MiB = 1024 * 1024;
const MAX_ARCHIVE_ENTRIES = 1500;
const MAX_ARCHIVE_INFLATED = 64 * MiB;
const MAX_XML_TOTAL = 12 * MiB;
const MAX_XML_PART = 4 * MiB;
const MAX_XML_TAGS = 140_000;
const MAX_UNITS = 1200;
const MAX_SLIDES = 150;
const MAX_SHEETS = 40;
const MAX_PDF_PAGES = 100;
const CONTENT_TYPES_NS = 'http://schemas.openxmlformats.org/package/2006/content-types';
const OFFICE_MAIN_PARTS = {
  docx: ['word/document.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml'],
  xlsx: ['xl/workbook.xml', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml'],
  pptx: ['ppt/presentation.xml', 'application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml'],
};

class LimitedError extends Error {}
const deny = message => { throw new LimitedError(message); };

// Only standard XML references are interpreted. DTDs, custom entities, XInclude,
// stylesheets, and external relationships are never evaluated or fetched.
const xmlParser = new XMLParser({
  preserveOrder: true, ignoreAttributes: false, attributeNamePrefix: '',
  ignoreDeclaration: true, ignorePiTags: true, trimValues: false, parseTagValue: false,
  processEntities: false, maxNestedTags: 64, cdataPropName: '#cdata',
});
const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decode = value => String(value ?? '').replace(/&(amp|lt|gt|quot|apos|#\d{1,7}|#x[\da-fA-F]{1,6});/gu, (ref, entity) => {
  if (Object.hasOwn(entities, entity)) return entities[entity];
  const point = entity.startsWith('#x') ? parseInt(entity.slice(2), 16) : Number(entity.slice(1));
  return (point === 9 || point === 10 || point === 13 || (point >= 32 && point <= 0xd7ff) ||
    (point >= 0xe000 && point <= 0xfffd) || (point >= 0x10000 && point <= 0x10ffff)) ? String.fromCodePoint(point) : ref;
});
const nodeKey = node => Object.keys(node)[0];
const localName = key => key?.split(':').at(-1);
const nodeName = node => localName(nodeKey(node));
const children = node => Array.isArray(node?.[nodeKey(node ?? {})]) ? node[nodeKey(node)] : [];
const child = (node, name) => children(node).find(part => nodeName(part) === name);
const named = (node, name) => children(node).filter(part => nodeName(part) === name);
const attrs = node => node?.[':@'] ?? {};
const attr = (node, key) => decode(Object.hasOwn(attrs(node), key) ? attrs(node)[key] : '');
const localAttr = (node, key) => decode(Object.entries(attrs(node)).find(([name]) => localName(name) === key)?.[1]);
const relId = node => {
  const attributes = attrs(node);
  return decode(Object.entries(attributes).find(([key]) => key.includes(':') && localName(key) === 'id')?.[1]);
};
const text = node => children(node).map(item => {
  if (Object.hasOwn(item, '#text')) return decode(item['#text']);
  if (Object.hasOwn(item, '#cdata')) return item['#cdata'][0]?.['#text'] ?? '';
  return '';
}).join('');
const cleanLabel = value => value.replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, 80);

function readXml(bytes) {
  let xml;
  try {
    const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' :
      bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8';
    xml = new TextDecoder(encoding, { fatal: true }).decode(bytes);
  } catch { deny('Office XML 字符编码无效。'); }
  if (/<!\s*(?:DOCTYPE|ENTITY)\b/iu.test(xml) || xml.includes('\0')) deny('Office XML 含不受支持的声明。');
  let count = 0;
  for (let i = xml.indexOf('<'); i >= 0; i = xml.indexOf('<', i + 1)) {
    if (++count > MAX_XML_TAGS) deny('Office XML 节点超过解析上限。');
  }
  if (XMLValidator.validate(xml) !== true) deny('Office XML 已损坏或格式无效。');
  return xmlParser.parse(xml);
}

async function withArchive(bytes, kind, parse) {
  const zip = await yauzl.fromBufferPromise(bytes, {
    lazyEntries: true, autoClose: false, strictFileNames: true, validateEntrySizes: true,
  });
  try {
    if (zip.entryCount > MAX_ARCHIVE_ENTRIES) deny('Office 压缩包条目过多。');
    const entries = new Map();
    let declaredBytes = 0;
    for await (const entry of zip.eachEntry()) {
      const name = entry.fileName;
      if (entries.has(name) || name.length > 512 || /[\p{Cc}\p{Cf}]/u.test(name) ||
          name.split('/').some(segment => segment === '.')) deny('Office 压缩包条目无效或重复。');
      if (entry.isEncrypted()) deny('不支持加密的 Office 文档。');
      declaredBytes += entry.uncompressedSize;
      if (declaredBytes > MAX_ARCHIVE_INFLATED) deny('Office 压缩包的解压大小超过上限。');
      entries.set(name, entry);
    }
    let inflated = 0;
    const get = async (name, required = true) => {
      const entry = entries.get(name);
      if (!entry) {
        if (required) deny('Office 文档缺少必需的结构。');
        return [];
      }
      if (entry.uncompressedSize > MAX_XML_PART || inflated + entry.uncompressedSize > MAX_XML_TOTAL) {
        deny('Office XML 大小超过解析上限。');
      }
      const stream = await zip.openReadStreamPromise(entry);
      const data = Buffer.allocUnsafe(entry.uncompressedSize);
      let length = 0;
      let crc = 0;
      try {
        for await (const chunk of stream) {
          inflated += chunk.length;
          if (length + chunk.length > data.length || inflated > MAX_XML_TOTAL) deny('Office XML 解压大小超过上限。');
          chunk.copy(data, length);
          length += chunk.length;
          crc = crc32(chunk, crc);
        }
      } finally { stream.destroy(); }
      if (length !== data.length || crc !== entry.crc32) deny('Office XML 压缩数据已损坏。');
      return readXml(data);
    };
    const [main, expected] = OFFICE_MAIN_PARTS[kind];
    const root = (await get('[Content_Types].xml')).find(node => nodeName(node) === 'Types');
    const prefix = nodeKey(root ?? {})?.split(':');
    const xmlns = prefix?.length > 1 ? `xmlns:${prefix[0]}` : 'xmlns';
    if (!root || attr(root, xmlns) !== CONTENT_TYPES_NS) deny('不是有效的 Office Open XML 文档。');
    const types = named(root, 'Override');
    const mainTypes = types.filter(node => attr(node, 'PartName') === `/${main}`);
    if (mainTypes.length !== 1 || attr(mainTypes[0], 'ContentType') !== expected ||
        [...types, ...named(root, 'Default')].some(node => /macroenabled|vbaproject|vbadata/iu.test(attr(node, 'ContentType'))) ||
        [...entries.keys()].some(name => /(?:^|\/)vba(?:Project|Data)[^/]*\.(?:bin|xml)$/iu.test(name))) {
      deny('Office 主部件类型与扩展名不符，或包含宏。');
    }
    return await parse(get);
  } finally { zip.close(); }
}

function collector(textBudget) {
  const units = [];
  const limitations = [];
  let budget = textBudget;
  let full = false;
  return {
    units, limitations,
    get remaining() { return budget; },
    get full() { return full; },
    stop() {
      if (!full) limitations.push('文档文字超过提取额度或条数上限，结果不完整。');
      full = true;
    },
    add(key, location, value) {
      if (full) return;
      value = value.trim();
      if (!value) return;
      if (budget === 0 || units.length >= MAX_UNITS) { this.stop(); return; }
      if (value.length > budget) {
        const last = value.charCodeAt(budget - 1);
        value = value.slice(0, budget - Number(last >= 0xd800 && last <= 0xdbff)).trimEnd();
        this.stop();
      }
      if (!value) return;
      budget -= value.length;
      units.push({ key, location, text: value });
    },
  };
}

function wordText(node) {
  const parts = [];
  function walk(part) {
    const name = nodeName(part);
    if (['del', 'moveFrom', 'drawing', 'pict', 'object', 'txbxContent'].includes(name)) return;
    if (name === 't') parts.push(text(part));
    else if (name === 'tab') parts.push('\t');
    else if (name === 'br' || name === 'cr') parts.push('\n');
    else if (name === 'noBreakHyphen') parts.push('\u2011');
    else for (const item of children(part)) walk(item);
  }
  walk(node);
  return parts.join('');
}

async function docx(get, out) {
  const doc = (await get('word/document.xml')).find(node => nodeName(node) === 'document');
  const body = child(doc, 'body');
  if (!body) deny('Word 文档缺少正文。');
  let paragraph = 0;
  let table = 0;
  function walk(node) {
    if (out.full) return;
    const name = nodeName(node);
    if (name === 'p') {
      paragraph++;
      const props = child(node, 'pPr');
      const style = localAttr(child(props, 'pStyle'), 'val');
      const outline = localAttr(child(props, 'outlineLvl'), 'val');
      const heading = /^(?:Heading|标题)\s*([1-9])$/iu.exec(style)?.[1] ?? (/^[0-8]$/u.test(outline) ? Number(outline) + 1 : null);
      const label = heading ? `标题 ${heading}（段落 ${paragraph}）` : /^Title$/iu.test(style) ? `文档标题（段落 ${paragraph}）` : `段落 ${paragraph}`;
      out.add(`p${paragraph}`, label, wordText(node));
    } else if (name === 'tbl') {
      table++;
      const current = table;
      named(node, 'tr').forEach((row, i) => {
        if (out.full) return;
        const value = named(row, 'tc').map(cell => named(cell, 'p').map(wordText).join('\n').trim()).join(' | ');
        if (value.replaceAll('|', '').trim()) out.add(`t${current}-r${i + 1}`, `表格 ${current} 第 ${i + 1} 行`, value);
      });
    } else if (['body', 'sdt', 'sdtContent', 'customXml', 'ins', 'moveTo'].includes(name)) {
      for (const item of children(node)) walk(item);
    }
  }
  walk(body);
  out.limitations.push('Word 仅提取正文段落和表格；不读取页眉、页脚、批注、脚注、文本框、已删除修订或嵌入内容。');
}

async function relationships(get, base, relFile, kind, targetPattern) {
  const root = (await get(relFile)).find(node => nodeName(node) === 'Relationships');
  if (!root) deny('Office 文档的内部部件关系无效。');
  const result = new Map();
  for (const node of named(root, 'Relationship')) {
    const id = attr(node, 'Id');
    const type = attr(node, 'Type');
    const target = attr(node, 'Target');
    if (!id || attr(node, 'TargetMode').toLowerCase() === 'external' ||
        !type.endsWith(`/${kind}`) || /[\\:%?#\s]/u.test(target)) continue;
    const resolved = path.posix.resolve('/', base, target).slice(1);
    if (!targetPattern.test(resolved)) continue;
    if (result.has(id)) deny('Office 文档的内部部件关系存在重复。');
    result.set(id, resolved);
  }
  return result;
}

function stringItem(node) {
  return children(node).map(part => {
    if (nodeName(part) === 't') return text(part);
    if (nodeName(part) === 'r') return text(child(part, 't'));
    return '';
  }).join('');
}

function spreadsheetCell(cell, strings) {
  const value = text(child(cell, 'v')).trim();
  switch (attr(cell, 't')) {
    case 's': return /^\d{1,8}$/u.test(value) ? strings[Number(value)] ?? '' : '';
    case 'inlineStr': return stringItem(child(cell, 'is'));
    case 'b': return value === '1' ? 'TRUE' : value === '0' ? 'FALSE' : value;
    default: return value;
  }
}

async function xlsx(get, out) {
  const root = (await get('xl/workbook.xml')).find(node => nodeName(node) === 'workbook');
  const sheets = named(child(root, 'sheets'), 'sheet');
  if (!root || !sheets.length) deny('Excel 文档缺少工作表。');
  const parts = await relationships(get, 'xl', 'xl/_rels/workbook.xml.rels', 'worksheet', /^xl\/worksheets\/[\w.-]+\.xml$/u);
  const sst = (await get('xl/sharedStrings.xml', false)).find(node => nodeName(node) === 'sst');
  const strings = named(sst, 'si').map(stringItem);
  if (sheets.length > MAX_SHEETS) out.limitations.push(`仅提取前 ${MAX_SHEETS} 张 Excel 工作表。`);
  let omitted = false;
  let formulas = false;
  for (const [index, sheet] of sheets.slice(0, MAX_SHEETS).entries()) {
    if (out.full) break;
    const part = parts.get(relId(sheet));
    if (!part) { omitted = true; continue; }
    if (attr(sheet, 'state') === 'hidden' || attr(sheet, 'state') === 'veryHidden') { omitted = true; continue; }
    const root = (await get(part)).find(node => nodeName(node) === 'worksheet');
    if (!root) deny('Excel 工作表结构无效。');
    const label = cleanLabel(attr(sheet, 'name')) || `工作表 ${index + 1}`;
    for (const [i, row] of named(child(root, 'sheetData'), 'row').entries()) {
      if (out.full) break;
      const position = attr(row, 'r');
      const rowNumber = /^[1-9]\d{0,6}$/u.test(position) ? position : String(i + 1);
      const cells = [];
      let size = 0;
      let clipped = false;
      for (const cell of named(row, 'c')) {
        const value = spreadsheetCell(cell, strings).trim();
        const expression = child(cell, 'f');
        const formula = expression ? text(expression).trim() : '';
        if (expression) formulas = true;
        if (!value && !expression) continue;
        const coordinate = attr(cell, 'r');
        const prefix = /^[A-Z]{1,3}[1-9]\d{0,6}$/u.test(coordinate) ? `${coordinate}: ` : '';
        // Shared strings can point repeatedly to the same large string. Bound each row before assembly.
        const allowance = out.remaining + 2 - size;
        const formulaLabel = expression ? (formula ? `=${formula.slice(0, allowance)}` : '（未储存公式文本）') + (value ? ' → ' : '') : '';
        const piece = prefix + formulaLabel + value.slice(0, Math.max(0, allowance - formulaLabel.length));
        cells.push(piece);
        size += 3 + piece.length;
        if (size > out.remaining + 2) { clipped = true; break; }
      }
      out.add(`s${index + 1}-r${i + 1}`, `工作表「${label}」第 ${rowNumber} 行`, cells.join(' | '));
      if (clipped) out.stop();
    }
  }
  if (omitted) out.limitations.push('已跳过隐藏、外部或无法定位的工作表。');
  if (formulas) out.limitations.push('Excel 公式未执行；仅提取工作簿中已存储的公式文本和缓存值。');
  out.limitations.push('Excel 不读取批注、嵌入内容或外部数据，不应用显示格式。');
}

function slideText(root) {
  const paragraphs = [];
  function walk(node) {
    if (nodeName(node) === 'p') {
      const line = children(node).map(part => {
        const name = nodeName(part);
        if (name === 'r' || name === 'fld') return text(child(part, 't'));
        if (name === 'br') return '\n';
        return '';
      }).join('').trim();
      if (line) paragraphs.push(line);
    } else for (const part of children(node)) walk(part);
  }
  walk(root);
  return paragraphs.join('\n');
}

async function pptx(get, out) {
  const deck = (await get('ppt/presentation.xml')).find(node => nodeName(node) === 'presentation');
  if (!deck) deny('PowerPoint 演示文稿结构无效。');
  const slides = named(child(deck, 'sldIdLst'), 'sldId');
  out.limitations.push('PowerPoint 仅提取幻灯片文字；不读取演讲者备注、批注或嵌入内容。');
  if (!slides.length) return;
  const parts = await relationships(get, 'ppt', 'ppt/_rels/presentation.xml.rels', 'slide', /^ppt\/slides\/[\w.-]+\.xml$/u);
  if (slides.length > MAX_SLIDES) out.limitations.push(`仅提取前 ${MAX_SLIDES} 张幻灯片。`);
  let omitted = false;
  for (const [index, slide] of slides.slice(0, MAX_SLIDES).entries()) {
    if (out.full) break;
    const part = parts.get(relId(slide));
    if (!part) { omitted = true; continue; }
    const root = (await get(part)).find(node => nodeName(node) === 'sld');
    const tree = child(child(root, 'cSld'), 'spTree');
    if (!tree) deny('PowerPoint 幻灯片结构无效。');
    if (attr(root, 'show') === '0' || attr(root, 'show') === 'false') { omitted = true; continue; }
    out.add(`slide${index + 1}`, `幻灯片 ${index + 1}`, slideText(tree));
  }
  if (omitted) out.limitations.push('已跳过隐藏、外部或无法定位的幻灯片。');
}

async function pdf(bytes, out) {
  // Binary resources are intentionally not configured; any attempted asset load also fails here.
  const { getDocument, VerbosityLevel } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  class NoCanvas {
    create() { throw new Error('Rendering is disabled'); }
  }
  class NoBinaryData {
    fetch() { throw new Error('External PDF data is disabled'); }
  }
  const task = getDocument({
    data: bytes, verbosity: VerbosityLevel.ERRORS, stopAtErrors: true,
    disableFontFace: true, useSystemFonts: false, useWasm: false, useWorkerFetch: false,
    isEvalSupported: false, enableXfa: false, disableWorkerRendering: true,
    isOffscreenCanvasSupported: false, isImageDecoderSupported: false,
    CanvasFactory: NoCanvas, BinaryDataFactory: NoBinaryData,
  });
  try {
    const document = await task.promise;
    // PDF.js can silently open an encrypted document with an empty user password.
    // A non-null permission set indicates the trailer has an encryption dictionary.
    if (await document.getPermissions() !== null) deny('不支持加密或需要密码的 PDF。');
    if (document.numPages > MAX_PDF_PAGES) out.limitations.push(`仅提取前 ${MAX_PDF_PAGES} 页 PDF。`);
    let emptyPages = 0;
    for (let i = 1; i <= Math.min(document.numPages, MAX_PDF_PAGES) && !out.full; i++) {
      const page = await document.getPage(i);
      const reader = page.streamTextContent({ includeMarkedContent: false }).getReader();
      const chunks = [];
      let length = 0;
      let done = false;
      let clipped = false;
      try {
        while (!done && !clipped) {
          const item = await reader.read();
          done = item.done;
          for (const run of item.value?.items ?? []) {
            if (typeof run.str !== 'string' || (!run.str && !run.hasEOL)) continue;
            const piece = run.str.slice(0, out.remaining + 2 - length) + (run.hasEOL ? '\n' : ' ');
            chunks.push(piece);
            length += piece.length;
            if (length > out.remaining + 1) { clipped = true; break; }
          }
        }
      } finally {
        if (!done) await reader.cancel();
        page.cleanup();
      }
      const value = chunks.join('').trim();
      if (!value) emptyPages++;
      out.add(`page${i}`, `第 ${i} 页`, value);
      if (clipped) out.stop();
    }
    if (emptyPages) out.limitations.push(`有 ${emptyPages} 页 PDF 未读到文字；不执行 OCR。`);
  } catch (error) {
    if (error?.name === 'PasswordException') deny('不支持加密或需要密码的 PDF。');
    throw error;
  } finally { await task.destroy(); }
}

const { bytes, kind, textBudget } = workerData;
const out = collector(textBudget);
try {
  if (kind === 'pdf') await pdf(bytes, out);
  else await withArchive(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), kind, get => ({ docx, xlsx, pptx })[kind](get, out));
  if (!out.units.length) out.limitations.push('没有可提取的正文文字。');
  parentPort.postMessage({ units: out.units, limitations: out.limitations });
} catch (error) {
  parentPort.postMessage({ error: error instanceof LimitedError ? error.message : '无法读取文档：格式不符、文件已损坏或超出解析限制。' });
}
