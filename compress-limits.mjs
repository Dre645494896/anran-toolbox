const MiB = 1024 ** 2;
const read = (env, key, fallback, ceiling) => {
  if (env[key] === undefined || env[key] === '') return fallback;
  const value = Number(env[key]);
  if (!Number.isInteger(value) || value < 1 || value > ceiling) throw new Error(`${key} 必须是 1–${ceiling} 的整数。`);
  return value;
};

export function compressionLimits(env = process.env, { local = false } = {}) {
  const make = (type, localBytes, localSeconds) => {
    const maxBytes = read(env, `COMPRESS_${type}_MIB`, local ? localBytes : 50, local ? localBytes : 50) * MiB;
    return {
      maxBytes,
      maxOutputBytes: maxBytes + 8 * MiB,
      uploadMs: read(env, `COMPRESS_${type}_UPLOAD_SECONDS`, local ? 420 : 120, 450) * 1000,
      processMs: read(env, `COMPRESS_${type}_PROCESS_SECONDS`, local ? localSeconds : 60, local ? 240 : 90) * 1000,
      phaseMs: local ? 55_000 : 15_000,
    };
  };
  const pdf = { ...make('PDF', 500, 180), maxPdfPages: read(env, 'COMPRESS_PDF_PAGES', 1000, 1000) };
  const office = { ...make('OFFICE', 500, 180),
    maxArchiveBytes: read(env, 'COMPRESS_OFFICE_EXPANDED_MIB', local ? 768 : 160, local ? 1024 : 160) * MiB };
  const image = { ...make('IMAGE', 80, 90), maxPixels: read(env, 'COMPRESS_IMAGE_MEGAPIXELS', 24, 24) * 1_000_000 };
  return { pdf, docx: office, pptx: office, xlsx: office, jpg: image, png: image, webp: image };
}
