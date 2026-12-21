import http from 'node:http';
import { readFileSync, existsSync, mkdirSync, writeFileSync, chmodSync } from 'node:fs';
import { Readable } from 'node:stream';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, type WebSocket } from 'ws';
import { Harness, type HarnessCfg } from './harness.ts';
import { CATALOG, detectInstalled } from './catalog.ts';
import { newToken, listTokens, revokeToken, authToken, handleMcp } from './control.ts';
import { doctor, checkpoint, listCheckpoints, rollback } from './safety.ts';
import { githubStatus, openPr, mcpRead, mcpAdd, mcpRemove } from './integrations.ts';
import { CHAT_SPECS } from './chat.ts';
import { handleExtras, applyCustomAgents, syncMcp, getPrefs } from './extras.ts';
import { Gateway } from './gateway.ts';
import { CONTROL_TOOLS, callControl } from '../mcp-control.ts';

const WEB = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'web');
const MIME: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2' };

export function harnessConfigPath(dir = process.env.KNOTS_HOME || path.join(homedir(), '.knots')) { return path.join(dir, 'harness.json'); }
export function loadHarnessCfg(file = harnessConfigPath()): HarnessCfg {
  try { return { server: '', token: '', project: '', repos: [], ...JSON.parse(readFileSync(file, 'utf8')) }; } catch { return { server: 'http://localhost:4747', token: '', project: '', repos: [] }; }
}
export function saveHarnessCfg(c: HarnessCfg, file = harnessConfigPath()) { mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, JSON.stringify(c, null, 2), { mode: 0o600 }); try { chmodSync(file, 0o600); } catch {} }

/**
 * Local control plane. SECURITY: this process can spawn shells, so it binds to loopback only,
 * requires a per-run secret key on every API call and WebSocket, and rejects foreign Host/Origin headers
 * (blocks CSRF and DNS rebinding from web pages).
 */
