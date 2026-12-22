import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, isAbsolute, join, resolve } from 'node:path';
import { VIDEO_BYTES, VIDEO_DURATION_MS, VIDEO_NAME } from './review-limits.mjs';

const MiB = 1024 * 1024;
const scanStepMs = 1000;
const windowMs = 30_000;
const maxPixels = 4096 * 2304;
const maxFrameBytes = 650_000;
const maxScanBytes = 42 * MiB;
const sampleRate = 16_000;
const workMs = 160_000;
// Tesseract starts both language models for each frame on CPU-limited hosts.
const ocrFrameTimeoutMs = 7_000;
const childEnvironment = {
  PATH: process.env.PATH || '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C', OMP_THREAD_LIMIT: '1',
  ...(process.env.TESSDATA_PREFIX ? { TESSDATA_PREFIX: process.env.TESSDATA_PREFIX } : {}),
};

const messages = {
  INVALID_VIDEO: 'The file could not be read as a video.',
  VIDEO_TOO_LONG: 'Video duration must be 600 seconds or less.',
  MEDIA_UNAVAILABLE: 'Linux video processing is unavailable or busy.',
  MEDIA_TIMEOUT: 'Video media processing timed out.',
};
const mediaError = code => Object.assign(new Error(messages[code]), { code });

// Only the server-owned upload descriptor is supplied to the demuxer. Force MOV,
// disable QuickTime external data references and restrict FFmpeg protocols.
const inputOptions = ['-threads', '1', '-max_pixels', String(maxPixels),
  '-protocol_whitelist', 'file', '-format_whitelist', 'mov', '-f', 'mov',
  '-enable_drefs', '0', '-use_absolute_path', '0', '-max_streams', '32',
  '-probesize', String(MiB), '-analyzeduration', '1000000'];
const ffmpegOptions = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-xerror',
  '-max_alloc', String(32 * MiB), '-filter_threads', '1'];
const seconds = ms => (ms / 1000).toFixed(3);

async function command(binary, args, { signal, timeout, fd, input, limit = 64 * 1024, packetInfo = false }) {
  signal.throwIfAborted();
  return new Promise((done, reject) => {
    const child = spawn(binary, args, {
      detached: true, env: childEnvironment,
      stdio: [input ? 'pipe' : 'ignore', 'pipe', 'ignore', fd ?? 'ignore', packetInfo ? 'pipe' : 'ignore'],
    });
    const data = [], packets = [];
    let bytes = 0, packetBytes = 0, unavailable = false, stopped = false;
    let outputCapped = false, packetsCapped = false;
    function stop() {
      if (stopped) return;
      stopped = true;
      if (child.pid) {
        try { process.kill(-child.pid, 'SIGKILL'); }
        catch (error) { if (error.code !== 'ESRCH') child.kill('SIGKILL'); }
      }
    }
    const timer = setTimeout(stop, Math.max(1, timeout));
    signal.addEventListener('abort', stop, { once: true });
    child.stdout.on('data', chunk => {
      if (outputCapped) return;
      const remaining = limit - bytes;
      const prefix = chunk.subarray(0, remaining);
      data.push(prefix);
      bytes += prefix.length;
      if (chunk.length > remaining) { outputCapped = true; stop(); }
    });
    child.stdio[4]?.on('data', chunk => {
      if (packetsCapped) return;
      const remaining = 128 * 1024 - packetBytes;
      const prefix = chunk.subarray(0, remaining);
      packets.push(prefix);
      packetBytes += prefix.length;
      if (chunk.length > remaining) { packetsCapped = true; stop(); }
    });
    child.stdin?.on('error', () => {});
    child.stdin?.end(input);
    child.once('error', error => { unavailable = error.code === 'ENOENT' || error.code === 'EACCES'; });
    child.once('close', code => {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      if (signal.aborted) reject(signal.reason);
      else done({ ok: code === 0 && !stopped, stopped, unavailable, data: Buffer.concat(data, bytes),
        packets: Buffer.concat(packets, packetBytes).toString('ascii') });
    });
    if (signal.aborted) stop();
  });
}

