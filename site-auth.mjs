import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const SESSION_COOKIE = '__Host-anran_session';
export const LOCAL_SESSION_COOKIE = 'anran_local_session';
export const SESSION_SECONDS = 8 * 60 * 60;
const digest = value => createHash('sha256').update(value).digest();
const validPassword = value => typeof value === 'string' && /^[!-~]{20,128}$/.test(value);

export function parseSiteOrigin(value, { allowLoopback = false } = {}) {
  let url;
  try { url = new URL(value); } catch { return null; }
  if (url.origin !== value || url.origin === 'null') return null;
  if (url.protocol === 'https:') return url;
  if (allowLoopback && url.protocol === 'http:' && url.hostname === '127.0.0.1') return url;
  return null;
}

export function createSiteAuth({ origin, password, sessionSecret }, { now = Date.now, allowLoopback = false } = {}) {
  const url = parseSiteOrigin(origin, { allowLoopback });
  if (!url) throw new Error('SITE_ORIGIN 必须是有效的 HTTPS 来源（不含路径或尾部斜杠）；本机允许使用 127.0.0.1。');
  if (!validPassword(password)) throw new Error('ACCESS_PASSWORD 必须为 20–128 个可见 ASCII 字符。');
  if (typeof sessionSecret !== 'string' || !sessionSecret.trim() || Buffer.byteLength(sessionSecret) < 32) {
    throw new Error('SITE_SESSION_SECRET 必须为至少 32 字节的独立随机密钥。');
  }
  if (sessionSecret === password) throw new Error('SITE_SESSION_SECRET 必须独立于 ACCESS_PASSWORD。');
  const local = url.protocol === 'http:';
  const cookieName = local ? LOCAL_SESSION_COOKIE : SESSION_COOKIE;
  const cookieAttributes = `Path=/; HttpOnly; SameSite=Strict${local ? '' : '; Secure'}`;
  const passwordHash = digest(password);
  const signingKey = createHmac('sha256', sessionSecret).update('anran-site-session-v1\0').update(origin).update('\0').update(passwordHash).digest();
  const sign = payload => createHmac('sha256', signingKey).update(payload).digest('base64url');

  return {
    host: url.host,
    local,
    validPassword: value => validPassword(value) && timingSafeEqual(passwordHash, digest(value)),
    sameOriginWrite: req => req.headers.origin === origin &&
      (req.headers['sec-fetch-site'] === undefined || req.headers['sec-fetch-site'] === 'same-origin'),
    hasSession(cookieHeader) {
      if (typeof cookieHeader !== 'string') return false;
      const values = cookieHeader.split(';').map(value => value.trim()).filter(value => value.startsWith(`${cookieName}=`));
      if (values.length !== 1) return false;
      const token = values[0].slice(cookieName.length + 1);
      const match = /^(v1\.[0-9]{1,12}\.[A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43})$/.exec(token);
      if (!match || !timingSafeEqual(Buffer.from(match[2]), Buffer.from(sign(match[1])))) return false;
      return Number(match[1].split('.')[1]) > Math.floor(now() / 1000);
    },
    setCookie() {
      const expires = Math.floor(now() / 1000) + SESSION_SECONDS;
      const payload = `v1.${expires}.${randomBytes(16).toString('base64url')}`;
      return `${cookieName}=${payload}.${sign(payload)}; Max-Age=${SESSION_SECONDS}; ${cookieAttributes}`;
    },
    clearCookie: () => `${cookieName}=; Max-Age=0; ${cookieAttributes}`,
  };
}
