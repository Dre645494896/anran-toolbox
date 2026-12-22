import { openAssistantHistory } from './assistant-history.mjs';
import { readSse } from './sse.mjs';

const MAX_USER_CHARS = 8_000;
const MAX_CONTEXT_CHARS = 32_000;
const MAX_CONTEXT_ROUNDS = 8;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const BACKGROUND_STATUS = '另一段对话正在生成，可切回查看进度。';
const IMAGE_EXTENSIONS = new Map([['image/jpeg', 'jpg'], ['image/png', 'png'], ['image/webp', 'webp']]);
const dateFormat = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric' });

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function button(label, className = 'assistant-quiet') {
  const node = element('button', className, label);
  node.type = 'button';
  return node;
}

function cutText(text, length) {
  const prefix = text.slice(0, length);
  return /[\uD800-\uDBFF]$/.test(prefix) ? prefix.slice(0, -1) : prefix;
}

export function buildAssistantMessages(rounds, prompt) {
  const recent = rounds.filter(round => round.state === 'done').slice(-MAX_CONTEXT_ROUNDS);
  const messages = [{ role: 'user', content: prompt }];
  let remaining = MAX_CONTEXT_CHARS - Array.from(prompt).length;
  for (const round of recent.reverse()) {
    const answer = round.answer.trim() || (round.image ? '已生成图片。' : '');
    const promptLength = Array.from(round.prompt).length;
    if (!answer || remaining <= promptLength) break;
    const answerPoints = Array.from(answer);
    const count = Math.min(remaining - promptLength, answerPoints.length);
    const content = answerPoints.slice(0, count).join('');
    if (!content) break;
    messages.unshift({ role: 'user', content: round.prompt }, { role: 'assistant', content });
    remaining -= promptLength + count;
  }
  return messages;
}

function cleanSources(value) {
  if (!Array.isArray(value)) return [];
  const sources = new Map();
  for (const source of value) {
    if (typeof source?.id !== 'string' || !/^S\d+$/.test(source.id) || typeof source.url !== 'string') continue;
    try {
      const url = new URL(source.url);
      if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) continue;
      const title = typeof source.title === 'string' ? source.title.trim().slice(0, 300) : '';
      sources.set(source.id, { id: source.id, url: url.href, title: title || url.hostname });
    } catch {
      // A malformed source does not invalidate the reply.
    }
  }
  return [...sources.values()];
}

function sourceLink(source, label) {
  const link = element('a', '', label);
  link.href = source.url;
  link.rel = 'noopener noreferrer';
  link.target = '_blank';
  link.title = source.title;
  return link;
}

function renderAnswer(container, answer, sources) {
  const byId = new Map(sources.map(source => [source.id, source]));
  const content = document.createDocumentFragment();
  const appendInline = (node, text) => {
    for (const part of text.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*|\[S\d+\])/g)) {
      const source = byId.get(part.slice(1, -1));
      if (source) node.append(sourceLink(source, part));
      else if (part.startsWith('`') && part.endsWith('`') && part.length > 2) node.append(element('code', '', part.slice(1, -1)));
      else if (part.startsWith('**') && part.endsWith('**') && part.length > 4) node.append(element('strong', '', part.slice(2, -2)));
      else node.append(part);
    }
  };
  const heading = /^(#{1,6})\s+(.+)$/;
  const bullet = /^\s{0,3}(?:([-+*])|(\d+)[.)])\s+(.+)$/;
  const fence = /^\s{0,3}```/;
  let paragraph, list, code;
  for (const line of answer.split(/\r?\n/)) {
    if (code) {
      if (/^\s{0,3}```\s*$/.test(line)) code = null;
      else code.append(code.hasChildNodes() ? '\n' : '', line);
      continue;
    }
    const title = line.match(heading);
    const item = line.match(bullet);
    if (!item) list = null;
    if (fence.test(line)) {
      const pre = element('pre');
      code = element('code');
      pre.append(code);
      content.append(pre);
    } else if (title) {
      const node = element(`h${Math.min(title[1].length + 1, 6)}`);
      appendInline(node, title[2]);
      content.append(node);
    } else if (item) {
      const tag = item[2] ? 'ol' : 'ul';
      if (list?.localName !== tag) {
        list = element(tag);
        if (item[2]) list.start = Number(item[2]);
        content.append(list);
      }
      const node = element('li');
      appendInline(node, item[3]);
      list.append(node);
    } else if (line.trim()) {
      if (!paragraph) {
        paragraph = element('p');
        content.append(paragraph);
      } else paragraph.append('\n');
      appendInline(paragraph, line);
      continue;
    }
    paragraph = null;
  }
  container.replaceChildren(content);
}

