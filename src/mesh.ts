// Multi-tenant A2A layer: capability registry, tool delegation with approvals, baton handoff,
// env-drift broadcast and a tamper-evident provenance ledger. Metadata only: no code, no secrets.
import { uid, now, sha } from './db.ts';
import { HttpError, type Core } from './core.ts';

const J = (s: any, d: any = {}) => { try { return JSON.parse(s ?? ''); } catch { return d; } };
const bad = (m: string, s = 400): never => { throw new HttpError(s, m); };
const SAFE_READ = new Set(['figma', 'elevenlabs', 'playwright', 'filesystem', 'fetch', 'context7', 'docker', 'gh', 'git']);
const LEDGER_EVENTS = new Set(['task.status', 'task.unblocked', 'task.reassigned', 'agent.registered', 'asset.updated', 'override', 'prd.submitted', 'approval', 'delegation', 'baton', 'env_delta', 'member.joined']);
const ONLINE_MS = 60_000;

export class Mesh {
  core: Core;
  constructor(core: Core) {
    this.core = core;
    core.db.exec(`
      create table if not exists capabilities(project_id text, user_id text, name text, kind text, risk text, updated integer, primary key(project_id,user_id,name));
      create table if not exists ledger(seq integer primary key autoincrement, project_id text, ts integer, type text, actor text, detail text, prev text, hash text);
    `);
    core.listeners.add((pid: string, ev: any) => {
      if (!LEDGER_EVENTS.has(ev.type) && !(ev.type === 'message' && ['delegate', 'handoff', 'schema_tweak', 'env_delta'].includes(ev.kind))) return;
      const { type, ts: _t, ...rest } = ev;
      this.append(pid, type, rest.by || rest.agent || rest.user || rest.from || '', rest);
    });
  }

  // ---------- provenance ledger (hash chain per project)
  append(pid: string, type: string, actor: string, detail: any) {
    const last = this.core.get('select hash from ledger where project_id=? order by seq desc limit 1', pid);
    const prev = last?.hash || '';
    const ts = now(); const d = JSON.stringify(detail);
    this.core.run('insert into ledger(project_id,ts,type,actor,detail,prev,hash) values(?,?,?,?,?,?,?)', pid, ts, type, String(actor), d, prev, sha(prev + '|' + ts + '|' + type + '|' + actor + '|' + d));
  }
  ledger(p: any, limit = 100) {
    const rows = this.core.all('select seq,ts,type,actor,detail,hash from ledger where project_id=? order by seq desc limit ?', p.id, Math.min(500, limit));
    return { entries: rows.map(r => ({ ...r, detail: J(r.detail) })), verified: this.verify(p) };
  }
  verify(p: any) {
    let prev = ''; let n = 0;
    for (const r of this.core.all('select * from ledger where project_id=? order by seq', p.id)) {
      if (r.prev !== prev || r.hash !== sha(prev + '|' + r.ts + '|' + r.type + '|' + r.actor + '|' + r.detail)) return { ok: false, broken_at: r.seq, entries: n };
      prev = r.hash; n++;
    }
    return { ok: true, entries: n };
  }

  // ---------- capability registry (names + risk only, never secrets)
  setCapabilities(user: any, p: any, list: any[]) {
    if (!Array.isArray(list) || list.length > 200) bad('capabilities must be an array (max 200)');
    this.core.run('delete from capabilities where project_id=? and user_id=?', p.id, user.id);
    let n = 0;
    for (const c of list) {
      const name = String(c?.name || '').toLowerCase();
      if (!/^[\w.:-]{1,48}$/.test(name)) continue;
      const kind = ['cli', 'mcp', 'service', 'quota'].includes(c.kind) ? c.kind : 'cli';
      const risk = c.risk === 'read' || (c.risk !== 'write' && SAFE_READ.has(name)) ? 'read' : 'write';
      this.core.run('insert or replace into capabilities values(?,?,?,?,?,?)', p.id, user.id, name, kind, risk, now()); n++;
    }
    return { ok: true, count: n };
  }
  onlineUsers(p: any) {
    const rows = this.core.all('select owner_user, max(last_seen) ls from agents where project_id=? group by owner_user', p.id);
    return new Map(rows.map(r => [r.owner_user, now() - (r.ls || 0) < ONLINE_MS]));
  }
  capabilities(p: any) {
    const online = this.onlineUsers(p);
    const rows = this.core.all('select c.*, u.name as user_name from capabilities c join users u on u.id=c.user_id where c.project_id=? order by c.name', p.id);
    const by = new Map<string, any>();
    for (const r of rows) {
      const e = by.get(r.name) || { name: r.name, kind: r.kind, risk: r.risk, holders: [] };
      e.holders.push({ user: r.user_name, online: !!online.get(r.user_id) }); by.set(r.name, e);
    }
    return [...by.values()];
  }

