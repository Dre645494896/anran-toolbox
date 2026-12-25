import { execFile } from 'node:child_process';
import { copyFile, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import {
  fetchPriceSnapshot,
  parsePriceSnapshotScript,
  priceSnapshotScript,
} from '../product-prices.mjs';

const run = promisify(execFile);
const output = process.argv[2];
if (!output) throw new Error('用法：node price-sync/refresh.mjs <输出快照 JSON 路径>');

const baselineFile = new URL('../product-prices/price-data.js', import.meta.url);
const baseline = parsePriceSnapshotScript(await readFile(baselineFile, 'utf8'));
const source = process.env.PRODUCT_PRICE_SNAPSHOT_URL;
const previous = source ? await fetchPriceSnapshot(source) : baseline;
if (Date.parse(previous.checkedAt) < Date.parse(baseline.checkedAt)) {
  throw new Error('现网快照早于随站发布的基线，请核对数据来源。');
}

const work = await mkdtemp(join(tmpdir(), 'anran-price-sync-'));
try {
  const files = ['mall-sync.py', 'mall-details.py', 'build-prices.py', 'poster-products.json'];
  await Promise.all(files.map(file => copyFile(new URL(file, import.meta.url), join(work, file))));
  await writeFile(join(work, 'price-data.js'), priceSnapshotScript(previous));

  const python = process.env.PRODUCT_PRICE_PYTHON || 'python3';
  for (const script of ['mall-sync.py', 'mall-details.py']) {
    await run(python, [script], { cwd: work, timeout: 10 * 60_000 });
  }
  await run(python, ['build-prices.py', '--snapshot-only'], { cwd: work, timeout: 60_000 });
  const updated = parsePriceSnapshotScript(await readFile(join(work, 'price-data.js'), 'utf8'));
  const visible = data => data.items.filter(item => item.state !== 'off');
  const pending = data => data.filter(item => item.state === 'pending').length;
  const earlier = visible(previous);
  const next = visible(updated);
  const categories = new Set(next.map(item => item.category));
  const nextTime = Date.parse(updated.checkedAt);
  if (nextTime <= Date.parse(previous.checkedAt) || nextTime > Date.now() + 5 * 60_000 ||
      next.length < earlier.length * 0.7 || earlier.some(item => !categories.has(item.category)) ||
      pending(next) > pending(earlier) + Math.max(5, Math.floor(earlier.length * 0.1))) {
    throw new Error('核验时间、商品数量、分类或待确认数量异常，保留上一份价格快照。');
  }
  const destination = resolve(output);
  const staging = `${destination}.${process.pid}.tmp`;
  try {
    await writeFile(staging, JSON.stringify(updated) + '\n', { flag: 'wx' });
    await rename(staging, destination);
  } finally {
    await rm(staging, { force: true });
  }
  console.log(JSON.stringify({ checkedAt: updated.checkedAt, products: next.length, pending: pending(next) }));
} finally {
  await rm(work, { recursive: true, force: true });
}
