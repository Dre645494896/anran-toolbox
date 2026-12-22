import { PDFDocument } from 'pdf-lib';
import { VIDEO_DURATION_MS } from './review-limits.mjs';

const WINDOW_MS = 30_000;
const MAX_TEXT_BATCH = 14_000;
const MODEL_PHASE_MS = 260_000;
const MODEL_CONCURRENCY = 2;
const time = ms => {
  const minute = Math.floor(ms / 60_000);
  const second = ((ms % 60_000) / 1000).toFixed(3).padStart(6, '0');
  return `${String(minute).padStart(2, '0')}:${second}`;
};
const failure = (status, message) => Object.assign(new Error(message), { status });
const label = ({ startMs, endMs }) => `${time(startMs)}–${time(endMs)}`;
const labels = ranges => ranges.map(label).join('、');

// Position mapping and coverage come from local evidence and successful requests, not model commentary.
function misidentifiesFrameTransport(text) {
  if (!/PDF/iu.test(text)) return false;
  const mapping = /对应关系|映射|时间[点码戳]|时间轴/u;
  const uncertainty = /无法|不能|未能|未提供|缺少|缺失|不明确|未知|不清楚|无从/u;
  const suppliedPdf = /(?:上传|提供|提交|收到|材料|附件)[^。！？\n]{0,24}(?:是|为|只有|仅有|了|的)\s*(?:\d+\s*页\s*)?PDF/iu;
  return (mapping.test(text) && uncertainty.test(text)) || suppliedPdf.test(text);
}

async function framesPdf(frames) {
  const pdf = await PDFDocument.create();
  for (const frame of frames) {
    const image = await pdf.embedJpg(frame.buffer);
    const page = pdf.addPage([image.width, image.height]);
    page.drawImage(image, { x: 0, y: 0, width: image.width, height: image.height });
  }
  return Buffer.from(await pdf.save());
}

function union(ranges) {
  const merged = [];
  for (const { startMs, endMs } of [...ranges].sort((a, b) => a.startMs - b.startMs)) {
    const previous = merged.at(-1);
    if (previous && previous.endMs >= startMs) previous.endMs = Math.max(previous.endMs, endMs);
    else merged.push({ startMs, endMs });
  }
  return merged;
}

function gaps(ranges, durationMs) {
  const result = [];
  let end = 0;
  for (const range of union(ranges)) {
    if (end < range.startMs) result.push({ startMs: end, endMs: range.startMs });
    end = range.endMs;
  }
  if (end < durationMs) result.push({ startMs: end, endMs: durationMs });
  return result;
}

// Start near both ends, then fill the longest remaining gaps in the timeline if processing stops early.
function spread(windows) {
  if (windows.length < 3) return windows;
  const ordered = [windows[0], windows.at(-1)];
  const queue = [[0, windows.length - 1]];
  for (let i = 0; i < queue.length; i++) {
    const [start, end] = queue[i];
    if (end - start < 2) continue;
    const middle = Math.floor((start + end) / 2);
    ordered.push(windows[middle]);
    queue.push([start, middle], [middle, end]);
  }
  return ordered;
}

function pack(units, base = 0) {
  const parts = [[]];
  let used = base;
  for (const unit of units) {
    const size = JSON.stringify(unit).length + 1;
    if (used + size > MAX_TEXT_BATCH && parts.at(-1).length) { parts.push([]); used = base; }
    parts.at(-1).push(unit);
    used += size;
  }
  return parts;
}

function evidenceJobs(windows, name) {
  const primary = [], overflow = [];
  for (const window of spread(windows)) {
    const { index, frames, ocr, speech } = window;
    const visual = frames.map((frame, i) => ({ id: `V${index + 1}-${i + 1}`, location: `${name} · 画面 ${time(frame.timestampMs)}`,
      visual: true, framePage: i + 1, timestampMs: frame.timestampMs }));
    const text = [
      ...ocr.map((item, i) => ({ id: `T${index + 1}-${i + 1}`, location: `${name} · 画面文字 ${time(item.timestampMs)}`,
        evidenceType: 'ocr', timestampMs: item.timestampMs, text: item.ocrText })),
      ...speech.map((item, i) => ({ id: `A${index + 1}-${i + 1}`, location: `${name} · 口播 ${label(item)}`,
        evidenceType: 'speech', startMs: item.startMs, endMs: item.endMs, text: item.text })),
    ].sort((a, b) => (a.timestampMs ?? a.startMs) - (b.timestampMs ?? b.startMs));
    const [first, ...rest] = pack(text, JSON.stringify(visual).length);
    if (visual.length || first.length) primary.push({ window, frames, material: [...visual, ...first] });
    // Extra segments still get the same nearby visual context when available.
    for (const units of rest) overflow.push({ window, frames, material: [...visual, ...units] });
  }
  return [...primary, ...overflow];
}