async function validateAttachment(file) {
  if (!IMAGE_EXTENSIONS.has(file.type) || !file.size || file.size > MAX_IMAGE_BYTES) {
    throw new Error('请选择 8 MiB 以内的 JPEG、PNG 或 WebP 图片。');
  }
  const buffer = await file.slice(0, 16).arrayBuffer();
  const header = new Uint8Array(buffer);
  const label = new TextDecoder().decode(buffer);
  const matches = {
    'image/jpeg': header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff,
    'image/png': header[0] === 0x89 && label.slice(1, 4) === 'PNG' && header[4] === 0x0d && header[5] === 0x0a && header[6] === 0x1a && header[7] === 0x0a,
    'image/webp': label.startsWith('RIFF') && label.slice(8, 12) === 'WEBP',
  };
  if (!matches[file.type]) throw new Error('无法读取这张图片，请重新选择 JPEG、PNG 或 WebP 文件。');
}

function chatRequest(messages, reference, previous, signal) {
  const meta = JSON.stringify({ messages });
  const options = { method: 'POST', credentials: 'same-origin', redirect: 'error', signal };
  if (!reference && !previous) {
    return fetch('/api/assistant/chat', { ...options, headers: { 'Content-Type': 'application/json' }, body: meta });
  }
  const body = new FormData();
  body.append('meta', meta);
  if (reference) body.append('reference', reference, `reference.${IMAGE_EXTENSIONS.get(reference.type)}`);
  if (previous) body.append('previous', previous, `previous.${IMAGE_EXTENSIONS.get(previous.type)}`);
  return fetch('/api/assistant/chat', { ...options, body });
}

async function chatError(response) {
  if (response.status === 401 || response.status === 403) return '登录已失效，请刷新页面后重新登录。';
  const result = await response.json().catch(() => null);
  return typeof result?.message === 'string' ? result.message : `发送失败（${response.status}），请重试。`;
}