async function configuredModel() {
  const path = process.env.REVIEW_VIDEO_WHISPER_MODEL;
  if (!path || !isAbsolute(path)) return;
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK).catch(() => null);
  if (!file) return;
  try {
    const info = await file.stat();
    // CPU-only tiny/base multilingual ggml models fit the intended optional deployment.
    if (!info.isFile() || info.size < 16 * MiB || info.size > 160 * MiB) return;
    const header = Buffer.alloc(24);
    const { bytesRead } = await file.read(header, 0, header.length, 0);
    if (bytesRead === header.length && header.readUInt32LE(0) === 0x67676d6c &&
        [51865, 51866].includes(header.readUInt32LE(4)) && [4, 6].includes(header.readUInt32LE(20))) return path;
  } catch {
    return;
  } finally {
    await file.close();
  }
}

let capability;
let capabilityUntil = 0;
export async function getLinuxVideoCapability() {
  if (performance.now() >= capabilityUntil || !capability) {
    capabilityUntil = performance.now() + 60_000;
    capability = (async () => {
      const signal = new AbortController().signal;
      const options = { signal, timeout: 3000 };
      // Check sequentially so simultaneous capability requests share one bounded probe.
      const { ok: ffmpeg } = await command('ffmpeg', ['-version'], options);
      const { ok: ffprobe } = await command('ffprobe', ['-version'], options);
      const languages = await command('tesseract', ['--list-langs'], options);
      const installed = languages.data.toString('utf8').split(/\r?\n/u).map(line => line.trim());
      const ocr = languages.ok && ['chi_sim', 'eng'].every(language => installed.includes(language));
      const model = await configuredModel();
      const whisper = model && await command('whisper-cli', ['--help'], options);
      const speech = Boolean(whisper?.ok);
      return { available: ffmpeg && ffprobe && ocr, ffmpeg, ffprobe, ocr, speech };
    })().catch(() => ({ available: false, ffmpeg: false, ffprobe: false, ocr: false, speech: false }));
  }
  return { ...await capability };
}

let processing = false;
const queue = [];

async function acquire(signal) {
  signal.throwIfAborted();
  if (!processing) { processing = true; return; }
  if (queue.length >= 2) throw mediaError('MEDIA_UNAVAILABLE');
  await new Promise((ready, reject) => {
    const enter = () => { signal.removeEventListener('abort', cancel); ready(); };
    const cancel = () => { queue.splice(queue.indexOf(enter), 1); reject(signal.reason); };
    queue.push(enter);
    signal.addEventListener('abort', cancel, { once: true });
  });
}

function release() {
  const next = queue.shift();
  if (next) next();
  else processing = false;
}

function parseJson(buffer) {
  try { return JSON.parse(buffer.toString('utf8')); } catch { return null; }
}

async function probe(run, fd) {
  const result = await run('ffprobe', ['-v', 'error', '-max_alloc', String(32 * MiB),
    ...inputOptions, '-i', '/dev/fd/3', '-show_entries',
    'format=duration:stream=index,codec_type,width,height,coded_width,coded_height,channels,sample_rate:stream_disposition=attached_pic',
    '-of', 'json'], { fd, timeout: 7000 });
  if (result.unavailable) throw mediaError('MEDIA_UNAVAILABLE');
  if (result.stopped) throw mediaError('MEDIA_TIMEOUT');
  const metadata = result.ok && parseJson(result.data);
  const duration = Number(metadata?.format?.duration) * 1000;
  if (!Number.isFinite(duration) || duration <= 0 || !Array.isArray(metadata.streams)) throw mediaError('INVALID_VIDEO');
  if (duration > VIDEO_DURATION_MS) throw mediaError('VIDEO_TOO_LONG');
  const video = metadata.streams.find(stream => stream.codec_type === 'video' && !stream.disposition?.attached_pic);
  const width = Math.max(video?.width ?? 0, video?.coded_width ?? 0);
  const height = Math.max(video?.height ?? 0, video?.coded_height ?? 0);
  if (!Number.isSafeInteger(video?.index) || width <= 0 || height <= 0 || width > 4096 || height > 4096 || width * height > maxPixels) {
    throw mediaError('INVALID_VIDEO');
  }
  return { durationMs: Math.max(1, Math.ceil(duration)), videoIndex: video.index,
    audio: metadata.streams.filter(stream => stream.codec_type === 'audio') };
}

