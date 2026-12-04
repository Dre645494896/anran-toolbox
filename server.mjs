import { createServer } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { prompt, canonicalizeTerms } from './prompt.mjs';
import { englishPrompt, canonicalizeEnglish } from './english-prompt.mjs';
import { readSse } from './sse.mjs';
import { readReviewStandards } from './review-standards.mjs';
import { createSiteAuth } from './site-auth.mjs';
import { createModelWarmup } from './model-warmup.mjs';

const ENDPOINT = 'https://api.muzeai.top/v1/chat/completions';
const MAX_CHARS = 20_000;
const MAX_BODY = 128 * 1024;
const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
  ['/anran-icon.png', ['anran-icon.png', 'image/png']],
  ['/app.mjs', ['app.mjs', 'text/javascript; charset=utf-8']],
  ['/review-ui.mjs', ['review-ui.mjs', 'text/javascript; charset=utf-8']],
  ['/review-history.mjs', ['review-history.mjs', 'text/javascript; charset=utf-8']],
  ['/review-limits.mjs', ['review-limits.mjs', 'text/javascript; charset=utf-8']],
  ['/sse.mjs', ['sse.mjs', 'text/javascript; charset=utf-8']],
]);
const loginPage = readFileSync(new URL('./login.html', import.meta.url), 'utf8');
const loginAssets = new Map([
  ['/anran-icon.png', assets.get('/anran-icon.png')],
  ['/login.css', ['login.css', 'text/css; charset=utf-8']],
  ['/login-effect.mjs', ['login-effect.mjs', 'text/javascript; charset=utf-8']],
  ['/login-aurora.mjs', ['login-aurora.mjs', 'text/javascript; charset=utf-8']],
  ['/RAYAI_AURORA_NOTICE.md', ['RAYAI_AURORA_NOTICE.md', 'text/plain; charset=utf-8']],
]);

function asset(res, method, body, type, status = 200) {
  res.writeHead(status, { 'Content-Type': type });
  res.end(method === 'HEAD' ? undefined : body);
}

function showLogin(res, method, status = 200, error = '') {
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
  // Only server-owned literal messages are passed to this template.
  const html = error ? loginPage.replace('<!-- login-error -->', `<p role="alert" class="error">${error}</p>`) : loginPage;
  asset(res, method, html, 'text/html; charset=utf-8', status);
}

function json(res, status, message) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ message }));
}

async function readBody(req, { limit = MAX_BODY, parse = JSON.parse, deadline = 15_000 } = {}) {
  let timer;
  try {
    return await new Promise((resolve, reject) => {
      let size = 0;
      const chunks = [];
      timer = setTimeout(() => { size = limit + 1; chunks.length = 0; reject(408); }, deadline);
      req.on('data', chunk => {
        size += chunk.length;
        if (size > limit) { chunks.length = 0; reject(413); }
        else chunks.push(chunk);
      });
      req.on('end', () => {
        if (size > limit) return;
        try { resolve(parse(Buffer.concat(chunks).toString('utf8'))); }
        catch { reject(400); }
      });
      req.on('error', () => reject(400));
    });
  } finally { clearTimeout(timer); }
}

const digest = value => createHash('sha256').update(value).digest();

