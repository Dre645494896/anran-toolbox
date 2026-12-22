import { execFile, spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { link, lstat, mkdtemp, open, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { addAbortSignal, Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { crc32 } from 'node:zlib';
import { XMLParser, XMLValidator } from 'fast-xml-parser';
import sharp from 'sharp';
import yauzl from 'yauzl';
import yazl from 'yazl';

const MiB = 1024 * 1024;
const MAX_ARCHIVE_ENTRIES = 2500;
const MAX_ARCHIVE_METADATA = 8 * MiB;
const IMAGE_MAX_BYTES = 96 * MiB;
const IMAGE_MAX_PIXELS = 24_000_000;
const DEFAULT_BUDGET = Object.freeze({
  maxBytes: 100 * MiB,
  maxPixels: IMAGE_MAX_PIXELS,
  maxArchiveBytes: 160 * MiB,
  maxEntryBytes: 64 * MiB,
  maxPdfPages: 5000,
  phaseMs: 15_000,
  maxOutputBytes: 108 * MiB,
});
const MAX_ARCHIVE_RATIO = 250;
const MAX_XML = 2 * MiB;
const MAX_RELATIONSHIPS_TOTAL = 12 * MiB;
const MAX_INLINE_IMAGE = 12 * MiB;
const MAX_INLINE_IMAGES = 80;
const MAX_INLINE_PIXELS = 100_000_000;
const MAX_PDF_JSON = 12 * MiB;
// qpdf can materialize a large individual stream or object table internally.
// Cap its Linux address space separately from Node and its disk output.
const QPDF_ADDRESS_SPACE_KIB = 320 * 1024;
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const IMAGE_FORMATS = { jpg: 'jpeg', png: 'png', webp: 'webp' };
const OFFICE_MAIN = {
  docx: ['word/document.xml', 'wordprocessingml.document'],
  pptx: ['ppt/presentation.xml', 'presentationml.presentation'],
  xlsx: ['xl/workbook.xml', 'spreadsheetml.sheet'],
};
const XML_NS_CONTENT = 'http://schemas.openxmlformats.org/package/2006/content-types';
const XML_NS_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const IMAGE_RELS = new Set([
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships/image',
  'http://purl.oclc.org/ooxml/officeDocument/relationships/image',
]);
const PROTECTED_OFFICE = /digital-signature|macroenabled|vbaproject|vbadata|(?:intl)?macrosheet/iu;
const XML_OPTIONS = {
  preserveOrder: true, ignoreAttributes: false, attributeNamePrefix: '', ignoreDeclaration: true,
  ignorePiTags: true, processEntities: false, parseTagValue: false, maxNestedTags: 16,
};
const xmlParser = new XMLParser(XML_OPTIONS);

class CompressionError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'CompressionError';
    this.status = status;
  }
}

function deny(status, message) {
  throw new CompressionError(status, message);
}

function checkAbort(signal) {
  if (signal?.aborted) deny(408, '压缩已取消或超过等待时间。');
}

function resolveBudget(overrides, isImage) {
  const budget = { ...DEFAULT_BUDGET, ...(isImage ? { maxBytes: IMAGE_MAX_BYTES } : {}) };
  for (const key of Object.keys(budget)) {
    const value = overrides?.[key];
    if (value === undefined) continue;
    if (!Number.isSafeInteger(value) || value <= 0 || (key === 'phaseMs' && value > 2_147_483_647)) {
      throw new TypeError(`Invalid compression budget: ${key}`);
    }
    budget[key] = value;
  }
  if (isImage) budget.maxBytes = Math.min(budget.maxBytes, IMAGE_MAX_BYTES);
  budget.maxPixels = Math.min(budget.maxPixels, IMAGE_MAX_PIXELS);
  return budget;
}

async function runPhase(parentSignal, phaseMs, run) {
  checkAbort(parentSignal);
  const timerSignal = new AbortController();
  const signal = parentSignal ? AbortSignal.any([parentSignal, timerSignal.signal]) : timerSignal.signal;
  const deadline = performance.now() + phaseMs;
  const timer = setTimeout(() => timerSignal.abort(), phaseMs);
  try {
    return await run(signal);
  } finally {
    clearTimeout(timer);
    checkAbort(signal);
    if (performance.now() >= deadline) deny(408, '压缩已取消或超过等待时间。');
  }
}

function limitOutput(maxOutputBytes) {
  let bytes = 0;
  return new Transform({
    transform(chunk, encoding, callback) {
      bytes += chunk.length;
      if (bytes > maxOutputBytes) return callback(new CompressionError(413, '压缩输出超过处理上限。'));
      callback(null, chunk);
    },
  });
}

function invalidImage() {
  deny(415, '图片已损坏或与所选格式不符。');
}

// A PNG decoder may expose only the first frame of APNG. Inspect chunk headers
// and retain original ancillary chunks when sharp cannot round-trip them.
function pngChunks(bytes) {
  if (!bytes.subarray(0, 8).equals(PNG_SIGNATURE)) invalidImage();
  const auxiliary = new Map();
  let animated = false;
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(offset);
    const end = offset + length + 12;
    if (end > bytes.length) invalidImage();
    const type = bytes.toString('ascii', offset + 4, offset + 8);
    if (type === 'IEND') {
      if (length !== 0 || end !== bytes.length) invalidImage();
      return { animated, auxiliary };
    }
    if (type === 'acTL') animated = true;
    // Transparency and the palette are pixel-verified by the encoder settings.
    if (type[0] >= 'a' && type[0] <= 'z' && type !== 'tRNS') {
      const values = auxiliary.get(type) ?? [];
      values.push(bytes.subarray(offset + 8, end - 4));
      auxiliary.set(type, values);
    }
    offset = end;
  }
  invalidImage();
}

