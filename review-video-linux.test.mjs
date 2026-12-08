import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, open, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { getLinuxVideoCapability, processReviewVideo } from './review-video-linux.mjs';

const hasVideoTools = ['ffmpeg', 'ffprobe'].every(binary => spawnSync(binary, ['-version']).status === 0);
const externalTools = hasVideoTools ? false : 'FFmpeg and ffprobe are required for generated media fixtures';

async function fixtureDirectory(t) {
  const dir = await mkdtemp(join(tmpdir(), 'anran-linux-video-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function fixture(path, ...args) {
  execFileSync('ffmpeg', ['-hide_banner', '-v', 'error', '-nostdin', ...args, '-y', path], { timeout: 20_000 });
}

test('configured Whisper path preserves video availability when Whisper is installed or absent', async t => {
  const dir = await fixtureDirectory(t);
  const model = join(dir, 'tiny.bin');
  const file = await open(model, 'wx');
  try {
    // Sparse model fixture exercises filesystem and header checks without large downloads.
    const header = Buffer.alloc(24);
    header.writeUInt32LE(0x67676d6c, 0);
    header.writeUInt32LE(51865, 4);
    header.writeUInt32LE(4, 20);
    await file.write(header);
    await file.truncate(32 * 1024 * 1024);
  } finally {
    await file.close();
  }
  for (const binary of ['ffmpeg', 'ffprobe']) await writeFile(join(dir, binary), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  await writeFile(join(dir, 'tesseract'), '#!/bin/sh\nprintf "chi_sim\\neng\\n"\n', { mode: 0o700 });
  const env = { ...process.env, PATH: dir, REVIEW_VIDEO_WHISPER_MODEL: model };
  const evaluate = `import { getLinuxVideoCapability } from ${JSON.stringify(new URL('./review-video-linux.mjs', import.meta.url).href)};
    console.log(JSON.stringify(await getLinuxVideoCapability()));`;
  const probe = checkEnv => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', evaluate], { env: checkEnv }));
  const expected = { available: true, ffmpeg: true, ffprobe: true, ocr: true, speech: false };
  assert.deepEqual(probe(env), expected);
  await writeFile(join(dir, 'whisper-cli'), '#!/bin/sh\n[ "$1" = "--help" ]\n', { mode: 0o700 });
  assert.deepEqual(probe(env), { ...expected, speech: true });
  assert.deepEqual(probe({ ...env, REVIEW_VIDEO_WHISPER_MODEL: join(dir, 'absent.bin') }), expected);
  await writeFile(join(dir, 'tesseract'), '#!/bin/sh\nprintf "eng\\n"\n', { mode: 0o700 });
  assert.deepEqual(probe(env), { ...expected, available: false, ocr: false, speech: true });
});

test('cancellation releases the media slot and retains the exact reason', async t => {
  const dir = await fixtureDirectory(t);
  const path = join(dir, 'upload.mp4');
  await writeFile(path, 'test');
  const flag = join(dir, 'probe-started');
  await writeFile(join(dir, 'ffprobe'), `#!/bin/sh\nif [ -e '${flag}' ]; then exit 1; fi\n: > '${flag}'\nexec /bin/sleep 30\n`, { mode: 0o700 });
  const evaluate = `import assert from 'node:assert/strict';
    import { access } from 'node:fs/promises';
    import { setTimeout } from 'node:timers/promises';
    import { processReviewVideo } from ${JSON.stringify(new URL('./review-video-linux.mjs', import.meta.url).href)};
    const controller = new AbortController();
    const reason = new Error('upload aborted');
    const running = processReviewVideo(process.argv[1], { signal: controller.signal });
    const cancelled = assert.rejects(running, error => error === reason);
    while (!await access(${JSON.stringify(flag)}).then(() => true, () => false)) await setTimeout(10);
    const queuedController = new AbortController();
    const queued = processReviewVideo(process.argv[1], { signal: queuedController.signal });
    const rejected = assert.rejects(queued, error => error === reason);
    queuedController.abort(reason);
    await rejected;
    controller.abort(reason);
    await cancelled;
    await assert.rejects(processReviewVideo(process.argv[1]), { code: 'INVALID_VIDEO' });`;
  execFileSync(process.execPath, ['--input-type=module', '-e', evaluate, path], { env: { ...process.env, PATH: dir }, timeout: 3500 });
});

test('visual evidence reports actual sparse-frame timestamps across 30-second windows', { skip: externalTools }, async t => {
  const dir = await fixtureDirectory(t);
  const path = join(dir, 'sparse.mov');
  fixture(path, '-f', 'lavfi', '-i', 'testsrc2=duration=46:size=160x90:rate=1/2', '-c:v', 'mpeg4');
  const result = await processReviewVideo(path, { recognizeText: false });
  assert.equal(result.durationMs, 46_000);
  assert.equal(result.hasAudio, false);
  assert.deepEqual(result.scanCoverage, Array.from({ length: 23 }, (_, i) => ({ startMs: i * 2000, endMs: i * 2000 + 1000 })));
  assert.deepEqual(result.frames.map(frame => frame.timestampMs), [0, 14_000, 28_000, 30_000, 36_000, 44_000]);
  assert.ok(result.frames.every(frame => frame.mimeType === 'image/jpeg' && frame.buffer.readUInt16BE(0) === 0xffd8));
  assert.deepEqual(result.partialStages, ['scan']);
});

test('a delayed first audio track keeps its original range and missing Whisper leaves speech gaps', { skip: externalTools }, async t => {
  const dir = await fixtureDirectory(t);
  const path = join(dir, 'delayed.mp4');
  fixture(path, '-f', 'lavfi', '-i', 'testsrc2=duration=33:size=160x90:rate=5',
    '-itsoffset', '30', '-f', 'lavfi', '-i', 'sine=duration=2',
    '-f', 'lavfi', '-i', 'sine=duration=30', '-map', '0:v', '-map', '1:a', '-map', '2:a', '-c:v', 'mpeg4', '-c:a', 'aac');
  const result = await processReviewVideo(path, { extractAudio: true, recognizeText: false, transcribeAudio: false });
  assert.equal(result.audioTrackCount, 2);
  assert.deepEqual(result.scanCoverage, [{ startMs: 0, endMs: 33_000 }]);
  assert.ok(result.audioCoverageMs > 1900 && result.audioCoverageMs < 2200);
  assert.ok(result.audioSegments.length > 0 && result.audioSegments.every(segment =>
    segment.startMs >= 29_900 && segment.endMs <= 32_100 && segment.mimeType === 'audio/mp4'));
  const env = { ...process.env, REVIEW_VIDEO_WHISPER_MODEL: join(dir, 'missing.bin') };
  const evaluate = `import { processReviewVideo } from ${JSON.stringify(new URL('./review-video-linux.mjs', import.meta.url).href)};
    const { speechSegments, speechCoverage, partialStages } = await processReviewVideo(process.argv[1], { recognizeText: false });
    console.log(JSON.stringify({ speechSegments, speechCoverage, partialStages }));`;
  assert.deepEqual(JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', evaluate, path], { env })),
    { speechSegments: [], speechCoverage: [], partialStages: ['speech'] });
});

test('rejects invalid containers, symlink inputs and durations over ten minutes', { skip: externalTools }, async t => {
  const dir = await fixtureDirectory(t);
  const path = join(dir, 'too-long.mp4');
  fixture(path, '-f', 'lavfi', '-i', 'color=size=32x32:rate=1:duration=601', '-c:v', 'mpeg4');
  await assert.rejects(processReviewVideo(path), { code: 'VIDEO_TOO_LONG' });
  const alias = join(dir, 'alias.mov');
  await symlink(path, alias);
  await assert.rejects(processReviewVideo(alias), { code: 'INVALID_VIDEO' });
  const fake = join(dir, 'text.mp4');
  await writeFile(fake, '#EXTM3U\nhttps://example.invalid/video.mp4\n');
  await assert.rejects(processReviewVideo(fake), { code: 'INVALID_VIDEO' });
});

test('an installed Tesseract reports frame and OCR evidence', { skip: externalTools }, async t => {
  const capability = await getLinuxVideoCapability();
  if (!capability.ocr) return t.skip('Tesseract with chi_sim and eng is required for the OCR fixture');
  const dir = await fixtureDirectory(t);
  const path = join(dir, 'text.mp4');
  // A tiny bitmap font avoids system font dependencies in this fixture.
  const font = {
    T: ['11111', '00100', '00100', '00100', '00100', '00100', '00100'],
    E: ['11111', '10000', '10000', '11110', '10000', '10000', '11111'],
    S: ['01111', '10000', '10000', '01110', '00001', '00001', '11110'],
  };
  const width = 320, height = 120, scale = 9;
  const pixels = Buffer.alloc(width * height, 255);
  for (const [index, letter] of Array.from('TEST').entries()) {
    font[letter].forEach((row, y) => Array.from(row).forEach((pixel, x) => {
      if (pixel === '0') return;
      for (let dy = 0; dy < scale; dy++) {
        const offset = (30 + y * scale + dy) * width + 44 + index * 63 + x * scale;
        pixels.fill(0, offset, offset + scale);
      }
    }));
  }
  const bitmap = join(dir, 'text.pgm');
  await writeFile(bitmap, Buffer.concat([Buffer.from(`P5\n${width} ${height}\n255\n`), pixels]));
  fixture(path, '-loop', '1', '-i', bitmap, '-t', '2', '-pix_fmt', 'yuv420p', '-c:v', 'mpeg4');
  const result = await processReviewVideo(path);
  assert.deepEqual(result.ocrFailures, []);
  assert.ok(result.ocrEvidence.some(item => /TEST/iu.test(item.ocrText)), JSON.stringify(result.ocrEvidence));
});
