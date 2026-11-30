import { spawn } from 'node:child_process';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SWIFT_SOURCE = fileURLToPath(new URL('./review-booklet-ocr.swift', import.meta.url));
const MAX_PAGES = 120;
const MAX_TEXT_BYTES = 64 * 1024;
const MAX_RECORD_BYTES = 6 * MAX_TEXT_BYTES + 128; // JSON escaping can expand a UTF-8 byte 6×.
const TOOL_TIMEOUT = 10_000;
const BUILD_TIMEOUT = 120_000;
const PROBE_TIMEOUT = 40_000;
const PAGE_TIMEOUT = 90_000;
const BOOKLET_TIMEOUT = 20 * 60_000;
const utf8 = new TextDecoder('utf-8', { fatal: true });

function failure(code, message) {
  return Object.assign(new Error(message), { code: `BOOKLET_OCR_${code}` });
}

const unavailable = () => failure('UNAVAILABLE',
  'Booklet OCR requires macOS 13+, Apple Vision, and Xcode or its Command Line Tools with Swift.');
const timeout = () => failure('TIMEOUT', 'Booklet OCR exceeded its time limit.');
const outputLimit = () => failure('OUTPUT_LIMIT', 'Booklet OCR output exceeded its size limit.');
const protocolError = () => failure('PROTOCOL', 'Booklet OCR returned an invalid page stream.');

// Only fixed local executables are used; no shell, inherited stdio, or PDF data on stderr.
// A separate process group also lets cancellation stop compiler subprocesses.
function startChild(program, args, { signal, timeoutMs, stdout = 'pipe' }) {
  signal?.throwIfAborted();
  const child = spawn(program, args, { detached: true, shell: false, stdio: ['ignore', stdout, 'ignore'] });
  let problem;
  let exited = false;
  let killed = false;
  function kill() {
    if (exited || killed || !child.pid) return;
    killed = true;
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      child.kill('SIGKILL');
    }
  }
  function stop(error) {
    problem ??= error;
    kill();
    child.stdout?.destroy();
  }
  const abort = () => stop(signal.reason);
  signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => stop(timeout()), timeoutMs);
  const closed = new Promise((done) => {
    child.on('error', () => stop(unavailable()));
    child.once('close', (code) => {
      exited = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      done(code);
    });
  });
  // Cover abort between the initial check and listener attachment.
  if (signal?.aborted) abort();
  return {
    stdout: child.stdout,
    stop,
    check() {
      signal?.throwIfAborted();
      if (problem) throw problem;
    },
    async result() {
      const code = await closed;
      this.check();
      return code;
    },
    async dispose() {
      kill();
      child.stdout?.destroy();
      await closed;
    },
  };
}

async function runTool(program, args, { signal, timeoutMs }) {
  const task = startChild(program, args, { signal, timeoutMs, stdout: 'ignore' });
  try {
    if (await task.result() !== 0) throw unavailable();
  } finally {
    await task.dispose();
  }
}

