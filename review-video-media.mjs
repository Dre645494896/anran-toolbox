import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const swiftSource = fileURLToPath(new URL('./review-video-media.swift', import.meta.url));
const workBudgetMs = 165_000;
const hardDeadlineMs = 170_000;
// OCR is independent from the thumbnail count. Allow for bounded OCR/speech text
// and JSON escaping without dropping a complete manifest at the old stdout limit.
const maxManifestBytes = 16 * 1024 * 1024;
const errors = {
  INVALID_VIDEO: 'The file could not be read as a video.',
  VIDEO_TOO_LONG: 'Video duration must be 600 seconds or less.',
  MEDIA_UNAVAILABLE: 'Video processing requires macOS and the local Swift command-line tools.',
  MEDIA_PROCESSING_FAILED: 'Video media could not be processed.',
  MEDIA_TIMEOUT: 'Video media processing timed out.',
};

function mediaError(code) {
  return Object.assign(new Error(errors[code]), { code });
}

function run(command, args, { signal, failureCode, collectOutput = false }) {
  signal.throwIfAborted();
  return new Promise((resolveRun, reject) => {
    // A process group also covers any Swift driver children during cancellation.
    const child = spawn(command, args, { detached: true, stdio: ['ignore', collectOutput ? 'pipe' : 'ignore', 'ignore'] });
    const chunks = [];
    let outputBytes = 0;
    let failure;
    const kill = () => {
      if (!child.pid) return;
      try { process.kill(-child.pid, 'SIGKILL'); } catch (error) {
        if (error.code !== 'ESRCH') child.kill('SIGKILL');
      }
    };
    const abort = () => {
      failure = signal.reason;
      kill();
    };
    signal.addEventListener('abort', abort, { once: true });
    child.stdout?.on('data', (chunk) => {
      outputBytes += chunk.length;
      if (outputBytes > maxManifestBytes) {
        failure ??= mediaError('MEDIA_PROCESSING_FAILED');
        kill();
      } else {
        chunks.push(chunk);
      }
    });
    child.once('error', () => { failure ??= mediaError(failureCode); });
    child.once('close', (exitCode) => {
      signal.removeEventListener('abort', abort);
      if (failure) reject(failure);
      else if (!collectOutput && exitCode !== 0) reject(mediaError(failureCode));
      else resolveRun({ exitCode, output: Buffer.concat(chunks).toString('utf8') });
    });
    if (signal.aborted) abort();
  });
}

/** Sample a server-owned local MP4/MOV file. Does not retain input or output media. */
export async function processReviewVideo(filePath, {
  signal, extractAudio = false, recognizeText = true, transcribeAudio = true,
} = {}) {
  signal?.throwIfAborted();
  if (typeof filePath !== 'string' || !['.mp4', '.mov'].includes(extname(filePath).toLowerCase())) {
    throw mediaError('INVALID_VIDEO');
  }
  if (process.platform !== 'darwin') throw mediaError('MEDIA_UNAVAILABLE');
  const input = resolve(filePath);
  const inputInfo = await stat(input).catch(() => null);
  if (!inputInfo?.isFile() || !inputInfo.size) throw mediaError('INVALID_VIDEO');

  const started = performance.now();
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(mediaError('MEDIA_TIMEOUT')), hardDeadlineMs);
  timer.unref();
  const operation = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal;
  let directory;
  try {
    operation.throwIfAborted();
    directory = await mkdtemp(join(tmpdir(), 'anran-review-video-'));
    const executable = join(directory, 'review-video-media');
    await run('/usr/bin/swiftc', ['-swift-version', '6', '-O', swiftSource, '-o', executable], {
      signal: operation, failureCode: 'MEDIA_UNAVAILABLE',
    });
    const remaining = Math.floor(workBudgetMs - (performance.now() - started));
    if (remaining <= 0) throw mediaError('MEDIA_TIMEOUT');
    let manifest;
    try {
      const { exitCode, output } = await run(executable, [
        input, directory, extractAudio ? '1' : '0', recognizeText ? '1' : '0', transcribeAudio ? '1' : '0', String(remaining),
      ], {
        signal: operation, failureCode: 'MEDIA_PROCESSING_FAILED', collectOutput: true,
      });
      try { manifest = JSON.parse(output); } catch { throw mediaError('MEDIA_PROCESSING_FAILED'); }
      if (exitCode !== 0) {
        const code = manifest?.error;
        throw mediaError(Object.hasOwn(errors, code) ? code : 'MEDIA_PROCESSING_FAILED');
      }
    } catch (error) {
      signal?.throwIfAborted();
      if (!timeout.signal.aborted) throw error;
      // A single native operation can overrun the soft budget. Recover only the
      // completed atomic snapshot; caller cancellation (unlike our budget) always wins.
      try {
        const path = join(directory, 'manifest.json');
        const { size } = await stat(path);
        if (size > maxManifestBytes) throw error;
        manifest = JSON.parse(await readFile(path, { encoding: 'utf8', signal }));
        if (!manifest.frames?.length && !manifest.scanCoverage?.length) throw error;
      } catch {
        signal?.throwIfAborted();
        throw error;
      }
    }
    const {
      frames: frameData, audioSegments: audioData, ...metadata
    } = manifest;
    const frames = [];
    for (const [index, frame] of frameData.entries()) {
      const buffer = await readFile(join(directory, `frame-${index}.jpg`), { signal });
      frames.push({ ...frame, buffer, mimeType: 'image/jpeg' });
    }
    frames.sort((a, b) => a.timestampMs - b.timestampMs);
    const audioSegments = [];
    for (const [index, segment] of audioData.entries()) {
      const buffer = await readFile(join(directory, `audio-${index}.m4a`), { signal });
      audioSegments.push({ ...segment, buffer, mimeType: 'audio/mp4' });
    }
    signal?.throwIfAborted();
    const audioCoverageMs = audioSegments.reduce((total, { startMs, endMs }) => total + endMs - startMs, 0);
    return { ...metadata, audioCoverageMs, frames, audioSegments };
  } finally {
    clearTimeout(timer);
    if (directory) await rm(directory, { recursive: true, force: true });
  }
}
