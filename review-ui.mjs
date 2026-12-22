import { FILE_BYTES as MAX_ATTACHMENT, MAX_FILES, VIDEO_BYTES as MAX_VIDEO, VIDEO_NAME as VIDEO } from './review-limits.mjs';
import { readSse } from './sse.mjs';
import { openReviewHistory } from './review-history.mjs';

const MAX_TEXT = 4000;
const PDF = /\.pdf$/i;
const HOLD_TIME = 15 * 60 * 1000;
const DOCUMENT = /\.(docx|xlsx|pptx|pdf)$/i;
const IMAGE = /\.(png|jpe?g|webp)$/i;
const MAX_VIDEO_RESPONSE = 2_000_000;
const UPLOAD_TIMEOUT = 430_000;
const REVIEW_TIMEOUT = 500_000;
const TEXT_LIST = value => Array.isArray(value) && value.every(item => typeof item === 'string');
const FINDING_FIELDS = ['severity', 'location', 'observation', 'suggestion', 'basis'];
const SEVERITY = new Map([['严重', 'high'], ['一般', 'medium'], ['建议', 'low'], ['high', 'high'], ['medium', 'medium'], ['low', 'low']]);
const fileMetadata = file => ({ name: file.name, size: file.size, type: file.type, lastModified: file.lastModified });
const sameFile = (a, b) => a.name === b.name && a.size === b.size && a.lastModified === b.lastModified;
const sameFiles = (a, b) => a.length === b.length && a.every((file, index) => sameFile(file, b[index]));
const chars = text => Array.from(text);
const lastUser = session => session.messages.findLast(message => message.role === 'user');
const resultKeys = ['version', 'versionChanged', 'scope', 'coverage', 'limitations', 'findings', 'manualChecks'];
const newId = () => globalThis.crypto.randomUUID();
const date = new Intl.DateTimeFormat('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function button(text, className) {
  const node = element('button', text, className);
  node.type = 'button';
  return node;
}

// XHR supplies upload progress. Adapt its incremental response text to the shared SSE reader.
function uploadVideo(url, body, signal, onProgress, onUploaded) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const expectedUrl = new URL(url, location.href).href;
    const encoder = new TextEncoder();
    let stream, offset = 0, settled = false, responseStarted = false;

    function close(error, abort = false) {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      if (error) {
        if (responseStarted) stream.error(error);
        else reject(error);
      }
      if (abort) xhr.abort();
    }

    function onAbort() { close(signal.reason, true); }

    function receive(done) {
      if (settled || !xhr.status) return;
      if (xhr.responseURL !== expectedUrl || xhr.responseText.length > MAX_VIDEO_RESPONSE) {
        close(new Error('Invalid video review response'), true);
        return;
      }
      const ok = xhr.status >= 200 && xhr.status < 300;
      if (!ok) {
        if (!done) return;
        close();
        resolve({ ok, status: xhr.status, json: async () => JSON.parse(xhr.responseText) });
        return;
      }
      if (!responseStarted) {
        const headers = new Headers({ 'Content-Type': xhr.getResponseHeader('Content-Type') || '' });
        if (!/^text\/event-stream\b/i.test(headers.get('Content-Type'))) {
          close(new Error('No video review stream'), true);
          return;
        }
        const responseBody = new ReadableStream({
          start(controller) { stream = controller; },
          cancel() { close(undefined, true); },
        });
        responseStarted = true;
        resolve({ ok, status: xhr.status, headers, body: responseBody });
      }
      // Avoid re-encoding half of a supplementary character at a progress boundary.
      const available = xhr.responseText.slice(offset);
      const chunk = done ? available : available.replace(/[\uD800-\uDBFF]$/, '');
      if (chunk) {
        offset += chunk.length;
        stream.enqueue(encoder.encode(chunk));
      }
      if (done) {
        close();
        stream.close();
      }
    }

    if (signal.aborted) { reject(signal.reason); return; }
    xhr.open('POST', url);
    xhr.setRequestHeader('Accept', 'text/event-stream');
    xhr.upload.addEventListener('progress', onProgress);
    xhr.upload.addEventListener('load', onUploaded);
    xhr.addEventListener('progress', () => receive(false));
    xhr.addEventListener('load', () => {
      if (!xhr.status) close(new Error('No video review response'));
      else receive(true);
    });
    xhr.addEventListener('error', () => close(new Error('Video review connection failed')));
    xhr.addEventListener('abort', () => close(new Error('Video review connection closed')));
    signal.addEventListener('abort', onAbort, { once: true });
    try { xhr.send(body); }
    catch (error) { close(error, true); }
  });
}

