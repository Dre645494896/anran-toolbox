import test from 'node:test';
import assert from 'node:assert/strict';
import { reviewBooklet } from './review-booklet.mjs';

async function* pages() {
  for (let page = 1; page <= 19; page++) yield { page, total: 19, text: page === 2 ? '' : `文字 ${page}` };
}
test('booklet batches are bounded and preserve physical page IDs across blanks and failures', async () => {
  const calls = [];
  const result = await reviewBooklet({ pages: pages(), name: '示例.pdf', signal: new AbortController().signal, event() {}, reviewBatch: async units => {
    calls.push(units.map(unit => unit.id));
    if (calls.length === 2) throw Object.assign(new Error('limited'), { status: 429 });
    return { findings: [], manualChecks: [], partialRules: false };
  } });
  assert.deepEqual(calls, [['P1','P3','P4','P5','P6','P7','P8','P9'], ['P10','P11','P12','P13','P14','P15','P16','P17']]);
  assert.match(result.scope, /已完成模型审核 8 页/);
  assert.match(result.limitations.join('\n'), /未识别到文字：2/);
  assert.match(result.limitations.join('\n'), /识别到但未完成模型审核：PDF 第 10–19 页/);
  assert.equal(result.partial, true);
});

test('OCR preview never counts pages as model-reviewed', async () => {
  const result = await reviewBooklet({ pages: pages(), name: '示例.pdf', signal: new AbortController().signal, event() {}, reviewBatch: null });
  assert.match(result.scope, /已读取 19 页，已完成模型审核 0 页/);
  assert.deepEqual(result.findings, []);
});
