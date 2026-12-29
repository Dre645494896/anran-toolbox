import { readSse } from './sse.mjs';
import { initReview } from './review-ui.mjs';
import { initCompress } from './compress-ui.mjs';
import { initAssistant } from './assistant-ui.mjs';
import { initRecommendations } from './recommend-ui.mjs';

const $ = id => document.getElementById(id);
window.addEventListener('pageshow', event => {
  if (event.persisted) {
    document.body.hidden = true;
    location.reload(); // Revalidate the session on back/forward restoration.
  }
});
$('site-logout')?.addEventListener('click', async event => {
  const button = event.currentTarget;
  button.disabled = true;
  button.textContent = '正在退出…';
  try {
    const response = await fetch('/api/logout', { method: 'POST', credentials: 'same-origin', redirect: 'error', signal: AbortSignal.timeout(10_000) });
    if (!response.ok && response.status !== 401) throw new Error('Logout failed');
    // Clear the protected view before navigating; no browser history is deleted.
    document.body.hidden = true;
    location.replace('/');
  } catch { button.disabled = false; button.textContent = '退出失败，请重试'; }
});
const form = $('form'), source = $('source'), output = $('output'), translate = $('translate');
const copy = $('copy'), status = $('status'), count = $('count');
const resultHeading = copy.parentElement;
const resultFooter = status.parentElement;
const desktopLayout = matchMedia('(width > 760px)');

function noticeText(message) {
  return desktopLayout.matches ? message.trimEnd().replace(/。+$|(?<!\.)\.$/u, '').replaceAll('。', '，') : message;
}

const actionIcons = {
  copy: 'M8 8h12v12H8z M16 5V4H4v12h1',
  download: 'M12 3v12m-5-5 5 5 5-5 M5 16v5h14v-5',
  retry: 'M20 8a8 8 0 1 0 0 8 M20 3v5h-5',
  close: 'm6 6 12 12M18 6 6 18',
  latest: 'M12 3v13m-5-5 5 5 5-5M5 21h14',
};

function setActionIcon(control, icon, label) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(svg.namespaceURI, 'path');
  path.setAttribute('d', actionIcons[icon]);
  svg.append(path);
  const fallback = document.createElement('span');
  fallback.textContent = control.textContent || label;
  control.replaceChildren(svg, fallback);
  control.classList.add('shortcut-icon');
  control.setAttribute('aria-label', label);
  control.title = label;
  return control;
}

for (const [id, icon, label] of [
  ['assistant-latest', 'latest', '回到最新'], ['review-retry', 'retry', '重试审核'],
  ['review-clear-files', 'close', '不使用这些附件'], ['compress-remove', 'close', '移除文件'],
  ['compress-cancel', 'close', '取消压缩或估算'], ['compress-retry', 'retry', '重新连接'],
  ['compress-download', 'download', '下载压缩文件'],
]) setActionIcon($(id), icon, label);

function createToast(anchor) {
  const region = document.createElement('div');
  region.className = 'tool-toast-region';
  region.setAttribute('role', 'status');
  region.setAttribute('aria-atomic', 'true');
  anchor.prepend(region);
  return (message, error = false) => {
    region.replaceChildren();
    if (!message || !desktopLayout.matches || anchor.closest('[hidden]')) return;
    const notice = document.createElement('div');
    notice.className = 'tool-toast';
    notice.dataset.error = String(error);
    notice.textContent = noticeText(message);
    notice.addEventListener('animationend', event => {
      if (event.animationName === 'toast-fade') notice.remove();
    });
    region.append(notice);
  };
}

const translateToast = createToast(form);

function placeCopyButton() {
  const destination = desktopLayout.matches ? resultFooter : resultHeading;
  if (copy.parentElement === destination) return;
  const hadFocus = document.activeElement === copy;
  destination.append(copy);
  if (hadFocus) copy.focus({ preventScroll: true });
}

desktopLayout.addEventListener('change', placeCopyButton);
placeCopyButton();
const buttons = [...document.querySelectorAll('[data-tool]')];
const isLocal = location.origin.startsWith('http://127.0.0.1:');
const tools = {
  en: { title: '中英翻译', label: '英文', lang: 'en' },
  mn: { title: '中蒙翻译', label: '蒙古文', lang: 'mn-Cyrl' },
};
const max = 20_000;
const states = Object.fromEntries(Object.keys(tools).map(key => [key, {
  text: '', result: '', busy: false, complete: false, message: '', error: false, copied: false,
}]));
let active = 'en';
function report(state, message, error = false) {
  state.message = message;
  state.error = error;
  if (state === states[active]) translateToast(message, error);
}

