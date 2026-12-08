const endpoint = '/api/compress';
const deadlineGraceMs = 5_000;
const downloadMs = 305_000;
const phaseLabels = { upload: '正在上传…', download: '正在接收结果…' };
const formats = { pdf: 'PDF', pptx: 'PPTX', docx: 'DOCX', xlsx: 'XLSX', jpg: 'JPG / JPEG', png: 'PNG', webp: 'WebP' };
const attachment = /^attachment(?:\s*;|$)/i;
const positiveInteger = value => Number.isSafeInteger(value) && value > 0;

function startDownload({ url, name }) {
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.hidden = true;
  document.body.append(link);
  link.click();
  link.remove();
}

function releaseStage(token) {
  void fetch(`${endpoint}/stage`, {
    method: 'DELETE', credentials: 'same-origin', redirect: 'error', keepalive: true,
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }),
  }).catch(() => { /* The server will expire abandoned stages. */ });
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  const mib = bytes >= 1024 ** 2;
  return `${(bytes / (mib ? 1024 ** 2 : 1024)).toLocaleString('zh-CN', { maximumFractionDigits: 2 })} ${mib ? 'MiB' : 'KiB'}`;
}

function formatOf(filename) {
  const extension = filename.match(/\.([^.]+)$/)?.[1].toLowerCase();
  return extension === 'jpeg' ? 'jpg' : extension;
}

function downloadName(disposition, original) {
  const encoded = disposition.match(/;\s*filename\*=UTF-8'[^']*'([^;]+)/i)?.[1];
  let name;
  if (encoded) {
    try { name = decodeURIComponent(encoded.trim()); } catch { /* Use the plain filename. */ }
  }
  const plain = disposition.match(/;\s*filename=(?:"([^"\r\n]+)"|([^;]+))/i);
  name ||= plain?.[1] ?? plain?.[2]?.trim();
  if (name && !/[\\/\u0000-\u001f\u007f]/.test(name) && formatOf(name) === formatOf(original)) return name;
  return original.replace(/(\.[^.]+)$/, '-compressed$1');
}

