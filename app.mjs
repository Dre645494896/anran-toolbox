import { readSse } from './sse.mjs';

const $ = id => document.getElementById(id);
const form = $('form'), source = $('source'), output = $('output'), translate = $('translate');
const copy = $('copy'), status = $('status'), count = $('count'), password = $('password');
const buttons = [...document.querySelectorAll('[data-tool]')];
const isLocal = location.origin.startsWith('http://127.0.0.1:');
const apiOrigin = document.querySelector('meta[name="anran-api-origin"]').content;
const cloudReady = /^https:\/\/[a-z0-9-]+\.onrender\.com$/.test(apiOrigin);
const tools = {
  en: { title: '中英翻译', label: '英文', lang: 'en' },
  mn: { title: '中蒙翻译', label: '蒙古文', lang: 'mn-Cyrl' },
};
const max = 20_000;
const states = Object.fromEntries(Object.keys(tools).map(key => [key, {
  text: '', result: '', busy: false, complete: false, message: '', error: false, copied: false,
}]));
let active = 'mn';
if (!isLocal) {
  $('access').hidden = false;
  password.required = true;
  if (!cloudReady) report(states.mn, '翻译后端尚未配置。', true);
}

function report(state, message, error = false) {
  state.message = message;
  state.error = error;
}

function render() {
  const state = states[active];
  const length = Array.from(state.text).length;
  if (source.value !== state.text) source.value = state.text;
  if (output.value !== state.result) output.value = state.result;
  source.readOnly = state.busy;
  count.textContent = `${length.toLocaleString('en-US')} / 20,000`;
  count.dataset.error = String(length > max);
  translate.disabled = state.busy || !state.text.trim() || length > max || (!isLocal && (!cloudReady || !password.value));
  translate.textContent = state.busy ? '翻译中…' : '翻译';
  copy.disabled = !state.complete;
  copy.dataset.copied = String(state.copied);
  if (status.textContent !== state.message) status.textContent = state.message;
  status.dataset.error = String(state.error);
}

function select(tool) {
  active = tool;
  $('tool-title').textContent = tools[tool].title;
  $('output-label').textContent = tools[tool].label;
  output.lang = tools[tool].lang;
  for (const button of buttons) {
    if (button.dataset.tool === tool) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
  render();
}
for (const button of buttons) button.addEventListener('click', () => select(button.dataset.tool));
source.addEventListener('input', () => {
  const state = states[active];
  if (state.busy) return;
  Object.assign(state, { text: source.value, result: '', complete: false, copied: false });
  if (isLocal || cloudReady) {
    const over = Array.from(state.text).length > max;
    report(state, over ? '原文过长，请分段翻译。' : '', over);
  }
  render();
});
source.addEventListener('keydown', event => {
  if (event.key !== 'Enter' || event.shiftKey || event.ctrlKey || event.altKey || event.metaKey ||
      event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  if (!event.repeat && !translate.disabled) form.requestSubmit(translate);
});
password.addEventListener('input', render);
select(active);

form.addEventListener('submit', async event => {
  event.preventDefault();
  if (translate.disabled) return;
  const target = active, state = states[target];
  const refresh = () => { if (active === target) render(); };
  Object.assign(state, { busy: true, complete: false, result: '', copied: false });
  report(state, '正在等待译文…');
  refresh();
  let failure = '连接翻译服务失败，请重试。';
  try {
    const headers = { 'Content-Type': 'application/json' };
    if (!isLocal) {
      if (!/^[!-~]{20,128}$/.test(password.value)) {
        failure = '请输入正确的团队访问密码。';
        throw new Error();
      }
      headers.Authorization = `Bearer ${password.value}`;
    }
    const response = await fetch(`${isLocal ? '' : apiOrigin}/api/translate`, {
      method: 'POST', headers, body: JSON.stringify({ text: state.text, target }),
      credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(180_000),
    });
    if (!response.ok) {
      failure = (await response.json()).message || failure;
      throw new Error();
    }
    if (!response.body) throw new Error();
    let done = false;
    for await (const { event: type, data } of readSse(response.body)) {
      const payload = JSON.parse(data);
      if (type === 'delta') {
        if (!state.result) report(state, '正在翻译…');
        state.result += payload.text;
        refresh();
      } else if (type === 'error') {
        failure = payload.message;
        throw new Error();
      } else if (type === 'done') {
        if (typeof payload.text === 'string') state.result = payload.text;
        done = true;
        break;
      }
    }
    if (!done || !state.result.trim()) throw new Error();
    state.complete = true;
    report(state, '翻译完成');
  } catch {
    report(state, state.result ? `译文未完成。${failure}` : failure, true);
  } finally {
    state.busy = false;
    refresh();
  }
});

copy.addEventListener('click', async () => {
  const tool = active, state = states[tool], text = state.result;
  const stillCurrent = () => state.complete && state.result === text;
  try {
    await navigator.clipboard.writeText(text);
    if (!stillCurrent()) return;
    state.copied = true;
    report(state, '已复制译文');
    if (active === tool) render();
    setTimeout(() => {
      if (!stillCurrent()) return;
      state.copied = false;
      if (state.message === '已复制译文') report(state, '翻译完成');
      if (active === tool) render();
    }, 1400);
  } catch {
    if (active !== tool || !stillCurrent()) return;
    output.select();
    report(state, '未能自动复制，请手动复制已选中的译文。', true);
    render();
  }
});