async function buildHelper(signal) {
  signal?.throwIfAborted();
  if (process.platform !== 'darwin') throw unavailable();
  // xcode-select -p fails without asking macOS to open the tool installation dialog.
  await runTool('/usr/bin/xcode-select', ['-p'], { signal, timeoutMs: TOOL_TIMEOUT });
  await runTool('/usr/bin/xcrun', ['--find', 'swiftc'], { signal, timeoutMs: TOOL_TIMEOUT });
  const directory = await mkdtemp(join(tmpdir(), 'review-booklet-ocr-'));
  const executable = resolve(directory, 'ocr');
  try {
    await runTool('/usr/bin/xcrun', ['--sdk', 'macosx', 'swiftc', SWIFT_SOURCE, '-o', executable], {
      signal, timeoutMs: BUILD_TIMEOUT,
    });
    return { executable, dispose: () => rm(directory, { recursive: true, force: true }) };
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

/** Verify that the local toolchain can build and run the Apple Vision helper. */
export async function getBookletOcrCapability({ signal } = {}) {
  try {
    const helper = await buildHelper(signal);
    try {
      await runTool(helper.executable, ['--probe'], { signal, timeoutMs: PROBE_TIMEOUT });
      return { available: true };
    } finally {
      await helper.dispose();
    }
  } catch (error) {
    signal?.throwIfAborted();
    return { available: false, reason: error?.code === 'BOOKLET_OCR_TIMEOUT' ? timeout().message : unavailable().message };
  }
}

async function* pageRecords(task) {
  let pending = Buffer.alloc(0);
  let wireBytes = 0;
  for await (const chunk of task.stdout) {
    task.check();
    wireBytes += chunk.length;
    if (wireBytes > MAX_PAGES * (MAX_RECORD_BYTES + 1)) throw outputLimit();
    let from = 0;
    for (let end = chunk.indexOf(0x0a); end !== -1; end = chunk.indexOf(0x0a, from)) {
      const part = chunk.subarray(from, end);
      if (pending.length + part.length > MAX_RECORD_BYTES) throw outputLimit();
      yield pending.length ? Buffer.concat([pending, part]) : part;
      pending = Buffer.alloc(0);
      from = end + 1;
    }
    const rest = chunk.subarray(from);
    if (pending.length + rest.length > MAX_RECORD_BYTES) throw outputLimit();
    if (rest.length) pending = pending.length ? Buffer.concat([pending, rest]) : rest;
  }
  if (pending.length) throw protocolError();
}

function pageFromRecord(record, page, expectedTotal) {
  let entry;
  try {
    entry = JSON.parse(utf8.decode(record));
  } catch {
    throw protocolError();
  }
  if (entry?.page !== page || !Number.isInteger(entry.total) || entry.total < page ||
      entry.total > MAX_PAGES || (expectedTotal !== undefined && entry.total !== expectedTotal) ||
      typeof entry.text !== 'string') throw protocolError();
  if (Buffer.byteLength(entry.text) > MAX_TEXT_BYTES) throw outputLimit();
  return { page, total: entry.total, text: entry.text };
}

function workerFailure(code) {
  switch (code) {
    case 21: return unavailable();
    case 22: return failure('INVALID_PDF', 'The file is not a readable, unlocked PDF within the 100 MiB limit.');
    case 23: return failure('PAGE_LIMIT', `Booklet OCR supports at most ${MAX_PAGES} physical pages.`);
    case 25: return outputLimit();
    default: return failure('WORKER_FAILED', 'The local OCR worker failed before completing the PDF.');
  }
}

/** Stream ordered physical pages (1-based), including pages with empty OCR text. */
export async function* ocrBooklet(path, { signal } = {}) {
  signal?.throwIfAborted();
  if (typeof path !== 'string' || !path || path.includes('\0')) {
    throw failure('INVALID_PATH', 'Booklet OCR requires a local file path.');
  }
  const absolutePath = resolve(path);
  const file = await stat(absolutePath).catch(() => null);
  signal?.throwIfAborted();
  if (!file?.isFile() || file.size === 0 || file.size > 100 * 1024 * 1024) throw workerFailure(22);
  const helper = await buildHelper(signal);
  try {
    const task = startChild(helper.executable, ['--ocr', absolutePath], { signal, timeoutMs: BOOKLET_TIMEOUT });
    const records = pageRecords(task);
    let page = 1;
    let total;
    try {
      for (;;) {
        const timer = setTimeout(() => task.stop(timeout()), PAGE_TIMEOUT);
        let next;
        try {
          next = await records.next();
          task.check();
        } finally {
          clearTimeout(timer);
        }
        if (next.done) break;
        const entry = pageFromRecord(next.value, page++, total);
        total = entry.total;
        yield entry;
      }
      const code = await task.result();
      if (code !== 0) throw workerFailure(code);
      if (total !== page - 1) throw protocolError();
    } catch (error) {
      task.check();
      throw error;
    } finally {
      await task.dispose();
      await records.return();
    }
  } finally {
    await helper.dispose();
  }
}
