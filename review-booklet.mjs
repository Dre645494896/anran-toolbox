const PAGE_LIMIT = 120;
const PAGES_PER_BATCH = 8;
const TEXT_LIMIT = 13_000;
const PAGE_TEXT_LIMIT = 8_000;

function ranges(numbers) {
  const result = [];
  for (const page of numbers) {
    const last = result.at(-1);
    if (last && last[1] + 1 === page) last[1] = page;
    else result.push([page, page]);
  }
  return result.map(([a, b]) => a === b ? String(a) : `${a}–${b}`).join('、') || '无';
}

export async function reviewBooklet({ pages, name, signal, event, reviewBatch }) {
  let total = 0, seen = 0, batch = [], size = 0, batchCount = 0, failedBatches = 0;
  let extractionFailed = false;
  const recognized = [], empty = [], covered = [], failed = [], clipped = [];
  const findings = [], manualChecks = new Set(), limitations = [];
  let omittedFindings = 0, partialRules = false;
  async function flush() {
    if (!batch.length) return;
    signal.throwIfAborted();
    if (reviewBatch) {
      batchCount++;
      event('status', { stage: 'model', message: `正在审核第 ${batchCount} 批：PDF 第 ${ranges(batch.map(x => x.page))} 页…` });
      try {
        const report = await reviewBatch(batch.map(({ page, text }) => ({ id: `P${page}`, location: `${name} · PDF 第 ${page} 页`, text })));
        covered.push(...batch.map(x => x.page));
        partialRules ||= report.partialRules;
        for (const item of report.findings) { if (findings.length < 60) findings.push(item); else omittedFindings++; }
        for (const check of report.manualChecks) if (manualChecks.size < 60) manualChecks.add(check);
      } catch (error) {
        signal.throwIfAborted();
        failedBatches++;
        failed.push(...batch.map(x => x.page));
        if (error?.status === 429 || error?.stopBatches) reviewBatch = null;
      }
    }
    batch = []; size = 0;
  }
  try {
    for await (const entry of pages) {
      signal.throwIfAborted();
      const { page, text } = entry;
      if (!Number.isInteger(entry.total) || entry.total < 1 || entry.total > PAGE_LIMIT || (total && total !== entry.total) || page !== seen + 1 || page > entry.total || typeof text !== 'string') throw new Error('Invalid OCR page stream');
      total = entry.total;
      seen = page;
      event('status', { stage: 'extract', message: `正在读取画册：已处理 PDF 第 ${page}/${total} 页。` });
      const value = text.trim();
      if (!value) { empty.push(page); continue; }
      recognized.push(page);
      const bounded = value.slice(0, PAGE_TEXT_LIMIT).replace(/[\uD800-\uDBFF]$/, '');
      if (bounded.length < value.length) clipped.push(page);
      if (batch.length >= PAGES_PER_BATCH || size + bounded.length > TEXT_LIMIT) await flush();
      batch.push({ page, text: bounded });
      size += bounded.length;
    }
    if (seen !== total) extractionFailed = true;
  } catch (error) {
    signal.throwIfAborted();
    if (!seen) throw error;
    extractionFailed = true;
  }
  await flush();
  if (!total) throw Object.assign(new Error('没有读到可处理的 PDF 页面。'), { status: 422 });
  const coveredSet = new Set(covered);
  const missing = Array.from({ length: total - seen }, (_, i) => seen + i + 1);
  const notReviewed = recognized.filter(page => !coveredSet.has(page));
  limitations.push('页码以 PDF 阅读器为准，不是画册印刷页码。只处理识别到的文字，不审查照片、版式、色彩或附件中的细小图示。');
  if (seen) limitations.push(`识别到文字：PDF 第 ${ranges(recognized)} 页（${recognized.length}/${total}）；未识别到文字：${ranges(empty)}。`);
  if (clipped.length) limitations.push(`文字超出单页预算，仅部分提交：PDF 第 ${ranges(clipped)} 页。`);
  if (failed.length) limitations.push(`有 ${failedBatches} 批未完成：PDF 第 ${ranges(failed)} 页。`);
  if (notReviewed.length) limitations.push(`识别到但未完成模型审核：PDF 第 ${ranges(notReviewed)} 页。`);
  if (extractionFailed) limitations.push(`OCR 提前中止；未读取：PDF 第 ${ranges(missing)} 页。`);
  if (partialRules) limitations.push('部分批次只纳入相关规则及全部必查规则，不代表核验了整套标准。');
  if (omittedFindings) limitations.push(`报告达到 60 条上限，另有 ${omittedFindings} 条未展示，建议拆段重审。`);
  if (batchCount) limitations.push('批次独立审核，不等于已做跨批次矛盾检查。');
  return {
    scope: `${total} 个 PDF 页面；已读取 ${seen} 页，已完成模型审核 ${covered.length} 页${covered.length ? `（第 ${ranges(covered)} 页）` : ''}。`,
    findings, manualChecks: [...manualChecks], limitations,
    partial: covered.length !== total || clipped.length > 0 || extractionFailed,
  };
}
