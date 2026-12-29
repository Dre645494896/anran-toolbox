import { readFile } from 'node:fs/promises';

const base = '/product-prices/';
const files = new Map([
  ['', ['index.html', 'text/html; charset=utf-8']],
  ['index.html', ['index.html', 'text/html; charset=utf-8']],
  ['styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['price-data.js', ['price-data.js', 'text/javascript; charset=utf-8']],
  ['fonts/source-han-sans-sc.woff2', ['fonts/source-han-sans-sc.woff2', 'font/woff2']],
  ['fonts/OFL.txt', ['fonts/OFL.txt', 'text/plain; charset=utf-8']],
  ['images/brand-display.webp', ['images/brand-display.webp', 'image/webp']],
  ['images/shop-qr.webp', ['images/shop-qr.webp', 'image/webp']],
  ...Array.from({ length: 7 }, (_, index) => {
    const file = `images/category-${index}.webp`;
    return [file, [file, 'image/webp']];
  }),
]);
const states = new Set(['active', 'out', 'off', 'pending']);
const maxSnapshotBytes = 1024 * 1024;
const scriptPrefix = 'window.PRICE_DATA = ';
const validDate = value => typeof value === 'string' && Number.isFinite(Date.parse(value));
const validPrice = value => value === null || (Number.isFinite(value) && value >= 0);
const validText = value => value === null || typeof value === 'string';

export function validatePriceSnapshot(snapshot) {
  if (!validDate(snapshot?.checkedAt) || !Array.isArray(snapshot.items) || !snapshot.items.length) {
    throw new Error('价格快照缺少有效的核验时间或商品。');
  }
  for (const item of snapshot.items) {
    if (!item || !Number.isInteger(item.category) || item.category < 0 || item.category >= 7 ||
        typeof item.name !== 'string' || !item.name.trim() || !states.has(item.state) ||
        ![item.posterName, item.spec, item.unit].every(validText) ||
        ![item.minPrice, item.maxPrice].every(validPrice) || item.maxPrice < item.minPrice ||
        (item.checkedAt !== null && !validDate(item.checkedAt)) ||
        (item.url !== null && !/^https:\/\/www\.anranego\.com\/#\/goods\/detail\?id=[\w-]+$/.test(item.url)) ||
        !Array.isArray(item.variants) || item.variants.some(sku =>
          !sku || typeof sku.name !== 'string' || !validPrice(sku.price) ||
          (sku.inStock !== null && typeof sku.inStock !== 'boolean'))) {
      throw new Error('价格快照有格式无效的商品记录。');
    }
  }
  return { checkedAt: snapshot.checkedAt, items: snapshot.items };
}

export function priceSnapshotScript(snapshot) {
  const json = JSON.stringify(snapshot).replaceAll('<', '\\u003c');
  return `${scriptPrefix}${json};\n`;
}

export function parsePriceSnapshotScript(script) {
  const text = script.trim();
  if (!text.startsWith(scriptPrefix) || !text.endsWith(';')) {
    throw new Error('无法读取价格快照。');
  }
  return validatePriceSnapshot(JSON.parse(text.slice(scriptPrefix.length, -1)));
}

export async function fetchPriceSnapshot(source, fetchSnapshot = fetch) {
  const url = new URL(source);
  if (url.protocol !== 'https:' || url.username || url.password) {
    throw new Error('价格快照来源必须为 HTTPS 地址。');
  }
  const response = await fetchSnapshot(url, { redirect: 'error', signal: AbortSignal.timeout(5000) });
  if (!response.ok || !response.body) throw new Error('价格快照无法读取。');
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.length;
    if (bytes > maxSnapshotBytes) {
      await reader.cancel();
      throw new Error('价格快照超过大小限制。');
    }
    chunks.push(value);
  }
  return validatePriceSnapshot(JSON.parse(Buffer.concat(chunks).toString('utf8')));
}

export function createProductPricePage(source, fetchSnapshot = fetch) {
  let current;
  let checkedAt;
  let hasPublishedSnapshot = false;
  let refreshAfter = 0;
  let refreshing;

  async function priceData(file) {
    current ??= await readFile(file, 'utf8');
    if (!source) return current;
    checkedAt ??= Date.parse(parsePriceSnapshotScript(current).checkedAt);
    if (Date.now() >= refreshAfter) {
      refreshing ??= fetchPriceSnapshot(typeof source === 'function' ? source() : source, fetchSnapshot).then(snapshot => {
        const nextTime = Date.parse(snapshot.checkedAt);
        if (nextTime >= checkedAt && nextTime <= Date.now() + 5 * 60_000) {
          current = priceSnapshotScript(snapshot);
          checkedAt = nextTime;
          hasPublishedSnapshot = true;
        }
      }).catch(() => {
        // Continue serving the last verified snapshot while storage is unavailable.
      }).finally(() => {
        refreshAfter = Date.now() + 60_000;
        refreshing = undefined;
      });
      await refreshing;
    }
    return current;
  }

  return async (req, res, sendAsset) => {
    const [path] = req.url.split('?', 1);
    if (path === base.slice(0, -1)) {
      res.writeHead(308, { Location: base });
      res.end();
      return true;
    }
    if (!path.startsWith(base)) return false;
    const match = files.get(path.slice(base.length));
    if (!match) return false;
    const [name, type] = match;
    try {
      const file = new URL(`.${base}${name}`, import.meta.url);
      const data = name === 'price-data.js' ? await priceData(file) : await readFile(file);
      if (name === 'price-data.js') {
        res.setHeader('X-Anran-Price-Source', hasPublishedSnapshot ? 'published' : 'bundled');
      }
      sendAsset(res, req.method, data, type);
    } catch {
      sendAsset(res, req.method, '暂时无法读取价格表资源。', 'text/plain; charset=utf-8', 503);
    }
    return true;
  };
}
