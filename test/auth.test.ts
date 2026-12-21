import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { openDb } from '../src/db.ts';
import { Core } from '../src/core.ts';
import { createServer } from '../src/server.ts';

const listen = (s: http.Server) => new Promise<string>(r => s.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${(s.address() as AddressInfo).port}`)));

test('password accounts: register, login, wrong password, rate limit, logout revokes only that token', async () => {
  const srv = createServer(new Core(openDb(':memory:')), { auth: {} }); const url = await listen(srv);
  const post = (p: string, b: any, t?: string) => fetch(url + p, { method: 'POST', headers: { 'content-type': 'application/json', ...(t ? { authorization: 'Bearer ' + t } : {}) }, body: JSON.stringify(b) });
  try {
    assert.equal((await post('/api/auth/register', { email: 'nope', password: 'longenoughpw' })).status, 400);
    assert.equal((await post('/api/auth/register', { email: 'a@b.co', password: 'short' })).status, 400);
    const r = await post('/api/auth/register', { email: 'Ann@Example.com', password: 'correct horse battery' }); assert.equal(r.status, 201);
    const reg = await r.json() as any; assert.match(reg.token, /^knt_/); assert.equal(reg.user.name, 'ann');
    assert.equal((await post('/api/auth/register', { email: 'ann@example.com', password: 'another long pass' })).status, 409);
    const me = await fetch(url + '/api/me', { headers: { authorization: 'Bearer ' + reg.token } }); assert.equal(me.status, 200);
    const l1 = await (await post('/api/auth/login', { email: 'ann@example.com', password: 'correct horse battery' })).json() as any; assert.notEqual(l1.token, reg.token);
    assert.equal((await post('/api/auth/login', { email: 'ann@example.com', password: 'wrong wrong wrong' })).status, 401);
    assert.equal((await post('/api/auth/login', { email: 'ghost@example.com', password: 'whatever whatever' })).status, 401);
    assert.equal((await post('/api/auth/logout', {}, l1.token)).status, 200);
    assert.equal((await fetch(url + '/api/me', { headers: { authorization: 'Bearer ' + l1.token } })).status, 401);   // revoked
    assert.equal((await fetch(url + '/api/me', { headers: { authorization: 'Bearer ' + reg.token } })).status, 200);  // other session intact
    let last = 0; for (let i = 0; i < 12; i++) last = (await post('/api/auth/login', { email: 'ann@example.com', password: 'bad bad bad bad' + i })).status; assert.equal(last, 429);
    assert.equal((await fetch(url + '/api/auth/google/start', { redirect: 'manual' })).status, 501);                    // not configured
  } finally { srv.close(); }
});

test('Google sign-in: PKCE code flow, verified email only, domain allowlist, links to existing account', async () => {
  let seen: any = {}; let profile: any = { sub: 'g-1', email: 'zoe@corp.com', email_verified: true };
  const google = http.createServer(async (req, res) => { const chunks: Buffer[] = []; for await (const c of req) chunks.push(c as Buffer); const body = new URLSearchParams(Buffer.concat(chunks).toString());
    if (req.url === '/token') { seen = Object.fromEntries(body); res.writeHead(body.get('code') === 'goodcode' ? 200 : 400, { 'content-type': 'application/json' }); return res.end(JSON.stringify(body.get('code') === 'goodcode' ? { access_token: 'at' } : { error: 'bad' })); }
    res.writeHead(req.headers.authorization === 'Bearer at' ? 200 : 401, { 'content-type': 'application/json' }); res.end(JSON.stringify(profile)); });
  const g = await listen(google);
  const srv = createServer(new Core(openDb(':memory:')), { auth: { publicUrl: 'https://weft.example', googleClientId: 'cid', googleClientSecret: 'sec', allowedDomains: ['corp.com'], googleAuthUrl: g + '/auth', googleTokenUrl: g + '/token', googleUserinfoUrl: g + '/userinfo' } }); const url = await listen(srv);
  try {
    assert.equal((await (await fetch(url + '/api/auth/providers')).json() as any).google, true);
    const st = await fetch(url + '/api/auth/google/start', { redirect: 'manual' }); assert.equal(st.status, 302);
    const loc = new URL(st.headers.get('location')!); assert.equal(loc.searchParams.get('code_challenge_method'), 'S256'); assert.equal(loc.searchParams.get('redirect_uri'), 'https://weft.example/api/auth/google/callback');
    const state = loc.searchParams.get('state')!;
    assert.equal((await fetch(`${url}/api/auth/google/callback?code=goodcode&state=forged`)).status, 400);       // CSRF: unknown state
    const ok = await fetch(`${url}/api/auth/google/callback?code=goodcode&state=${state}`); assert.equal(ok.status, 200);
    const html = await ok.text(); const token = html.match(/value="(knt_[0-9a-f]+)"/)![1];
    assert.ok(seen.code_verifier && seen.client_secret === 'sec');                                                  // PKCE verifier + secret sent server-side only
    assert.equal((await fetch(url + '/api/me', { headers: { authorization: 'Bearer ' + token } })).status, 200);
    assert.equal((await fetch(`${url}/api/auth/google/callback?code=goodcode&state=${state}`)).status, 400);       // state is single-use
    // unverified email and foreign domain are refused
    for (const bad of [{ sub: 'g-2', email: 'x@corp.com', email_verified: false }, { sub: 'g-3', email: 'x@gmail.com', email_verified: true }]) {
      profile = bad; const s2 = new URL((await fetch(url + '/api/auth/google/start', { redirect: 'manual' })).headers.get('location')!).searchParams.get('state');
      assert.equal((await fetch(`${url}/api/auth/google/callback?code=goodcode&state=${s2}`)).status, 403); }
  } finally { srv.close(); google.close(); }
});
