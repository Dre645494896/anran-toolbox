import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { parseSiteOrigin } from './site-auth.mjs';

export async function buildPages({ origin, fetchHealth = fetch, dest = new URL('./dist/pages-redirect/', import.meta.url) } = {}) {
  const url = parseSiteOrigin(origin);
  // An explicit owner-configured destination is required; never reuse the old API origin.
  if (!url || !/^[a-z0-9.-]+(?::[0-9]+)?$/.test(url.host) || !url.hostname.includes('.') ||
    /\.github\.io$/.test(url.hostname)) {
    throw new Error('Set ANRAN_SITE_ORIGIN to the verified site HTTPS origin, without a path or trailing slash.');
  }
  const health = await fetchHealth(new URL('/api/health', url), { redirect: 'error', signal: AbortSignal.timeout(60_000) });
  const ready = health.status === 200 && health.headers.get('x-anran-site-gate') === '1';
  void health.body?.cancel().catch(() => {});
  if (!ready) throw new Error('ANRAN_SITE_ORIGIN did not confirm the same-origin site gate.');
  await mkdir(dest, { recursive: true });
  if ((await readdir(dest)).some(file => file !== 'index.html' && file !== '.nojekyll')) {
    throw new Error('Pages redirect artifact directory contains unexpected files; refusing to publish them.');
  }
  // `url.host` is restricted to safe HTML characters; no request data can choose the destination.
  await writeFile(new URL('index.html', dest), `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="referrer" content="no-referrer">
  <meta http-equiv="refresh" content="0;url=${url.origin}/">
  <title>安然工具箱已迁移</title>
</head>
<body>
  <p>安然工具箱已迁移。<a href="${url.origin}/">前往新网址</a></p>
</body>
</html>
`);
  await writeFile(new URL('.nojekyll', dest), '');
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await buildPages({ origin: process.env.ANRAN_SITE_ORIGIN });
}