export function createHarnessServer(h: Harness, opts: { port: number; key?: string; cfgFile?: string }) {
  const key = opts.key || randomBytes(24).toString('hex');
  const okKey = (k?: string | null) => { if (!k) return false; const a = Buffer.from(k), b = Buffer.from(key); return a.length === b.length && timingSafeEqual(a, b); };
  const hostOk = (req: http.IncomingMessage) => /^(127\.0\.0\.1|localhost)(:\d+)?$/.test(String(req.headers.host || ''));
  const originOk = (req: http.IncomingMessage) => !req.headers.origin || /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(String(req.headers.origin));
  const persist = () => saveHarnessCfg(h.cfg, opts.cfgFile);
  applyCustomAgents(h); syncMcp(h);
  const gw = new Gateway(h); gw.h.on('gateway', (p: any) => broadcast({ t: 'gateway', p }));
  const controlKey = randomBytes(24).toString('hex');
  const okControl = (k?: string | null) => { if (!k) return false; const a = Buffer.from(k), b = Buffer.from(controlKey); return a.length === b.length && timingSafeEqual(a, b); };
  /** What a scoped (agent / Slack / MCP client) key may do, by the owner-chosen control mode. Everything not listed is owner-only. */
  const agentAllowed = (mode: string, m: string, p: string) => {
    if (mode === 'off') return false;
    if (m === 'GET' && (p === '/rt/status' || p === '/rt/sessions' || /^\/api\/projects\/[\w-]+\/board$/.test(p) || /^\/rt\/gateway\/[\w.-]+\/tools$/.test(p) || /^\/rt\/gateway\/approvals\/ap_\w+$/.test(p))) return true;
    if (m === 'POST' && p === '/rt/gateway/call') return true; // gateway itself holds back anything above read-risk until a human approves
    if (mode !== 'write') return false;
    return (m === 'POST' && (p === '/rt/sessions' || /^\/rt\/sessions\/[\w-]+\/(inject|pr)$/.test(p))) || (m === 'DELETE' && /^\/rt\/sessions\/[\w-]+$/.test(p)) || ((m === 'POST' || m === 'PATCH') && /^\/api\/projects\/[\w-]+\/(prds|plan|tasks(\/[\w.-]+)?|messages)$/.test(p));
  };
  const SEC = { 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY', 'cross-origin-opener-policy': 'same-origin', 'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self' ws://127.0.0.1:* ws://localhost:*; frame-ancestors 'none'; base-uri 'none'; form-action 'self'" };
  const clients = new Set<WebSocket>();

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://x');
    const send = (code: number, body: any, type = 'application/json') => { res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store', ...SEC }); res.end(type === 'application/json' ? JSON.stringify(body) : body); };
    try {
      if (url.pathname === '/mcp' && /^Bearer wft_/.test(String(req.headers.authorization || ''))) { // control MCP: bearer token auth, no browser origins; remote hosts only when KNOTS_PUBLIC_HOST is set
        const pub = process.env.KNOTS_PUBLIC_HOST; const host = String(req.headers.host || '');
        if (req.headers.origin || !(hostOk(req) || (pub && host === pub))) return send(403, { error: 'forbidden host/origin' });
        if (req.method !== 'POST') return send(405, { error: 'POST JSON-RPC only' });
        const tok = authToken(h, String(req.headers.authorization || '')); if (!tok) return send(401, { error: 'invalid control token' });
        let raw = ''; for await (const c of req) { raw += c; if (raw.length > 200_000) return send(413, { error: 'too large' }); }
        let msg: any; try { msg = JSON.parse(raw); } catch { return send(400, { error: 'bad json' }); }
        const audit = (m: string) => h.emit('log', `control[${tok.name}] ${m}`);
        const out = Array.isArray(msg) ? (await Promise.all(msg.map(x => handleMcp(h, tok, x, audit)))).filter(Boolean) : await handleMcp(h, tok, msg, audit);
        if (out == null || (Array.isArray(out) && !out.length)) { res.writeHead(202); return res.end(); }
        return send(200, out);
      }
      if (url.pathname === '/healthz' && req.method === 'GET') return send(200, { ok: true, sessions: h.sessions.size, uptime: Math.round(process.uptime()) });
      if (!hostOk(req) || !originOk(req)) return send(403, { error: 'forbidden host/origin' });
      // static UI (contains no secrets)
      if (req.method === 'GET' && !url.pathname.startsWith('/rt/') && !url.pathname.startsWith('/api/')) {
        let f = url.pathname === '/' ? '/index.html' : url.pathname;
        const full = path.normalize(path.join(WEB, f));
        if (!full.startsWith(WEB) || !existsSync(full)) return send(404, { error: 'not found' });
        res.writeHead(200, { 'content-type': MIME[path.extname(full)] || 'application/octet-stream', 'content-security-policy': "default-src 'self'; connect-src 'self' ws://127.0.0.1:* ws://localhost:*; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'", 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer', 'cache-control': 'no-cache' }); return res.end(readFileSync(full));
      }
      const presented = String(req.headers['x-knots-key'] || (req.headers.authorization || '').replace(/^Bearer\s+/i, '') || url.searchParams.get('k') || '');
      const owner = okKey(presented), scoped = !owner && okControl(presented);
      if (!owner && !scoped) return send(401, { error: 'missing or invalid local key' });
      const cmode = getPrefs(h).controlMode;
      if (scoped && !agentAllowed(cmode, req.method || 'GET', url.pathname) && url.pathname !== '/mcp') return send(403, { error: cmode === 'off' ? 'external control is off. The owner can enable it in Settings > MCP & tools' : 'not allowed for the control key in ' + cmode + ' mode' });
      const chunks: Buffer[] = []; let body: any = {};
      if (req.method !== 'GET') { let n = 0; for await (const c of req) { n += (c as Buffer).length; if (n > 14_000_000) return send(413, { error: 'request too large' }); chunks.push(c as Buffer); } const raw = Buffer.concat(chunks).toString(); if (raw) try { body = JSON.parse(raw); } catch { return send(400, { error: 'bad json' }); } }

      // proxy relay API (UI never sees the relay token)
      if (url.pathname.startsWith('/api/')) {
        if (!h.cfg.token && url.pathname !== '/api/signup') return send(401, { error: 'not connected to a relay' });
        const r = await fetch(h.cfg.server + url.pathname + url.search.replace(/[?&]k=[^&]*/g, '').replace(/^&/, '?'), { method: req.method, headers: { 'content-type': 'application/json', ...(h.cfg.token ? { authorization: 'Bearer ' + h.cfg.token } : {}) }, body: req.method === 'GET' || req.method === 'DELETE' ? undefined : JSON.stringify(body) });
        if (r.headers.get('content-type')?.includes('event-stream')) { res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' }); Readable.fromWeb(r.body as any).pipe(res); req.on('close', () => res.end()); return; }
        return send(r.status, await r.json().catch(() => ({})));
      }

      const seg = url.pathname.split('/').filter(Boolean).slice(1); const m = req.method;
      if (url.pathname === '/mcp' && m === 'POST') { // MCP over HTTP for local clients: same tools, same scoped key
        const id = body.id; const rep = (r: any) => send(200, { jsonrpc: '2.0', id, ...r });
        if (id === undefined) return send(202, '', 'text/plain');
        if (body.method === 'initialize') return rep({ result: { protocolVersion: body.params?.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'weft-control', version: '0.1.0' } } });
        if (body.method === 'tools/list') return rep({ result: { tools: CONTROL_TOOLS } });
        if (body.method === 'tools/call') { try { const text = await callControl({ url: `http://127.0.0.1:${(server.address() as any).port}`, key: owner ? key : controlKey }, body.params.name, body.params.arguments || {}); return rep({ result: { content: [{ type: 'text', text }] } }); } catch (e: any) { return rep({ result: { isError: true, content: [{ type: 'text', text: 'Weft error: ' + e.message }] } }); } }
        return rep({ error: { code: -32601, message: 'method not found' } });
      }
      if (seg[0] === 'gateway') {
        try {
          if (seg[1] === 'approvals' && !seg[2] && m === 'GET') return send(200, gw.list());
          if (seg[1] === 'approvals' && seg[2] && m === 'GET') { const p = gw.get(seg[2]); return p ? send(200, p) : send(404, { error: 'unknown approval' }); }
          if (seg[1] === 'approvals' && seg[2] && seg[3] && m === 'POST') { if (!owner) return send(403, { error: 'only the owner can decide approvals' }); return send(200, await gw.decide(seg[2], seg[3] === 'approve')); }
          if (seg[1] === 'call' && m === 'POST') return send(200, await gw.call(String(body.server), String(body.tool), body.arguments, owner ? 'owner' : 'external agent', owner));
          if (seg[2] === 'tools' && m === 'GET') return send(200, await gw.tools(decodeURIComponent(seg[1])));
        } catch (e: any) { return send(400, { error: e.message }); }
      }
      { const x = await handleExtras(h, seg, m, body, persist); if (x) return send(x.code, x.body); }
      if (seg[0] === 'status') return send(200, { control: cmode, connected: !!h.cfg.token, server: h.cfg.server, project: h.cfg.project, user: h.me, repos: h.cfg.repos.map(r => { try { return h.repoInfo(r); } catch { return { path: r, name: r, error: 'not a repo' }; } }), catalog: Object.entries(CATALOG).map(([k, v]) => ({ kind: k, label: v.label })) });
      if (seg[0] === 'plan' && m === 'POST') { try { const tasks = await h.plan({ kind: body.kind || 'claude', repo: body.repo || h.cfg.repos[0], prd: String(body.prd || ''), cmd: body.cmd, args: body.args }); return send(200, { tasks }); } catch (e: any) { return send(400, { error: e.message }); } }
      if (seg[0] === 'detect') return send(200, detectInstalled().map(d => ({ ...d, chat: !!CHAT_SPECS[d.kind] })));
      if (seg[0] === 'login' && m === 'POST') {
        const server = String(body.server || h.cfg.server).replace(/\/$/, '');
        let token = body.token as string, name = body.name as string;
        if (!token && body.email) { const r = await fetch(server + '/api/auth/' + (body.register ? 'register' : 'login'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: body.email, password: body.password, name: body.name }), signal: AbortSignal.timeout(15000) }); const j: any = await r.json().catch(() => ({})); if (!r.ok) return send(r.status, j); token = j.token; name = j.user.name; }
        if (!token) { const r = await fetch(server + '/api/signup', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name }) }); const j: any = await r.json(); if (!r.ok) return send(r.status, j); token = j.token; name = j.user.name; }
        h.cfg.server = server; h.cfg.token = token; persist();
        try { h.me = (await h.call('GET', '/me')).user.name; } catch (e: any) { h.cfg.token = ''; return send(401, { error: 'relay rejected token: ' + e.message }); }
        return send(200, { user: h.me });
      }
      if (seg[0] === 'logout' && m === 'POST') { h.cfg.token = ''; h.cfg.project = ''; persist(); return send(200, { ok: true }); }
      if (seg[0] === 'project' && m === 'PUT') { h.cfg.project = String(body.slug || ''); persist(); broadcast({ t: 'config' }); return send(200, { ok: true }); }
      if (seg[0] === 'repos' && m === 'POST') { try { const r = h.addRepo(String(body.path)); persist(); return send(200, r); } catch (e: any) { return send(400, { error: 'not a git repository: ' + String(body.path) }); } }
      const repoOk = (p: any) => { const r = String(p || ''); return h.cfg.repos.includes(r) ? r : null; };
      if (seg[0] === 'control-tokens') {
        try {
          if (m === 'GET') return send(200, listTokens(h));
          if (m === 'POST') { const r = newToken(h, String(body.name || ''), Array.isArray(body.scopes) ? body.scopes : ['read']); persist(); return send(201, r); }
          if (m === 'DELETE') { const ok = revokeToken(h, String(body.id || url.searchParams.get('id'))); persist(); return send(ok ? 200 : 404, { ok }); }
        } catch (e: any) { return send(400, { error: e.message }); }
      }
      if (seg[0] === 'doctor') return send(200, await doctor(h.cfg.repos, h.cfg.server));
      if (seg[0] === 'checkpoints') { const c: any = h.chats.get(url.searchParams.get('chat') || body.chat); if (!c) return send(404, { error: 'no such chat' }); try { if (m === 'GET') return send(200, await listCheckpoints(c.cwd, c.name)); if (m === 'POST') return send(200, await rollback(c.cwd, c.name, Number(body.turn))); } catch (e: any) { return send(400, { error: e.message }); } }
      if (seg[0] === 'gh' && m === 'GET') return send(200, await githubStatus(h.cfg.repos));
      if (seg[0] === 'pr' && m === 'POST') { const x: any = h.chats.get(body.chat) || h.sessions.get(body.session); if (!x) return send(404, { error: 'no such session' }); try { return send(200, await openPr(x.cwd, x.branch, String(body.title || `Weft: ${x.taskKey || x.name}`), String(body.body || ''), body.base)); } catch (e: any) { return send(400, { error: e.message }); } }
      if (seg[0] === 'repo-mcp') {
        const repo = repoOk(url.searchParams.get('repo') || body.repo); if (!repo) return send(400, { error: 'repo must be one of your added repositories' });
        try { if (m === 'GET') return send(200, mcpRead(repo)); if (m === 'POST') return send(200, mcpAdd(repo, body)); if (m === 'DELETE') return send(200, mcpRemove(repo, String(body.name || url.searchParams.get('name')))); } catch (e: any) { return send(400, { error: e.message }); }
      }
      if (seg[0] === 'chats') {
        if (m === 'GET' && !seg[1]) return send(200, [...h.chats.values()].map(c => { const i = c.info(); return { ...i, messages: undefined, last: c.messages.filter(x => x.role === 'assistant').slice(-1)[0]?.text.slice(0, 120) || '' }; }));
        if (m === 'POST' && !seg[1]) { try { const c = await h.createChat(body); return send(201, c.info()); } catch (e: any) { return send(400, { error: e.message }); } }
        const c = h.chats.get(seg[1]); if (!c) return send(404, { error: 'no such chat' });
        if (m === 'GET' && !seg[2]) return send(200, c.info());
        if (m === 'DELETE') { c.stop(); h.chats.delete(c.id); h.emit('chats'); return send(200, { ok: true }); }
        if (m === 'POST' && seg[2] === 'send') { const text = String(body.text || '').slice(0, 100_000); if (!text.trim() && !(body.images || []).length) return send(400, { error: 'empty message' }); if (c.busy && !/^[!\/]/.test(text.trim())) return send(409, { error: 'the agent is still answering' }); try { await h.chatSend(c, text, Array.isArray(body.images) ? body.images.slice(0, 4) : []); return send(200, { ok: true }); } catch (e: any) { return send(400, { error: e.message }); } }
        if (m === 'POST' && seg[2] === 'stop') { c.stop(); return send(200, { ok: true }); }
        if (m === 'PATCH') { if (typeof body.model === 'string') c.model = body.model.slice(0, 80); if (typeof body.perm === 'string') c.perm = body.perm; h.emit('chats'); return send(200, c.info()); }
      }
      if (seg[0] === 'sessions') {
        if (m === 'GET' && !seg[1]) return send(200, h.list());
        if (m === 'POST' && !seg[1]) { try { const s = await h.spawn(body); return send(201, s.info()); } catch (e: any) { return send(400, { error: e.message }); } }
        const id = seg[1];
        if (m === 'DELETE') { h.kill(id); return send(200, { ok: true }); }
        if (m === 'POST' && seg[2] === 'baton') { try { return send(200, await h.baton(id, String(body.to || 'auto'), String(body.reason || 'manual'))); } catch (e: any) { return send(400, { error: e.message }); } }
        if (m === 'POST' && seg[2] === 'inject') { try { h.inject(id, String(body.text || '')); return send(200, { queued: true }); } catch (e: any) { return send(404, { error: e.message }); } }
        if (m === 'POST' && seg[2] === 'task') { try { await h.startTask(id, String(body.task)); return send(200, { ok: true }); } catch (e: any) { return send(409, { error: e.message }); } }
        if (m === 'GET' && seg[2] === 'diff') { const s = h.sessions.get(id); if (!s) return send(404, {}); const { execFileSync } = await import('node:child_process'); let d = ''; try { d = execFileSync('git', ['diff', '--stat', 'HEAD'], { cwd: s.cwd, encoding: 'utf8' }) + '\n' + execFileSync('git', ['status', '--short'], { cwd: s.cwd, encoding: 'utf8' }); } catch {} return send(200, { diff: d }); }
      }
      return send(404, { error: 'no such route' });
    } catch (e: any) { console.error(e); return send(500, { error: 'internal error' }); }
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: 1_000_000 });
  const broadcast = (o: any) => { const s = JSON.stringify(o); for (const c of clients) if (c.readyState === 1) c.send(s); };
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url || '/', 'http://x');
    if (!hostOk(req) || !originOk(req) || !okKey(url.searchParams.get('k'))) { socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); return socket.destroy(); }
    wss.handleUpgrade(req, socket, head, ws => {
      const sid = url.searchParams.get('session');
      if (!sid) { clients.add(ws); ws.send(JSON.stringify({ t: 'sessions', data: h.list() })); ws.on('close', () => clients.delete(ws)); return; }
      const s = h.sessions.get(sid); if (!s) { ws.close(4404); return; }
      ws.send(JSON.stringify({ t: 'out', d: s.buffer }));
      const onData = (d: string) => ws.readyState === 1 && ws.send(JSON.stringify({ t: 'out', d }));
      const onExit = (c: number) => ws.readyState === 1 && ws.send(JSON.stringify({ t: 'exit', code: c }));
      s.on('data', onData); s.on('exit', onExit);
      ws.on('message', raw => { try { const m = JSON.parse(String(raw)); if (m.t === 'in') s.write(String(m.d)); else if (m.t === 'resize') s.resize(+m.cols, +m.rows); } catch {} });
      ws.on('close', () => { s.off('data', onData); s.off('exit', onExit); });
    });
  });
  h.on('sessions', () => broadcast({ t: 'sessions', data: h.list() }));
  h.on('chat', (e: any) => broadcast({ t: 'chat', ...e }));
  h.on('chats', () => broadcast({ t: 'chats' }));
  h.on('log', (m: string) => broadcast({ t: 'log', m, ts: Date.now() }));
  h.on('collision', (c: any) => broadcast({ t: 'collision', ...c }));
  return { server, key, controlKey, listen: () => new Promise<number>(r => server.listen(opts.port, '127.0.0.1', () => { const port = (server.address() as any).port; try { const dir = path.dirname(opts.cfgFile || harnessConfigPath()); mkdirSync(dir, { recursive: true }); const f = path.join(dir, 'control.json'); writeFileSync(f, JSON.stringify({ url: `http://127.0.0.1:${port}`, key: controlKey }), { mode: 0o600 }); try { chmodSync(f, 0o600); } catch {} } catch {} r(port); })), close: () => { gw.stop(); wss.close(); server.close(); } };
}