export function initAssistant(toast, setActionIcon, noticeText) {
  const get = id => document.getElementById(`assistant-${id}`);
  const view = get('view');
  const empty = get('empty');
  const messages = get('messages');
  const thread = get('thread');
  const transcript = get('transcript');
  const latest = get('latest');
  const form = get('form');
  const text = get('text');
  const file = get('file');
  const attach = get('attach');
  const reference = get('reference');
  const status = get('status');
  const submit = get('submit');
  const newButton = get('new');
  const sessions = get('sessions');
  const count = element('p', 'assistant-count');
  const modelPicker = get('model-picker');
  const modelToggle = get('model-toggle');
  const modelOptions = get('model-options');
  const modelCurrent = get('model-current');
  const capability = element('p', 'assistant-capability');
  const storageNotice = element('p', 'assistant-storage');
  const localSessions = new Map();
  const sessionIds = new Map();
  const deleting = new Set();
  const messageImages = new Map();
  let active = false;
  let initialized = false;
  let caps = null;
  let capsError = '';
  let capsRequest;
  let database;
  let channel;
  let current = null;
  let running = null;
  let referenceFile = null;
  let referenceUrl;
  let selection = 0;
  let listRequest = 0;
  let fileRequest = 0;
  let following = true;

  count.id = 'assistant-count';
  count.hidden = true;
  count.setAttribute('role', 'status');
  text.after(count);
  storageNotice.setAttribute('role', 'status');
  get('title').parentElement.after(storageNotice);
  capability.id = 'assistant-capability';
  form.after(capability);
  text.setAttribute('aria-describedby', 'assistant-count assistant-capability');

  function showStatus(message = '', error = false) {
    if (status.textContent !== message) status.textContent = message;
    status.dataset.error = String(error);
    toast(message, error);
  }

  function showStorage(message = '') {
    storageNotice.textContent = noticeText(message);
    storageNotice.hidden = !message;
  }

  function updateControls() {
    const prompt = text.value.trim();
    const length = Array.from(text.value).length;
    const ownRun = running?.session === current;
    const tooLong = length > MAX_USER_CHARS;
    count.hidden = !tooLong;
    const limitNotice = tooLong ? `消息超过 8,000 字符上限，请删减 ${(length - MAX_USER_CHARS).toLocaleString('zh-CN')} 字符。` : '';
    if (count.textContent !== limitNotice) count.textContent = limitNotice;
    text.setAttribute('aria-invalid', String(tooLong));
    text.readOnly = ownRun;
    attach.disabled = !caps?.image || ownRun;
    attach.title = caps?.image ? '添加参考图（JPEG、PNG 或 WebP，最大 8 MiB）' : '参考图暂不可用';
    submit.disabled = ownRun ? running.round.state !== 'pending' || running.controller.signal.aborted : Boolean(running) || deleting.has(current?.id) || !caps?.chat || !prompt || length > MAX_USER_CHARS || Boolean(referenceFile && !caps.image);
    submit.textContent = ownRun ? (running.controller.signal.aborted ? '正在停止' : '停止') : '发送';
    submit.dataset.running = String(ownRun);
    const retry = messages.querySelector('.assistant-retry');
    if (retry) {
      const round = current.rounds.at(-1);
      const needsReference = round.hadReference || round.reference;
      retry.disabled = Boolean(running) || deleting.has(current.id) || !caps?.chat || Boolean(needsReference && (!caps.image || !(round.reference || referenceFile)));
    }
    const remove = reference.querySelector('button');
    if (remove) remove.disabled = ownRun;
  }

  function renderCapability() {
    let message = '';
    const welcome = empty.querySelector('p');
    if (welcome) {
      const tasks = ['写文案'];
      if (caps?.search) tasks.push('查资料');
      if (caps?.image) tasks.push('生成图片');
      welcome.textContent = caps?.chat ? `可以一起${tasks.join('、')}` : '在这里和 AI 助手对话';
    }
    if (capsError) message = capsError;
    else if (!caps) message = '正在检查助手是否可用…';
    else if (!caps.chat) message = 'AI 助手暂未配置，可查看本地历史对话。';
    else {
      const unavailable = [];
      if (!caps.search) unavailable.push('联网搜索');
      if (!caps.image) unavailable.push('生成图片及参考图');
      message = unavailable.length ? `${unavailable.join('、')}暂不可用。` : '';
    }
    capability.textContent = noticeText(message);
    if (capsError) {
      const retry = setActionIcon(button('重新检查'), 'retry', '重新检查');
      retry.onclick = () => { void loadCapabilities(); };
      capability.append(' ', retry);
    }
    capability.hidden = !message;
    const modelLabel = caps?.model || '对话模型';
    get('model-label').textContent = modelLabel;
    modelCurrent.firstElementChild.textContent = modelLabel;
    modelCurrent.disabled = !caps?.chat;
    modelToggle.setAttribute('aria-label', `选择对话模型，当前：${modelLabel}`);
    updateControls();
  }

  async function loadCapabilities() {
    capsRequest?.abort();
    const controller = new AbortController();
    capsRequest = controller;
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
      const response = await fetch('/api/assistant', { credentials: 'same-origin', redirect: 'error', signal });
      if (!response.ok) throw new Error(await chatError(response));
      const result = await response.json();
      if (typeof result?.chat !== 'boolean') throw new Error('无法检查助手配置。');
      if (controller.signal.aborted) return;
      caps = { ...result, model: decodeURIComponent(response.headers.get('X-Anran-Assistant-Model') ?? '') };
      capsError = '';
    } catch (error) {
      if (controller.signal.aborted) return;
      caps = null;
      capsError = /登录已失效/.test(error.message) ? error.message : '连接助手失败，请重新检查。';
    }
    renderCapability();
  }

  function makeImage(blob, alt, className) {
    const image = element('img', className);
    image.src = URL.createObjectURL(blob);
    image.alt = alt;
    image.loading = 'lazy';
    return image;
  }

  function setReference(value) {
    fileRequest++;
    referenceFile = value;
    file.value = '';
    if (referenceUrl) URL.revokeObjectURL(referenceUrl);
    reference.replaceChildren();
    reference.hidden = !value;
    if (value) {
      const image = makeImage(value, '参考图预览', 'assistant-thumbnail');
      referenceUrl = image.src;
      const name = element('span', 'assistant-reference-name', value.name || '参考图');
      const remove = setActionIcon(button('移除'), 'close', '移除参考图');
      remove.onclick = () => { setReference(null); attach.focus(); };
      reference.append(image, name, remove);
    } else referenceUrl = undefined;
    updateControls();
  }

  function renderSessionList() {
    sessions.replaceChildren();
    const records = new Map([...sessionIds, ...localSessions]);
    const ordered = [...records.values()].sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
    for (const item of ordered) {
      const row = element('li', 'assistant-session-row');
      const title = button('', 'assistant-session');
      title.append(element('span', '', item.title), element('small', '', dateFormat.format(item.updatedAt)));
      title.title = item.title;
      title.disabled = deleting.has(item.id);
      if (item.id === current?.id) title.setAttribute('aria-current', 'true');
      if (running?.session.id === item.id && !running.discarded) {
        row.dataset.running = 'true';
        title.setAttribute('aria-label', `${item.title}，正在生成`);
      }
      title.onclick = () => { void selectSession(item.id); };
      const remove = button('×', 'assistant-session-remove');
      remove.setAttribute('aria-label', `删除对话：${item.title}`);
      remove.title = '删除对话';
      remove.disabled = deleting.has(item.id);
      remove.onclick = () => { void deleteSession(item, remove); };
      row.append(title, remove);
      sessions.append(row);
    }
    updateControls();
  }

  async function refreshSessionList() {
    if (!database) return;
    const request = ++listRequest;
    try {
      const records = await database.list();
      if (request !== listRequest) return;
      sessionIds.clear();
      for (const record of records) sessionIds.set(record.id, record);
      renderSessionList();
    } catch {
      showStorage('无法读取本地历史。');
    }
  }

  async function startHistory() {
    try {
      database = await openAssistantHistory();
      if ('BroadcastChannel' in window) {
        channel = new BroadcastChannel('anran-toolbox-assistant');
        channel.onmessage = () => { void refreshSessionList(); };
      }
      await refreshSessionList();
    } catch {
      showStorage('本地历史不可用。当前页面仍可对话。');
    }
  }

  async function saveSession(session) {
    if (!database) {
      showStorage('本地历史不可用。当前对话仅保留在此页面。');
      return;
    }
    const expected = session.revision;
    const updated = { ...session, revision: (expected ?? 0) + 1 };
    try {
      switch (await database.save(updated, expected)) {
        case 'saved':
          session.revision = updated.revision;
          localSessions.delete(session.id);
          showStorage();
          channel?.postMessage('updated');
          await refreshSessionList();
          break;
        case 'full':
          showStorage('本地历史已满。当前更改仅保留在此页面，删除旧对话可腾出空间。');
          break;
        default:
          showStorage('其他标签页已更改此对话。当前更改仅保留在此页面。');
          await refreshSessionList();
      }
    } catch {
      showStorage('保存本地历史失败。当前更改仅保留在此页面。');
    }
  }

  function resetComposer() {
    text.value = '';
    setReference(null);
    showStatus();
  }

  async function selectSession(id) {
    if (deleting.has(id)) return;
    const request = ++selection;
    try {
      const selected = id ? localSessions.get(id) || await database?.get(id) : null;
      if (request !== selection || deleting.has(id)) return;
      if (id && !selected) {
        showStorage('此对话已被删除。');
        await refreshSessionList();
        return;
      }
      current = selected;
      resetComposer();
      restoreActivityStatus();
      renderMessages();
      renderSessionList();
      scrollToLatest();
      text.focus();
    } catch {
      showStorage('无法打开此对话。');
    }
  }

  async function deleteSession(item, control) {
    if (deleting.has(item.id) || !window.confirm(`删除对话“${item.title}”？`)) return;
    deleting.add(item.id);
    control.disabled = true;
    updateControls();
    const run = running?.session.id === item.id ? running : null;
    if (run) {
      run.discarded = true;
      run.controller.abort();
    }
    try {
      await run?.saving;
      const stored = sessionIds.get(item.id);
      if (stored && await database.remove(item.id, run?.session.revision ?? item.revision) === 'conflict') {
        showStorage('其他标签页已更改此对话，请重新选择。');
      } else {
        localSessions.delete(item.id);
        sessionIds.delete(item.id);
        if (current?.id === item.id) {
          current = null;
          resetComposer();
          restoreActivityStatus();
          renderMessages();
          text.focus();
        }
        showStorage();
        channel?.postMessage('updated');
      }
      await refreshSessionList();
    } catch {
      showStorage('删除对话失败，请重试。');
    } finally {
      deleting.delete(item.id);
      renderSessionList();
    }
  }

  function scrollToLatest() {
    following = true;
    latest.hidden = true;
    if (active && !transcript.hidden) messages.scrollTop = messages.scrollHeight;
  }

  function updateRunActivity(run, message, phase = 'waiting') {
    run.activity = message;
    run.phase = phase;
    if (!run.activityNode?.isConnected) return;
    const activity = run.activityNode;
    activity.hidden = !message;
    activity.dataset.phase = phase;
    const label = activity.querySelector('span');
    const display = noticeText(message);
    if (label.textContent !== display) label.textContent = display;
    if (following) scrollToLatest();
  }

  function renderMessages() {
    const top = messages.scrollTop;
    const rendered = document.createDocumentFragment();
    const usedImages = new Set();
    const makeTurnImage = (id, blob, alt, className) => {
      usedImages.add(id);
      const existing = messageImages.get(id);
      if (existing?.blob === blob) return existing.image;
      if (existing) URL.revokeObjectURL(existing.image.src);
      const image = makeImage(blob, alt, className);
      messageImages.set(id, { blob, image });
      return image;
    };
    transcript.hidden = !current?.rounds.length;
    empty.hidden = !transcript.hidden;
    view.dataset.empty = String(transcript.hidden);
    latest.hidden = following || transcript.hidden;
    if (running) {
      running.output = null;
      running.activityNode = null;
    }
    for (const [index, round] of (current?.rounds ?? []).entries()) {
      const pair = element('div', 'assistant-round');
      const user = element('article', 'assistant-turn assistant-user');
      user.setAttribute('aria-label', '你');
      user.append(element('p', 'assistant-text', round.prompt));
      if (round.reference) user.append(makeTurnImage(`${round.id}:reference`, round.reference, '参考图', 'assistant-message-reference'));
      else if (round.hadReference) user.append(element('p', 'assistant-incomplete', '此消息曾附带参考图'));
      const assistant = element('article', 'assistant-turn assistant-reply');
      assistant.setAttribute('aria-label', 'AI 助手');
      const body = element('div', 'assistant-reply-body');
      assistant.append(body);
      const answer = element('div', 'assistant-text');
      const processing = running?.round === round;
      if (processing) {
        const activity = element('div', 'assistant-activity');
        activity.setAttribute('role', 'status');
        activity.dataset.phase = running.phase;
        activity.hidden = !running.activity;
        activity.append(element('span', '', noticeText(running.activity)));
        running.activityNode = activity;
        body.append(activity);
        running.output = answer;
        answer.textContent = round.answer;
        answer.classList.add('assistant-stream-text');
      } else renderAnswer(answer, round.answer, round.sources);
      if (round.answer || processing) body.append(answer);
      const actions = element('div', 'assistant-message-actions');
      if (round.image) {
        const image = makeTurnImage(`${round.id}:result`, round.image, 'AI 生成的图片', 'assistant-generated');
        image.loading = 'eager';
        const download = setActionIcon(element('a', 'assistant-quiet assistant-download'), 'download', '保存图片');
        download.href = image.src;
        download.download = `anran-${round.id}.${IMAGE_EXTENSIONS.get(round.image.type)}`;
        body.append(image);
        actions.append(download);
      }
      if (round.sources.length) {
        const list = element('ul', 'assistant-sources');
        list.setAttribute('aria-label', '参考来源');
        for (const source of round.sources) {
          const item = element('li');
          item.append(sourceLink(source, source.title));
          list.append(item);
        }
        body.append(element('p', 'assistant-sources-heading', '参考来源'), list);
      }
      if (round.error && !processing) {
        const notice = element('p', 'assistant-incomplete', noticeText(round.error));
        body.append(notice);
      }
      if (round.answer && !processing) {
        const copy = setActionIcon(button('复制'), 'copy', '复制回复');
        copy.onclick = async () => {
          try {
            await navigator.clipboard.writeText(round.answer);
            toast('已复制回复。');
          } catch {
            toast('复制失败，可选中文本后复制。', true);
          }
        };
        actions.append(copy);
      }
      if (!processing && round.state !== 'done' && index === current.rounds.length - 1) {
        if (round.hadReference && !round.reference) {
          body.append(element('p', 'assistant-incomplete', '重试前请重新添加参考图'));
        }
        const retry = setActionIcon(button('重试', 'assistant-quiet assistant-retry'), 'retry', '重试回复');
        retry.onclick = () => { void runRound(round); };
        actions.append(retry);
      }
      if (actions.childElementCount) body.append(actions);
      pair.append(user, assistant);
      rendered.append(pair);
    }
    thread.replaceChildren(rendered);
    for (const [id, { image }] of messageImages) {
      if (usedImages.has(id)) continue;
      URL.revokeObjectURL(image.src);
      messageImages.delete(id);
    }
    updateControls();
    if (following) scrollToLatest();
    else messages.scrollTop = top;
  }

  async function runRound(retry) {
    if (!active || running || deleting.has(current?.id) || !caps?.chat) return;
    const prompt = retry?.prompt ?? text.value.trim();
    const attachment = retry ? retry.reference ?? (retry.hadReference ? referenceFile : null) : referenceFile;
    if (retry?.hadReference && !attachment) return;
    if (!prompt || Array.from(prompt).length > MAX_USER_CHARS || (attachment && !caps.image)) return;
    ++selection;
    const id = current?.id ?? crypto.randomUUID();
    const rounds = (retry ? current.rounds.slice(0, -1) : current?.rounds) ?? [];
    const previous = caps.image ? rounds.findLast(round => round.state === 'done' && round.image)?.image : null;
    const round = { id: retry?.id ?? crypto.randomUUID(), prompt, reference: attachment, answer: '', sources: [], state: 'pending' };
    const session = {
      id, revision: current?.revision,
      title: current?.title ?? cutText(prompt.replace(/\s+/g, ' '), 90),
      updatedAt: Date.now(), rounds: [...rounds, round],
    };
    const run = { session, round, controller: new AbortController(), activity: '正在处理请求…', phase: 'waiting' };
    running = run;
    current = session;
    following = true;
    localSessions.set(id, session);
    if (!retry) resetComposer();
    else if (retry.hadReference && !retry.reference) setReference(null);
    renderMessages();
    renderSessionList();
    showStatus();
    let imageStream;

    try {
      const response = await chatRequest(buildAssistantMessages(rounds, prompt), attachment, previous, run.controller.signal);
      if (!response.ok) throw new Error(await chatError(response));
      if (!response.body) throw new Error('无法读取回复，请重试。');
      for await (const { event, data } of readSse(response.body)) {
        if (run.controller.signal.aborted) break;
        const payload = JSON.parse(data);
        if (event === 'status' && typeof payload.message === 'string') {
          if (round.image && /未完成/.test(payload.message)) round.error = payload.message;
          const visual = /^正在(?:生成图片|编辑参考图)/.test(payload.message);
          updateRunActivity(run, round.image ? '' : payload.message, visual ? 'image' : 'waiting');
        }
        if (event === 'delta' && typeof payload.text === 'string') {
          round.answer += payload.text;
          if (payload.text.trim() && run.phase !== 'image') updateRunActivity(run, '');
          if (run.output) {
            run.output.append(payload.text);
            if (following) scrollToLatest();
          }
        }
        if (event === 'sources') round.sources = cleanSources(payload.sources);
        if (event === 'tool-error' && typeof payload.message === 'string') {
          run.toolError = payload.message;
          updateRunActivity(run, payload.message);
        }
        if (event === 'image-start') {
          const { mime, size } = payload;
          if (imageStream || round.image || !IMAGE_EXTENSIONS.has(mime) || !Number.isSafeInteger(size) || size < 1 || size > MAX_IMAGE_BYTES) {
            throw new Error('收到无效的生成图片，请重试。');
          }
          imageStream = { mime, size, received: 0, parts: [] };
          updateRunActivity(run, '正在接收图片…', 'image');
        }
        if (event === 'image-chunk') {
          if (!imageStream || typeof payload.data !== 'string') throw new Error('图片传输不完整，请重试。');
          const bytes = Uint8Array.from(atob(payload.data), character => character.charCodeAt(0));
          imageStream.received += bytes.length;
          if (imageStream.received > imageStream.size) throw new Error('图片传输大小有误，请重试。');
          imageStream.parts.push(bytes);
        }
        if (event === 'image-end') {
          if (!imageStream || imageStream.received !== imageStream.size) throw new Error('图片传输不完整，请重试。');
          round.image = new Blob(imageStream.parts, { type: imageStream.mime });
          imageStream = undefined;
          updateRunActivity(run, '');
          if (current === session) renderMessages();
        }
        if (event === 'error') throw new Error(payload.message || '请求失败，请重试。');
        if (event === 'done') {
          if (imageStream || (!round.answer.trim() && !round.image)) throw new Error('回复不完整，请重试。');
          round.state = 'done';
          break;
        }
      }
      if (run.controller.signal.aborted) throw new Error('已停止生成。');
      if (round.state !== 'done') throw new Error('连接中断，回复未完成。');
      if (run.toolError) {
        round.error = run.toolError;
        if (!round.image && !round.sources.length) round.state = 'failed';
      }
      if (current === session) showStatus();
    } catch (error) {
      const stopped = run.controller.signal.aborted;
      round.state = round.image ? 'done' : (stopped ? 'stopped' : 'failed');
      round.error = round.image ? '图片已生成，后续文字回复未完成。' : (stopped ? '已停止生成。' : (error instanceof TypeError ? '连接助手失败，请重试。' : error.message));
    } finally {
      if (!run.discarded) {
        run.saving = saveSession(session);
        await run.saving;
      }
      running = null;
      if (current === session) {
        renderMessages();
        if (round.error && !run.discarded) toast(round.error, round.state === 'failed');
      }
      else if (status.textContent === BACKGROUND_STATUS) showStatus();
      renderSessionList();
    }
  }

  function stopRound() {
    if (!running || running.session !== current || running.round.state !== 'pending') return;
    running.controller.abort();
    updateRunActivity(running, '正在停止…');
    updateControls();
  }

  function restoreActivityStatus() {
    if (running && running.session !== current) showStatus(BACKGROUND_STATUS);
  }

  messages.addEventListener('scroll', () => {
    if (transcript.hidden) return;
    following = messages.scrollHeight - messages.clientHeight - messages.scrollTop < 48;
    latest.hidden = following;
  }, { passive: true });
  const transcriptResize = new ResizeObserver(() => {
    if (following) scrollToLatest();
  });
  transcriptResize.observe(thread);
  transcriptResize.observe(messages);
  latest.onclick = () => {
    scrollToLatest();
    messages.focus({ preventScroll: true });
  };

  function toggleModelOptions(open, focus = false) {
    modelOptions.hidden = !open;
    modelToggle.setAttribute('aria-expanded', String(open));
    if (focus) (open && !modelCurrent.disabled ? modelCurrent : modelToggle).focus();
  }

  modelToggle.onclick = () => toggleModelOptions(modelOptions.hidden, true);
  modelCurrent.onclick = () => toggleModelOptions(false, true);
  modelPicker.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !modelOptions.hidden) {
      event.preventDefault();
      toggleModelOptions(false, true);
    } else if (event.key === 'ArrowUp' && event.target === modelToggle) {
      event.preventDefault();
      toggleModelOptions(true, true);
    }
  });
  modelPicker.addEventListener('focusout', event => {
    if (!modelPicker.contains(event.relatedTarget)) toggleModelOptions(false);
  });
  document.addEventListener('pointerdown', event => {
    if (!modelPicker.contains(event.target)) toggleModelOptions(false);
  });

  newButton.onclick = () => { void selectSession(null); };
  attach.onclick = () => file.click();
  file.onchange = async () => {
    const selected = file.files[0];
    if (!selected) return;
    const request = ++fileRequest;
    try {
      await validateAttachment(selected);
      if (request !== fileRequest || running?.session === current || !active) return;
      setReference(selected);
      showStatus();
    } catch (error) {
      if (request === fileRequest) {
        file.value = '';
        showStatus(error.message, true);
      }
    }
  };
  text.addEventListener('input', updateControls);
  text.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey && !event.isComposing && event.keyCode !== 229 && !running) {
      event.preventDefault();
      form.requestSubmit();
    }
  });
  form.onsubmit = event => {
    event.preventDefault();
    if (running) stopRound();
    else void runRound();
  };

  showStorage();
  renderCapability();
  renderMessages();
  return {
    activate() {
      active = true;
      if (following) scrollToLatest();
      void loadCapabilities();
      if (initialized) void refreshSessionList();
      else {
        initialized = true;
        void startHistory();
      }
    },
    deactivate() {
      active = false;
      toast('');
      toggleModelOptions(false);
      capsRequest?.abort();
    },
  };
}
