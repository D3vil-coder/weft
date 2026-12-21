// Relay authentication: email + password (scrypt) and Google sign-in (OIDC authorization-code + PKCE).
// Both end the same way: a per-login API token (many per user, revocable), never the password.
import { randomBytes, scrypt as scryptCb, timingSafeEqual, createHash } from 'node:crypto';
import { promisify } from 'node:util';
import type { IncomingMessage } from 'node:http';
import { uid, sha, now } from './db.ts';
import { HttpError, type Core } from './core.ts';

const scrypt = promisify(scryptCb) as (p: string, s: Buffer, n: number) => Promise<Buffer>;
export const AUTH_SCHEMA = `
create table if not exists tokens(hash text primary key, user_id text, label text, created integer, last_used integer);
create table if not exists identities(provider text, subject text, user_id text, email text, pw_hash text, created integer, primary key(provider,subject));
create index if not exists idx_ident_user on identities(user_id);`;
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/;
const b64u = (b: Buffer) => b.toString('base64url');

export async function hashPassword(pw: string) { const salt = randomBytes(16); return `s1$${salt.toString('hex')}$${(await scrypt(pw, salt, 64)).toString('hex')}`; }
export async function verifyPassword(pw: string, stored: string) { const [v, s, h] = stored.split('$'); if (v !== 's1') return false; const a = await scrypt(pw, Buffer.from(s, 'hex'), 64), b = Buffer.from(h, 'hex'); return a.length === b.length && timingSafeEqual(a, b); }

/** Fixed-window limiter keyed by ip+account; failed logins also slow down credential stuffing. */
class Limiter { hits = new Map<string, { n: number; reset: number }>(); max: number; windowMs: number; constructor(max: number, windowMs: number) { this.max = max; this.windowMs = windowMs; }
  hit(k: string) { const t = Date.now(), e = this.hits.get(k); if (!e || e.reset < t) { this.hits.set(k, { n: 1, reset: t + this.windowMs }); return true; } return ++e.n <= this.max; }
  clear(k: string) { this.hits.delete(k); } }

export interface AuthOpts { publicUrl?: string; googleClientId?: string; googleClientSecret?: string; allowedDomains?: string[]; googleAuthUrl?: string; googleTokenUrl?: string; googleUserinfoUrl?: string; passwordMinLen?: number; }
export const authOptsFromEnv = (): AuthOpts => ({ publicUrl: process.env.KNOTS_PUBLIC_URL, googleClientId: process.env.KNOTS_GOOGLE_CLIENT_ID, googleClientSecret: process.env.KNOTS_GOOGLE_CLIENT_SECRET, allowedDomains: (process.env.KNOTS_ALLOWED_DOMAINS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean) });

export class Auth {
  limiter = new Limiter(10, 15 * 60_000); pending = new Map<string, { verifier: string; exp: number; redirect?: string }>();
  core: Core; o: AuthOpts;
  constructor(core: Core, o: AuthOpts = {}) { this.core = core; this.o = o; core.db.exec(AUTH_SCHEMA); }
  get google() { return !!(this.o.googleClientId && this.o.googleClientSecret && this.o.publicUrl); }
  mintToken(userId: string, label: string) { const token = 'knt_' + randomBytes(24).toString('hex'); this.core.run('insert into tokens values(?,?,?,?,?)', sha(token), userId, label, now(), now()); return token; }
  private userName(base: string) { base = base.toLowerCase().replace(/[^\w.-]/g, '').slice(0, 24) || 'user'; if (base.length < 2) base += '_u'; let n = base, i = 1; while (this.core.get('select 1 from users where name=?', n)) n = `${base}${++i}`; return n; }
  private newUser(name: string) { const id = uid('usr'); this.core.run('insert into users values(?,?,?,?)', id, name, sha(randomBytes(32).toString('hex')), now()); return { id, name }; } // random unusable legacy token hash

  async register(b: any, ip: string) {
    const email = String(b.email || '').trim().toLowerCase(), pw = String(b.password || '');
    if (!EMAIL.test(email)) throw new HttpError(400, 'a valid email is required');
    if (pw.length < (this.o.passwordMinLen ?? 10) || pw.length > 200) throw new HttpError(400, `password must be ${this.o.passwordMinLen ?? 10}-200 characters`);
    if (!this.limiter.hit('reg:' + ip)) throw new HttpError(429, 'too many attempts, try again later');
    if (this.o.allowedDomains?.length && !this.o.allowedDomains.includes(email.split('@')[1])) throw new HttpError(403, 'this email domain is not allowed');
    if (this.core.get("select 1 from identities where provider='password' and subject=?", email)) throw new HttpError(409, 'an account with this email already exists');
    const user = this.newUser(b.name && /^[\w.-]{2,32}$/.test(b.name) && !this.core.get('select 1 from users where name=?', b.name) ? b.name : this.userName(email.split('@')[0]));
    this.core.run('insert into identities values(?,?,?,?,?,?)', 'password', email, user.id, email, await hashPassword(pw), now());
    return { user, token: this.mintToken(user.id, 'register') };
  }
  async login(b: any, ip: string) {
    const email = String(b.email || '').trim().toLowerCase(), k = `login:${ip}:${email}`;
    if (!this.limiter.hit(k)) throw new HttpError(429, 'too many attempts, try again later');
    const row = this.core.get("select * from identities where provider='password' and subject=?", email);
    const ok = row ? await verifyPassword(String(b.password || ''), row.pw_hash) : (await hashPassword('x'), false); // constant-ish time for unknown emails
    if (!ok) throw new HttpError(401, 'wrong email or password');
    this.limiter.clear(k); const user = this.core.get('select id,name from users where id=?', row.user_id);
    return { user, token: this.mintToken(user.id, 'login') };
  }
  logout(token: string) { this.core.run('delete from tokens where hash=?', sha(token)); return { ok: true }; }

