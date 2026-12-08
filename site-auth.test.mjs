import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createCompressionSessions, createSiteAuth, LOCAL_SESSION_COOKIE, SESSION_SECONDS } from './site-auth.mjs';
import { buildPages } from './build-pages.mjs';

const site = { origin: 'https://toolbox.example', password: 'test-access-password-only', sessionSecret: 'standalone-test-session-secret-32+' };

test('session signatures bind origin and credentials and expire at eight hours', () => {
  let now = 1_750_000_000_000;
  const auth = createSiteAuth(site, { now: () => now });
  const cookie = auth.setCookie().split(';')[0];
  assert.notEqual(cookie, auth.setCookie().split(';')[0]);
  assert.equal(auth.hasSession(`other=a; ${cookie}`), true);
  assert.equal(auth.hasSession(`${cookie}; ${cookie}`), false);
  assert.equal(auth.hasSession(cookie.replace(/v1\.(\d+)\./, (_, expires) => `v1.${Number(expires) + 1}.`)), false);
  for (const change of [{ origin: 'https://else.example' }, { sessionSecret: `${site.sessionSecret}-rotated` }, { password: `${site.password}-rotated` }]) {
    assert.equal(createSiteAuth({ ...site, ...change }, { now: () => now }).hasSession(cookie), false);
  }
  now += (SESSION_SECONDS - 1) * 1000;
  assert.equal(auth.hasSession(cookie), true);
  now += 1000;
  assert.equal(auth.hasSession(cookie), false);
});

test('HTTP exception is restricted to exact loopback with a separate cookie name', () => {
  const local = { ...site, origin: 'http://127.0.0.1:3000' };
  assert.throws(() => createSiteAuth(local));
  assert.throws(() => createSiteAuth({ ...local, origin: 'http://localhost:3000' }, { allowLoopback: true }));
  const auth = createSiteAuth(local, { allowLoopback: true });
  assert.match(auth.setCookie(), new RegExp(`^${LOCAL_SESSION_COOKIE}=`));
  assert.doesNotMatch(auth.setCookie(), /; Secure/);
  assert.doesNotMatch(auth.clearCookie(), /; Secure/);
});

test('compression owners expire, are scoped to a verified site session, and cannot survive restart', () => {
  let now = 1_750_000_000_000;
  const clock = () => now;
  const siteAuth = createSiteAuth(site, { now: clock });
  const firstSession = siteAuth.verifiedSession(siteAuth.setCookie().split(';')[0]);
  const nextSession = siteAuth.verifiedSession(siteAuth.setCookie().split(';')[0]);
  const scope = `${siteAuth.host}\0${firstSession}`;
  const otherScope = `${siteAuth.host}\0${nextSession}`;
  const sessions = createCompressionSessions({ now: clock });
  const setCookie = sessions.setCookie(scope, true);
  assert.match(setCookie, /^__Host-anran_compress=.+; Path=\/; HttpOnly; SameSite=Strict; Secure$/);
  const cookie = setCookie.split(';')[0];
  const owner = sessions.owner(cookie, scope, true);
  assert.match(owner, /^[A-Za-z0-9_-]{22}$/);
  assert.notEqual(sessions.owner(sessions.setCookie(scope, true).split(';')[0], scope, true), owner);
  assert.equal(siteAuth.hasSession(cookie), false);
  assert.equal(sessions.owner(cookie, otherScope, true), null);
  assert.equal(createCompressionSessions({ now: clock }).owner(cookie, scope, true), null);
  now += SESSION_SECONDS * 1000;
  assert.equal(sessions.owner(cookie, scope, true), null);
});

test('Pages builds only a static redirect to the verified destination', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'anran-pages-test-'));
  // Only the exact directory created by this test is removed.
  t.after(() => rm(dir, { recursive: true }));
  const dest = pathToFileURL(`${dir}/`);
  const fetchHealth = async (url, init) => {
    assert.equal(url.href, `${site.origin}/api/health`);
    assert.equal(init.redirect, 'error');
    return new Response(null, { headers: { 'X-Anran-Site-Gate': '1' } });
  };
  for (const origin of [undefined, 'http://toolbox.example', `${site.origin}/`, 'https://public.github.io']) {
    await assert.rejects(buildPages({ dest, origin, fetchHealth }), /ANRAN_SITE_ORIGIN/);
  }
  await assert.rejects(buildPages({ dest, origin: site.origin, fetchHealth: async () => new Response(null) }), /did not confirm/);
  assert.deepEqual(await readdir(dest), []);
  await buildPages({ dest, origin: site.origin, fetchHealth });
  assert.deepEqual((await readdir(dest)).sort(), ['.nojekyll', 'index.html']);
  const html = await readFile(new URL('index.html', dest), 'utf8');
  assert.ok(html.includes(`content="0;url=${site.origin}/"`));
  assert.doesNotMatch(html, /app\.mjs|style\.css|<script|password/);
  await writeFile(new URL('unexpected.txt', dest), 'not public');
  await assert.rejects(buildPages({ dest, origin: site.origin, fetchHealth }), /unexpected files/);
});