function ranges(durationMs, step) {
  return Array.from({ length: Math.ceil(durationMs / step) }, (_, i) => ({
    startMs: i * step, endMs: Math.min(durationMs, (i + 1) * step),
  }));
}

// Head, tail, center, then subdivide. A time or output limit leaves distributed evidence.
function spread(items) {
  if (items.length < 3) return items;
  const result = [items[0], items.at(-1)], pending = [[0, items.length - 1]];
  for (let i = 0; i < pending.length; i++) {
    const [left, right] = pending[i];
    if (right - left < 2) continue;
    const middle = Math.floor((left + right) / 2);
    result.push(items[middle]);
    pending.push([left, middle], [middle, right]);
  }
  return result;
}

function union(items) {
  const result = [];
  for (const { startMs, endMs } of [...items].sort((a, b) => a.startMs - b.startMs)) {
    const previous = result.at(-1);
    if (previous && previous.endMs >= startMs) previous.endMs = Math.max(previous.endMs, endMs);
    else result.push({ startMs, endMs });
  }
  return result;
}

// tee writes the same encoded packets to stdout and framecrc. Pair by byte count,
// keeping only complete packets. Timestamps come from the decoded video/audio,
// including after a seek, and never from filenames or advertised video duration.
function mediaPackets(result, denominator) {
  if (!result.packets.split('\n', 5).includes(`#tb 0: 1/${denominator}`)) return [];
  const lines = result.packets.split('\n');
  lines.pop();
  const packets = [];
  let offset = 0;
  for (const line of lines) {
    if (line.startsWith('#')) continue;
    const match = /^0,\s*(-?\d+),\s*(-?\d+),\s*(\d+),\s*(\d+),/u.exec(line);
    if (!match) break;
    const pts = Number(match[2]), duration = Number(match[3]), size = Number(match[4]);
    if (![pts, duration, size].every(Number.isSafeInteger) || size <= 0 || size > result.data.length - offset) break;
    packets.push({ pts, duration, buffer: result.data.subarray(offset, offset + size) });
    offset += size;
  }
  return packets;
}

function seekOptions({ startMs, endMs }) {
  return ['-copyts', '-start_at_zero', '-ss', seconds(startMs), '-t', seconds(endMs - startMs), '-i', '/dev/fd/3'];
}

async function scan(run, fd, durationMs, videoIndex, deadline) {
  const samples = new Map();
  let bytes = 0;
  for (const clip of spread(ranges(durationMs, 10_000))) {
    if (performance.now() >= deadline || bytes >= maxScanBytes) break;
    const { startMs, endMs } = clip;
    const select = `select='gte(t,${seconds(startMs)})*lt(t,${seconds(endMs)})*if(isnan(prev_selected_t),1,gt(floor(t),floor(prev_selected_t)))'`;
    const count = Math.ceil((endMs - startMs) / scanStepMs);
    const result = await run('ffmpeg', [...ffmpegOptions, ...inputOptions, ...seekOptions(clip),
      '-map', `0:${videoIndex}`, '-an', '-sn', '-dn',
      '-vf', `${select},scale=w='max(2,min(iw,960))':h='max(2,min(ih,960))':force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1`,
      '-frames:v', String(count), '-fps_mode', 'passthrough', '-c:v', 'mjpeg', '-threads', '1', '-q:v', '5',
      '-enc_time_base', '1:1000000', '-avoid_negative_ts', 'disabled',
      '-f', 'tee', '[f=image2pipe]pipe:1|[f=framecrc]pipe:4'], {
      fd, deadline, timeout: 6500, packetInfo: true, limit: Math.min(count * maxFrameBytes, maxScanBytes - bytes),
    });
    if (result.unavailable) throw mediaError('MEDIA_UNAVAILABLE');
    for (const { pts, buffer } of mediaPackets(result, 1_000_000)) {
      const timestampMs = Math.floor(pts / 1000);
      const cell = Math.floor(timestampMs / scanStepMs) * scanStepMs;
      if (timestampMs < startMs || timestampMs >= endMs || samples.has(cell) || buffer.length < 4 || buffer.length > maxFrameBytes ||
          buffer.readUInt16BE(0) !== 0xffd8 || buffer.readUInt16BE(buffer.length - 2) !== 0xffd9) continue;
      samples.set(cell, { timestampMs, buffer: Buffer.from(buffer) });
      bytes += buffer.length;
    }
  }
  return samples;
}

