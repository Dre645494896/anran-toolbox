import { logoColumns, recommendations } from './recommend-data.mjs';

const navigation = [
  '常用推荐',
  '社区资讯',
  ['灵感采集', '发现产品', '界面灵感', '网页灵感'],
  ['素材资源', '图标素材', 'LOGO设计', '平面素材', 'UI资源', 'Sketch资源', '字体资源', 'Mockup', '摄影图库', 'PPT资源'],
  ['常用工具', '图形创意', '界面设计', '交互动效', '在线配色', '在线工具', 'Chrome插件'],
  ['学习教程', '设计规范', '视频教程', '设计文章', '设计电台', '交互设计'],
  'UED团队',
];

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function externalLink(className, url, label) {
  const link = element('a', className, label);
  link.href = url;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  return link;
}

function card([name, description, url, logoIndex]) {
  const link = externalLink('recommend-card', url);
  link.title = `${description}\n${url}`;
  const logo = element('span', 'recommend-card-logo', logoIndex === null ? Array.from(name)[0] : '');
  logo.setAttribute('aria-hidden', 'true');
  if (logoIndex !== null) {
    const column = logoIndex % logoColumns;
    const row = Math.floor(logoIndex / logoColumns);
    logo.classList.add('recommend-card-sprite');
    logo.style.backgroundPosition = `${column * -40}px ${row * -40}px`;
  }
  const copy = element('span', 'recommend-card-copy');
  copy.append(element('strong', '', name), element('span', '', description));
  link.append(logo, copy);
  return link;
}

export function initRecommendations(nav, content, onSelect) {
  const headings = new Map();
  for (const [name, entries] of Object.entries(recommendations)) {
    const section = element('section', 'recommend-section');
    const heading = element('h2', '', name);
    heading.id = `recommend-section-${headings.size + 1}`;
    heading.tabIndex = -1;
    section.setAttribute('aria-labelledby', heading.id);
    const grid = element('div', 'recommend-grid');
    grid.append(...entries.map(card));
    section.append(heading, grid);
    content.append(section);
    headings.set(name, heading);
  }

  const links = new Map();
  function categoryLink(name) {
    const heading = headings.get(name);
    const link = element('a', 'recommend-nav-link', name);
    link.href = `#${heading.id}`;
    link.addEventListener('click', event => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      onSelect(heading.id);
      heading.focus({ preventScroll: true });
      heading.scrollIntoView({ block: 'start' });
    });
    links.set(name, link);
    return link;
  }

  for (const group of navigation) {
    if (typeof group === 'string') {
      nav.append(categoryLink(group));
      continue;
    }
    const [label, ...names] = group;
    const details = element('details', 'recommend-nav-group');
    const children = element('div', 'recommend-nav-children');
    children.append(...names.map(categoryLink));
    details.append(element('summary', '', label), children);
    nav.append(details);
  }
  nav.append(externalLink('recommend-nav-link', 'https://webstack.cc/cn/about.html', '关于本站 ↗'));

  const firstHeading = headings.values().next().value;
  let current;
  function syncCurrentCategory() {
    if (!content.getClientRects().length) return;
    const scrollMargin = parseFloat(getComputedStyle(firstHeading).scrollMarginBlockStart);
    const boundary = Math.max(64, scrollMargin + 1);
    let visible = links.get('常用推荐');
    for (const [name, heading] of headings) {
      if (heading.getBoundingClientRect().top > boundary) break;
      if (links.has(name)) visible = links.get(name);
    }
    if (current === visible) return;
    current?.removeAttribute('aria-current');
    visible.setAttribute('aria-current', 'location');
    current = visible;
  }

  let frame;
  window.addEventListener('scroll', () => {
    if (frame !== undefined || !content.getClientRects().length) return;
    frame = requestAnimationFrame(() => {
      frame = undefined;
      syncCurrentCategory();
    });
  }, { passive: true });
  syncCurrentCategory();
}
