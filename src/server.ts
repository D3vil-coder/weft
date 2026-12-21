import http from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { openDb } from './db.ts';
import { Core, HttpError } from './core.ts';
import { Mesh } from './mesh.ts';
import { SLACK_SCHEMA, setSlack, slackCommand } from './slack.ts';
import { Auth, authOptsFromEnv, clientIp, donePage, type AuthOpts } from './auth.ts';

const WEB = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'web');

export function createServer(core: Core, opts: { open_signup?: boolean; auth?: AuthOpts } = {}) {
  const auth = new Auth(core, opts.auth || authOptsFromEnv()); core.db.exec(SLACK_SCHEMA);
  const mesh = new Mesh(core);
  const open = opts.open_signup ?? (process.env.KNOTS_OPEN_SIGNUP ? process.env.KNOTS_OPEN_SIGNUP !== '0' : process.env.NODE_ENV !== 'production'); // name-only signup has no proof of identity: off by default in production
  const sse = new Map<http.ServerResponse, string>();
  core.listeners.add((projectId, ev) => {
    for (const [res, pid] of sse) if (pid === projectId) res.write(`data: ${JSON.stringify(ev)}\n\n`);
  });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://x');
    const send = (code: number, body: any, type = 'application/json') => {
      res.writeHead(code, { 'x-content-type-options': 'nosniff', 'cache-control': 'no-store', 'content-type': type, 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization,content-type', 'access-control-allow-methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS' });
      res.end(type === 'application/json' ? JSON.stringify(body) : body);
    };
    try {
      if (req.method === 'OPTIONS') return send(204, '');
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) return send(200, readFileSync(path.join(WEB, 'relay-login.html')), 'text/html; charset=utf-8');
      if (url.pathname === '/favicon.ico') return send(204, '');
      if (url.pathname === '/healthz') return send(200, { ok: true });
      { const sm = url.pathname.match(/^\/api\/integrations\/slack\/([\w-]+)\/command$/); if (sm && req.method === 'POST') { const chunks: Buffer[] = []; let n = 0; for await (const c of req) { n += c.length; if (n > 100_000) throw new HttpError(413, 'too large'); chunks.push(c as Buffer); } return send(200, slackCommand(core, sm[1], Buffer.concat(chunks).toString('utf8'), req.headers)); } }
      if (url.pathname === '/api/auth/providers') return send(200, auth.providers());
      if (url.pathname === '/api/auth/google/start' && req.method === 'GET') { res.writeHead(302, { location: auth.googleStart() }); return res.end(); }
      if (url.pathname === '/api/auth/google/callback' && req.method === 'GET') { const r = await auth.googleCallback(url.searchParams.get('code') || '', url.searchParams.get('state') || ''); return send(200, donePage(r.token, r.user.name), 'text/html; charset=utf-8'); }
      if (!url.pathname.startsWith('/api/')) return send(404, { error: 'not found' });

      let body: any = {};
      if (req.method !== 'GET' && req.method !== 'DELETE') {
        const chunks: Buffer[] = []; let size = 0;
        for await (const c of req) { size += c.length; if (size > 2_000_000) throw new HttpError(413, 'body too large'); chunks.push(c as Buffer); }
        const raw = Buffer.concat(chunks).toString('utf8');
        if (raw) try { body = JSON.parse(raw); } catch { throw new HttpError(400, 'invalid JSON'); }
      }
      const seg = url.pathname.split('/').filter(Boolean).slice(1); // after 'api'
      const m = req.method!;

      if (m === 'GET' && seg[0] === 'health') return send(200, { ok: true });
      if (m === 'POST' && seg[0] === 'auth' && seg[1] === 'register') return send(201, await auth.register(body, clientIp(req)));
      if (m === 'POST' && seg[0] === 'auth' && seg[1] === 'login') return send(200, await auth.login(body, clientIp(req)));
      if (m === 'POST' && seg[0] === 'signup') { if (!open) throw new HttpError(403, 'signup closed'); return send(201, core.signup(body.name)); }

      const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '') || url.searchParams.get('token') || '';
      const user = token && core.userByToken(token);
      if (!user) throw new HttpError(401, 'missing or invalid token');

      if (seg[0] === 'auth' && seg[1] === 'logout' && m === 'POST') return send(200, auth.logout(token));
      if (seg[0] === 'me') return send(200, { user, projects: core.listProjects(user) });
      if (seg[0] === 'join' && m === 'POST') return send(200, core.join(user, body.code));
      if (seg[0] === 'projects' && seg.length === 1) {
        if (m === 'GET') return send(200, core.listProjects(user));
        if (m === 'POST') return send(201, core.createProject(user, body.name));
      }
      if (seg[0] === 'projects' && seg[1]) {
        const p = core.projectFor(user, seg[1]);
        const [, , r, id0, sub0] = seg; const id = id0 && decodeURIComponent(id0), sub = sub0 && decodeURIComponent(sub0);
        if (!r && m === 'GET') return send(200, core.overview(p));
        if (r === 'integrations' && id === 'slack' && m === 'PUT') return send(200, setSlack(core, user, p, body.signing_secret));
        if (r === 'invites' && m === 'POST') return send(201, core.createInvite(user, p));
        if (r === 'agents') {
          if (m === 'POST' && !id) return send(201, core.registerAgent(user, p, body));
          if (m === 'POST' && sub === 'state') return send(200, core.setState(p, id, body.state, body.detail));
          if (m === 'POST' && sub === 'heartbeat') return send(200, { ok: !!core.heartbeat(p, id) });
        }
        if (r === 'assets') {
          if (m === 'GET') return send(200, core.assets(p, id));
          if (m === 'PUT' && id && sub) return send(200, core.putAsset(user, p, id, decodeURIComponent(sub), body.content ?? ''));
          if (m === 'DELETE' && id && sub) return send(200, core.deleteAsset(p, id, decodeURIComponent(sub)));
        }
        if (r === 'capabilities') {
          if (m === 'PUT') return send(200, mesh.setCapabilities(user, p, body.capabilities || []));
          if (m === 'GET') return send(200, mesh.capabilities(p));
        }
        if (r === 'delegate' && m === 'POST') return send(201, mesh.delegate(user, p, body));
        if (r === 'approvals') {
          if (m === 'GET') return send(200, mesh.approvals(user, p));
          if (m === 'POST' && id) return send(200, mesh.decide(user, p, id, sub === 'approve', body.note));
        }
        if (r === 'baton' && m === 'POST') return send(201, mesh.baton(user, p, body));
        if (r === 'envdelta' && m === 'POST') return send(200, mesh.envDelta(user, p, body));
        if (r === 'ledger' && m === 'GET') return send(200, mesh.ledger(p, +(url.searchParams.get('limit') || 100)));
        if (r === 'mesh' && m === 'GET') return send(200, mesh.stats(p));
        if (r === 'prds' && m === 'POST') return send(201, core.submitPrd(user, p, body));
        if (r === 'plan' && m === 'POST') return send(201, core.addTasks(user, p, null, body.tasks || []));
        if (r === 'board' && m === 'GET') return send(200, core.board(p));
        if (r === 'tasks' && id && m === 'PATCH') return send(200, core.updateTask(user, p, id, body));
        if (r === 'claims') {
          if (m === 'POST') return send(200, core.claim(p, body.agent, body.paths || [], body));
          if (m === 'GET') return send(200, core.liveClaims(p));
          if (m === 'DELETE' || (m === 'POST' && id === 'release')) return send(200, core.release(p, body.agent, body.paths));
        }
        if (r === 'release' && m === 'POST') return send(200, core.release(p, body.agent, body.paths));
        if (r === 'graph' && m === 'POST') return send(200, core.putGraph(p, body.files));
        if (r === 'graph' && m === 'GET') return send(200, core.graphStats(p));
        if (r === 'check' && m === 'POST') return send(200, core.check(p, body.agent, body.path, body.ranges));
        if (r === 'override' && m === 'POST') return send(200, core.logOverride(user, p, body));
        if (r === 'touch' && m === 'POST') { core.touch(p, body.agent, body.path); return send(200, { ok: true }); }
        if (r === 'messages') {
          if (m === 'POST' && !id) return send(201, core.send(user, p, body));
          if (m === 'GET') return send(200, core.messages(p));
          if (m === 'POST' && sub === 'answer') return send(201, core.answer(user, p, id, body));
          if (m === 'POST' && sub === 'status') return send(200, core.setMessageStatus(p, id, body.status));
          if (m === 'POST' && sub === 'close') return send(200, core.closeMessage(p, id));
        }
        if (r === 'inbox' && m === 'GET') return send(200, core.inbox(p, url.searchParams.get('agent') || '', { markDelivered: url.searchParams.get('mark') === '1', all: url.searchParams.get('all') === '1' }));
        if (r === 'events' && m === 'GET' && url.searchParams.get('stream') !== '1') return send(200, core.events(p, +(url.searchParams.get('since') || 0)));
        if (r === 'events') {
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive', 'access-control-allow-origin': '*' });
          res.write(': connected\n\n'); sse.set(res, p.id);
          const ka = setInterval(() => res.write(': ka\n\n'), 25000);
          req.on('close', () => { clearInterval(ka); sse.delete(res); });
          return;
        }
      }
      throw new HttpError(404, 'no such route');
    } catch (e: any) {
      if (e instanceof HttpError) return send(e.status, { error: e.message });
      console.error(e);
      return send(500, { error: 'internal error' });
    }
  });
  return server;
}

export function startServer() {
  const port = +(process.env.PORT || 4747);
  const file = process.env.KNOTS_DB || './knots.db';
  const core = new Core(openDb(file));
  createServer(core).listen(port, '0.0.0.0', () => console.log(`knots relay listening on :${port} (db ${file})`));
}
if (process.argv[1]?.endsWith('server.ts')) startServer();