function keepPngChunks(original, encoded) {
  for (const [type, chunks] of original.auxiliary) {
    const replacement = encoded.auxiliary.get(type);
    if (type === 'iCCP') continue; // Compare the decoded ICC profile below.
    if (!replacement || chunks.length !== replacement.length ||
        chunks.some((chunk, index) => !chunk.equals(replacement[index]))) return false;
  }
  return true;
}

function metadataMatches(before, after, resized = false) {
  if (resized && (after.width > before.width || after.height > before.height)) return false;
  for (const key of ['format', ...(resized ? [] : ['width', 'height']), 'space', 'depth', 'hasAlpha', 'orientation', 'density', 'resolutionUnit']) {
    if (before[key] !== after[key]) return false;
  }
  return ['icc', 'exif', 'iptc', 'xmp'].every(key =>
    before[key] ? after[key] && before[key].equals(after[key]) : !after[key]);
}

async function encodeImage(bytes, kind, mode, signal, budget, admitPixels = () => true) {
  const format = IMAGE_FORMATS[kind];
  // Test magic before dispatching to a native decoder (e.g. SVG or TIFF).
  if (kind === 'jpg' && (bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff)) invalidImage();
  if (kind === 'webp' && (bytes.length < 12 || bytes.toString('latin1', 0, 4) !== 'RIFF' ||
      bytes.toString('latin1', 8, 12) !== 'WEBP' || bytes.readUInt32LE(4) + 8 !== bytes.length)) invalidImage();
  const png = kind === 'png' ? pngChunks(bytes) : null;
  const image = sharp(bytes, { limitInputPixels: budget.maxPixels, failOn: 'warning' })
    .timeout({ seconds: Math.ceil(budget.phaseMs / 1000) });
  const metadata = await image.metadata();
  checkAbort(signal);
  if (metadata.format !== format || !metadata.width || !metadata.height) invalidImage();
  const pixels = metadata.width * (metadata.pageHeight ?? metadata.height) * (metadata.pages ?? 1);
  if (!Number.isSafeInteger(pixels) || pixels > budget.maxPixels) deny(413, '图片像素总量超过处理上限。');
  if (!admitPixels(pixels)) return bytes;
  if (png?.animated || (metadata.pages ?? 1) > 1) return bytes;

  const ordinary = ['srgb', 'b-w'].includes(metadata.space) && metadata.depth === 'uchar';
  if (!ordinary || metadata.gainMap || metadata.comments?.length || (kind === 'jpg' && mode === 'preserve')) {
    await image.stats(); // Decode before returning the unchanged source.
    checkAbort(signal);
    return bytes;
  }

  if (metadata.exif) image.keepExif();
  if (metadata.xmp) image.keepXmp();
  if (metadata.icc) image.keepIccProfile();
  if (metadata.iptc) image.keepMetadata();
  if (metadata.space === 'b-w') image.toColourspace('b-w');
  const maxEdge = mode === 'extreme' ? 1280 : mode === 'standard' ? 2560 : null;
  const resized = Boolean(maxEdge && Math.max(metadata.width, metadata.height) > maxEdge && !metadata.exif);
  if (resized) image.resize({ width: maxEdge, height: maxEdge, fit: 'inside', withoutEnlargement: true });
  const quality = mode === 'extreme' ? 60 : mode === 'standard' ? 82 : 85;
  if (kind === 'jpg') image.jpeg({ quality, chromaSubsampling: '4:4:4', mozjpeg: true });
  if (kind === 'png') image.png({ compressionLevel: 9, adaptiveFiltering: true, palette: false });
  if (kind === 'webp') image.webp({ lossless: mode === 'preserve', quality, alphaQuality: 100,
    smartSubsample: true, exact: true, effort: 4 });
  const encoded = await image.toBuffer();
  checkAbort(signal);
  if (encoded.length >= bytes.length) return bytes;
  const encodedMetadata = await sharp(encoded, { limitInputPixels: budget.maxPixels, failOn: 'warning' }).metadata();
  if (!metadataMatches(metadata, encodedMetadata, resized) || (png && !keepPngChunks(png, pngChunks(encoded)))) return bytes;
  return encoded;
}

function unsafeOffice() {
  deny(415, 'Office 文档已损坏、结构不安全或与所选格式不符。');
}

function limitedOffice() {
  deny(413, 'Office 压缩包条目过多或解压大小超过处理上限。');
}

function protectedOffice() {
  deny(415, '暂不支持加密、带数字签名或含宏的 Office 文档。');
}