  // ---------- delegate a tool call to a teammate's laptop (their key, their approval)
  delegate(user: any, p: any, b: any) {
    const cap = String(b.capability || '').toLowerCase(); if (!cap) bad('capability required');
    const from = b.from_agent ? this.core.agent(p, b.from_agent) : null;
    const online = this.onlineUsers(p);
    const holders = this.core.all('select user_id, risk from capabilities where project_id=? and name=?', p.id, cap);
    if (!holders.length) bad(`nobody on this project has "${cap}" connected`, 404);
    const pick = holders.filter(h => h.user_id !== user.id).sort((a, c) => Number(!!online.get(c.user_id)) - Number(!!online.get(a.user_id)))[0] || holders.find(h => h.user_id === user.id);
    const target = this.core.get("select * from agents where project_id=? and owner_user=? order by (state='idle') desc, last_seen desc limit 1", p.id, pick.user_id);
    if (!target) bad('the holder has no running agent right now', 409);
    const policy = this.core.policy(p) as any;
    const needsApproval = pick.user_id !== user.id && (pick.risk === 'write' || (policy.approvals || []).includes(cap));
    const inputs = JSON.stringify(b.inputs ?? {}).slice(0, 4000);
    const r = this.core.deliver(p, { kind: 'delegate', subject: `Run ${cap} for ${user.name}: ${String(b.subject || '').slice(0, 120)}`.trim(), body: JSON.stringify({ capability: cap, inputs: J(inputs), result_path: b.result_path || null }), from_agent: from?.id, from_user: user.name, to_agent: target.id, to_user: pick.user_id, route_reason: `holds ${cap} (${online.get(pick.user_id) ? 'online' : 'offline'})` });
    if (needsApproval) this.core.run("update messages set status='pending_approval' where id=?", r.id);
    this.core.emit(p.id, 'delegation', { by: user.name, capability: cap, to: r.routed_to, id: r.id, approval: needsApproval, inputs_hash: sha(inputs).slice(0, 12) });
    return { id: r.id, routed_to: r.routed_to, needs_approval: needsApproval };
  }
  approvals(user: any, p: any) {
    return this.core.all("select m.id,m.subject,m.body,m.from_user,m.created from messages m where m.project_id=? and m.status='pending_approval' and m.to_user=? order by m.created desc", p.id, user.id)
      .map(m => ({ id: m.id, subject: m.subject, from: m.from_user, request: J(m.body), created: m.created }));
  }
  decide(user: any, p: any, id: string, approve: boolean, note?: string) {
    const m = this.core.get('select * from messages where id=? and project_id=?', id, p.id);
    if (!m) bad('not found', 404);
    if (m.status !== 'pending_approval') bad('nothing to approve', 409);
    if (m.to_user !== user.id) bad('only the owner of the tool can decide', 403);
    this.core.emit(p.id, 'approval', { by: user.name, decision: approve ? 'approved' : 'denied', id, note: String(note || '').slice(0, 200) });
    if (approve) { this.core.run("update messages set status='open' where id=?", id); return { ok: true, status: 'approved' }; }
    this.core.run("update messages set status='closed' where id=?", id);
    this.core.deliver(p, { kind: 'answer', subject: `Re: ${m.subject}`, body: `Denied by ${user.name}.${note ? ' ' + String(note).slice(0, 200) : ''}`, reply_to: id, from_user: user.name, to_agent: m.from_agent, to_user: m.from_agent ? this.core.get('select owner_user from agents where id=?', m.from_agent)?.owner_user : null });
    return { ok: true, status: 'denied' };
  }

