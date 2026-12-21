// Local control-plane features beyond sessions: preferences, GitHub connection, MCP registry, custom agents.
// Secrets (GitHub token) are stored in the 0600 harness config and are NEVER returned to the UI.
import { execFileSync } from 'node:child_process';
import type { Harness } from './harness.ts';
import { CATALOG } from './catalog.ts';

export interface Prefs { controlMode: 'off' | 'read' | 'write'; theme: 'system' | 'light' | 'dark'; reduceMotion: boolean; density: 'comfortable' | 'compact'; notify: boolean; defaultAgent: string; confirmKill: boolean; autoBrief: boolean; }
export const DEFAULT_PREFS: Prefs = { controlMode: 'off', theme: 'system', reduceMotion: false, density: 'comfortable', notify: true, defaultAgent: 'claude', confirmKill: true, autoBrief: true };
const NAME = /^[a-z0-9][a-z0-9_.-]{0,39}$/i;
class HttpError extends Error { code: number; constructor(code: number, m: string) { super(m); this.code = code; } }
const bad = (m: string) => new HttpError(400, m);

export function getPrefs(h: Harness): Prefs { return { ...DEFAULT_PREFS, ...((h.cfg as any).prefs || {}) }; }
export function setPrefs(h: Harness, p: any): Prefs {
  const cur = getPrefs(h), n: any = { ...cur };
  const en = (k: string, vals: string[]) => { if (p[k] !== undefined) { if (!vals.includes(p[k])) throw bad(`${k} must be one of ${vals.join(', ')}`); n[k] = p[k]; } };
  const bo = (k: string) => { if (p[k] !== undefined) { if (typeof p[k] !== 'boolean') throw bad(`${k} must be boolean`); n[k] = p[k]; } };
  en('theme', ['system', 'light', 'dark']); en('controlMode', ['off', 'read', 'write']); en('density', ['comfortable', 'compact']);
  ['reduceMotion', 'notify', 'confirmKill', 'autoBrief'].forEach(bo);
  if (p.defaultAgent !== undefined) { if (!CATALOG[p.defaultAgent]) throw bad('unknown agent kind'); n.defaultAgent = p.defaultAgent; }
  if (p.defaultPerm !== undefined) { if (!['acceptEdits', 'plan', 'default', 'bypassPermissions'].includes(p.defaultPerm)) throw bad('bad defaultPerm'); n.defaultPerm = p.defaultPerm; }
  if (p.defaultModel !== undefined && p.defaultModel && typeof p.defaultModel === 'object') { n.defaultModel = Object.fromEntries(Object.entries(p.defaultModel).slice(0, 12).map(([k, v]) => [String(k).slice(0, 20), String(v).slice(0, 80)])); }
  (h.cfg as any).prefs = n; return n;
}