function packagePath(name) {
  // OPC part names are case-insensitive and percent escapes must be unambiguous.
  const parts = name.replace(/\/$/u, '').split('/');
  return parts.map(part => {
    const decoded = decodeURIComponent(part).normalize('NFC');
    if (!decoded || decoded === '.' || decoded === '..' || /[\\/:?#\p{Cc}\p{Cf}\uFFFD]/u.test(decoded)) unsafeOffice();
    return decoded.toLowerCase();
  }).join('/');
}

async function inspectArchive(zip, signal, budget) {
  if (zip.entryCount > MAX_ARCHIVE_ENTRIES) limitedOffice();
  const centralStart = zip.readEntryCursor;
  const entries = new Map();
  const localRanges = [];
  let expanded = 0;
  let metadataBytes = 0;
  for await (const entry of zip.eachEntry()) {
    checkAbort(signal);
    const name = entry.fileName;
    if (entry.isEncrypted() || (entry.generalPurposeBitFlag & 0x2040) || entry.compressionMethod === 99) protectedOffice();
    if (![0, 8].includes(entry.compressionMethod) || name.length > 512 ||
        entry.extraFields.some(field => field.id === 0x7075)) unsafeOffice(); // Alternate Unicode path.
    const key = packagePath(name);
    if (entries.has(key)) unsafeOffice();
    if (/(?:^|\/)(?:_xmlsignatures|vba(?:project|data)[^/]*|macrosheets)(?:\/|$)/iu.test(key) ||
        /^(?:encryptioninfo|encryptedpackage)$/iu.test(key)) protectedOffice();
    const directory = name.endsWith('/');
    const unixType = entry.externalFileAttributes >>> 28;
    if ((unixType !== 0 && unixType !== (directory ? 4 : 8)) || (directory && entry.uncompressedSize !== 0)) unsafeOffice();
    expanded += entry.uncompressedSize;
    metadataBytes += entry.fileNameRaw.length + entry.extraFieldRaw.length + entry.fileCommentRaw.length;
    if (metadataBytes > MAX_ARCHIVE_METADATA || entry.uncompressedSize > budget.maxEntryBytes ||
        expanded > budget.maxArchiveBytes ||
        (entry.uncompressedSize > MiB && entry.uncompressedSize > entry.compressedSize * MAX_ARCHIVE_RATIO)) limitedOffice();
    const local = await zip.readLocalFileHeaderPromise(entry);
    const end = local.fileDataStart + entry.compressedSize;
    const descriptor = (entry.generalPurposeBitFlag & 8) !== 0;
    if (end > centralStart || !local.fileName.equals(entry.fileNameRaw) ||
        local.generalPurposeBitFlag !== entry.generalPurposeBitFlag || local.compressionMethod !== entry.compressionMethod ||
        (!descriptor && (local.crc32 !== entry.crc32 ||
          ![entry.compressedSize, 0xffffffff].includes(local.compressedSize) ||
          ![entry.uncompressedSize, 0xffffffff].includes(local.uncompressedSize)))) unsafeOffice();
    localRanges.push([entry.relativeOffsetOfLocalHeader, end]);
    entries.set(key, entry);
  }
  localRanges.sort(([a], [b]) => a - b);
  for (let index = 1; index < localRanges.length; index++) {
    if (localRanges[index][0] < localRanges[index - 1][1]) unsafeOffice();
  }
  for (const key of entries.keys()) {
    let position = key.lastIndexOf('/');
    while (position >= 0) {
      const parent = entries.get(key.slice(0, position));
      if (parent && !parent.fileName.endsWith('/')) unsafeOffice();
      position = key.lastIndexOf('/', position - 1);
    }
  }
  return entries;
}

async function validatedEntry(zip, entry, signal) {
  checkAbort(signal);
  const input = await zip.openReadStreamPromise(entry);
  let length = 0;
  let crc = 0;
  const verified = new Transform({
    transform(chunk, encoding, callback) {
      length += chunk.length;
      if (length > entry.uncompressedSize) return callback(new CompressionError(415, 'Office 压缩数据已损坏。'));
      crc = crc32(chunk, crc);
      callback(null, chunk);
    },
    flush(callback) {
      callback(length === entry.uncompressedSize && crc === entry.crc32 ? undefined :
        new CompressionError(415, 'Office 压缩数据已损坏。'));
    },
  });
  // Forward decoder errors and stop the file read whenever the consumer closes.
  input.on('error', error => verified.destroy(error));
  verified.once('close', () => input.destroy());
  if (signal) addAbortSignal(signal, verified);
  return { input, verified };
}

async function readEntry(zip, entry, signal) {
  const { input, verified } = await validatedEntry(zip, entry, signal);
  const data = Buffer.allocUnsafe(entry.uncompressedSize);
  let offset = 0;
  input.pipe(verified);
  for await (const chunk of verified) {
    chunk.copy(data, offset);
    offset += chunk.length;
  }
  return data;
}

const XML_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function xmlAttr(node, name) {
  const value = node?.[':@']?.[name];
  if (typeof value !== 'string') return '';
  return value.replace(/&(amp|lt|gt|quot|apos|#\d{1,7}|#x[\da-fA-F]{1,6});/gu, (match, entity) => {
    if (!entity.startsWith('#')) return XML_ENTITIES[entity];
    const point = entity.startsWith('#x') ? Number.parseInt(entity.slice(2), 16) : Number(entity.slice(1));
    if (point <= 0 || point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff)) unsafeOffice();
    return String.fromCodePoint(point);
  });
}

function xmlChildren(bytes, rootName, namespace) {
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' :
    bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8';
  const xml = new TextDecoder(encoding, { fatal: true }).decode(bytes);
  if (/<!\s*(?:DOCTYPE|ENTITY)\b/iu.test(xml) || xml.includes('\0')) unsafeOffice();
  let tags = 0;
  for (let i = xml.indexOf('<'); i >= 0; i = xml.indexOf('<', i + 1)) {
    if (++tags > 30_000) limitedOffice();
  }
  if (XMLValidator.validate(xml) !== true) unsafeOffice();
  const [root, ...rest] = xmlParser.parse(xml);
  const name = Object.keys(root ?? {})[0];
  const prefix = name?.includes(':') ? name.split(':')[0] : '';
  if (rest.length || name !== (prefix ? `${prefix}:${rootName}` : rootName) ||
      xmlAttr(root, prefix ? `xmlns:${prefix}` : 'xmlns') !== namespace) unsafeOffice();
  return root[name];
}

async function inspectOfficeParts(zip, entries, kind, mode, signal) {
  const types = entries.get('[content_types].xml');
  const [main, mainType] = OFFICE_MAIN[kind];
  if (!types || !entries.has(main) || !entries.has('_rels/.rels')) unsafeOffice();
  if (types.uncompressedSize > MAX_XML) limitedOffice();
  const overrides = new Map();
  const defaults = new Map();
  for (const node of xmlChildren(await readEntry(zip, types, signal), 'Types', XML_NS_CONTENT)) {
    const name = Object.keys(node)[0]?.split(':').at(-1);
    if (name !== 'Override' && name !== 'Default') continue;
    const type = xmlAttr(node, 'ContentType');
    if (PROTECTED_OFFICE.test(type)) protectedOffice();
    const isOverride = name === 'Override';
    const target = xmlAttr(node, isOverride ? 'PartName' : 'Extension');
    if (!type || !target || (isOverride && !target.startsWith('/'))) unsafeOffice();
    const key = packagePath(isOverride ? target.slice(1) : target);
    const map = isOverride ? overrides : defaults;
    if (map.has(key)) unsafeOffice();
    map.set(key, type);
  }
  if (overrides.get(main) !== `application/vnd.openxmlformats-officedocument.${mainType}.main+xml`) unsafeOffice();

  let relationshipBytes = 0;
  const media = new Map();
  const mediaDirectory = main.split('/')[0];
  const candidatePath = new RegExp(`^${mediaDirectory}/media/[^/]+\\.(?:jpe?g|png)$`, 'iu');
  for (const [key, entry] of entries) {
    if (!key.endsWith('.rels')) continue;
    relationshipBytes += entry.uncompressedSize;
    if (entry.uncompressedSize > MAX_XML || relationshipBytes > MAX_RELATIONSHIPS_TOTAL) limitedOffice();
    const bytes = await readEntry(zip, entry, signal);
    for (const node of xmlChildren(bytes, 'Relationships', XML_NS_REL)) {
      if (Object.keys(node)[0]?.split(':').at(-1) !== 'Relationship') continue;
      const type = xmlAttr(node, 'Type');
      if (PROTECTED_OFFICE.test(type)) protectedOffice();
      if (mode === 'preserve' || /^external$/iu.test(xmlAttr(node, 'TargetMode'))) continue;
      const target = xmlAttr(node, 'Target');
      const marker = key.lastIndexOf('_rels/');
      if (marker < 0 || !target || /[\\:?#]/u.test(target)) continue;
      const targetPath = path.posix.normalize(target.startsWith('/') ? target.slice(1) : `${key.slice(0, marker)}${target}`);
      if (!candidatePath.test(targetPath)) continue;
      const targetKey = packagePath(targetPath);
      if (!entries.has(targetKey)) continue;
      media.set(targetKey, (media.get(targetKey) ?? true) && IMAGE_RELS.has(type));
    }
  }
  const eligible = new Map();
  for (const [key, inline] of media) {
    if (!inline) continue;
    const extension = key.split('.').at(-1);
    const imageKind = extension === 'png' ? 'png' : 'jpg';
    if ((overrides.get(key) ?? defaults.get(extension)) === `image/${IMAGE_FORMATS[imageKind]}`) eligible.set(key, imageKind);
  }
  return eligible;
}

async function writeOffice(zip, entries, eligible, output, signal, budget, mode) {
  const archive = new yazl.ZipFile();
  let active;
  let attempted = 0;
  let totalPixels = 0;
  const admitPixels = pixels => {
    if (totalPixels + pixels > MAX_INLINE_PIXELS) return false;
    totalPixels += pixels;
    return true;
  };
  archive.on('error', error => archive.outputStream.destroy(error));
  const written = pipeline(archive.outputStream, limitOutput(budget.maxOutputBytes),
    createWriteStream(output, { flags: 'wx', mode: 0o600 }), { signal });
  void written.catch(() => {});
  // Stop yauzl immediately if the consumer or output disappears.
  archive.outputStream.once('close', () => active?.destroy());
  try {
    for (const [key, entry] of entries) {
      const mode = entry.externalFileAttributes >>> 16;
      const options = { mtime: entry.getLastModDate(), ...(mode ? { mode } : {}) };
      if (entry.fileName.endsWith('/')) {
        archive.addEmptyDirectory(entry.fileName, options);
        continue;
      }
      const storedMedia = entry.compressionMethod === 0 && /\.(?:jpe?g|webp|gif|mp[34]|avi|zip)$/iu.test(key);
      // Outer Deflate can shrink a stored PNG with low internal compression while retaining its bytes.
      const storedPng = entry.compressionMethod === 0 && key.endsWith('.png');
      const compressionLevel = storedMedia ? 0 : (storedPng ? 3 : 9);
      archive.addReadStreamLazy(entry.fileName, { ...options, compressionLevel }, callback => {
        const supply = async () => {
          checkAbort(signal);
          const imageKind = eligible.get(key);
          if (imageKind && entry.uncompressedSize <= MAX_INLINE_IMAGE && attempted++ < MAX_INLINE_IMAGES) {
            const bytes = await readEntry(zip, entry, signal);
            let encoded = bytes;
            try { encoded = await encodeImage(bytes, imageKind, mode, signal, budget, admitPixels); }
            catch { checkAbort(signal); } // Preserve exotic/unsupported media byte-for-byte.
            if (archive.outputStream.destroyed) return;
            callback(null, Readable.from([encoded]));
            return;
          }
          const { input, verified } = await validatedEntry(zip, entry, signal);
          active = verified;
          verified.on('error', error => archive.emit('error', error));
          if (archive.outputStream.destroyed) {
            verified.destroy();
            return;
          }
          callback(null, verified);
          input.pipe(verified);
        };
        supply().catch(callback);
      });
    }
    archive.end();
    await written;
  } catch (error) {
    archive.outputStream.destroy();
    await written.catch(() => {});
    throw error;
  }
}

async function compressOffice(input, kind, mode, output, signal, budget) {
  const zip = await yauzl.openPromise(input, {
    lazyEntries: true, autoClose: false, strictFileNames: true, validateEntrySizes: true,
  });
  try {
    const { entries, eligible } = await runPhase(signal, budget.phaseMs, async phaseSignal => {
      const entries = await inspectArchive(zip, phaseSignal, budget);
      const eligible = await inspectOfficeParts(zip, entries, kind, mode, phaseSignal);
      return { entries, eligible };
    });
    await runPhase(signal, budget.phaseMs, phaseSignal => writeOffice(zip, entries, eligible, output, phaseSignal, budget, mode));
  } finally {
    zip.close();
  }
}

const qpdf = () => process.env.QPDF_PATH || 'qpdf';
const exec = promisify(execFile);

export async function pdfAvailable() {
  try {
    const { stdout } = await exec(qpdf(), ['--version'], { timeout: 2000, maxBuffer: 4096, killSignal: 'SIGKILL' });
    const version = /\bqpdf version (\d+)\./iu.exec(stdout);
    return Boolean(version && Number(version[1]) >= 11); // JSON v2 includes parsed object dictionaries.
  } catch {
    return false;
  }
}

function pdfProcess(args) {
  if (process.platform !== 'linux') return [qpdf(), args];
  // exec replaces the shell so abort and timeout always target qpdf itself.
  return ['/bin/sh', ['-c', `ulimit -v ${QPDF_ADDRESS_SPACE_KIB} || exit 125; exec "$@"`, 'qpdf', qpdf(), ...args]];
}

function pdfCommand(args, signal, maxBuffer = 4096, encoding = 'utf8') {
  const [command, commandArgs] = pdfProcess(args);
  return exec(command, commandArgs, { signal, maxBuffer, encoding, killSignal: 'SIGKILL',
    env: { ...process.env, LC_ALL: 'C' } }).catch(error => {
    const expectedUnencrypted = args.includes('--is-encrypted') && error.code === 2 && !error.stderr?.length;
    if (!expectedUnencrypted && !signal?.aborted) {
      const operation = args.slice(1).map(arg => arg.split('=')[0]).filter(arg => /^--[a-z-]+$/u.test(arg));
      pdfBuildDiagnostic(operation.join(' '), error.code, error.signal, error.stderr);
    }
    throw error;
  });
}

function pdfBuildDiagnostic(operation, exit, signal, stderr) {
  if (process.env.ANRAN_BUILD_PDF_DIAGNOSTICS !== '1') return;
  const diagnostic = Buffer.isBuffer(stderr) ? stderr.subarray(0, 1000).toString('utf8') : String(stderr ?? '').slice(0, 1000);
  console.info('[qpdf build check]', JSON.stringify({ operation, exit, signal, diagnostic }));
}

const PDF_NO_RECOVERY = ['--suppress-recovery'];
const PDF_XREF_ERRORS = [
  /^ \(xref table, offset \d+\): (?:xref syntax invalid|invalid xref entry \(obj=\d+\))$/u,
  /^ \(offset \d+\): xref not found$/u,
];

function pdfXrefDiagnostic(line, prefix, input) {
  const start = `${prefix}: ${input}`;
  return line.startsWith(start) && PDF_XREF_ERRORS.some(pattern => pattern.test(line.slice(start.length)));
}

function xrefRecoveryOnly(stderr, input) {
  const lines = stderr.trimEnd().split(/\r?\n/u);
  // Require qpdf's entire warning group, not a substring match. In particular,
  // content-stream, duplicate object, page tree and missing trailer warnings fail.
  return lines.length === 4 && lines[0] === `WARNING: ${input}: file is damaged` &&
    pdfXrefDiagnostic(lines[1], 'WARNING', input) &&
    lines[2] === `WARNING: ${input}: Attempting to reconstruct cross-reference table` &&
    lines[3] === 'qpdf: operation succeeded with warnings';
}

async function checkedPdfCommand(input, args, signal, { recover = false, maxBuffer = 4096 } = {}) {
  try {
    const result = await pdfCommand([input, ...(recover ? [] : PDF_NO_RECOVERY), ...args], signal, maxBuffer);
    if (result.stderr.trim() || recover) openPdfError();
    return result.stdout;
  } catch (error) {
    if (recover && error.code === 3 && xrefRecoveryOnly(error.stderr ?? '', input)) return error.stdout;
    throw error;
  }
}

const PDF_PROTECTED_KEYS = new Set(['/Encrypt', '/ByteRange', '/DocMDP', '/UR3', '/UR']);
const PDF_PROTECTED_NAMES = new Set(['/Sig', '/DocTimeStamp', '/Adobe.PPKLite', '/ETSI.CAdES.detached']);
const PDF_INTERACTIVE_KEYS = new Set([
  '/AcroForm', '/XFA', '/AA', '/OpenAction', '/JavaScript', '/JS', '/EmbeddedFiles', '/EF', '/AF',
  '/RichMediaContent', '/RichMediaSettings', '/Collection',
]);
const PDF_INTERACTIVE_NAMES = new Set([
  '/Widget', '/RichMedia', '/3D', '/Movie', '/Sound', '/Screen', '/FileAttachment', '/EmbeddedFile',
  '/Launch', '/JavaScript', '/SubmitForm', '/ResetForm', '/ImportData', '/Rendition', '/GoToE', '/GoToR',
  '/SetOCGState', '/Trans', '/GoTo3DView', '/Thread', '/Named', '/Hide',
]);
const PDF_REFERENCE = /^\d+ \d+ R$/u;

function pdfName(value) {
  return typeof value === 'string' && value.startsWith('n:/') ? value.slice(2).replace(/#([\da-f]{2})/giu,
    (match, hex) => String.fromCharCode(Number.parseInt(hex, 16))) : value;
}

function openPdfError() {
  deny(415, 'PDF 已损坏或不支持安全压缩。');
}

function validatePdfObjects(doc) {
  const [metadata, objects] = doc.qpdf ?? [];
  const trailer = objects?.trailer?.value;
  if (doc.version !== 2 || metadata?.jsonversion !== 2 || !trailer?.['/Root']) openPdfError();
  const protectedPdf = () => deny(415, '暂不支持加密或带数字签名的 PDF。');
  const interactivePdf = () => deny(415, '暂不支持含表单、脚本、附件或其他高级交互内容的 PDF。');
  if (doc.encrypt?.encrypted !== false) protectedPdf();
  const resolve = value => {
    const visited = new Set();
    while (typeof value === 'string' && PDF_REFERENCE.test(value)) {
      if (visited.has(value) || visited.size >= 64) openPdfError();
      visited.add(value);
      value = objects[`obj:${value}`]?.value;
    }
    return pdfName(value);
  };
  // Walk parsed dictionaries, arrays and stream dictionaries. qpdf resolves
  // name escapes and exposes objects stored in compressed object streams.
  const stack = Object.values(objects).map(object => object.value ?? object.stream?.dict);
  while (stack.length) {
    const item = stack.pop();
    if (!item || typeof item !== 'object') continue;
    if (Array.isArray(item)) {
      for (const value of item) stack.push(value);
      continue;
    }
    for (const [rawKey, value] of Object.entries(item)) {
      const key = pdfName(rawKey);
      if (PDF_PROTECTED_KEYS.has(key)) protectedPdf();
      if (PDF_INTERACTIVE_KEYS.has(key)) interactivePdf();
      if (key === '/Type' || key === '/Subtype' || key === '/FT' || key === '/S') {
        const type = resolve(value);
        if (PDF_PROTECTED_NAMES.has(type)) protectedPdf();
        if (PDF_INTERACTIVE_NAMES.has(type)) interactivePdf();
        if (key === '/S' && type === '/URI') {
          const uri = resolve(item['/URI']);
          if (typeof uri !== 'string' || !/^u:(?:https?:\/\/|mailto:)/iu.test(uri)) interactivePdf();
        }
      }
      if (key === '/A') {
        const action = resolve(value);
        if (action && typeof action === 'object' && !Array.isArray(action) && action['/S'] !== undefined &&
            !['/URI', '/GoTo'].includes(resolve(action['/S']))) interactivePdf();
      }
      if (value && typeof value === 'object') stack.push(value);
    }
  }
}

async function inspectPdf(input, signal, budget, recover = false) {
  if (!recover) {
    try {
      await pdfCommand([input, ...PDF_NO_RECOVERY, '--is-encrypted'], signal);
      deny(415, '暂不支持加密或带数字签名的 PDF。');
    } catch (error) {
      if (error.code !== 2 || error.stderr?.trim()) throw error;
    }
  }
  const count = await checkedPdfCommand(input, ['--show-npages'], signal, { recover });
  if (!/^\d+$/u.test(count.trim())) openPdfError();
  const pages = Number(count.trim());
  if (!Number.isSafeInteger(pages) || pages < 1) openPdfError();
  if (pages > budget.maxPdfPages) deny(413, 'PDF 页数超过处理上限。');
  const stdout = await checkedPdfCommand(input, ['--json=2', '--json-key=qpdf', '--json-key=encrypt',
    '--json-stream-data=none', '--decode-level=none'], signal, { recover, maxBuffer: MAX_PDF_JSON });
  const doc = JSON.parse(stdout);
  validatePdfObjects(doc);
  await checkedPdfCommand(input, ['--check'], signal, { recover });
  return { pages, objects: doc.qpdf[1] };
}

async function rewritePdf(input, output, signal, budget, { recover = false, update } = {}) {
  checkAbort(signal);
  const options = recover ? ['--stream-data=preserve', '--object-streams=preserve', '--preserve-unreferenced'] :
    [...PDF_NO_RECOVERY, '--object-streams=generate', '--recompress-flate', '--compression-level=9'];
  const [command, args] = pdfProcess([input, ...options, '--remove-unreferenced-resources=no',
    ...(update ? [`--update-from-json=${update}`] : []), '-']);
  const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, LC_ALL: 'C' } });
  const cancel = () => child.kill('SIGKILL');
  const exited = new Promise((resolve, reject) => {
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', chunk => {
      stderr += chunk;
      if (stderr.length > 4096) cancel();
    });
    child.on('error', reject);
    child.once('close', (code, childSignal) => {
      const accepted = recover ? code === 3 && xrefRecoveryOnly(stderr, input) : code === 0 && !stderr.trim();
      if (accepted) resolve();
      else {
        pdfBuildDiagnostic(recover ? 'recover' : 'rewrite', code, childSignal, stderr);
        reject(new Error('qpdf failed'));
      }
    });
  });
  signal.addEventListener('abort', cancel, { once: true });
  const written = pipeline(child.stdout, limitOutput(budget.maxOutputBytes),
    createWriteStream(output, { flags: 'wx', mode: 0o600 }), { signal });
  try {
    await Promise.all([written, exited]);
  } catch (error) {
    cancel();
    const [writeResult] = await Promise.allSettled([written, exited]);
    // Closing a bounded output stream can make qpdf exit before the pipeline rejects.
    if (writeResult.status === 'rejected' && writeResult.reason instanceof CompressionError) throw writeResult.reason;
    throw error;
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

const PDF_JPEG_KEYS = new Set(['/Type', '/Subtype', '/Filter', '/Width', '/Height', '/Length', '/ColorSpace',
  '/BitsPerComponent', '/Interpolate']);
const PDF_JPEG_MAX_IMAGES = 96;
const PDF_JPEG_MAX_PIXELS = 800_000_000;
const PDF_JPEG_MAX_BYTES = 12 * MiB;
// qpdf retains inline stream data while applying the update under its address-space limit.
const PDF_JPEG_UPDATE_MAX_BYTES = 48 * MiB;
const PDF_JPEG_PROFILES = {
  standard: { maxEdge: 3000, quality: 84 },
  extreme: { maxEdge: 1800, quality: 72 },
};

// Accept only ordinary single-filter RGB/gray JPEG streams without PDF masks,
// decode overrides, soft masks, alternates, special color spaces, or metadata.
function ordinaryPdfJpeg(dict, budget) {
  if (!dict || !Object.keys(dict).every(key => PDF_JPEG_KEYS.has(key)) ||
      dict['/Type'] !== '/XObject' || dict['/Subtype'] !== '/Image' || dict['/Filter'] !== '/DCTDecode' ||
      dict['/BitsPerComponent'] !== 8 || !['/DeviceRGB', '/DeviceGray'].includes(dict['/ColorSpace']) ||
      (dict['/Interpolate'] !== undefined && typeof dict['/Interpolate'] !== 'boolean')) return false;
  const width = dict['/Width'];
  const height = dict['/Height'];
  const length = dict['/Length'];
  return Number.isSafeInteger(width) && width > 0 && Number.isSafeInteger(height) && height > 0 &&
    width * height <= budget.maxPixels && (length === undefined ||
      (Number.isSafeInteger(length) && length > 0 && length <= PDF_JPEG_MAX_BYTES));
}

function ordinaryJpegMarkers(bytes) {
  if (bytes.readUInt16BE(0) !== 0xffd8) return false;
  let inScan = false;
  let seenScan = false;
  let seenFrame = false;
  // Only admit the usual JFIF APP0 block, if present; never strip ICC, Adobe
  // color transforms, thumbnails, comments or other application markers.
  for (let p = 2; p + 1 < bytes.length;) {
    if (inScan) p = bytes.indexOf(0xff, p);
    if (p < 0 || bytes[p] !== 0xff) return false;
    while (bytes[p + 1] === 0xff) p++;
    const marker = bytes[p + 1];
    if (marker === 0xd9) return seenScan && p + 2 === bytes.length;
    if (inScan && (marker === 0 || (marker >= 0xd0 && marker <= 0xd7))) {
      p += 2;
      continue;
    }
    if (p + 4 > bytes.length) return false;
    const length = bytes.readUInt16BE(p + 2);
    if (length < 2 || p + 2 + length > bytes.length) return false;
    if (marker === 0xe0) {
      if (seenScan || length !== 16 || bytes.toString('ascii', p + 4, p + 9) !== 'JFIF\0' ||
          bytes[p + 16] !== 0 || bytes[p + 17] !== 0) return false;
    } else if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (seenFrame || length < 8) return false;
      const channels = bytes[p + 9];
      if (bytes[p + 4] !== 8 || ![1, 3].includes(channels) || length !== 8 + channels * 3 ||
          bytes[p + 10] !== 1 || (channels === 3 && (bytes[p + 13] !== 2 || bytes[p + 16] !== 3))) return false;
      seenFrame = true;
    } else if (marker === 0xda) {
      if (!seenFrame) return false;
      seenScan = true;
    } else if (![0xc4, 0xdb, 0xdd].includes(marker)) return false;
    inScan = marker === 0xda;
    p += 2 + length;
  }
  return false;
}