  // ---------- baton: pass the work-in-progress (task, branch, mental model) to another agent
  baton(user: any, p: any, b: any) {
    const from = this.core.agent(p, b.from_agent);
    let to: any = null;
    if (b.to) to = this.core.agent(p, b.to);
    else {
      const online = this.onlineUsers(p);
      to = this.core.all("select * from agents where project_id=? and id<>? and state='idle' order by last_seen desc", p.id, from.id)
        .filter(a => online.get(a.owner_user)).sort((a, c) => Number(c.owner_user === from.owner_user) - Number(a.owner_user === from.owner_user))[0];
      if (!to) bad('no idle agent is available to take the baton', 409);
    }
    const task = b.task ? this.core.get('select * from tasks where project_id=? and (key=? or id=?)', p.id, b.task, b.task) : null;
    const same = to.owner_user === from.owner_user;
    const body = `BATON from ${from.name}${task ? ` for task [${task.key}] ${task.title}` : ''}\nBranch: ${from.branch || '?'}${same ? ' (same machine: continue in the existing worktree)' : ' (their laptop: git fetch and check out this branch; if it is not pushed, ask them to push)'}\n\n${String(b.summary || '').slice(0, 6000)}`;
    if (task) { this.core.run('update tasks set owner_agent=?, owner_user=? where id=?', to.id, to.owner_user, task.id); this.core.emit(p.id, 'task.reassigned', { key: task.key, from: from.name, to: to.name, by: user.name }); }
    const r = this.core.deliver(p, { kind: 'handoff', subject: `Baton: ${from.name} -> ${to.name}${task ? ' [' + task.key + ']' : ''}`, body, from_agent: from.id, from_user: user.name, to_agent: to.id, to_user: to.owner_user, task_id: task?.id || null, route_reason: 'baton handoff' });
    this.core.emit(p.id, 'baton', { by: user.name, from: from.name, to: to.name, task: task?.key || null, reason: String(b.reason || '').slice(0, 100) });
    return { id: r.id, to: to.name };
  }

  // ---------- env drift: one agent adds a dependency or env var, everyone on the project hears it
  envDelta(user: any, p: any, b: any) {
    const from = this.core.agent(p, b.agent);
    const add = (a: any) => (Array.isArray(a) ? a : []).map((x: any) => String(x).replace(/[^\w@./:=-]/g, '')).filter(Boolean).slice(0, 40);
    const deps = add(b.deps), env = add(b.env);
    if (!deps.length && !env.length) return { ok: true, sent: 0 };
    const body = [deps.length ? `New dependencies: ${deps.join(', ')}. Run your package install in your worktree before running tests.` : '', env.length ? `New env vars in .env.example: ${env.join(', ')}. Add placeholders to your local .env.` : ''].filter(Boolean).join('\n');
    let n = 0;
    for (const a of this.core.all('select * from agents where project_id=? and id<>? and last_seen>?', p.id, from.id, now() - 5 * 60_000)) {
      this.core.deliver(p, { kind: 'env_delta', subject: `Environment change from ${from.name}`, body, from_agent: from.id, from_user: user.name, to_agent: a.id, to_user: a.owner_user, route_reason: 'environment drift broadcast' }); n++;
    }
    this.core.emit(p.id, 'env_delta', { agent: from.name, deps, env, sent: n });
    return { ok: true, sent: n };
  }

  // ---------- team velocity numbers for Mission Control
  stats(p: any) {
    const c = (sql: string, ...a: any[]) => this.core.get(sql, p.id, ...a)?.n || 0;
    return {
      delegations: c("select count(*) n from messages where project_id=? and kind='delegate'"),
      pending_approvals: c("select count(*) n from messages where project_id=? and status='pending_approval'"),
      batons: c("select count(*) n from ledger where project_id=? and type='baton'"),
      env_deltas: c("select count(*) n from ledger where project_id=? and type='env_delta'"),
      collisions_warned: c("select count(*) n from events where project_id=? and type='claim'"),
    };
  }
}