// ---- GitHub
const ghBase = (h: Harness) => String((h.cfg as any).githubApi || 'https://api.github.com').replace(/\/$/, '');
async function gh(h: Harness, method: string, p: string, body?: any, token = (h.cfg as any).githubToken) {
  if (!token) throw new HttpError(401, 'GitHub is not connected');
  const r = await fetch(ghBase(h) + p, { method, headers: { accept: 'application/vnd.github+json', authorization: 'Bearer ' + token, 'user-agent': 'weft', 'x-github-api-version': '2022-11-28', ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(15000) });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok) throw new HttpError(r.status === 401 ? 401 : r.status === 403 ? 403 : r.status === 422 ? 422 : 502, j.message || `GitHub HTTP ${r.status}`);
  return { j, scopes: r.headers.get('x-oauth-scopes') || '' };
}
export const githubStatus = async (h: Harness) => { if (!(h.cfg as any).githubToken) return { connected: false }; try { const { j, scopes } = await gh(h, 'GET', '/user'); return { connected: true, login: j.login, scopes }; } catch (e: any) { return { connected: false, error: e.message }; } };
export async function githubConnect(h: Harness, token: string) {
  token = String(token || '').trim(); if (!/^[\w-]{20,255}$/.test(token)) throw bad('that does not look like a GitHub token');
  const { j, scopes } = await gh(h, 'GET', '/user', undefined, token);
  (h.cfg as any).githubToken = token; return { connected: true, login: j.login, scopes };
}
export const githubRepos = async (h: Harness) => (await gh(h, 'GET', '/user/repos?per_page=50&sort=pushed')).j.map((r: any) => ({ full: r.full_name, private: r.private, url: r.html_url, clone: r.clone_url, branch: r.default_branch }));
/** Push the session's branch and open a PR. Only ever called from an explicit user click. */
export async function githubPr(h: Harness, sid: string, o: { title?: string; body?: string; base?: string }) {
  const s = h.sessions.get(sid); if (!s) throw new HttpError(404, 'no such session');
  if (!s.branch) throw bad('this session has no branch');
  const run = (...a: string[]) => execFileSync('git', a, { cwd: s.cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const m = run('remote', 'get-url', 'origin').match(/github\.com[:/]+([^/]+)\/(.+?)(?:\.git)?$/); if (!m) throw bad('origin is not a GitHub remote');
  const base = o.base || (await gh(h, 'GET', `/repos/${m[1]}/${m[2]}`)).j.default_branch;
  try { run('push', '-u', 'origin', s.branch); } catch (e: any) { throw new HttpError(502, 'git push failed: ' + String(e.stderr || e.message).slice(0, 300)); }
  const title = String(o.title || `${s.taskKey || s.branch}`).slice(0, 250);
  const { j } = await gh(h, 'POST', `/repos/${m[1]}/${m[2]}/pulls`, { title, head: s.branch, base, body: String(o.body || `Opened from Weft session ${s.name}.`).slice(0, 60000) });
  return { url: j.html_url, number: j.number };
}

// ---- MCP registry (feeds the team capability mesh; each laptop publishes the tools it has)
/** Secrets (env values, headers) are write-only: the UI sees only their names. */
export const maskMcp = (x: any) => ({ ...x, env: x.env ? Object.keys(x.env) : undefined, headers: x.headers ? Object.keys(x.headers) : undefined });
export function listMcp(h: Harness): any[] { return ((h.cfg as any).mcp || []) as any[]; }
export function addMcp(h: Harness, m: any) {
  if (!NAME.test(String(m.name || ''))) throw bad('name: letters, digits, . _ - (max 40)');
  const t = m.transport === 'http' ? 'http' : 'stdio';
  if (t === 'http' && !/^https?:\/\/[^\s]+$/.test(String(m.url || ''))) throw bad('url must be http(s)');
  if (t === 'stdio' && !String(m.command || '').trim()) throw bad('command is required');
  const kv = (o: any, re: RegExp) => { const out: Record<string, string> = {}; for (const [k, v] of Object.entries(o && typeof o === 'object' ? o : {})) { if (!re.test(k) || typeof v !== 'string' || v.length > 4000) throw bad('invalid env/header ' + k); out[k] = v; } return Object.keys(out).length ? out : undefined; };
  const list = listMcp(h).filter(x => x.name !== m.name); list.push({ env: kv(m.env, /^[A-Za-z_][A-Za-z0-9_]{0,63}$/), headers: kv(m.headers, /^[A-Za-z0-9-]{1,64}$/), name: m.name, transport: t, command: t === 'stdio' ? String(m.command).slice(0, 500) : undefined, url: t === 'http' ? String(m.url).slice(0, 500) : undefined, risk: ['read', 'write', 'spend'].includes(m.risk) ? m.risk : 'write' });
  (h.cfg as any).mcp = list; syncMcp(h); return list;
}
export function removeMcp(h: Harness, name: string) { (h.cfg as any).mcp = listMcp(h).filter(x => x.name !== name); syncMcp(h); return listMcp(h); }
export function syncMcp(h: Harness) { h.extraCaps = [...h.extraCaps.filter((c: any) => !c._mcp), ...listMcp(h).map(m => ({ name: m.name, kind: 'mcp', risk: m.risk, _mcp: true } as any))]; }

// ---- custom agents (any CLI that runs in a terminal)
export function applyCustomAgents(h: Harness) { for (const a of ((h.cfg as any).customAgents || []) as any[]) CATALOG[a.kind] = { label: a.label, cmd: a.cmd, args: a.args || [], install: 'custom agent' }; }
export function addCustomAgent(h: Harness, a: any) {
  const kind = String(a.kind || '').toLowerCase();
  if (!NAME.test(kind) || CATALOG[kind] && !((h.cfg as any).customAgents || []).some((x: any) => x.kind === kind)) throw bad('kind must be a new short id (letters, digits, - _)');
  const cmd = String(a.cmd || '').trim(); if (!cmd || /[\r\n]/.test(cmd)) throw bad('command is required');
  const args = Array.isArray(a.args) ? a.args.map(String).slice(0, 30) : [];
  const list = ((h.cfg as any).customAgents || []).filter((x: any) => x.kind !== kind); list.push({ kind, label: String(a.label || kind).slice(0, 60), cmd, args });
  (h.cfg as any).customAgents = list; applyCustomAgents(h); return list;
}
export function removeCustomAgent(h: Harness, kind: string) { (h.cfg as any).customAgents = (((h.cfg as any).customAgents || []) as any[]).filter(x => x.kind !== kind); delete CATALOG[kind]; return (h.cfg as any).customAgents; }

/** Route handler for /rt/{prefs,github,mcp,agents} and /rt/sessions/:id/pr. Returns undefined when the route is not ours. */
export async function handleExtras(h: Harness, seg: string[], m: string, body: any, persist: () => void): Promise<{ code: number; body: any } | undefined> {
  const ok = (b: any, code = 200) => ({ code, body: b });
  try {
    switch (seg[0]) {
      case 'prefs': if (m === 'GET') return ok(getPrefs(h)); if (m === 'PUT') { const p = setPrefs(h, body); persist(); return ok(p); } break;
      case 'github':
        if (!seg[1] && m === 'GET') return ok(await githubStatus(h));
        if (!seg[1] && m === 'PUT') { const r = await githubConnect(h, body.token); persist(); return ok(r); }
        if (!seg[1] && m === 'DELETE') { delete (h.cfg as any).githubToken; persist(); return ok({ connected: false }); }
        if (seg[1] === 'repos' && m === 'GET') return ok(await githubRepos(h)); break;
      case 'mcp':
        if (m === 'GET') return ok(listMcp(h).map(maskMcp)); if (m === 'POST') { const l = addMcp(h, body); persist(); return ok(l.map(maskMcp), 201); }
        if (m === 'DELETE' && seg[1]) { const l = removeMcp(h, decodeURIComponent(seg[1])); persist(); return ok(l.map(maskMcp)); } break;
      case 'agents':
        if (m === 'POST') { const l = addCustomAgent(h, body); persist(); return ok(l, 201); }
        if (m === 'DELETE' && seg[1]) { const l = removeCustomAgent(h, seg[1]); persist(); return ok(l); } break;
      case 'sessions': if (seg[2] === 'pr' && m === 'POST') return ok(await githubPr(h, seg[1], body), 201); break;
    }
  } catch (e: any) { if (e instanceof HttpError) return ok({ error: e.message }, e.code); throw e; }
  return undefined;
}