async function encodePdfJpeg(bytes, dict, mode, signal, budget) {
  if (bytes.length < 4 || !ordinaryJpegMarkers(bytes)) return;
  const { maxEdge, quality } = mode === 'extreme' ? PDF_JPEG_PROFILES.extreme : PDF_JPEG_PROFILES.standard;
  const image = sharp(bytes, { limitInputPixels: budget.maxPixels, failOn: 'warning' })
    .timeout({ seconds: Math.ceil(budget.phaseMs / 1000) });
  const meta = await image.metadata();
  checkAbort(signal);
  const gray = dict['/ColorSpace'] === '/DeviceGray';
  if (meta.format !== 'jpeg' || meta.width !== dict['/Width'] || meta.height !== dict['/Height'] ||
      meta.depth !== 'uchar' || meta.space !== (gray ? 'b-w' : 'srgb') || meta.channels !== (gray ? 1 : 3) ||
      meta.hasAlpha || meta.orientation || meta.icc || meta.exif || meta.iptc || meta.xmp || meta.gainMap ||
      meta.comments?.length || (meta.pages ?? 1) !== 1) return;
  if (gray) image.toColourspace('b-w');
  image.resize({ width: maxEdge, height: maxEdge, fit: 'inside', withoutEnlargement: true });
  const encoded = await image.jpeg({ quality, optimiseCoding: true,
    chromaSubsampling: mode === 'extreme' || meta.chromaSubsampling === '4:2:0' ? '4:2:0' : '4:4:4' })
    .toBuffer({ resolveWithObject: true });
  checkAbort(signal);
  if (encoded.data.length < bytes.length && encoded.info.channels === meta.channels) return encoded;
}

