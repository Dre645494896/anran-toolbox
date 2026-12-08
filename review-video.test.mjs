import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import { reviewVideo } from './review-video.mjs';

const signal = new AbortController().signal;
const file = { name: '样例.mp4', path: '/unused.mp4' };
const event = () => {};
const coverage = [{ startMs: 0, endMs: 6000 }];
const buffer = await sharp({ create: { width: 16, height: 16, channels: 3, background: '#fff' } }).jpeg().toBuffer();

test('video reports server-defined evidence times and unreviewed speech', async () => {
  const result = await reviewVideo({ file, signal, event,
    processVideo: async () => ({ durationMs: 6000, hasAudio: true, scanCoverage: coverage, scanStepMs: 1000, frames: [
      { timestampMs: 1250, buffer, ocrText: '例子' }, { timestampMs: 6001, buffer },
    ] }),
    reviewBatch: async ({ material, pdf, window }) => {
      assert.deepEqual(window, coverage[0]);
      assert.equal(material.length, 2);
      assert.equal(material[0].location, '样例.mp4 · 画面 00:01.250');
      assert.match(material[1].text, /例子/);
      assert.match(pdf.subarray(0, 8).toString(), /^%PDF/);
      return { findings: [], manualChecks: [] };
    },
  });
  assert.equal(result.partial, true);
  assert.match(result.coverage.join('\n'), /已审核画面时间点：00:01\.250/);
  assert.match(result.coverage.join('\n'), /口播未审核：00:00\.000–00:06\.000/);
  assert.match(result.coverage[0], /00:00\.000–00:06\.000/);
  assert.ok(!result.coverage.some(line => line.includes('未完成本机画面扫描')));
});

test('video maps transport pages to exact frame times and removes false transport checks', async () => {
  const result = await reviewVideo({ file, signal, event,
    processVideo: async () => ({ durationMs: 6000, hasAudio: true, frames: [1250, 3000, 5000].map(timestampMs => ({ timestampMs, buffer })) }),
    reviewBatch: async ({ material }) => {
      assert.deepEqual(material.map(({ id, framePage, timestampMs }) => [id, framePage, timestampMs]), [
        ['V1-1', 1, 1250], ['V1-2', 2, 3000], ['V1-3', 3, 5000],
      ]);
      return { findings: [], manualChecks: [
        '提供的材料是 3 页 PDF，无法确认 PDF 页面与视频时间点对应关系。请核对 00:03.000 画面中模糊的标识。',
        'PDF 页码与原视频时间轴的映射未提供。',
        '口播算术事实无法核对：本轮提供的材料只有视频画面，没有口播转写或可核验的音频证据。',
        '本批提供的材料只有视频画面，未提供口播音频或口播文字，无法核对口播中的算术事实。',
        '请核对画面中提到的 PDF 操作手册是否已获得审批。',
      ] };
    },
  });
  assert.deepEqual(result.manualChecks.slice(0, 2), [
    '请核对 00:03.000 画面中模糊的标识。',
    '请核对画面中提到的 PDF 操作手册是否已获得审批。',
  ]);
  assert.match(result.limitations.join('\n'), /不逐帧检查/);
  assert.match(result.coverage.join('\n'), /口播未审核/);
});

test('video fallback labels local OCR when upstream did not finish', async () => {
  const result = await reviewVideo({ file, signal, event,
    processVideo: async () => ({ durationMs: 4000, hasAudio: false, frames: [{ timestampMs: 1940, buffer, ocrText: '待核对' }] }),
    reviewBatch: async () => { throw new Error('Upstream unavailable'); },
  });
  assert.match(result.scope, /完成 0\/1/);
  assert.match(result.limitations.join('\n'), /模型未完成审核/);
  assert.match(result.coverage.join('\n'), /无音轨/);
  assert.equal(result.preview, true);
  assert.match(result.manualChecks.join('\n'), /00:01.940 · 本机识别：待核对/);
});