export function createApp({ key, site, cloud, review, fetchUpstream = fetch, firstTimeout = 60_000, idleTimeout = 45_000, onTranslationTiming, production = false } = {}) {
  if (production && !site) throw new Error('生产环境必须配置站点访问保护。');
  if (site && cloud) throw new Error('站点访问保护不能和旧版云端测试模式同时使用。');
  const auth = site && createSiteAuth(site, { allowLoopback: !production });
  const alternateAuth = site?.alternateOrigin ? createSiteAuth({ ...site, origin: site.alternateOrigin }) : null;
  if (alternateAuth && (auth.local || alternateAuth.host === auth.host)) throw new Error('备用网址必须是不同的 HTTPS 站点。');
  if (cloud && (!key || typeof cloud.password !== 'string' || cloud.password.length < 20 || cloud.password.length > 128 ||
    !/^[!-~]+$/.test(cloud.password) || !/^https:\/\/[a-z0-9-]+\.github\.io$/.test(cloud.origin))) {
    throw new Error('云端配置需要 Muze AI 密钥、GitHub Pages 来源和 20–128 字符的访问密码。');
  }
  const passwordHash = cloud && digest(cloud.password);
  const warm = auth && key ? createModelWarmup({ key, fetchUpstream }) : null;
  let reviewHandler;
  let remaining = 20, refilledAt = Date.now(), inFlight = 0;
  let loginAttempts = 0, loginWindow = Date.now();
  const loginSources = new Map();
  return createServer({ requestTimeout: 480_000, headersTimeout: 15_000 }, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
    const port = req.socket.localPort;
    const host = `127.0.0.1:${port}`;
    const isRead = req.method === 'GET' || req.method === 'HEAD';
    const isPage = req.url === '/' || req.url === '/index.html';
    const requestAuth = alternateAuth && req.headers.host === alternateAuth.host ? alternateAuth : auth;
    if (requestAuth) {
      res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
      // Render's health-check Host can be a verified alternate domain. This probe returns no feature data.
      if (isRead && req.url === '/api/health') {
        res.setHeader('X-Anran-Site-Gate', '1');
        const revision = process.env.RENDER_GIT_COMMIT;
        if (/^[a-f0-9]{40}$/.test(revision ?? '')) res.setHeader('X-Anran-Revision', revision);
        return json(res, 200, 'ok');
      }
      if (req.headers.host !== requestAuth.host) return json(res, 403, '请使用工具箱的正式网址。');
      if (!isRead && !requestAuth.sameOriginWrite(req)) return json(res, 403, '请从安然工具箱网页提交。');
      if (isRead && loginAssets.has(req.url)) {
        const [file, type] = loginAssets.get(req.url);
        try { return asset(res, req.method, readFileSync(new URL(file, import.meta.url)), type); }
        catch { return json(res, 404, '未找到该页面。'); }
      }
      if (req.url === '/api/login') {
        if (req.method !== 'POST') return json(res, 405, '请求方法不正确。');
        if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/x-www-form-urlencoded') {
          return json(res, 415, '请求格式不正确。');
        }
        const now = Date.now();
        if (now - loginWindow >= 60_000) { loginAttempts = 0; loginSources.clear(); loginWindow = now; }
        // Do not trust client-supplied forwarded headers. If the proxy shares one peer address,
        // use the global cap rather than treating all Render users as a single login source.
        const source = requestAuth.local ? req.socket.remoteAddress : undefined;
        const attempts = source ? loginSources.get(source) ?? 0 : 0;
        if (loginAttempts >= 20 || attempts >= 10) {
          res.setHeader('Retry-After', Math.max(1, Math.ceil((loginWindow + 60_000 - now) / 1000)));
          return showLogin(res, req.method, 429, '尝试次数过多，请稍后再试。');
        }
        loginAttempts++;
        if (source) loginSources.set(source, attempts + 1);
        let values;
        try { values = await readBody(req, { limit: 1024, parse: body => new URLSearchParams(body).getAll('password') }); }
        catch (status) {
          if (!res.destroyed) {
            if (status === 408 || status === 413) res.setHeader('Connection', 'close');
            return showLogin(res, req.method, status, status === 408 ? '登录请求超时，请重试。' : '登录请求格式不正确。');
          }
          return;
        }
        if (values.length !== 1 || !requestAuth.validPassword(values[0])) return showLogin(res, req.method, 401, '访问密码不正确。');
        if (res.destroyed) return;
        if (source) loginSources.delete(source);
        res.writeHead(303, { 'Set-Cookie': requestAuth.setCookie(), Location: '/' });
        res.end();
        if (inFlight === 0) warm?.start();
        return;
      }
      if (req.url === '/api/logout') {
        if (req.method !== 'POST') return json(res, 405, '请求方法不正确。');
        res.writeHead(204, { 'Set-Cookie': requestAuth.clearCookie() });
        return res.end();
      }
      const authenticated = requestAuth.hasSession(req.headers.cookie);
      if (isRead && req.url === '/login') {
        if (!authenticated) return showLogin(res, req.method);
        res.writeHead(303, { Location: '/' });
        return res.end();
      }
      if (!authenticated) {
        if (isRead && isPage) return showLogin(res, req.method);
        if (req.url.startsWith('/api/') || assets.has(req.url)) return json(res, 401, '请先登录安然工具箱。');
        return json(res, 404, '未找到该页面。');
      }
      if (isPage && req.method === 'GET' && inFlight === 0) warm?.start();
    } else if (!cloud && req.headers.host !== host) return json(res, 403, '请通过启动窗口显示的本地地址打开网页。');
    if (cloud && req.method === 'GET' && req.url === '/api/health') {
      res.setHeader('X-Anran-Translation-Targets', 'mn, en');
      return json(res, 200, 'ok');
    }
    if (!cloud && isRead && assets.has(req.url)) {
      const [file, type] = assets.get(req.url);
      try { return asset(res, req.method, readFileSync(new URL(file, import.meta.url)), type); }
      catch { return json(res, 404, '未找到该页面。'); }
    }
    if (req.url === '/api/review' || req.url === '/api/review/booklet') {
      try {
        reviewHandler ??= import('./review-api.mjs').then(({ createReviewHandler }) => createReviewHandler({
          key, cloud, review, fetchUpstream, authorized: Boolean(auth), localOcr: auth ? auth.local : !cloud,
        }));
        return await (await reviewHandler)(req, res, host);
      } catch {
        if (!res.headersSent && !res.destroyed) return json(res, 503, '审核服务暂不可用。');
        if (!res.destroyed) res.end();
        return;
      }
    }
    if (req.url !== '/api/translate') return json(res, 404, '未找到该页面。');
    if (cloud) {
      res.setHeader('Vary', 'Origin');
      if (req.headers.origin !== cloud.origin) return json(res, 403, '请从 Anran Toolbox 网页提交。');
      res.setHeader('Access-Control-Allow-Origin', cloud.origin);
      if (req.method === 'OPTIONS') {
        res.writeHead(204, { 'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Headers': 'Authorization, Content-Type' });
        return res.end();
      }
    } else if (!auth && (req.headers.origin !== `http://${host}` || (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin'))) {
      return json(res, 403, '请从本地翻译网页提交。');
    }
    if (req.method !== 'POST') return json(res, 405, '请求方法不正确。');
    if (cloud) {
      const auth = req.headers.authorization || '';
      if (auth.length > 135 || !auth.startsWith('Bearer ') || !timingSafeEqual(passwordHash, digest(auth.slice(7)))) {
        return json(res, 401, '访问密码不正确。');
      }
    }
    if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') return json(res, 415, '请求格式不正确。');
    let body;
    try { body = await readBody(req); }
    catch (status) {
      if (!res.destroyed) {
        if (status === 408 || status === 413) res.setHeader('Connection', 'close');
        json(res, status, status === 413 ? '原文过长，请分段翻译。' : status === 408 ? '请求超时，请重试。' : '请求格式不正确。');
      }
      return;
    }
    const target = body?.target ?? 'mn';
    if (target !== 'mn' && target !== 'en') return json(res, 400, '当前服务不支持该翻译方向。');
    const text = body?.text;
    if (typeof text !== 'string' || !text.trim()) return json(res, 400, '请先输入需要翻译的中文。');
    let chars = 0;
    for (const _ of text) if (++chars > MAX_CHARS) return json(res, 413, '原文超过 20,000 个字符，请分段翻译。');
    if (!key) return json(res, 503, '尚未配置 Muze AI 密钥，请在本机填写 .env 后重启服务。');
    if (res.destroyed) return;
    if (cloud || auth) {
      const now = Date.now();
      if (now - refilledAt >= 60_000) { remaining = 20; refilledAt = now; }
      if (inFlight >= 3 || remaining <= 0) return json(res, 429, '翻译请求较多，请稍候再试。');
      remaining--;
      inFlight++;
    }

    const startedAt = performance.now();
    let upstreamHeadersMs = null, firstDeltaMs = null, outcome = 'error';
    const controller = new AbortController();
    let timer, received = false, nonblank = false, expired = false;
    const arm = ms => {
      clearTimeout(timer);
      timer = setTimeout(() => { expired = true; controller.abort(); }, ms);
    };
    const cancel = () => { outcome = 'aborted'; controller.abort(); };
    res.on('close', cancel);
    const send = (event, payload) => res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
    const fail = (status, message) => {
      if (res.destroyed) return;
      if (!res.headersSent) return json(res, status, message);
      send('error', { message });
      res.end();
    };
    arm(firstTimeout);
    try {
      warm?.yieldToUser();
      const upstream = await fetchUpstream(ENDPOINT, {
        method: 'POST', redirect: 'error', signal: controller.signal,
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', Accept: 'text/event-stream' },
        body: JSON.stringify({ model: 'gpt-6-luna', stream: true,
          messages: [{ role: 'system', content: target === 'en' ? englishPrompt : prompt }, { role: 'user', content: text }] }),
      });
      upstreamHeadersMs = performance.now() - startedAt;
      if (!upstream.ok) {
        void upstream.body?.cancel().catch(() => {});
        if ([401, 403].includes(upstream.status)) return fail(502, 'Muze AI 鉴权失败，请检查密钥及其模型权限。');
        if (upstream.status === 429) return fail(429, 'Muze AI 请求受限，请稍后重试或检查账号额度。');
        return fail(502, `Muze AI 请求失败（HTTP ${upstream.status}）。`);
      }
      if (!upstream.body || !/^text\/event-stream\b/i.test(upstream.headers.get('content-type') || '')) {
        void upstream.body?.cancel().catch(() => {});
        return fail(502, 'Muze AI 未返回流式响应。');
      }
      let stopped = false;
      const parts = [];
      for await (const frame of readSse(upstream.body)) {
        if (frame.data.trim() === '[DONE]') {
          if (!nonblank || !stopped) return fail(502, 'Muze AI 未返回完整译文，请重试。');
          const translated = parts.join('');
          send('done', { text: target === 'en' ? canonicalizeEnglish(translated, text) : canonicalizeTerms(translated) });
          outcome = 'done';
          return res.end();
        }
        const item = JSON.parse(frame.data);
        if (item.error || frame.event === 'error') return fail(502, 'Muze AI 返回了流式错误，请重试。');
        const choice = item.choices?.[0];
        const delta = choice?.delta?.content;
        if (typeof delta === 'string' && delta) {
          if (!received) {
            received = true;
            firstDeltaMs = performance.now() - startedAt;
            res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'X-Accel-Buffering': 'no',
              'Server-Timing': `upstream;dur=${upstreamHeadersMs.toFixed(1)}, first-delta;dur=${firstDeltaMs.toFixed(1)}` });
          }
          parts.push(delta);
          nonblank ||= !!delta.trim();
          arm(idleTimeout);
          send('delta', { text: delta });
        }
        if (choice?.finish_reason === 'stop') stopped = true;
        else if (choice?.finish_reason === 'length') return fail(502, '译文达到模型输出上限，请将原文分段后重试。');
        else if (choice?.finish_reason) return fail(502, '模型没有正常完成翻译，请重试。');
      }
      return fail(502, received ? '翻译中途断流，译文不完整，请重试。' : 'Muze AI 未返回译文，请重试。');
    } catch {
      if (expired) {
        outcome = 'timeout';
        return fail(504, received ? '翻译中途超时，译文不完整，请重试。' : '等待首段译文超时，请重试。');
      }
      return fail(502, received ? '翻译中途断流，译文不完整，请重试。' : '无法读取 Muze AI 的译文，请检查网络后重试。');
    } finally {
      clearTimeout(timer);
      res.off('close', cancel);
      if (cloud || auth) inFlight--;
      try {
        // Observers receive timings and the outcome only. A faulty observer cannot alter the stream.
        if (onTranslationTiming) Promise.resolve(onTranslationTiming({
          upstreamHeadersMs, firstDeltaMs, durationMs: performance.now() - startedAt, outcome,
        })).catch(() => {});
      } catch { /* Ignore timing observer failures. */ }
    }
  });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const port = Number(process.env.PORT || 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error('PORT 必须是 1–65535 的整数。');
    process.exit(1);
  }
  const env = process.env;
  const key = env.MUZE_API_KEY?.trim();
  const mode = env.DEPLOY_MODE;
  if (mode && !['site', 'cloud', 'local'].includes(mode)) {
    console.error('DEPLOY_MODE 必须为 site、cloud（旧名）或 local。');
    process.exit(1);
  }
  // An existing Render deployment using `cloud` must fail closed until the new variables are set.
  const production = mode === 'cloud' || env.NODE_ENV === 'production' || env.RENDER === 'true';
  const site = { origin: env.SITE_ORIGIN, alternateOrigin: env.SITE_ALTERNATE_ORIGIN, password: env.ACCESS_PASSWORD, sessionSecret: env.SITE_SESSION_SECRET };
  const review = { images: env.REVIEW_IMAGE_ENABLED === '1', directPdf: env.REVIEW_DIRECT_PDF === '1' };
  const standardsPath = process.env.REVIEW_STANDARDS_FILE?.trim();
  if (standardsPath) {
    try { review.standards = readReviewStandards(standardsPath); }
    catch { console.error('审核标准读取失败或校验不通过；审核未启用，翻译不受影响。'); }
  }
  let server;
  const onTranslationTiming = env.TRANSLATION_TIMING === '1' ? metrics => {
    console.info('translation_timing', JSON.stringify(Object.fromEntries(Object.entries(metrics).map(([name, value]) => [name, typeof value === 'number' ? Math.round(value) : value]))));
  } : undefined;
  try { server = createApp({ key, site, review, production, onTranslationTiming }); }
  catch (error) { console.error(error.message); process.exit(1); }
  const isCloud = site?.origin.startsWith('https:');
  if (site && !isCloud && site.origin !== `http://127.0.0.1:${port}`) {
    console.error('本机 SITE_ORIGIN 必须与监听端口一致。');
    process.exit(1);
  }
  server.on('error', error => {
    console.error(error.code === 'EADDRINUSE' ? `端口 ${port} 已占用，请在 .env 中改用其他 PORT。` : '无法启动本地翻译服务。');
    process.exitCode = 1;
  });
  server.listen(port, isCloud ? '0.0.0.0' : '127.0.0.1', () => {
    console.log(isCloud ? `Anran Toolbox listening on port ${port}` : `安然工具箱： http://127.0.0.1:${port}/`);
    if (!key) console.log('尚未配置密钥：请填写项目目录中的 .env，再重启。');
  });
}