async function buildPdfJpegUpdate(input, objects, mode, directory, signal, budget) {
  let attempts = 0;
  let totalPixels = 0;
  let totalBytes = 0;
  const updateBudget = Math.min(budget.maxOutputBytes, PDF_JPEG_UPDATE_MAX_BYTES);
  const update = path.join(directory, 'pdf-images.json');
  let file;
  try {
    for (const [key, object] of Object.entries(objects)) {
      checkAbort(signal);
      if (attempts >= PDF_JPEG_MAX_IMAGES) break;
      const ref = /^obj:(\d+) (\d+) R$/u.exec(key);
      const source = object.stream?.dict;
      if (!ref || !ordinaryPdfJpeg(source, budget)) continue;
      const pixels = source['/Width'] * source['/Height'];
      if (totalPixels + pixels > PDF_JPEG_MAX_PIXELS) continue;
      attempts++;
      totalPixels += pixels;
      let bytes;
      try {
        const result = await pdfCommand([input, ...PDF_NO_RECOVERY, `--show-object=${ref[1]},${ref[2]}`,
          '--raw-stream-data'], signal, PDF_JPEG_MAX_BYTES, 'buffer');
        if (result.stderr.length) openPdfError();
        bytes = result.stdout;
      } catch (error) {
        checkAbort(signal);
        if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') continue; // An oversized candidate stays unchanged.
        throw error;
      }
      let encoded;
      try { encoded = await encodePdfJpeg(bytes, source, mode, signal, budget); }
      catch { checkAbort(signal); } // Leave unsupported JPEG variants untouched.
      if (!encoded || totalBytes + encoded.data.length > updateBudget) continue;
      totalBytes += encoded.data.length;
      const dict = { ...source, '/Width': encoded.info.width, '/Height': encoded.info.height };
      delete dict['/Length']; // qpdf recomputes the stream length.
      // Use qpdf's inline stream data. Append one image at a time to keep Node memory bounded.
      const entry = `${JSON.stringify(key)}:${JSON.stringify({ stream: { dict, data: encoded.data.toString('base64') } })}`;
      if (file) await file.writeFile(`,${entry}`, { signal });
      else {
        file = await open(update, 'wx', 0o600);
        await file.writeFile(`{"qpdf":[{"jsonversion":2},{${entry}`, { signal });
      }
    }
    if (file) {
      await file.writeFile('}]}', { signal });
      return update;
    }
  } finally {
    await file?.close();
  }
}