export async function reviewVideo({ file, signal, event, reviewBatch, processVideo, speechEnabled = true }) {
  event('status', { stage: 'extract', message: `正在扫描 ${file.name} 的时间轴、识别画面文字${speechEnabled ? '与中文口播' : ''}…` });
  const mediaModule = process.platform === 'linux' ? './review-video-linux.mjs' : './review-video-media.mjs';
  const extract = processVideo ?? (await import(mediaModule)).processReviewVideo;
  let video;
  try { video = await extract(file.path, { signal: AbortSignal.any([signal, AbortSignal.timeout(175_000)]), transcribeAudio: speechEnabled }); }
  catch (error) {
    signal.throwIfAborted();
    if (error.code === 'VIDEO_TOO_LONG') throw failure(422, '视频时长超过 10 分钟。请截取所需片段后重新上传。');
    if (error.code === 'MEDIA_UNAVAILABLE') throw failure(503, '本机视频处理组件当前不可用。');
    if (error.name === 'TimeoutError' || error.code === 'MEDIA_TIMEOUT') throw failure(504, '本机读取视频超时。请降低分辨率或分段后重试。');
    throw failure(422, '未能读取视频。请检查文件是否损坏，或导出为 H.264 MP4 后重试。');
  }
  const { durationMs, hasAudio } = video;
  if (!Number.isSafeInteger(durationMs) || durationMs <= 0) throw failure(422, '无法读取视频时长。');
  if (durationMs > VIDEO_DURATION_MS) throw failure(422, '视频时长超过 10 分钟。');
  const point = n => Number.isSafeInteger(n) && n >= 0 && n < durationMs;
  const validRange = range => Number.isSafeInteger(range?.startMs) && Number.isSafeInteger(range?.endMs) && range.startMs >= 0 && range.endMs > range.startMs && range.endMs <= durationMs;
  const frames = [...new Map((video.frames ?? []).filter(frame => point(frame.timestampMs) && Buffer.isBuffer(frame.buffer))
    .map(frame => [frame.timestampMs, frame])).values()].sort((a, b) => a.timestampMs - b.timestampMs);
  const scan = union((video.scanCoverage ?? []).filter(validRange));
  const transcribed = union((video.speechCoverage ?? []).filter(validRange));
  const restoredText = [...frames, ...(video.ocrEvidence ?? [])].filter(item => point(item.timestampMs) && typeof item.ocrText === 'string' && item.ocrText.trim());
  const ocr = [...new Map(restoredText.map(item => [item.timestampMs, { timestampMs: item.timestampMs, ocrText: item.ocrText }])).values()]
    .sort((a, b) => a.timestampMs - b.timestampMs);
  const speech = (video.speechSegments ?? []).filter(segment => validRange(segment) && typeof segment.text === 'string' && segment.text.trim() &&
    transcribed.some(range => range.startMs <= segment.startMs && segment.endMs <= range.endMs));
  if (!frames.length && !scan.length && !speech.length && !ocr.length) throw failure(422, '视频中没有可审核的画面或口播。');

  const windows = Array.from({ length: Math.ceil(durationMs / WINDOW_MS) }, (_, index) => ({
    index, startMs: index * WINDOW_MS, endMs: Math.min(durationMs, (index + 1) * WINDOW_MS), frames: [], ocr: [], speech: [],
  }));
  for (const frame of frames) windows[Math.floor(frame.timestampMs / WINDOW_MS)].frames.push(frame);
  for (const item of ocr) windows[Math.floor(item.timestampMs / WINDOW_MS)].ocr.push(item);
  // Keep utterances intact; a cross-window utterance stays anchored to where it starts.
  for (const item of speech) windows[Math.floor(item.startMs / WINDOW_MS)].speech.push(item);

  const jobs = evidenceJobs(windows, file.name);
  const completed = [], checked = new Set();
  let cursor = 0, limited = false;
  const phase = AbortSignal.any([signal, AbortSignal.timeout(MODEL_PHASE_MS)]);
  async function worker() {
    while (!phase.aborted && !limited && cursor < jobs.length) {
      const jobIndex = cursor++;
      const { window, frames: batch, material } = jobs[jobIndex];
      event('status', { stage: 'model', message: `正在核对 ${label(window)} · 第 ${jobIndex + 1}/${jobs.length} 批证据…` });
      try {
        const pdf = batch.length ? await framesPdf(batch) : undefined;
        phase.throwIfAborted();
        const context = { window: { startMs: window.startMs, endMs: window.endMs }, signal: phase };
        let result;
        let submitted = material;
        try { result = await reviewBatch({ material, pdf, ...context }); }
        catch (error) {
          if (phase.aborted || error?.status === 429 || !pdf) throw error;
          submitted = material.filter(unit => !unit.visual);
          if (!submitted.length) throw error;
          result = await reviewBatch({ material: submitted, ...context });
        }
        for (const unit of submitted) checked.add(unit.id);
        completed.push({ jobIndex, result, batch: submitted === material ? batch : [] });
      } catch (error) {
        signal.throwIfAborted();
        if (error?.status === 429) limited = true;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(MODEL_CONCURRENCY, jobs.length) }, worker));
  signal.throwIfAborted();

  const findings = new Map(), manualChecks = new Set();
  const coverage = [], limitations = [];
  for (const { result, batch } of completed.sort((a, b) => a.jobIndex - b.jobIndex)) {
    const describeFrame = text => text.replace(/(?:PDF\s*)?第\s*(\d+)\s*页/giu, (reference, page) => {
      const frame = batch[Number(page) - 1];
      return frame ? `${time(frame.timestampMs)} 的画面` : reference;
    });
    for (const finding of result.findings) {
      if (misidentifiesFrameTransport(finding.observation) || misidentifiesFrameTransport(finding.suggestion)) {
        manualChecks.add(`${finding.location}，请在原视频中人工复核该证据。`);
        continue;
      }
      const normalized = { ...finding, observation: describeFrame(finding.observation), suggestion: describeFrame(finding.suggestion) };
      findings.set(JSON.stringify(normalized), normalized);
    }
    for (const check of result.manualChecks) {
      const sentences = check.match(/[^。！？\n]+[。！？]?/gu) ?? [];
      const relevant = sentences.filter(sentence => !misidentifiesFrameTransport(sentence) &&
        !/(?:没有|缺少|未提供|未收到)(?:可核对的|可核验的)?(?:口播内容|口播转写|口播音频|口播文字|音轨|音频)(?!字幕)|(?:口播|音轨|音频|转写)[^。！？]*(?:无法核对|无法核实)[：:]?[^。！？]*只有(?:静态)?(?:视频)?画面/u.test(sentence))
        .map(describeFrame).join('').trim();
      if (relevant) manualChecks.add(relevant);
    }
  }
  const items = [...new Map(jobs.flatMap(job => job.material).map(unit => [unit.id, unit])).values()];
  const reviewed = items.filter(unit => unit.visual && checked.has(unit.id));
  const textReviewed = items.filter(unit => unit.evidenceType === 'ocr' && checked.has(unit.id));
  const speechReviewed = items.filter(unit => unit.evidenceType === 'speech' && checked.has(unit.id));
  if (scan.length) {
    const cadence = video.scanStepMs === 1000 ? '（每 1 秒为一个取样区间）' : Number.isSafeInteger(video.scanStepMs) ? `（每 ${video.scanStepMs} 毫秒为一个取样区间）` : '';
    coverage.push(`本机画面扫描${cadence}：${labels(scan)}。`);
  }
  const unscanned = gaps(scan, durationMs);
  if (unscanned.length) coverage.push(`未完成本机画面扫描：${labels(unscanned)}。`);
  if (video.ocrFailures?.length) coverage.push(`画面文字识别失败的取样点：${video.ocrFailures.filter(point).sort((a, b) => a - b).map(time).join('、')}。`);
  if (reviewed.length) coverage.push(`已审核画面时间点：${reviewed.map(unit => unit.timestampMs).sort((a, b) => a - b).map(time).join('、')}。`);
  const missingVisual = items.filter(unit => unit.visual && !checked.has(unit.id));
  if (missingVisual.length) coverage.push(`未完成视觉审核的取证点：${missingVisual.map(unit => unit.timestampMs).sort((a, b) => a - b).map(time).join('、')}。`);
  const noVisual = windows.filter(window => !window.frames.length);
  if (noVisual.length) coverage.push(`没有可供模型精审的代表画面：${labels(union(noVisual))}。`);
  if (ocr.length) coverage.push(`模型核对已识别的画面文字：${textReviewed.length}/${ocr.length} 条。`);
  const skippedText = items.filter(unit => unit.evidenceType === 'ocr' && !checked.has(unit.id));
  if (skippedText.length) coverage.push(`未完成文字审核的取样点：${skippedText.map(unit => unit.timestampMs).sort((a, b) => a - b).map(time).join('、')}。`);

  if (hasAudio === false && video.audioTrackKnown !== false) coverage.push('视频无音轨，无口播可审核。');
  else {
    if (video.audioTrackKnown === false) coverage.push('本机未能确认音轨状态。');
    if (video.audioTrackCount > 1) coverage.push(`视频含 ${video.audioTrackCount} 条音轨；只处理首条，其他音轨未审核。`);
    if (transcribed.length) coverage.push(`完成本机中文语音识别处理（可能含静音）：${labels(transcribed)}。`);
    const speechGaps = gaps(transcribed, durationMs);
    if (speechGaps.length) coverage.push(`未完成语音识别处理或无音轨的区间：${labels(speechGaps)}。`);
    for (const [key, description] of [['audioFailures', '音轨提取失败'], ['speechFailures', '语音识别失败']]) {
      const failures = union((video[key] ?? []).filter(validRange));
      if (failures.length) coverage.push(`${description}：${labels(failures)}。`);
    }
    if (speechReviewed.length) coverage.push(`模型已核对中文口播转写 ${speechReviewed.length}/${speech.length} 条：${labels(union(speechReviewed))}。`);
    const missingSpeech = items.filter(unit => unit.evidenceType === 'speech' && !checked.has(unit.id));
    if (missingSpeech.length) coverage.push(`已转写但模型未核对：${labels(union(missingSpeech))}。`);
    if (!speechReviewed.length) coverage.push(`口播未审核：${time(0)}–${time(durationMs)}。${speech.length ? '模型未完成口播转写核对。' : '未取得可用于审核的中文转写结果。'}`);
    else coverage.push(`没有已审核转写证据的区间（可能含静音或未识别语音）：${labels(gaps(speechReviewed, durationMs)) || '无'}。`);
    manualChecks.add('请结合原声复核口播，尤其是无已审核转写证据、识别不清或非中文的部分。');
  }

  if (!checked.size) {
    for (const item of ocr.slice(0, 20)) manualChecks.add(`${time(item.timestampMs)} · 本机识别：${item.ocrText.slice(0, 240)}`);
    for (const item of speech.slice(0, 20)) manualChecks.add(`${label(item)} · 本机转写：${item.text.slice(0, 240)}`);
    limitations.push('模型未完成审核；本轮仅提供本机预检信息，不代表没有问题。');
  }
  if (limited) limitations.push('模型服务限流，保留已完成批次。');
  if (phase.aborted) limitations.push('达到模型审核时限，保留已完成批次。');
  if (video.partialStages?.length) {
    const stages = { scan: '画面扫描', frames: '代表画面', ocr: '画面文字', audio: '音轨提取', speech: '语音识别' };
    const pending = video.partialStages.map(stage => stages[stage]).filter(Boolean);
    if (pending.length) limitations.push(`本机部分处理未完成：${pending.join('、')}。`);
  }
  if (completed.some(({ result }) => result.partialRules)) limitations.push('各批包含全部必查规则及按相关性选取的其他规则。');
  limitations.push('本机按时间扫描，模型只查看取证点和识别出的文字，不逐帧检查。闪现画面、小字、识别错误及跨时段矛盾仍可能遗漏。');
  return {
    scope: `${file.name} · 时长 ${time(durationMs)}。按最多 30 秒分段核对；完成 ${reviewed.length}/${frames.length} 个代表画面的视觉审核、${textReviewed.length}/${ocr.length} 条画面文字及 ${speechReviewed.length}/${speech.length} 条口播转写的核对。`,
    findings: [...findings.values()].sort((a, b) => a.location.localeCompare(b.location)),
    manualChecks: [...manualChecks], coverage, limitations, preview: checked.size === 0,
    partial: true,
  };
}