function representativeFrames(samples, durationMs) {
  const frames = [];
  const inOrder = [...samples.values()].sort((a, b) => a.timestampMs - b.timestampMs);
  for (const { startMs, endMs } of ranges(durationMs, windowMs)) {
    const candidates = inOrder.filter(sample => sample.timestampMs >= startMs && sample.timestampMs < endMs);
    if (!candidates.length) continue;
    const indices = new Set([0, Math.floor((candidates.length - 1) / 2), candidates.length - 1]);
    for (const index of indices) frames.push({ ...candidates[index], sampleKind: 'uniform', mimeType: 'image/jpeg' });
  }
  return frames;
}

function boundedText(buffer, limit) {
  const prefix = buffer.subarray(0, limit).toString('utf8');
  return prefix.replace(/\uFFFD+$/u, '').replace(/[\u0000-\u0008\u000B-\u001F\u007F]/gu, '').trim();
}

async function recognize(run, samples, frames, deadline) {
  const representatives = new Set(frames.map(frame => frame.timestampMs));
  const byTime = [...samples.values()].sort((a, b) => a.timestampMs - b.timestampMs);
  const primary = byTime.filter(frame => representatives.has(frame.timestampMs));
  const rest = byTime.filter(frame => !representatives.has(frame.timestampMs));
  const readings = new Map(), ocrFailures = [];
  let attempted = 0;
  for (const { timestampMs, buffer } of [...spread(primary), ...spread(rest)]) {
    if (performance.now() >= deadline) break;
    const result = await run('tesseract', ['stdin', 'stdout', '-l', 'chi_sim+eng', '--psm', '11'], {
      input: buffer, deadline, timeout: ocrFrameTimeoutMs, limit: 16_384,
    });
    if (result.unavailable) break;
    attempted++;
    if (result.ok) readings.set(timestampMs, boundedText(result.data, 2000));
    else ocrFailures.push(timestampMs);
  }
  let previous, previousWindow;
  const ocrEvidence = [];
  for (const { timestampMs } of byTime) {
    const window = Math.floor(timestampMs / windowMs);
    const ocrText = readings.get(timestampMs);
    const normalized = ocrText?.replace(/\s+/gu, ' ');
    if (normalized && (normalized !== previous || window !== previousWindow)) ocrEvidence.push({ timestampMs, ocrText });
    previous = normalized;
    previousWindow = window;
  }
  for (const frame of frames) {
    const text = readings.get(frame.timestampMs);
    if (text) frame.ocrText = text;
  }
  return { ocrEvidence, ocrFailures, partial: ocrFailures.length > 0 || attempted < byTime.length };
}

async function audioPackets(run, fd, clip, index) {
  const { startMs, endMs } = clip;
  const result = await run('ffmpeg', [...ffmpegOptions, ...inputOptions, ...seekOptions(clip),
    '-map', `0:${index}`, '-vn', '-sn', '-dn',
    '-af', `atrim=start=${seconds(startMs)}:end=${seconds(endMs)},aresample=${sampleRate}`,
    '-ac', '1', '-ar', String(sampleRate), '-c:a', 'pcm_s16le', '-threads', '1', '-avoid_negative_ts', 'disabled',
    '-f', 'tee', '[f=s16le]pipe:1|[f=framecrc]pipe:4'], {
    fd, timeout: 5000, packetInfo: true, limit: 2 * sampleRate * (endMs - startMs) / 1000 + 4096,
  });
  // Internal discontinuities split a clip. Never count synthetic silence or shift
  // a late packet to the beginning of the clip when assigning speech timestamps.
  const parts = [];
  for (const { pts, duration, buffer } of mediaPackets(result, sampleRate)) {
    if (pts < startMs * 16 || duration * 2 !== buffer.length || pts + duration > endMs * 16 + 1) continue;
    const last = parts.at(-1);
    if (last?.end === pts) { last.end += duration; last.packets.push(buffer); }
    else if (!last || last.end < pts) {
      if (parts.length >= 16) return { ok: false, parts };
      parts.push({ start: pts, end: pts + duration, packets: [buffer] });
    }
  }
  return { ok: result.ok, parts };
}

