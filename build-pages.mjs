import { mkdir, readFile, copyFile, writeFile } from 'node:fs/promises';
const origin = process.env.ANRAN_API_ORIGIN || '';
if (!/^https:\/\/[a-z0-9-]+\.onrender\.com$/.test(origin)) throw new Error('Set ANRAN_API_ORIGIN to the Render HTTPS origin, without a trailing slash.');
const dest = new URL('./dist/pages/', import.meta.url);
const html = await readFile(new URL('./index.html', import.meta.url), 'utf8');
const marker = '<meta name="anran-api-origin" content="">';
if (!html.includes(marker)) throw new Error('Missing API origin marker.');
await mkdir(dest, { recursive: true });
for (const file of ['app.mjs', 'sse.mjs', 'style.css', 'anran-icon.png']) await copyFile(new URL(file, import.meta.url), new URL(file, dest));
await writeFile(new URL('index.html', dest), html.replace(marker,
  `<meta http-equiv="Content-Security-Policy" content="default-src 'self'; connect-src ${origin}; base-uri 'none'; form-action 'none'">\n  <meta name="anran-api-origin" content="${origin}">`));
await writeFile(new URL('.nojekyll', dest), '');