test('pairs the tail video frame, subtitles and speech, and reports timeline gaps accurately', async () => {
  const windows = [];
  const result = await reviewVideo({ file, signal, event,
    processVideo: async () => ({ durationMs: 91_000, hasAudio: true, scanStepMs: 1000,
      scanCoverage: [{ startMs: 0, endMs: 90_000 }],
      frames: [1000, 31_000, 61_000, 90_200].map(timestampMs => ({ timestampMs, buffer })),
      ocrEvidence: [{ timestampMs: 90_200, ocrText: '价格 199 元' }], ocrFailures: [2000],
      speechCoverage: [{ startMs: 90_000, endMs: 91_000 }],
      speechSegments: [{ startMs: 90_100, endMs: 90_900, text: '价格 99 元' }],
      audioFailures: [{ startMs: 0, endMs: 25_000 }], partialStages: ['scan'],
    }),
    reviewBatch: async ({ material, pdf, window }) => {
      windows.push(window.startMs);
      if (window.startMs !== 90_000) return { findings: [], manualChecks: [] };
      assert.deepEqual(material.map(unit => unit.id), ['V4-1', 'A4-1', 'T4-1']);
      assert.match(material[1].text, /99/);
      assert.match(material[2].text, /199/);
      assert.match(pdf.subarray(0, 8).toString(), /^%PDF/);
      return { findings: [{ location: material[0].location, observation: '第 1 页与口播价格不一致', suggestion: '核对原稿' }], manualChecks: [] };
    },
  });
  assert.deepEqual(new Set(windows), new Set([0, 30_000, 60_000, 90_000]));
  assert.match(result.findings[0].observation, /01:30\.200 的画面/);
  assert.match(result.coverage.join('\n'), /未完成本机画面扫描：01:30\.000–01:31\.000/);
  assert.match(result.coverage.join('\n'), /画面文字识别失败的取样点：00:02\.000/);
  assert.match(result.coverage.join('\n'), /模型已核对中文口播转写 1\/1 条：01:30\.100–01:30\.900/);
  assert.match(result.coverage.join('\n'), /音轨提取失败：00:00\.000–00:25\.000/);
});

test('visual failure can review text without claiming the frame or failed window was checked', async () => {
  const seen = [];
  const result = await reviewVideo({ file, signal, event,
    processVideo: async () => ({ durationMs: 33_000, hasAudio: true,
      frames: [{ timestampMs: 900, buffer }, { timestampMs: 32_000, buffer }],
      ocrEvidence: [{ timestampMs: 901, ocrText: '字幕' }],
      speechCoverage: [{ startMs: 30_000, endMs: 33_000 }],
      speechSegments: [{ startMs: 30_001, endMs: 32_500, text: '尾段' }],
    }),
    reviewBatch: async ({ material, pdf, window }) => {
      seen.push([window.startMs, Boolean(pdf)]);
      if (pdf || window.startMs !== 0) throw new Error('test failure');
      assert.deepEqual(material.map(unit => unit.id), ['T1-1']);
      return { findings: [], manualChecks: [] };
    },
  });
  assert.equal(result.preview, false);
  assert.equal(seen.length, 4);
  assert.match(result.coverage.join('\n'), /未完成视觉审核的取证点：00:00\.900、00:32\.000/);
  assert.match(result.coverage.join('\n'), /模型核对已识别的画面文字：1\/1/);
  assert.match(result.coverage.join('\n'), /已转写但模型未核对：00:30\.001–00:32\.500/);
});

test('long text in a window is split without discarding evidence or losing its visual context', async () => {
  const ocrEvidence = Array.from({ length: 28 }, (_, i) => ({ timestampMs: (i + 1) * 1000, ocrText: `${i}: ${'x'.repeat(1800)}` }));
  const seen = new Set();
  let batches = 0;
  const result = await reviewVideo({ file, signal, event,
    processVideo: async () => ({ durationMs: 30_000, hasAudio: false, frames: [{ timestampMs: 100, buffer }], ocrEvidence }),
    reviewBatch: async ({ material, pdf }) => {
      batches++;
      if (!pdf || material[0].id !== 'V1-1') throw new Error('Missing visual context');
      for (const unit of material.slice(1)) seen.add(unit.id);
      return { findings: [], manualChecks: [] };
    },
  });
  assert.ok(batches > 1);
  assert.equal(seen.size, ocrEvidence.length);
  assert.match(result.scope, /1\/1 个代表画面.*28\/28 条画面文字/);
});

test('video exceeding ten minutes is rejected before a model call', async () => {
  await assert.rejects(reviewVideo({ file, signal, event,
    processVideo: async () => ({ durationMs: 600001, frames: [] }),
    reviewBatch: async () => assert.fail('must not call upstream'),
  }), { status: 422 });
});