function wav(pcm) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0); header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVEfmt ', 8); header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24); header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34);
  header.write('data', 36); header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

async function transcribe(run, model, pcm, range) {
  // whisper.cpp reopens /dev/stdout for `-of -`, which Linux cannot do when
  // Node's child stdout is a socket. Use one private, size-checked JSON file.
  const directory = await mkdtemp(join(tmpdir(), 'anran-video-speech-')).catch(() => null);
  if (!directory) return null;
  const target = join(directory, 'speech');
  let json;
  try {
    const result = await run('whisper-cli', ['-m', model, '-f', '-', '-l', 'zh', '-t', '1',
      '-ng', '-np', '-nf', '-bs', '1', '-oj', '-of', target], { timeout: 9500, input: wav(pcm) });
    if (!result.ok) return null;
    const file = await open(target + '.json', constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => null);
    if (!file) return null;
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size <= 0 || info.size > 128 * 1024) return null;
      json = parseJson(await file.readFile());
    } finally {
      await file.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
  if (json?.model?.multilingual !== true || json.params?.language !== 'zh' || !Array.isArray(json.transcription)) return null;
  const segments = [];
  for (const entry of json.transcription) {
    const { from, to } = entry?.offsets ?? {};
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || typeof entry?.text !== 'string') return null;
    const startMs = range.startMs + Math.max(0, from);
    const endMs = Math.min(range.startMs + to, range.endMs);
    const text = boundedText(Buffer.from(entry.text), 2000);
    if (endMs > startMs && text) segments.push({ startMs, endMs, text });
  }
  return segments;
}

async function collectAudio(run, fd, stream, manifest, { extractAudio, transcribeAudio, model }, deadline) {
  if (!stream || (!extractAudio && !transcribeAudio)) return;
  if (transcribeAudio) manifest.partialStages.push('speech');
  if (!extractAudio && !model) return;
  const usable = Number.isSafeInteger(stream.index) && stream.channels >= 1 && stream.channels <= 8 &&
    Number(stream.sample_rate) >= 1000 && Number(stream.sample_rate) <= 192_000;
  let incomplete = false, audioBytes = 0, speechBytes = 0;
  for (const clip of spread(ranges(manifest.durationMs, 15_000))) {
    if (performance.now() >= deadline) { incomplete = true; break; }
    if (!usable) { manifest.audioFailures.push(clip); continue; }
    const { ok, parts } = await audioPackets(run, fd, clip, stream.index);
    if (!ok) manifest.audioFailures.push(clip);
    for (const part of parts) {
      const range = { startMs: Math.ceil(part.start / 16), endMs: Math.floor(part.end / 16) };
      if (range.startMs >= range.endMs) continue;
      const pcm = Buffer.concat(part.packets);
      if (extractAudio) {
        const result = await run('ffmpeg', [...ffmpegOptions, '-protocol_whitelist', 'pipe', '-f', 's16le',
          '-ar', String(sampleRate), '-ac', '1', '-i', 'pipe:0', '-c:a', 'aac', '-threads', '1', '-b:a', '48k',
          '-movflags', 'empty_moov+frag_keyframe+default_base_moof', '-f', 'mp4', 'pipe:1'], {
          input: pcm, timeout: 3000, limit: 140_000,
        });
        if (result.ok && result.data.length > 0 && audioBytes + result.data.length <= 6 * MiB) {
          audioBytes += result.data.length;
          manifest.audioSegments.push({ ...range, buffer: result.data, mimeType: 'audio/mp4' });
        } else manifest.audioFailures.push(range);
      }
      if (model) {
        const segments = speechBytes < 512_000 ? await transcribe(run, model, pcm, range) : null;
        const size = segments && Buffer.byteLength(JSON.stringify(segments));
        if (!segments || speechBytes + size > 512_000) manifest.speechFailures.push(range);
        else {
          speechBytes += size;
          manifest.speechCoverage.push(range);
          manifest.speechSegments.push(...segments);
        }
      }
    }
  }
  if (incomplete || manifest.audioFailures.length) manifest.partialStages.push('audio');
  if (model && !incomplete && !manifest.audioFailures.length && !manifest.speechFailures.length && manifest.speechCoverage.length) {
    manifest.partialStages = manifest.partialStages.filter(name => name !== 'speech');
  }
}