function readResult(data) {
  if (!data || typeof data.version !== 'string' || typeof data.versionChanged !== 'boolean' ||
      typeof data.scope !== 'string' || (data.coverage !== undefined && !TEXT_LIST(data.coverage)) || !TEXT_LIST(data.limitations) || !TEXT_LIST(data.manualChecks) ||
      !Array.isArray(data.findings) || !data.findings.every(finding => finding && FINDING_FIELDS.every(field => typeof finding[field] === 'string'))) {
    throw new Error('Invalid review result');
  }
  return { ...Object.fromEntries(resultKeys.map(key => [key, key === 'findings'
    ? data.findings.map(finding => Object.fromEntries(FINDING_FIELDS.map(field => [field, finding[field]])))
    : data[key]])), preview: data.preview === true, partial: data.partial === true };
}

function listBlock(title, items) {
  const block = element('section', null, 'result-section');
  block.append(element('h4', title));
  if (!items.length) block.append(element('p', '无'));
  else {
    const list = element('ul');
    for (const item of items) list.append(element('li', item));
    block.append(list);
  }
  return block;
}

function resultBlock(result, video) {
  const block = element('section', null, 'review-result');
  const previewTitle = video ? '视频预检（未进行模型审核）' : 'OCR 预检（未进行模型审核）';
  block.append(element('h3', result.preview ? previewTitle : result.partial ? '部分审核结果' : '审核结果'));
  const version = element('p', result.version ? `审核标准版本：${result.version}` : '审核标准版本未提供', 'result-version');
  if (!result.preview) block.append(version);
  if (result.versionChanged) block.append(element('p', '审核标准已更新，本轮结果依据上方所示版本。', 'review-notice'));
  const scope = element('section', null, 'result-section');
  scope.append(element('h4', '审核范围'), element('p', result.scope));
  block.append(scope);
  if (result.coverage?.length) block.append(listBlock('扫描与审核覆盖', result.coverage));
  block.append(listBlock('审核限制', result.limitations));
  const findings = element('section', null, 'result-section');
  findings.append(element('h4', `审核发现 · ${result.findings.length}`));
  if (!result.findings.length) findings.append(element('p', result.preview
    ? (video ? '预检报告视频处理范围。请查看审核限制和人工核对项。' : '预检只报告页码覆盖，不生成审核意见。')
    : '本轮未列出问题；请结合审核限制和人工核对项复核。'));
  for (const finding of result.findings) {
    const card = element('article', null, 'review-finding');
    const heading = element('h5');
    const severity = element('span', finding.severity, 'review-severity');
    severity.dataset.level = SEVERITY.get(finding.severity) || 'info';
    heading.append(severity, element('span', finding.location || '位置未注明'));
    const details = element('dl');
    for (const [label, value] of [['发现', finding.observation], ['建议', finding.suggestion], ['依据', finding.basis]]) {
      details.append(element('dt', label), element('dd', value || '未注明'));
    }
    card.append(heading, details);
    findings.append(card);
  }
  block.append(findings, listBlock('人工核对', result.manualChecks));
  return block;
}

// Include complete recent turns only. A failed request is not conversation context.
function historyFor(messages) {
  const history = [];
  let remaining = 10_000;
  for (let i = messages.length - 1; i > 0 && history.length < 6; i--) {
    const assistant = messages[i], user = messages[i - 1];
    if (assistant.role !== 'assistant' || user.role !== 'user') continue;
    const userText = user.text || (user.files.length ? '请审核附件。' : '');
    const turnLength = userText.length + assistant.text.length;
    if (turnLength > remaining && history.length) break;
    const assistantText = assistant.text.slice(0, remaining - userText.length).replace(/[\uD800-\uDBFF]$/, '');
    history.unshift({ role: 'user', text: userText }, { role: 'assistant', text: assistantText });
    remaining -= userText.length + assistantText.length;
    i--;
  }
  return history;
}

