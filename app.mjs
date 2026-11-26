import { readSse } from './sse.mjs';

const form = document.querySelector('#form');
const source = document.querySelector('#source');
const output = document.querySelector('#output');
const translate = document.querySelector('#translate');
const copy = document.querySelector('#copy');
const status = document.querySelector('#status');
const count = document.querySelector('#count');
const max = 20_000;
const password = document.querySelector('#password');
const isLocal = location.origin.startsWith('http://127.0.0.1:');
const apiOrigin = document.querySelector('meta[name="anran-api-origin"]').content;
const cloudReady = /^https:\/\/[a-z0-9-]+\.onrender\.com$/.test(apiOrigin);
if (!isLocal) {
  document.querySelector('#access').hidden = false;
  password.required = true;
  if (!cloudReady) report('翻译后端尚未配置。', true);
}
let busy = false;

function report(text, error = false) {
  status.textContent = text;
  status.dataset.error = String(error);
}

function update() {
  const length = Array.from(source.value).length;
  count.textContent = `${length.toLocaleString('en-US')} / 20,000`;
  count.dataset.error = String(length > max);
  translate.disabled = busy || !source.value.trim() || length > max || (!isLocal && (!cloudReady || !password.value.trim()));
  return length;
}

source.addEventListener('input', () => {
  const length = update();
  if (!busy) {
    output.value = '';
    copy.disabled = true;
    if (isLocal || cloudReady) report(length > max ? '原文过长，请分段翻译。' : '', length > max);
  }
});
password.addEventListener('input', update);
update();

form.addEventListener('submit', async event => {
  event.preventDefault();
  if (translate.disabled) return;
  const text = source.value;
  busy = true;
  source.readOnly = true;
  update();
  copy.disabled = true;
  output.value = '';
  report('正在等待译文…');
  translate.textContent = '翻译中…';
  let failure = isLocal ? '连接中断，请检查本地服务后重试。' : '连接翻译服务失败，请稍后重试。';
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
      method: 'POST', headers, body: JSON.stringify({ text }), credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(180_000),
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
        if (!output.value) report('正在翻译…');
        output.value += payload.text;
      } else if (type === 'error') {
        failure = payload.message;
        throw new Error();
      } else if (type === 'done') {
        if (typeof payload.text === 'string') output.value = payload.text;
        done = true;
        break;
      }
    }
    if (!done || !output.value.trim()) throw new Error();
    copy.disabled = false;
    report('翻译完成');
  } catch {
    report(output.value ? `译文未完成，不建议使用。${failure}` : failure, true);
  } finally {
    busy = false;
    source.readOnly = false;
    translate.textContent = '翻译';
    update();
  }
});

copy.addEventListener('click', async () => {
  const text = output.value;
  try {
    await navigator.clipboard.writeText(text);
    if (!copy.disabled && output.value === text) report('已复制译文');
  } catch {
    if (copy.disabled || output.value !== text) return;
    output.select();
    report('未能自动复制，已选中译文，请按 Ctrl+C 手动复制。', true);
  }
});