async function compressPdf(input, mode, output, signal, budget) {
  if (!await pdfAvailable()) deny(503, '当前环境暂未提供 PDF 压缩服务。');
  checkAbort(signal);
  const handle = await open(input, 'r');
  try {
    const header = Buffer.alloc(5);
    await handle.read(header, 0, header.length, 0);
    if (header.toString('ascii') !== '%PDF-') openPdfError();
  } finally {
    await handle.close();
  }
  const directory = path.dirname(output);
  let source = input;
  let inspection;
  try {
    inspection = await runPhase(signal, budget.phaseMs, phaseSignal => inspectPdf(input, phaseSignal, budget));
  } catch (error) {
    // Strictly parse first. Only a recognized xref *error* can unlock recovery.
    if (error.code !== 2 || !pdfXrefDiagnostic(error.stderr?.trimEnd() ?? '', 'qpdf', input)) throw error;
    const recovered = await runPhase(signal, budget.phaseMs, phaseSignal => inspectPdf(input, phaseSignal, budget, true));
    source = path.join(directory, 'repaired.pdf');
    await runPhase(signal, budget.phaseMs, phaseSignal => rewritePdf(input, source, phaseSignal, budget, { recover: true }));
    inspection = await runPhase(signal, budget.phaseMs, phaseSignal => inspectPdf(source, phaseSignal, budget));
    if (inspection.pages !== recovered.pages) openPdfError();
  }
  try {
    const update = mode !== 'preserve' && await runPhase(signal, budget.phaseMs,
      phaseSignal => buildPdfJpegUpdate(source, inspection.objects, mode, directory, phaseSignal, budget));
    await runPhase(signal, budget.phaseMs, phaseSignal => rewritePdf(source, output, phaseSignal, budget, { update }));
    await runPhase(signal, budget.phaseMs, async phaseSignal => {
      if (!(await stat(output)).size) throw new Error('empty output');
      const result = await inspectPdf(output, phaseSignal, budget);
      if (result.pages !== inspection.pages) throw new Error('page count mismatch');
    });
  } catch (error) {
    checkAbort(signal);
    if (error.status === 408 || error.status === 413 || error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw error;
    deny(422, 'PDF 压缩未完成或结果校验失败。');
  }
  return { repaired: source !== input };
}

export async function compressFile({ input, kind, mode, output, signal, budget: overrides }) {
  const isImage = Object.hasOwn(IMAGE_FORMATS, kind);
  if (!isImage && !Object.hasOwn(OFFICE_MAIN, kind) && kind !== 'pdf') {
    deny(415, '暂不支持此文件格式。');
  }
  if (!['preserve', 'smaller', 'standard', 'extreme'].includes(mode)) deny(400, '压缩模式无效。');
  if (!path.isAbsolute(input) || !path.isAbsolute(output) || path.resolve(input) === path.resolve(output)) {
    deny(400, '压缩文件路径无效。');
  }
  const budget = resolveBudget(overrides, isImage);
  checkAbort(signal);
  let staging;
  try {
    const source = await lstat(input);
    if (!source.isFile() || !source.size) deny(415, '待压缩文件为空或格式无效。');
    if (source.size > budget.maxBytes) deny(413, '文件大小超过处理上限。');
    staging = await mkdtemp(path.join(path.dirname(output), '.compress-'));
    const stagedOutput = path.join(staging, kind === 'pdf' ? 'result.pdf' : 'result');
    let result = { repaired: false };
    if (isImage) {
      await runPhase(signal, budget.phaseMs, async phaseSignal => {
        const encoded = await encodeImage(await readFile(input, { signal: phaseSignal }), kind, mode, phaseSignal, budget);
        checkAbort(phaseSignal);
        if (encoded.length > budget.maxOutputBytes) deny(413, '压缩输出超过处理上限。');
        await writeFile(stagedOutput, encoded, { flag: 'wx', mode: 0o600, signal: phaseSignal });
      });
    } else if (Object.hasOwn(OFFICE_MAIN, kind)) {
      await compressOffice(input, kind, mode, stagedOutput, signal, budget);
    } else {
      result = await compressPdf(input, mode, stagedOutput, signal, budget);
    }
    checkAbort(signal);
    // Publish the completed output without replacing an existing file or symlink.
    await link(stagedOutput, output);
    return result;
  } catch (error) {
    checkAbort(signal);
    if (error instanceof CompressionError) throw error;
    if (error.code === 'EEXIST') deny(400, '压缩输出路径已被占用。');
    if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') deny(413, 'PDF 结构超过处理上限。');
    if (/input image exceeds pixel limit/iu.test(error.message)) deny(413, '图片像素总量超过处理上限。');
    if (isImage && /timeout|timed out/iu.test(error.message)) deny(408, '压缩已取消或超过等待时间。');
    if (/strong encryption is not supported/iu.test(error.message)) protectedOffice();
    if (Object.hasOwn(OFFICE_MAIN, kind)) unsafeOffice();
    if (kind === 'pdf') openPdfError();
    invalidImage();
  } finally {
    if (staging) await rm(staging, { recursive: true, force: true }).catch(() => {});
  }
}