export function initCompress(view) {
  const $ = id => view.querySelector(`#compress-${id}`);
  const form = $('form'), input = $('file'), dropZone = $('drop');
  const pick = $('pick'), remove = $('remove'), submit = $('submit'), cancel = $('cancel'), retry = $('retry');
  const modes = [...$('modes').querySelectorAll('[name="mode"]')];
  const [preserve] = modes;
  const legacyMode = modes.find(option => option.value === 'smaller');
  const modeHints = new Map(modes.map(({ value }) => [value, $(`${value}-help`).textContent]));
  const estimate = $('estimate'), targetSize = $('target-size'), targetUnit = $('target-unit');
  const download = $('download'), upload = $('upload'), progress = $('progress'), percent = $('percent');
  let active = false, capabilities, checking, file, stageToken, request, preview, result, dragDepth = 0;
  let saving = false;

  function currentOptions() {
    const mode = modes.find(option => option.checked).value;
    if (mode !== 'target') return { mode };
    // Round down so the submitted byte ceiling never exceeds the entered size.
    const targetBytes = Math.floor(targetSize.valueAsNumber * Number(targetUnit.value));
    const limit = file && capabilities?.get(formatOf(file.name));
    return positiveInteger(targetBytes) && targetBytes <= limit?.maxBytes ? { mode, targetBytes } : null;
  }

  function clearStage() {
    if (stageToken) releaseStage(stageToken);
    stageToken = undefined;
  }

  function report(message, error = false) {
    $('status').dataset.error = String(error);
    if ($('status').textContent !== message) $('status').textContent = message;
  }

  function render() {
    pick.disabled = !capabilities || Boolean(request);
    input.disabled = pick.disabled;
    pick.textContent = file ? '更换文件' : '选择文件';
    $('selection').hidden = !file;
    if (file) {
      $('filename').textContent = file.name;
      $('filesize').textContent = formatBytes(file.size);
    } else {
      $('filename').textContent = '';
      $('filesize').textContent = '';
    }
    remove.disabled = Boolean(request);
    $('modes').disabled = !file || Boolean(request);
    const limit = file && capabilities.get(formatOf(file.name));
    const modern = !capabilities || [...capabilities.values()].some(entry => entry.modes.includes('standard'));
    for (const option of modes) {
      option.closest('label').hidden = option !== preserve && (option === legacyMode ? modern : !modern);
      option.disabled = !limit?.modes.includes(option.value);
      $(`${option.value}-help`).textContent = file && option.disabled ? '此格式不支持此方式。' : modeHints.get(option.value);
    }
    $('preserve-label').textContent = modern ? '高画质' : '安全压缩';
    const targetSelected = modes.some(option => option.value === 'target' && option.checked);
    $('target-fields').hidden = !targetSelected;
    targetSize.disabled = !targetSelected;
    const options = currentOptions();
    const invalidTarget = targetSelected && !options && (targetSize.value !== '' || targetSize.validity.badInput);
    if (invalidTarget) targetSize.setAttribute('aria-invalid', 'true');
    else targetSize.removeAttribute('aria-invalid');
    const disabled = !file || Boolean(request) || !options;
    submit.disabled = disabled;
    estimate.hidden = !modern;
    estimate.disabled = disabled;
    $('target-note').textContent = limit
      ? `${invalidTarget ? '请输入有效大小（至少 1 B）' : '目标须大于零'}且不超过 ${formatBytes(limit.maxBytes)}。${invalidTarget ? '' : '过低的目标可能无法达到。'}`
      : '目标须大于零。过低的目标可能无法达到。';
    const phase = phaseLabels[request?.phase];
    submit.textContent = request?.action === 'run' ? phase ?? '正在压缩…' : '开始压缩';
    estimate.textContent = request?.action === 'estimate' ? phase ?? '正在估算…' : '估算大小';
    $('preview').hidden = !preview;
    if (preview) {
      const { estimatedBytes, lowerBytes, upperBytes, message } = preview;
      const range = lowerBytes !== upperBytes ? `（约 ${formatBytes(lowerBytes)}–${formatBytes(upperBytes)}）` : '';
      $('preview-size').textContent = `预计 ${formatBytes(estimatedBytes)}${range}`;
      $('preview-note').textContent = message || '估算仅供参考，以实际压缩结果为准。';
    }
    cancel.hidden = !request;
    upload.hidden = request?.phase !== 'upload';
    if (!request) {
      progress.removeAttribute('value');
      percent.textContent = '';
    }
    $('result').hidden = !result;
    download.hidden = !result?.url;
    if (result) {
      const { before, after } = result;
      const difference = Math.abs((1 - after / before) * 100);
      $('before').textContent = formatBytes(before);
      $('after').textContent = formatBytes(after);
      $('difference-label').textContent = after > before ? '体积增加' : '体积减少';
      $('savings').textContent = difference > 0 && difference < 0.1 ? '< 0.1%' : `${difference.toLocaleString('zh-CN', { maximumFractionDigits: 1 })}%`;
    }
    if (result?.url) {
      download.href = result.url;
      download.download = result.name;
    } else {
      download.removeAttribute('href');
      download.removeAttribute('download');
    }
  }

  function clearResult() {
    if (result?.url) URL.revokeObjectURL(result.url);
    result = undefined;
  }

  async function loadCapabilities() {
    if (capabilities || checking) return;
    const controller = new AbortController();
    checking = controller;
    const timeout = setTimeout(() => controller.abort(), 10_000);
    retry.hidden = true;
    const hint = $('formats');
    hint.textContent = '正在获取支持的文件格式…';
    report('');
    try {
      const response = await fetch(endpoint, { credentials: 'same-origin', redirect: 'error', signal: controller.signal });
      if (checking !== controller) return;
      if (response.status === 401) { location.replace('/'); return; }
      if (!response.ok) throw new Error();
      const data = await response.json();
      if (checking !== controller) return;
      if (!Array.isArray(data?.formats)) throw new Error();
      const limits = new Map();
      const items = [];
      for (const [format, label] of Object.entries(formats)) {
        if (!data.formats.includes(format)) continue;
        const { maxBytes, uploadMs, processMs, modes: supportedModes } = data.limits?.[format] ?? {};
        if (![maxBytes, uploadMs, processMs].every(positiveInteger)) throw new Error();
        const legacySupportsSmaller = ['pptx', 'docx', 'xlsx', 'jpg', 'webp'].includes(format);
        const legacyModes = legacySupportsSmaller ? ['preserve', 'smaller'] : ['preserve'];
        const availableModes = supportedModes ?? legacyModes;
        if (!Array.isArray(availableModes) || !availableModes.includes('preserve')) throw new Error();
        limits.set(format, { maxBytes, uploadMs, processMs, modes: availableModes });
        const item = document.createElement('li');
        const name = document.createElement('strong');
        name.textContent = label;
        item.append(name, ` ${formatBytes(maxBytes)}`);
        items.push(item);
      }
      if (!limits.size) throw new Error();
      input.accept = [...limits.keys()].flatMap(format => format === 'jpg' ? ['.jpg', '.jpeg'] : `.${format}`).join(',');
      $('limits').replaceChildren(...items);
      $('limits').hidden = false;
      hint.textContent = '每次压缩一个文件，各格式大小上限如下。';
      capabilities = limits;
    } catch {
      if (checking !== controller) return;
      hint.textContent = '暂时无法获取支持的文件格式。';
      report('连接压缩服务失败，请重新连接。', true);
      retry.hidden = false;
    } finally {
      clearTimeout(timeout);
      if (checking === controller) {
        checking = undefined;
        render();
      }
    }
  }

  function choose(files) {
    if (request || !capabilities || !files?.length) return;
    if (files.length !== 1) { report('每次只能压缩一个文件。', true); return; }
    const selected = files[0];
    const format = formatOf(selected.name);
    const limit = capabilities.get(format);
    if (!limit) {
      report(format === 'pdf' ? '当前服务暂不支持 PDF。' : '请从上方列出的格式中选择文件。', true);
      return;
    }
    if (!selected.size || selected.size > limit.maxBytes) {
      report(selected.size ? `${formats[format]} 文件超过 ${formatBytes(limit.maxBytes)}，请选择较小的文件。` : '文件为空，请选择其他文件。', true);
      return;
    }
    clearStage();
    file = selected;
    resetOptions();
  }

  function resetOptions() {
    preserve.checked = true;
    targetSize.value = '';
    targetUnit.selectedIndex = 0;
    clearFeedback();
  }

  function clearFeedback() {
    preview = undefined;
    clearResult();
    report('');
    render();
  }

  function finishCompression(job, { abort = false, message, error = false } = {}) {
    if (request !== job) return;
    const restoreFocus = active && document.activeElement === cancel;
    request = undefined;
    clearTimeout(job.timer);
    if (abort) job.xhr?.abort();
    if (message !== undefined) report(message, error);
    render();
    if (restoreFocus) (job.action === 'estimate' ? estimate : result?.url ? download : submit).focus();
  }

  function stopCompression() {
    if (request) finishCompression(request, { abort: true, message: `已取消${request.action === 'estimate' ? '估算' : '压缩'}。` });
  }

  function startCompression(action) {
    if (!active || !file || request || !capabilities) return;
    const options = currentOptions();
    const { uploadMs, processMs, modes: supportedModes } = capabilities.get(formatOf(file.name));
    if (!options || !supportedModes.includes(options.mode)) return;
    const submittedFile = file;
    const job = { action };
    const actionLabel = action === 'estimate' ? '估算' : '压缩';
    const moveFocus = document.activeElement === (action === 'estimate' ? estimate : submit);
    request = job;
    if (action === 'estimate') preview = undefined;
    else clearResult();
    send();
    if (moveFocus && request === job) cancel.focus();

    function fail(message = `${actionLabel}失败，请重试。`, abort = false) {
      finishCompression(job, { message, abort, error: true });
    }

    function phase(name, message, timeout, timeoutMessage) {
      clearTimeout(job.timer);
      job.phase = name;
      job.timer = setTimeout(() => fail(timeoutMessage, true), timeout);
      report(message);
      render();
    }

    function send() {
      const token = stageToken;
      const staging = action === 'estimate' && !token;
      const uploading = !token;
      const path = staging ? `${endpoint}/stage` : token ? `${endpoint}/${action}` : endpoint;
      const expectedUrl = new URL(path, location.href).href;
      const xhr = new XMLHttpRequest();
      job.xhr = xhr;
      let body;
      if (uploading) {
        body = new FormData();
        body.set('mode', staging ? 'preserve' : options.mode);
        body.set('file', submittedFile);
        if (!staging && options.targetBytes) body.set('targetBytes', String(options.targetBytes));
      } else {
        body = JSON.stringify({ token, ...options });
      }

      const current = () => request === job && job.xhr === xhr;
      const process = message => phase('process', message, processMs + deadlineGraceMs, `${actionLabel}处理超时，请重试。`);
      xhr.upload.addEventListener('progress', event => {
        if (!current() || !uploading || job.phase !== 'upload' || !event.lengthComputable || !event.total) return;
        const value = Math.min(100, Math.floor(100 * event.loaded / event.total));
        progress.value = value;
        percent.textContent = `${value}%`;
      });
      xhr.upload.addEventListener('load', () => {
        if (!current() || !uploading || job.phase !== 'upload') return;
        process(staging ? '上传完成，正在准备估算…' : '上传完成，正在压缩文件…');
      });
      xhr.addEventListener('readystatechange', () => {
        if (!current() || xhr.readyState !== 2 || xhr.responseURL !== expectedUrl || xhr.status < 200 || xhr.status >= 300) return;
        if (!attachment.test(xhr.getResponseHeader('Content-Disposition') ?? '')) return;
        phase('download', '压缩完成，正在接收结果…', downloadMs, '接收压缩结果超时，请检查网络后重试。');
      });
      xhr.addEventListener('error', () => {
        if (current()) fail('与压缩服务的连接中断，请重试。');
      });
      xhr.addEventListener('load', async () => {
        if (!current()) return;
        clearTimeout(job.timer);
        try {
          if (xhr.responseURL !== expectedUrl) throw new Error();
          if (xhr.status === 401) {
            finishCompression(job);
            location.replace('/');
            return;
          }
          if (token && xhr.status === 404 && !job.retried) {
            job.retried = true;
            stageToken = undefined;
            send();
            return;
          }
          const ok = xhr.status >= 200 && xhr.status < 300;
          const blob = xhr.response;
          if (/^application\/json\b/i.test(xhr.getResponseHeader('Content-Type') ?? '')) {
            const data = JSON.parse(await blob.text());
            if (!current()) {
              if (staging && ok && typeof data?.token === 'string') releaseStage(data.token);
              return;
            }
            const message = typeof data?.message === 'string' && data.message.trim() ? data.message : undefined;
            if (!ok) { fail(message); return; }
            if (staging) {
              if (typeof data?.token !== 'string' || !data.token) throw new Error();
              stageToken = data.token;
              send();
            } else if (action === 'estimate') {
              const { estimatedBytes, lowerBytes, upperBytes } = data;
              if (![estimatedBytes, lowerBytes, upperBytes].every(positiveInteger) || lowerBytes > estimatedBytes || estimatedBytes > upperBytes) throw new Error();
              preview = { estimatedBytes, lowerBytes, upperBytes, message };
              finishCompression(job, { message: '' });
            } else {
              if (data?.outcome !== 'unchanged') throw new Error();
              if (token) stageToken = undefined;
              result = { before: submittedFile.size, after: submittedFile.size };
              const targetNote = options.targetBytes
                ? submittedFile.size <= options.targetBytes ? '原文件已符合目标大小。' : '原文件仍超过目标大小。'
                : '';
              finishCompression(job, { message: message || `文件没有进一步缩小，请继续使用原文件。${targetNote}` });
            }
            return;
          }
          const disposition = xhr.getResponseHeader('Content-Disposition') ?? '';
          if (action !== 'run' || !ok || !attachment.test(disposition)) throw new Error();
          if (token) stageToken = undefined;
          const declaredSize = xhr.getResponseHeader('X-Compressed-Bytes') ?? xhr.getResponseHeader('Content-Length');
          const repaired = xhr.getResponseHeader('X-Repaired') === '1';
          const target = xhr.getResponseHeader('X-Target-Met');
          const missed = options.targetBytes && (target === '0' || (target === null && blob?.size > options.targetBytes));
          if (!blob?.size || (declaredSize !== null && Number(declaredSize) !== blob.size) || (!repaired && blob.size >= submittedFile.size)) throw new Error();
          const outcome = repaired ? '已修复文件。' : '压缩完成。';
          const targetNote = missed ? `结果仍超过目标 ${formatBytes(options.targetBytes)}。` : options.targetBytes ? '已达到目标大小。' : '';
          result = {
            before: submittedFile.size,
            after: blob.size,
            url: URL.createObjectURL(blob),
            blob,
            name: downloadName(disposition, submittedFile.name),
            summary: outcome + targetNote,
          };
          finishCompression(job, { message: result.summary + (missed ? '可手动下载。' : '已尝试自动下载；若未开始，请点击下方按钮。') });
          if (!missed) startDownload(result);
        } catch {
          if (current()) fail();
        }
      });
      try {
        xhr.open('POST', path);
        xhr.responseType = 'blob';
        if (uploading) {
          progress.removeAttribute('value');
          percent.textContent = '';
          phase('upload', '正在上传文件…', uploadMs + deadlineGraceMs, '上传超时，请检查网络后重试。');
        } else {
          xhr.setRequestHeader('Content-Type', 'application/json');
          process(`正在${actionLabel}文件…`);
        }
        xhr.send(body);
      } catch {
        fail();
      }
    }
  }

  form.addEventListener('submit', event => {
    event.preventDefault();
    startCompression('run');
  });
  estimate.addEventListener('click', () => startCompression('estimate'));

  pick.addEventListener('click', () => input.click());
  input.addEventListener('change', () => {
    choose(input.files);
    input.value = '';
  });
  remove.addEventListener('click', () => {
    clearStage();
    file = undefined;
    resetOptions();
    pick.focus();
  });
  $('modes').addEventListener('change', event => {
    if (event.target !== targetSize) clearFeedback();
  });
  targetSize.addEventListener('input', clearFeedback);
  download.addEventListener('click', async event => {
    if (!result?.url || typeof window.showSaveFilePicker !== 'function' || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    event.preventDefault();
    if (saving) return;
    const selected = result;
    saving = true;
    let writer;
    try {
      // The picker must be called directly from the user's click, before awaiting anything.
      const handle = await window.showSaveFilePicker({ suggestedName: selected.name });
      writer = await handle.createWritable();
      await writer.write(selected.blob);
      await writer.close();
      if (result === selected && !request) report(`${selected.summary}文件已保存。`);
    } catch (error) {
      if (writer) await writer.abort().catch(() => {});
      if ((writer || error?.name !== 'AbortError') && result === selected) startDownload(selected);
    } finally {
      saving = false;
    }
  });
  cancel.addEventListener('click', stopCompression);
  retry.addEventListener('click', loadCapabilities);

  const hasFiles = event => event.dataTransfer?.types.includes('Files');
  function resetDrag() {
    dragDepth = 0;
    delete dropZone.dataset.dragging;
  }
  dropZone.addEventListener('dragenter', event => {
    if (!active || !hasFiles(event) || pick.disabled) return;
    dragDepth += 1;
    dropZone.dataset.dragging = '';
  });
  dropZone.addEventListener('dragleave', () => {
    if (dragDepth) dragDepth -= 1;
    if (!dragDepth) resetDrag();
  });
  window.addEventListener('dragover', event => {
    if (!active || !hasFiles(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = !pick.disabled && dropZone.contains(event.target) ? 'copy' : 'none';
  });
  window.addEventListener('drop', event => {
    if (!active || !hasFiles(event)) return;
    event.preventDefault();
    resetDrag();
    if (dropZone.contains(event.target)) choose(event.dataTransfer.files);
  });

  function deactivate() {
    active = false;
    checking?.abort();
    checking = undefined;
    resetDrag();
    stopCompression();
    clearStage();
  }
  window.addEventListener('pagehide', () => {
    deactivate();
    clearResult();
    render();
  });
  return {
    activate() { active = true; void loadCapabilities(); },
    deactivate,
  };
}
