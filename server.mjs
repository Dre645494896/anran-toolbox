import { createServer } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { prompt, canonicalizeTerms } from './prompt.mjs';
import { englishPrompt, canonicalizeEnglish } from './english-prompt.mjs';
import { readSse } from './sse.mjs';

const ENDPOINT = 'https://api.muzeai.top/v1/chat/completions';
const MAX_CHARS = 20_000;
const MAX_BODY = 128 * 1024;
const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
  ['/anran-icon.png', ['anran-icon.png', 'image/png']],
  ['/app.mjs', ['app.mjs', 'text/javascript; charset=utf-8']],
  ['/sse.mjs', ['sse.mjs', 'text/javascript; charset=utf-8']],
].map(([path, [file, type]]) => [path, [readFileSync(new URL(file, import.meta.url)), type]]));

function json(res, status, message) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ message }));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_BODY) reject(413);
      else chunks.push(chunk);
    });
    req.on('end', () => {
      if (size > MAX_BODY) return;
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(400); }
    });
    req.on('error', () => reject(400));
  });
}

const digest = value => createHash('sha256').update(value).digest();

export function createApp({ key, cloud, fetchUpstream = fetch, firstTimeout = 60_000, idleTimeout = 45_000 } = {}) {
  if (cloud && (!key || typeof cloud.password !== 'string' || cloud.password.length < 20 || cloud.password.length > 128 ||
    !/^[!-~]+$/.test(cloud.password) || !/^https:\/\/[a-z0-9-]+\.github\.io$/.test(cloud.origin))) {
    throw new Error('云端配置需要 Muze AI 密钥、GitHub Pages 来源和 20–128 字符的访问密码。');
  }
  const passwordHash = cloud && digest(cloud.password);
  let remaining = 20, refilledAt = Date.now(), inFlight = 0;
  return createServer({ requestTimeout: 30_000 }, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
    const port = req.socket.localPort;
    const host = `127.0.0.1:${port}`;
    if (!cloud && req.headers.host !== host) return json(res, 403, '请通过启动窗口显示的本地地址打开网页。');
    if (cloud && req.method === 'GET' && req.url === '/api/health') {
      res.setHeader('X-Anran-Translation-Targets', 'mn, en');
      return json(res, 200, 'ok');
    }
    if (!cloud && req.method === 'GET' && assets.has(req.url)) {
      const [body, type] = assets.get(req.url);
      res.writeHead(200, { 'Content-Type': type });
      return res.end(body);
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
    } else if (req.headers.origin !== `http://${host}` || (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin')) {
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
    catch (status) { if (!res.destroyed) json(res, status, status === 413 ? '原文过长，请分段翻译。' : '请求格式不正确。'); return; }
    const target = body?.target ?? 'mn';
    if (target !== 'mn' && target !== 'en') return json(res, 400, '当前服务不支持该翻译方向。');
    const text = body?.text;
    if (typeof text !== 'string' || !text.trim()) return json(res, 400, '请先输入需要翻译的中文。');
    let chars = 0;
    for (const _ of text) if (++chars > MAX_CHARS) return json(res, 413, '原文超过 20,000 个字符，请分段翻译。');
    if (!key) return json(res, 503, '尚未配置 Muze AI 密钥，请在本机填写 .env 后重启服务。');
    if (res.destroyed) return;
    if (cloud) {
      const now = Date.now();
      if (now - refilledAt >= 60_000) { remaining = 20; refilledAt = now; }
      if (inFlight >= 3 || remaining <= 0) return json(res, 429, '翻译请求较多，请稍候再试。');
      remaining--;
      inFlight++;
    }

    const controller = new AbortController();
    let timer, received = false, nonblank = false, expired = false;
    const arm = ms => {
      clearTimeout(timer);
      timer = setTimeout(() => { expired = true; controller.abort(); }, ms);
    };
    const cancel = () => controller.abort();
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
      const upstream = await fetchUpstream(ENDPOINT, {
        method: 'POST', redirect: 'error', signal: controller.signal,
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', Accept: 'text/event-stream' },
        body: JSON.stringify({ model: 'gpt-6-luna', stream: true,
          messages: [{ role: 'system', content: target === 'en' ? englishPrompt : prompt }, { role: 'user', content: text }] }),
      });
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
          return res.end();
        }
        const item = JSON.parse(frame.data);
        if (item.error || frame.event === 'error') return fail(502, 'Muze AI 返回了流式错误，请重试。');
        const choice = item.choices?.[0];
        const delta = choice?.delta?.content;
        if (typeof delta === 'string' && delta) {
          if (!received) {
            received = true;
            res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'X-Accel-Buffering': 'no' });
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
      if (expired) return fail(504, received ? '翻译中途超时，译文不完整，请重试。' : '等待首段译文超时，请重试。');
      return fail(502, received ? '翻译中途断流，译文不完整，请重试。' : '无法读取 Muze AI 的译文，请检查网络后重试。');
    } finally {
      clearTimeout(timer);
      res.off('close', cancel);
      if (cloud) inFlight--;
    }
  });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const port = Number(process.env.PORT || 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error('PORT 必须是 1–65535 的整数。');
    process.exit(1);
  }
  const key = process.env.MUZE_API_KEY?.trim();
  const isCloud = process.env.DEPLOY_MODE === 'cloud';
  const cloud = isCloud ? { origin: process.env.PAGES_ORIGIN, password: process.env.ACCESS_PASSWORD } : undefined;
  const server = createApp({ key, cloud });
  server.on('error', error => {
    console.error(error.code === 'EADDRINUSE' ? `端口 ${port} 已占用，请在 .env 中改用其他 PORT。` : '无法启动本地翻译服务。');
    process.exitCode = 1;
  });
  server.listen(port, isCloud ? '0.0.0.0' : '127.0.0.1', () => {
    console.log(isCloud ? `Anran Toolbox API listening on port ${port}` : `中蒙翻译： http://127.0.0.1:${port}/`);
    if (!key) console.log('尚未配置密钥：请填写项目目录中的 .env，再重启。');
  });
}