function render() {
  const state = states[active];
  const length = Array.from(state.text).length;
  if (source.value !== state.text) source.value = state.text;
  if (output.value !== state.result) output.value = state.result;
  source.readOnly = state.busy;
  count.textContent = `${length.toLocaleString('en-US')} / 20,000`;
  count.dataset.error = String(length > max);
  translate.disabled = state.busy || !state.text.trim() || length > max;
  translate.textContent = state.busy ? '翻译中…' : '翻译';
  copy.disabled = !state.complete;
  copy.dataset.copied = String(state.copied);
  if (status.textContent !== state.message) status.textContent = state.message;
  status.dataset.error = String(state.error);
}

function select(tool) {
  if (tool !== active) translateToast('');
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
const main = $('tool-main'), drawer = $('tool-drawer'), toggle = $('drawer-toggle');
const closeButton = $('drawer-close'), backdrop = $('drawer-backdrop');
const mobile = matchMedia('(max-width: 760px)');
const categories = [...document.querySelectorAll('[data-category]')];
const desktopCategories = categories.filter(button => button.hasAttribute('data-desktop-only'));
const railTooltip = $('rail-tooltip');
let tooltipTimer;
function hideRailTooltip() {
  clearTimeout(tooltipTimer);
  railTooltip.hidden = true;
}
function moveRailTooltip(x, y) {
  const left = Math.min(x + 14, innerWidth - railTooltip.offsetWidth - 8);
  const top = Math.min(y + 13, innerHeight - railTooltip.offsetHeight - 8);
  railTooltip.style.left = `${left}px`;
  railTooltip.style.top = `${top}px`;
}
for (const button of categories) {
  let pointer;
  const syncTitle = () => {
    if (desktopLayout.matches) button.removeAttribute('title');
    else button.title = button.getAttribute('aria-label');
    hideRailTooltip();
  };
  desktopLayout.addEventListener('change', syncTitle);
  syncTitle();
  const scheduleTooltip = () => {
    hideRailTooltip();
    if (!desktopLayout.matches) return;
    tooltipTimer = setTimeout(() => {
      railTooltip.textContent = button.getAttribute('aria-label');
      railTooltip.hidden = false;
      moveRailTooltip(...pointer);
    }, 500);
  };
  button.addEventListener('pointerenter', event => {
    if (event.pointerType === 'touch') return;
    pointer = [event.clientX, event.clientY];
    scheduleTooltip();
  });
  button.addEventListener('pointermove', event => {
    pointer = [event.clientX, event.clientY];
    if (!railTooltip.hidden) moveRailTooltip(...pointer);
  });
  button.addEventListener('focus', () => {
    if (!button.matches(':focus-visible')) return;
    const bounds = button.getBoundingClientRect();
    pointer = [bounds.right, bounds.top];
    scheduleTooltip();
  });
  for (const event of ['pointerleave', 'pointercancel', 'blur', 'click']) button.addEventListener(event, hideRailTooltip);
}
document.addEventListener('keydown', event => {
  if (event.key === 'Escape') hideRailTooltip();
});
const review = initReview({ isLocal, onSelect: () => closeDrawer('review-title'),
  toast: createToast($('review-form')), noticeText });
const compress = initCompress($('compress-view'), createToast($('compress-form')), noticeText);
const assistant = initAssistant(createToast($('assistant-form')), setActionIcon, noticeText);
let recommendationsReady = false;
let activeCategory = 'review';
let drawerOpen = false;
function renderDrawer() {
  drawer.hidden = mobile.matches && !drawerOpen;
  backdrop.hidden = !drawerOpen;
  main.inert = drawerOpen;
  $('drawer-toggle').closest('.mobile-header').inert = drawerOpen;
  toggle.setAttribute('aria-expanded', String(drawerOpen));
  document.body.classList.toggle('drawer-open', drawerOpen);
  if (drawerOpen) {
    drawer.setAttribute('role', 'dialog');
    drawer.setAttribute('aria-modal', 'true');
  } else {
    drawer.removeAttribute('role');
    drawer.removeAttribute('aria-modal');
  }
}
function closeDrawer(heading) {
  if (!drawerOpen) return;
  drawerOpen = false;
  renderDrawer();
  (heading ? $(heading) : toggle).focus({ preventScroll: true });
}
function showCategory(category) {
  if (!desktopLayout.matches && desktopCategories.some(button => button.dataset.category === category)) return;
  if (activeCategory === 'compress' && category !== 'compress') compress.deactivate();
  if (activeCategory === 'assistant' && category !== 'assistant') assistant.deactivate();
  if (activeCategory === 'translate' && category !== 'translate') translateToast('');
  activeCategory = category;
  $('assistant-view').hidden = $('assistant-sidebar').hidden = category !== 'assistant';
  $('review-view').hidden = $('review-sidebar').hidden = category !== 'review';
  $('translation-view').hidden = $('translation-sidebar').hidden = category !== 'translate';
  $('compress-view').hidden = $('compress-sidebar').hidden = category !== 'compress';
  $('recommend-view').hidden = $('recommend-sidebar').hidden = category !== 'recommend';
  for (const button of categories) {
    if (button.dataset.category === category) button.setAttribute('aria-current', 'true');
    else button.removeAttribute('aria-current');
  }
  if (category === 'review') review.activate();
  if (category === 'compress') compress.activate();
  if (category === 'assistant') assistant.activate();
  if (category === 'recommend' && !recommendationsReady) {
    initRecommendations($('recommend-nav'), $('recommend-content'), closeDrawer);
    recommendationsReady = true;
  }
}
function syncDesktopCategories() {
  const desktopTool = desktopCategories.find(button => button.dataset.category === activeCategory);
  if (!desktopLayout.matches && desktopTool) {
    const restoreFocus = $(`${activeCategory}-view`).contains(document.activeElement) || drawer.contains(document.activeElement);
    showCategory('review');
    if (restoreFocus) $('review-title').focus();
  }
  for (const button of desktopCategories) button.hidden = !desktopLayout.matches;
}
desktopLayout.addEventListener('change', syncDesktopCategories);
syncDesktopCategories();
for (const button of categories) button.addEventListener('click', () => {
  const { category } = button.dataset;
  showCategory(category);
  if (category === 'recommend' && drawerOpen) {
    closeDrawer('recommend-title');
    scrollTo(0, 0);
  }
});
$('compress-nav').addEventListener('click', () => $('compress-title').focus());
for (const button of buttons) button.addEventListener('click', () => {
  showCategory('translate');
  select(button.dataset.tool);
  closeDrawer('tool-title');
});
toggle.addEventListener('click', () => {
  drawerOpen = true;
  renderDrawer();
  closeButton.focus();
});
closeButton.addEventListener('click', () => closeDrawer());
backdrop.addEventListener('click', () => closeDrawer());
for (const id of ['tool-title', 'review-title', 'recommend-title']) $(id).tabIndex = -1;
mobile.addEventListener('change', () => {
  drawerOpen = false;
  renderDrawer();
  if (mobile.matches && drawer.contains(document.activeElement)) toggle.focus();
});
drawer.addEventListener('keydown', event => {
  if (!drawerOpen) return;
  if (event.key === 'Escape') { event.preventDefault(); closeDrawer(); }
  if (event.key !== 'Tab') return;
  const controls = [...drawer.querySelectorAll('button:not(:disabled), a[href], summary')].filter(control => control.getClientRects().length);
  const first = controls[0], last = controls.at(-1);
  if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
  else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
});
renderDrawer();
source.addEventListener('input', () => {
  const state = states[active];
  if (state.busy) return;
  Object.assign(state, { text: source.value, result: '', complete: false, copied: false });
  const over = Array.from(state.text).length > max;
  report(state, over ? '原文过长，请分段翻译。' : '', over);
  render();
});
source.addEventListener('keydown', event => {
  if (event.key !== 'Enter' || event.shiftKey || event.ctrlKey || event.altKey || event.metaKey ||
      event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  if (!event.repeat && !translate.disabled) form.requestSubmit(translate);
});
select(active);
const recommendationLink = /^#recommend(?:-section-\d+)?$/.test(location.hash);
showCategory(recommendationLink ? 'recommend' : desktopLayout.matches ? 'assistant' : 'review');
if (recommendationLink) {
  $(location.hash.slice(1))?.scrollIntoView();
}

form.addEventListener('submit', async event => {
  event.preventDefault();
  if (translate.disabled) return;
  const target = active, state = states[target];
  const refresh = () => { if (active === target) render(); };
  Object.assign(state, { busy: true, complete: false, result: '', copied: false });
  report(state, '正在等待译文…');
  refresh();
  const startedAt = performance.now();
  let failure = '连接翻译服务失败，请重试。';
  try {
    const headers = { 'Content-Type': 'application/json' };
    const response = await fetch('/api/translate', {
      method: 'POST', headers, body: JSON.stringify({ text: state.text, target }),
      credentials: 'same-origin', redirect: 'error', signal: AbortSignal.timeout(180_000),
    });
    if (response.status === 401) { location.replace('/'); return; }
    if (!response.ok) {
      failure = (await response.json()).message || failure;
      throw new Error();
    }
    if (!response.body) throw new Error();
    let done = false;
    let first = false;
    for await (const { event: type, data } of readSse(response.body)) {
      const payload = JSON.parse(data);
      if (type === 'delta') {
        if (!first && payload.text?.trim()) { first = true; performance.measure('anran-translation-first-text', { start: startedAt, end: performance.now() }); }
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
    performance.measure('anran-translation-complete', { start: startedAt, end: performance.now() });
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
      if (state.message === '已复制译文') state.message = '翻译完成';
      if (active === tool) render();
    }, 1400);
  } catch {
    if (active !== tool || !stillCurrent()) return;
    output.select();
    report(state, '未能自动复制，请手动复制已选中的译文。', true);
    render();
  }
});