export function initReview({ isLocal, onSelect, toast, noticeText }) {
  const $ = name => document.getElementById(`review-${name}`);
  const [form, text, filesInput, submit, retry, status] = ['form', 'text', 'files', 'submit', 'retry', 'status'].map($);
  const messages = $('messages'), sessionsList = $('sessions');
  const selected = $('selected-files'), formInput = text.parentElement;
  const desktop = matchMedia('(width > 760px)');
  const activity = element('p', null, 'review-activity');
  activity.setAttribute('role', 'status');
  activity.hidden = true;

  function syncLayout() {
    const focusedIndex = Array.from(selected.children).indexOf(document.activeElement?.parentElement);
    if (desktop.matches && selected.nextElementSibling !== formInput) formInput.before(selected);
    if (!desktop.matches && formInput.nextElementSibling !== selected) formInput.after(selected);
    renderMessages();
    renderComposer();
    if (focusedIndex >= 0) selected.children[focusedIndex]?.querySelector('button')?.focus({ preventScroll: true });
  }
  desktop.addEventListener('change', syncLayout);
  const endpoint = '/api/review';
  const originalFormats = filesInput.accept;
  const videoAllowed = () => desktop.matches && capabilities?.video === true;
  const maxVideo = () => Number.isSafeInteger(capabilities?.videoMaxBytes) ? capabilities.videoMaxBytes : MAX_VIDEO;
  const videoLimitLabel = () => `${maxVideo() / 1024 ** 2} MiB`;
  const sessions = new Map(), working = new Map();
  let current, database, pending, probing = false, capabilities, bookletCapabilities, boot, generation = 0;
  const isBooklet = files => (isLocal || capabilities?.directPdf === true) && files.length === 1 && PDF.test(files[0].name) && (capabilities?.enabled === false || capabilities?.directPdf === true);
  let timestamp = 0;
  const unsaved = new Set();
  let writes = Promise.resolve();

  function storageNotice(message) {
    $('storage').textContent = noticeText(message);
    $('storage').hidden = false;
  }

  function showSettings() {
    const message = capabilities?.enabled === false ? (videoAllowed() ? '常规审核尚未配置。可提交视频。' : isLocal && bookletCapabilities?.enabled !== false ? '正式审核尚未配置。可选一个不超过 100 MiB 的 PDF，仅做本机 OCR 预检。' : '审核标准尚未配置，当前无法提交审核。')
        : capabilities?.images === false ? `当前未启用图片审核，可提交文本和文档${videoAllowed() ? '或视频' : ''}。` : '';
    $('settings').textContent = noticeText(message);
    $('settings').hidden = !message;
  }

  async function checkSettings(force = false) {
    if (probing || (!force && capabilities)) return;
    probing = true;
    try {
      const response = await fetch(endpoint, { credentials: 'same-origin', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(8000) });
      if (response.status === 401) { location.replace('/'); return; }
      if (!response.ok) return;
      const data = await response.json();
      if (typeof data.enabled === 'boolean' && typeof data.images === 'boolean') capabilities = data;
      showSettings();
      renderComposer();
      if (isLocal && !bookletCapabilities) {
        void fetch(`${endpoint}/booklet`, { cache: 'no-store', signal: AbortSignal.timeout(24_000) })
          .then(response => response.ok ? response.json() : null)
          .then(data => { if (data && typeof data.enabled === 'boolean') { bookletCapabilities = data; showSettings(); renderComposer(); } })
          .catch(() => {});
      }
    } catch { /* POST still works when capability discovery is temporarily unavailable. */ }
    finally { probing = false; }
  }

  function state(id) {
    if (!working.has(id)) working.set(id, { draft: '', cache: [], expected: lastUser(sessions.get(id))?.files || [], sentFiles: true, stage: '', message: '', error: false });
    return working.get(id);
  }

  function clearFiles(work) {
    clearTimeout(work.timer);
    work.cache = [];
    work.filesRevision = (work.filesRevision ?? 0) + 1;
  }

  function retainFiles(work, files) {
    clearFiles(work);
    work.cache = files;
    if (!files.length) return;
    work.timer = setTimeout(() => {
      clearFiles(work);
      if (current && working.get(current) === work) renderComposer();
    }, HOLD_TIME);
  }

  function forget(id) {
    const work = working.get(id);
    if (work) {
      const request = work.request;
      work.request = undefined;
      if (pending?.id === id) pending = undefined;
      request?.abort();
      clearFiles(work);
    }
    working.delete(id);
    sessions.delete(id);
    unsaved.delete(id);
  }

  function persist(session) {
    if (!database) return;
    const record = { id: session.id, updated: session.updated, revision: newId(), messages: structuredClone(session.messages) };
    // Serialize local mutations; IndexedDB also checks revision and clear generation across tabs.
    writes = writes.then(async () => {
      if (!sessions.has(record.id)) return;
      const outcome = await database.save(record, session.revision, generation);
      if (!sessions.has(record.id)) return;
      if (outcome === 'saved') {
        session.revision = record.revision;
        unsaved.delete(record.id);
        if (!unsaved.size) $('storage').hidden = true;
      } else {
        unsaved.add(record.id);
        storageNotice(outcome === 'full'
          ? '历史已达 30 段对话或 5 MiB 上限。旧记录未删除，本次更新仅在此页保留。请清理不需要的历史后继续。'
          : '此历史可能已在另一个标签页更改或清除，本次更新仅在此页保留。刷新可重新读取历史。');
      }
    }).catch(() => storageNotice('无法保存审核历史，当前内容仅在此页面保留。'));
  }

  function titleFor(session) {
    const first = session.messages.find(message => message.role === 'user');
    const title = first?.text.trim().replace(/\s+/g, ' ') || first?.files[0]?.name || '新建对话';
    const letters = chars(title);
    return letters.length > 30 ? `${letters.slice(0, 30).join('')}…` : title;
  }

  function renderSidebar() {
    const activeElement = document.activeElement;
    const focusedId = activeElement?.dataset.session;
    const focusedAction = activeElement?.dataset.action;
    let replacement;
    const records = [...sessions.values()].filter(session => session.messages.length).sort((a, b) => b.updated - a.updated);
    sessionsList.replaceChildren();
    sessionsList.hidden = records.length === 0;
    for (const session of records) {
      const title = titleFor(session);
      const row = element('li', null, 'session-row');
      const select = button(null, 'session-select');
      select.append(element('span', title, 'session-title'), element('small', date.format(session.updated)));
      if (session.id === current) select.setAttribute('aria-current', 'true');
      select.addEventListener('click', () => { selectSession(session.id); onSelect(); });
      const remove = button('×', 'session-delete');
      remove.setAttribute('aria-label', `删除对话：${title}`);
      remove.title = '删除对话';
      remove.addEventListener('click', () => {
        if (!window.confirm('确定删除这段审核对话？此操作无法撤销。')) return;
        forget(session.id);
        if (database) writes = writes.then(() => database.remove(session.id)).catch(() => storageNotice('无法从浏览器删除历史，请重试或清理站点数据。'));
        if (session.id === current) newSession();
        else { renderSidebar(); renderComposer(); }
        $('new').focus();
      });
      for (const [node, action] of [[select, 'open'], [remove, 'remove']]) {
        node.dataset.session = session.id;
        node.dataset.action = action;
        if (focusedId === session.id && focusedAction === action) replacement = node;
      }
      row.append(select, remove);
      sessionsList.append(row);
    }
    if (focusedId) (replacement || $('new')).focus({ preventScroll: true });
  }

  function renderMessages() {
    const session = sessions.get(current);
    if (!session) return;
    messages.replaceChildren();
    const empty = session.messages.length === 0;
    $('view').classList.toggle('review-idle', empty);
    messages.hidden = empty;
    if (empty) return;
    let video = false;
    const work = state(current);
    const activeTurn = desktop.matches && work.request ? session.messages.at(-1) : null;
    for (const message of session.messages) {
      const item = element('article', null, `review-message review-message-${message.role}`);
      if (message.role === 'assistant') item.append(resultBlock(message.result, video));
      else {
        video = message.files.some(file => VIDEO.test(file.name));
        item.append(element('h3', '你'));
        if (message.text) item.append(element('p', message.text));
        if (message.files.length) {
          const fileList = element('ul', null, 'review-message-files');
          for (const file of message.files) fileList.append(element('li', file.name));
          item.append(fileList);
        }
        if (message.outcome === 'incomplete' && message !== activeTurn) item.append(element('p', '此轮未完成', 'review-incomplete'));
      }
      messages.append(item);
    }
    messages.append(activity);
    renderActivity();
  }

  function renderActivity() {
    if (!current) return;
    const work = state(current);
    const message = desktop.matches && work.request ? work.message : '';
    activity.hidden = !message;
    activity.dataset.stage = work.stage;
    const display = noticeText(message);
    if (activity.textContent !== display) activity.textContent = display;
  }

  function validateFiles(files) {
    const videos = files.filter(file => VIDEO.test(file.name));
    const allowVideo = videoAllowed();
    if (desktop.matches && videos.length && !allowVideo) return '当前审核服务未启用视频，请移除视频后重试。';
    if (allowVideo && videos.length > 1) return '每次只能审核一个视频。请移除已添加的视频再更换。';
    if (allowVideo && videos.some(file => file.size > maxVideo())) return `视频不能超过 ${videoLimitLabel()}。请压缩或剪短后再上传。`;
    if (files.some(file => (!allowVideo || !VIDEO.test(file.name)) && file.size > MAX_ATTACHMENT)) return '单个附件不能超过 100 MiB。请压缩或分拆后再上传。';
    if (isBooklet(files)) return !files[0].size ? '不能上传空文件。' : bookletCapabilities?.enabled === false ? '当前本机没有可用的逐页 PDF 处理能力。' : '';
    if (files.length > MAX_FILES) return '最多上传 5 个附件。';
    if (files.some(file => !DOCUMENT.test(file.name) && !IMAGE.test(file.name) && !(allowVideo && VIDEO.test(file.name)))) return '含有不支持的附件格式。';
    if (files.some(file => !file.size)) return '不能上传空文件。';
    if (capabilities?.images === false && files.some(file => IMAGE.test(file.name))) return '审核服务未启用图片，请移除图片后重试。';
    return '';
  }

  function renderComposer() {
    const allowVideo = videoAllowed();
    const attach = $('attach'), videoHint = $('video-hint');
    filesInput.accept = allowVideo ? `${originalFormats},.mp4,.mov` : originalFormats;
    videoHint.hidden = !allowVideo;
    if (allowVideo) {
      videoHint.textContent = noticeText(`可选择或拖入一个 MP4 / MOV，最大 ${videoLimitLabel()}、10 分钟${capabilities.videoSpeech === false ? '。当前仅审核画面和画面文字。' : ''}`);
      attach.setAttribute('aria-describedby', videoHint.id);
    }
    else attach.removeAttribute('aria-describedby');
    if (!allowVideo) delete form.dataset.dragging;
    if (!current) return;
    const work = state(current), session = sessions.get(current), busy = Boolean(work.request);
    if (text.value !== work.draft) text.value = work.draft;
    const length = chars(work.draft).length;
    $('count').textContent = `${length.toLocaleString('en-US')} / 4,000`;
    $('count').dataset.error = String(length > MAX_TEXT);
    text.readOnly = busy;
    $('attach').disabled = filesInput.disabled = busy;
    $('clear-files').disabled = busy;
    const draftFiles = desktop.matches && work.sentFiles ? [] : work.cache;
    const missing = !work.cache.length && work.expected.length > 0 && (!desktop.matches || !work.sentFiles);
    if (selected.dataset.revision !== String(work.filesRevision ?? 0) || selected.dataset.busy !== String(busy) || selected.dataset.session !== current || selected.dataset.desktop !== String(desktop.matches)) {
      selected.replaceChildren();
      for (const [index, file] of draftFiles.entries()) {
        const item = element('li');
        const remove = button('×', 'attachment-remove');
        remove.setAttribute('aria-label', `移除附件：${file.name}`);
        remove.disabled = busy;
        remove.addEventListener('click', () => {
          const remaining = work.cache.filter((_, i) => i !== index);
          retainFiles(work, remaining);
          work.expected = remaining.map(fileMetadata);
          work.message = '';
          renderComposer();
          $('attach').focus();
        });
        item.append(element('span', file.name), remove);
        selected.append(item);
      }
      selected.dataset.revision = String(work.filesRevision ?? 0);
      selected.dataset.busy = String(busy);
      selected.dataset.session = current;
      selected.dataset.desktop = String(desktop.matches);
    }
    selected.hidden = !draftFiles.length;
    $('reupload').hidden = !missing;
    $('reupload-text').textContent = missing ? noticeText(`附件原件不再可用：${work.expected.map(file => file.name).join('、')}。继续审核这些文件前请重新上传。`) : '';
    const otherPending = pending && !busy;
    const blocked = files => capabilities?.enabled === false && !isBooklet(files) && !(videoAllowed() && files.some(file => VIDEO.test(file.name)));
    const disabled = Boolean(pending) || blocked(work.cache);
    const invalidFiles = validateFiles(draftFiles);
    submit.disabled = !pending && (blocked(draftFiles) || Boolean(missing || invalidFiles) || length > MAX_TEXT || (!work.draft.trim() && !draftFiles.length));
    submit.dataset.running = String(Boolean(pending));
    const actionLabel = otherPending ? '停止另一对话的审核' : pending ? '停止审核' : '发送审核';
    submit.setAttribute('aria-label', actionLabel);
    submit.title = actionLabel;
    const last = session.messages.at(-1);
    const failed = last?.role === 'user' && last.outcome === 'incomplete';
    retry.hidden = busy || !failed;
    const retryFilesMatch = failed && sameFiles(last.files, work.cache);
    retry.disabled = disabled || !retryFilesMatch || Boolean(validateFiles(work.cache));
    const needsRetryFiles = failed && last.files.length && !retryFilesMatch;
    const formMessage = desktop.matches && (busy || work.feedback === work.message) ? '' : work.message;
    const message = otherPending ? '另一段对话正在审核，完成或取消后可发送。'
      : formMessage || invalidFiles || (needsRetryFiles ? '重试原请求需重新选择原附件，也可发送新的审核要求。' : '');
    const error = Boolean(work.error && work.message || invalidFiles);
    if (status.textContent !== message) {
      status.textContent = message;
      if (message) toast(message, error);
    }
    status.dataset.error = String(error);
    if (work.stage) status.dataset.stage = work.stage;
    else delete status.dataset.stage;
    const progress = $('upload-progress');
    progress.hidden = !desktop.matches || work.stage !== 'uploading-video';
    if (!progress.hidden && work.uploadPercent != null) progress.value = work.uploadPercent;
    else progress.removeAttribute('value');
  }

  function selectSession(id) {
    const previous = current;
    current = id;
    toast('');
    if (previous && sessions.get(previous)?.messages.length === 0 && !working.get(previous)?.draft && !working.get(previous)?.cache.length) forget(previous);
    renderSidebar();
    renderMessages();
    renderComposer();
  }

  function newSession() {
    const id = newId();
    sessions.set(id, { id, updated: Date.now(), messages: [] });
    selectSession(id);
  }

  async function initialize() {
    $('new').disabled = true;
    try {
      database = await openReviewHistory();
      const snapshot = await database.list();
      generation = snapshot.generation;
      for (const record of snapshot.records) sessions.set(record.id, record);
    } catch {
      database = undefined;
      storageNotice('浏览器无法启用审核历史，刷新后将丢失当前对话。');
    }
    newSession();
    $('new').disabled = false;
  }

  function updateSession(session) {
    timestamp = Math.max(Date.now(), timestamp + 1);
    session.updated = timestamp;
    persist(session);
  }

  function cancelRequest() {
    if (!pending) return;
    const { id, request } = pending;
    const work = state(id);
    work.request = pending = undefined; // Invalidate before abort so late SSE cannot render or persist.
    request.abort();
    work.stage = '';
    work.message = work.feedback = '审核已停止，可以重试。';
    work.error = false;
    if (id !== current) {
      const visibleWork = state(current);
      visibleWork.message = '另一段对话的审核已停止。';
      visibleWork.error = false;
    }
    if (id === current && desktop.matches) renderMessages();
    renderComposer();
    toast(id === current ? work.message : state(current).message);
    if (id !== current) text.focus();
    else (retry.disabled ? $('attach') : retry).focus();
  }

  async function run(isRetry) {
    if (!current || pending || (isRetry ? retry.disabled : submit.disabled)) return;
    toast('');
    const id = current, work = state(id), session = sessions.get(id);
    const request = new AbortController();
    const headers = { Accept: 'text/event-stream' };
    const previousVersion = session.messages.findLast(message => message.role === 'assistant')?.result.version;
    // Sent files stay in the short-lived cache for retry, outside the desktop draft.
    const files = !isRetry && desktop.matches && work.sentFiles ? [] : work.cache;
    const outgoing = isRetry ? session.messages.at(-1) : {
      role: 'user', text: work.draft.trim(), files: files.map(fileMetadata), outcome: 'incomplete',
    };
    const history = historyFor(isRetry ? session.messages.slice(0, -1) : session.messages);
    const meta = { text: outgoing.text, history };
    if (previousVersion) meta.previousVersion = previousVersion;
    const video = videoAllowed() && files.some(file => VIDEO.test(file.name));
    const booklet = isBooklet(files);
    const body = new FormData();
    body.append('meta', JSON.stringify(meta));
    for (const file of files) body.append('files', file);
    work.expected = outgoing.files;
    work.sentFiles = true;
    retainFiles(work, files);
    work.request = request;
    pending = { id, request };
    work.stage = video ? 'uploading-video' : 'connecting';
    work.message = video ? '正在上传视频及附件…' : '正在连接审核服务…';
    work.uploadPercent = undefined;
    work.feedback = '';
    work.error = false;
    if (!isRetry) {
      session.messages.push(outgoing);
      work.draft = '';
    }
    updateSession(session);
    renderSidebar();
    renderMessages();
    renderComposer();
    if (desktop.matches) activity.scrollIntoView({ block: 'nearest' });
    submit.focus({ preventScroll: true });
    const alive = () => work.request === request && sessions.has(id);
    const visible = () => current === id;
    let failure = '未能完成审核，请重试。';
    let timeout = setTimeout(() => request.abort(), video ? UPLOAD_TIMEOUT : REVIEW_TIMEOUT);
    const onUploaded = () => {
      if (!alive()) return;
      clearTimeout(timeout);
      timeout = setTimeout(() => request.abort(), REVIEW_TIMEOUT);
      if (work.stage !== 'uploading-video') return;
      work.stage = 'processing-video';
      work.message = '附件已上传，正在等待视频审核…';
      if (visible()) {
        renderActivity();
        renderComposer();
      }
    };
    const onProgress = event => {
      if (!alive() || work.stage !== 'uploading-video' || !event.lengthComputable || !event.total) return;
      const percent = Math.floor(Math.min(100, 100 * event.loaded / event.total));
      if (work.uploadPercent === percent) return;
      work.uploadPercent = percent;
      if (visible() && desktop.matches) $('upload-progress').value = percent;
    };
    try {
      const response = await (video
        ? uploadVideo(`${endpoint}/video`, body, request.signal, onProgress, onUploaded)
        : fetch(booklet ? `${endpoint}/booklet` : endpoint, { method: 'POST', headers, body, signal: request.signal, credentials: 'same-origin', redirect: 'error' }));
      if (!alive()) return;
      request.signal.throwIfAborted();
      if (response.status === 401) { location.replace('/'); return; }
      if (!response.ok) {
        const payload = await response.json().catch(() => null);
        if (typeof payload?.message === 'string' && payload.message) failure = payload.message;
        else if (response.status === 401) failure = '审核访问密码不正确。';
        throw new Error('HTTP review error');
      }
      if (!response.body || !/^text\/event-stream\b/i.test(response.headers.get('Content-Type') || '')) throw new Error('No review stream');
      let result;
      for await (const { event, data } of readSse(response.body)) {
        if (!alive() || request.signal.aborted) break;
        if (!['status', 'error', 'done'].includes(event)) continue;
        const payload = JSON.parse(data);
        if (event === 'status') {
          if (typeof payload.stage === 'string') work.stage = payload.stage;
          if (typeof payload.message === 'string') work.message = payload.message;
          if (visible()) {
            renderActivity();
            renderComposer();
          }
        } else if (event === 'error') {
          if (typeof payload.message === 'string' && payload.message) failure = payload.message;
          throw new Error('Review service error');
        } else {
          result = readResult(payload);
          break;
        }
      }
      if (!alive()) return;
      if (!result || request.signal.aborted) throw new Error('Review stream ended before completion');
      delete outgoing.outcome;
      session.messages.push({ role: 'assistant', text: JSON.stringify(result), result });
      const completion = result.preview ? (video ? '本机视频预检完成' : '本机 OCR 预检完成') : result.partial ? (video ? '部分内容完成审核，请查看审核范围' : '部分页面完成审核，请查看覆盖范围') : '审核完成';
      work.message = desktop.matches ? '' : completion;
      if (visible()) toast(completion);
      updateSession(session);
    } catch {
      if (alive()) {
        work.message = work.feedback = request.signal.aborted ? '审核已超时，请重试。' : failure;
        work.error = true;
        if (visible()) toast(work.message, true);
      }
    } finally {
      clearTimeout(timeout);
      if (alive()) {
        work.request = pending = undefined;
        work.stage = '';
        const restoreFocus = document.activeElement === submit;
        if (visible()) {
          renderMessages();
          if (!work.error) messages.querySelector('.review-message:last-of-type')?.scrollIntoView({ block: 'nearest' });
        }
        renderComposer();
        if (restoreFocus) (visible() && !retry.hidden && !retry.disabled ? retry : text).focus({ preventScroll: true });
      }
    }
  }

  syncLayout();
  showSettings();
  $('new').addEventListener('click', () => { newSession(); onSelect(); });
  $('attach').addEventListener('click', () => filesInput.click());
  desktop.addEventListener('change', () => { showSettings(); renderComposer(); });
  text.addEventListener('keydown', event => {
    if (pending || event.key !== 'Enter' || event.shiftKey || event.ctrlKey || event.altKey || event.metaKey || event.isComposing || event.keyCode === 229 || submit.disabled) return;
    event.preventDefault();
    if (!event.repeat) form.requestSubmit(submit);
  });
  text.addEventListener('input', () => {
    if (!current) return;
    const work = state(current);
    work.draft = text.value;
    if (work.error) { work.error = false; work.message = ''; }
    renderComposer();
  });
  function addFiles(picked) {
    if (!current || !picked.length) return;
    const work = state(current);
    if (work.request) return;
    const draftFiles = desktop.matches && work.sentFiles ? [] : work.cache;
    const next = draftFiles.length ? [...draftFiles, ...picked.filter(file => !draftFiles.some(old => sameFile(file, old)))] : picked;
    const error = validateFiles(next);
    work.message = error;
    work.error = Boolean(error);
    if (!error) {
      // Normalize re-picked attachment order when they match the previous attempt.
      const previous = lastUser(sessions.get(current))?.files || [];
      const matches = previous.map(file => next.find(item => sameFile(item, file)));
      const nextFiles = matches.length === next.length && matches.every(Boolean) ? matches : next;
      retainFiles(work, nextFiles);
      work.sentFiles = false;
      work.expected = nextFiles.map(fileMetadata);
    }
    renderComposer();
  }
  filesInput.addEventListener('change', () => {
    const picked = Array.from(filesInput.files);
    filesInput.value = '';
    addFiles(picked);
  });
  form.addEventListener('dragover', event => {
    if (!videoAllowed() || !current || state(current).request || !event.dataTransfer?.types.includes('Files')) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
    form.dataset.dragging = '';
  });
  form.addEventListener('dragleave', event => {
    if (!form.contains(event.relatedTarget)) delete form.dataset.dragging;
  });
  form.addEventListener('drop', event => {
    delete form.dataset.dragging;
    if (!videoAllowed() || !event.dataTransfer?.types.includes('Files')) return;
    event.preventDefault();
    addFiles(Array.from(event.dataTransfer.files));
  });
  form.addEventListener('paste', event => {
    const clipboard = event.clipboardData;
    if (!clipboard || !current) return;
    const files = Array.from(clipboard.files || []);
    if (!files.length) for (const item of clipboard.items || []) {
      if (item.kind !== 'file') continue;
      const file = item.getAsFile();
      if (file) files.push(file);
    }
    if (!files.length) return; // Plain text still uses the browser's native paste.
    event.preventDefault();
    addFiles(files);
  });
  $('clear-files').addEventListener('click', () => {
    const work = state(current);
    clearFiles(work);
    work.expected = [];
    work.message = '';
    work.error = false;
    renderComposer();
    $('attach').focus();
  });
  retry.addEventListener('click', () => void run(true));
  form.addEventListener('submit', event => { event.preventDefault(); if (pending) { if (event.submitter === submit) cancelRequest(); } else void run(false); });
  return {
    activate() {
      boot ||= initialize();
      void checkSettings(true);
    },
  };
}