/** Process one private, server-owned MP4 or MOV upload, with the same manifest as the macOS backend. */
export async function processReviewVideo(filePath, { signal, extractAudio = false, recognizeText = true, transcribeAudio = true } = {}) {
  signal?.throwIfAborted();
  if (typeof filePath !== 'string' || !VIDEO_NAME.test(extname(filePath))) throw mediaError('INVALID_VIDEO');
  const deadline = performance.now() + workMs;
  const expiry = new AbortController();
  const timer = setTimeout(() => expiry.abort(mediaError('MEDIA_TIMEOUT')), workMs);
  timer.unref();
  const request = signal ? AbortSignal.any([signal, expiry.signal]) : expiry.signal;
  let input, leased = false;
  try {
    await acquire(request);
    leased = true;
    request.throwIfAborted();
    input = await open(resolve(filePath), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null);
    const info = await input?.stat();
    if (!info?.isFile() || !info.size || info.size > VIDEO_BYTES) throw mediaError('INVALID_VIDEO');
    const run = (binary, args, options) => {
      const timeout = Math.min(options.timeout, (options.deadline ?? deadline) - performance.now());
      signal?.throwIfAborted();
      if (timeout <= 0 || expiry.signal.aborted) return Promise.resolve({ ok: false, stopped: true, data: Buffer.alloc(0), packets: '' });
      // The per-child timer leaves completed packets readable on timeout. Caller cancellation always wins.
      return command(binary, args, { ...options, timeout, signal: signal ?? new AbortController().signal });
    };
    const { durationMs, videoIndex, audio } = await probe(run, input.fd);
    const model = audio.length && transcribeAudio ? await configuredModel() : undefined;
    const needsAudio = audio.length > 0 && (extractAudio || model);
    const remaining = deadline - performance.now();
    const scanDeadline = Math.min(deadline, performance.now() + Math.min(55_000, remaining * 0.65));
    const samples = await scan(run, input.fd, durationMs, videoIndex, scanDeadline);
    if (!samples.size) throw mediaError(performance.now() >= scanDeadline ? 'MEDIA_TIMEOUT' : 'INVALID_VIDEO');
    const frames = representativeFrames(samples, durationMs);
    const scanCoverage = union([...samples.keys()].map(startMs => ({ startMs, endMs: Math.min(durationMs, startMs + scanStepMs) })));
    const manifest = { durationMs, hasAudio: Boolean(audio.length), audioTrackKnown: true, audioTrackCount: audio.length,
      scanStepMs, frames, scanCoverage, ocrEvidence: [], ocrFailures: [], audioSegments: [], audioFailures: [],
      speechCoverage: [], speechSegments: [], speechFailures: [], partialStages: [] };
    if (samples.size < Math.ceil(durationMs / scanStepMs)) manifest.partialStages.push('scan');
    if (new Set(frames.map(frame => Math.floor(frame.timestampMs / windowMs))).size < Math.ceil(durationMs / windowMs)) {
      manifest.partialStages.push('frames');
    }
    if (recognizeText) {
      const ocrDeadline = needsAudio ? deadline - Math.min(55_000, Math.max(0, (deadline - performance.now()) / 2)) : deadline;
      const { ocrEvidence, ocrFailures, partial } = await recognize(run, samples, frames, ocrDeadline);
      Object.assign(manifest, { ocrEvidence, ocrFailures });
      if (partial || manifest.partialStages.includes('scan')) manifest.partialStages.push('ocr');
    }
    await collectAudio(run, input.fd, audio[0], manifest, { extractAudio, transcribeAudio, model }, deadline);
    signal?.throwIfAborted();
    for (const key of ['audioSegments', 'speechSegments']) manifest[key].sort((a, b) => a.startMs - b.startMs);
    for (const key of ['speechCoverage', 'speechFailures', 'audioFailures']) manifest[key] = union(manifest[key]);
    const audioCoverageMs = manifest.audioSegments.reduce((total, { startMs, endMs }) => total + endMs - startMs, 0);
    return { ...manifest, audioCoverageMs };
  } finally {
    clearTimeout(timer);
    try { await input?.close(); } finally { if (leased) release(); }
  }
}