  // ---- Google (OIDC authorization code + PKCE; identity taken from the userinfo endpoint over TLS)
  googleStart() {
    if (!this.google) throw new HttpError(501, 'Google sign-in is not configured on this relay');
    const state = b64u(randomBytes(18)), verifier = b64u(randomBytes(32)); this.pending.set(state, { verifier, exp: Date.now() + 10 * 60_000 });
    for (const [k, v] of this.pending) if (v.exp < Date.now()) this.pending.delete(k);
    const q = new URLSearchParams({ client_id: this.o.googleClientId!, redirect_uri: this.o.publicUrl!.replace(/\/$/, '') + '/api/auth/google/callback', response_type: 'code', scope: 'openid email profile', state, code_challenge: b64u(createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256', prompt: 'select_account' });
    return (this.o.googleAuthUrl || 'https://accounts.google.com/o/oauth2/v2/auth') + '?' + q;
  }
  async googleCallback(code: string, state: string) {
    const p = this.pending.get(state); this.pending.delete(state);
    if (!p || p.exp < Date.now() || !code) throw new HttpError(400, 'sign-in expired, start again');
    const tr = await fetch(this.o.googleTokenUrl || 'https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ code, client_id: this.o.googleClientId!, client_secret: this.o.googleClientSecret!, redirect_uri: this.o.publicUrl!.replace(/\/$/, '') + '/api/auth/google/callback', grant_type: 'authorization_code', code_verifier: p.verifier }), signal: AbortSignal.timeout(10000) });
    const tj: any = await tr.json().catch(() => ({})); if (!tr.ok || !tj.access_token) throw new HttpError(401, 'Google rejected the sign-in');
    const ur = await fetch(this.o.googleUserinfoUrl || 'https://openidconnect.googleapis.com/v1/userinfo', { headers: { authorization: 'Bearer ' + tj.access_token }, signal: AbortSignal.timeout(10000) });
    const u: any = await ur.json().catch(() => ({})); if (!ur.ok || !u.sub) throw new HttpError(401, 'could not read your Google profile');
    const email = String(u.email || '').toLowerCase();
    if (!u.email_verified || !EMAIL.test(email)) throw new HttpError(403, 'your Google email is not verified');
    if (this.o.allowedDomains?.length && !this.o.allowedDomains.includes(email.split('@')[1])) throw new HttpError(403, 'this email domain is not allowed');
    let row = this.core.get("select * from identities where provider='google' and subject=?", u.sub), userId = row?.user_id;
    if (!userId) { // link to an existing password account with the same verified email, else create
      const byMail = this.core.get("select user_id from identities where email=? limit 1", email);
      userId = byMail?.user_id || this.newUser(this.userName(email.split('@')[0])).id;
      this.core.run('insert into identities values(?,?,?,?,?,?)', 'google', u.sub, userId, email, null, now());
    }
    return { user: this.core.get('select id,name from users where id=?', userId), token: this.mintToken(userId, 'google') };
  }
  providers() { return { password: true, google: this.google, open_signup: process.env.KNOTS_OPEN_SIGNUP ? process.env.KNOTS_OPEN_SIGNUP !== '0' : process.env.NODE_ENV !== 'production' }; }
}

export const clientIp = (req: IncomingMessage) => (process.env.KNOTS_TRUST_PROXY === '1' ? String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() : '') || req.socket.remoteAddress || '?';
export const donePage = (token: string, name: string) => `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><title>Signed in</title><body style="font:15px system-ui;max-width:520px;margin:12vh auto;padding:0 20px"><h2>Signed in as ${name.replace(/[<>&"]/g, '')}</h2><p>Copy this token into Weft (Connect → “paste an existing token”). It is shown once and works like a password.</p><input readonly style="width:100%;padding:8px;font:13px ui-monospace,monospace" value="${token}" onclick="this.select()"><p style="color:#777">You can close this tab afterwards.</p>`;
