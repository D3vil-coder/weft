import { type DB, uid, sha, now, matchGlob } from './db.ts';
import { parsePrd, type PlanTask } from './prd.ts';
import { randomBytes } from 'node:crypto';

export class HttpError extends Error { status: number; constructor(status: number, msg: string) { super(msg); this.status = status; } }
const bad = (m: string, s = 400) => { throw new HttpError(s, m); };
const J = (s: any, d: any = []) => { try { return JSON.parse(s ?? ''); } catch { return d; } };
export const AGENT_KINDS = ['claude', 'codex', 'hermes', 'kilo', 'opencode', 'ollama', 'cursor', 'kiro', 'gemini', 'orca', 'shell', 'mock', 'generic'];
export const AGENT_ROLES = ['coder', 'router', 'schema', 'reviewer', 'bot'];
const LEASE_MS = 15 * 60 * 1000;

export class Core {
  listeners = new Set<(projectId: string, ev: any) => void>();
  db: DB;
  constructor(db: DB) { this.db = db; }

  // ---------- helpers
  all(sql: string, ...a: any[]): any[] { return this.db.prepare(sql).all(...a) as any[]; }
  get(sql: string, ...a: any[]): any { return this.db.prepare(sql).get(...a); }
  run(sql: string, ...a: any[]) { return this.db.prepare(sql).run(...a); }
  emit(projectId: string, type: string, payload: any = {}) {
    this.run('insert into events(project_id,type,payload,ts) values(?,?,?,?)', projectId, type, JSON.stringify(payload), now());
    for (const l of this.listeners) l(projectId, { type, ...payload, ts: now() });
  }

  // ---------- users / projects
  signup(name: string) {
    name = (name || '').trim();
    if (!/^[\w.-]{2,32}$/.test(name)) bad('name must be 2-32 chars (letters, digits, . _ -)');
    if (this.get('select 1 from users where name=?', name)) bad('name taken', 409);
    const token = 'knt_' + randomBytes(24).toString('hex');
    const id = uid('usr');
    this.run('insert into users values(?,?,?,?)', id, name, sha(token), now());
    return { user: { id, name }, token };
  }
  userByToken(token: string) {
    const h = sha(token); const u = this.get('select id,name from users where token_hash=?', h); if (u) return u;
    try { const t = this.get('select u.id,u.name from tokens t join users u on u.id=t.user_id where t.hash=?', h); if (t) { this.run('update tokens set last_used=? where hash=?', now(), h); return t; } } catch {}
    return undefined;
  }

  createProject(user: any, name: string) {
    if (!name?.trim()) bad('name required');
    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'project';
    let s = slug, n = 1;
    while (this.get('select 1 from projects where slug=?', s)) s = `${slug}-${++n}`;
    const id = uid('prj');
    this.run('insert into projects values(?,?,?,?,?)', id, s, name.trim(), user.id, now());
    this.run('insert into members values(?,?,?)', id, user.id, 'lead');
    return this.project(id);
  }
  project(idOrSlug: string) {
    const p = this.get('select * from projects where id=? or slug=?', idOrSlug, idOrSlug);
    if (!p) bad('project not found', 404);
    return p;
  }
  projectFor(user: any, idOrSlug: string) {
    const p = this.project(idOrSlug);
    const m = this.get('select role from members where project_id=? and user_id=?', p.id, user.id);
    if (!m) bad('not a member of this project', 403);
    return { ...p, myRole: m.role };
  }
  listProjects(user: any) {
    return this.all('select p.id,p.slug,p.name,m.role from projects p join members m on m.project_id=p.id where m.user_id=? order by p.created', user.id);
  }
  createInvite(user: any, p: any) {
    if (p.myRole !== 'lead') bad('only a lead can invite', 403);
    const code = randomBytes(5).toString('hex');
    this.run('insert into invites(code,project_id,created_by,created) values(?,?,?,?)', code, p.id, user.id, now());
    return { code };
  }
  join(user: any, code: string) {
    const inv = this.get('select * from invites where code=?', code);
    if (!inv || inv.uses >= inv.max_uses) bad('invalid or used-up invite', 404);
    this.run('insert or ignore into members values(?,?,?)', inv.project_id, user.id, 'member');
    this.run('update invites set uses=uses+1 where code=?', code);
    this.emit(inv.project_id, 'member.joined', { user: user.name });
    return this.project(inv.project_id);
  }
  overview(p: any) {
    return {
      project: { id: p.id, slug: p.slug, name: p.name },
      members: this.all('select u.name,m.role from members m join users u on u.id=m.user_id where m.project_id=?', p.id),
      agents: this.agentList(p),
    };
  }

  // ---------- agents
  registerAgent(user: any, p: any, b: any) {
    const kind = b.kind || 'generic', role = b.role || 'coder';
    if (!AGENT_KINDS.includes(kind)) bad(`kind must be one of ${AGENT_KINDS.join(', ')}`);
    if (!AGENT_ROLES.includes(role)) bad(`role must be one of ${AGENT_ROLES.join(', ')}`);
    let name = (b.name || '').trim();
    if (!name) { // 1:N — auto-number: alice/claude-1, alice/claude-2 ...
      let n = 1; while (this.get('select 1 from agents where project_id=? and name=?', p.id, `${user.name}/${kind}-${n}`)) n++;
      name = `${user.name}/${kind}-${n}`;
    }
    if (!/^[\w.-]+(\/[\w.-]+)?$/.test(name)) bad('agent name: letters, digits, . _ - and at most one "/" (e.g. alice/claude-1)');
    const ex = this.get('select * from agents where project_id=? and name=?', p.id, name);
    const f = { worktree: b.worktree ?? null, branch: b.branch ?? null, model_label: b.model_label ?? null, host: b.host ?? null };
    if (ex) {
      if (ex.owner_user !== user.id && p.myRole !== 'lead') bad('agent name belongs to someone else', 409);
      this.run('update agents set kind=?,role=?,last_seen=?,worktree=coalesce(?,worktree),branch=coalesce(?,branch),model_label=coalesce(?,model_label),host=coalesce(?,host) where id=?', kind, role, now(), f.worktree, f.branch, f.model_label, f.host, ex.id);
      return this.get('select * from agents where id=?', ex.id);
    }
    const id = uid('agt');
    this.run('insert into agents values(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)', id, p.id, user.id, name, kind, role, JSON.stringify(b.meta || {}), now(), now(), f.worktree, f.branch, f.model_label, f.host, null, null, null);
    this.emit(p.id, 'agent.registered', { name, kind, role, owner: user.name, branch: f.branch });
    return this.get('select * from agents where id=?', id);
  }
  agent(p: any, ref: string) {
    const a = this.get('select * from agents where project_id=? and (id=? or name=?)', p.id, ref, ref);
    if (a) this.run('update agents set last_seen=? where id=?', now(), a.id);
    if (!a) bad(`agent not found: ${ref}`, 404);
    return a;
  }
  heartbeat(p: any, ref: string, status?: string) {
    const a = this.agent(p, ref);
    this.run('update agents set last_seen=? where id=?', now(), a.id);
    return a;
  }

  static status(last: number) { const d = now() - (last || 0); return d < 90_000 ? 'online' : d < 30 * 60_000 ? 'idle' : 'offline'; }
  agentList(p: any) {
    const claims = this.liveClaims(p);
    const tasks = this.all("select owner_agent,key,title,status from tasks where project_id=? and status in ('in_progress','review')", p.id);
    return this.all('select a.id,a.name,a.kind,a.role,a.last_seen,a.worktree,a.branch,a.model_label,a.state,a.state_detail,a.state_since,u.name as owner from agents a left join users u on u.id=a.owner_user where a.project_id=? order by u.name,a.name', p.id).map(a => ({
      ...a, status: a.state === 'done' || a.state === 'failed' ? 'offline' : Core.status(a.last_seen),
      claims: claims.filter((c: any) => c.agent === a.name).map((c: any) => c.path),
      task: tasks.find((t: any) => t.owner_agent === a.id) || null,
    }));
  }
  /** Same path claimed by 2+ different agents (same person's sessions count too). */
  collisions(p: any) {
    const claims = this.liveClaims(p), by = new Map<string, any[]>();
    for (const c of claims) { const a = by.get(c.path) || []; a.push(c); by.set(c.path, a); }
    const out: any[] = [];
    for (const [path, cs] of by) {
      if (cs.length < 2) continue;
      const hard = cs.some((x, i) => cs.some((y, k) => k > i && (!x.ranges || !y.ranges || x.ranges.some((r: number[]) => y.ranges.some((q: number[]) => r[0] <= q[1] && q[0] <= r[1])))));
      out.push({ path, severity: hard ? 'overlap' : 'same-file-different-lines', agents: cs.map(c => ({ name: c.agent, branch: c.branch, ranges: c.ranges })), protected: this.policy(p).protected.some((g: string) => matchGlob(g, path)) });
    }
    return out;
  }
  setState(p: any, ref: string, state: string, detail?: string) {
    if (!['working', 'idle', 'needs-you', 'done', 'failed', 'unknown', 'starting'].includes(state)) bad('bad state');
    const a = this.agent(p, ref);
    if (a.state !== state) { this.run('update agents set state=?,state_detail=?,state_since=? where id=?', state, detail || null, now(), a.id); this.emit(p.id, 'agent.state', { agent: a.name, state, detail }); }
    return { ok: true };
  }
  logOverride(user: any, p: any, b: any) { this.emit(p.id, 'override', { agent: b.agent, path: b.path, reason: b.reason, by: user.name }); return { ok: true }; }

  // ---------- project-scoped assets: rules, skills, tools, files, settings
  putAsset(user: any, p: any, kind: string, name: string, content: string) {
    if (!['rule', 'skill', 'tool', 'file', 'setting', 'deadend'].includes(kind)) bad('kind must be rule|skill|tool|file|setting|deadend');
    if (!/^[\w][\w.\-\/]{0,100}$/.test(name || '') || name.includes('..')) bad('asset name must be simple (letters, digits, . _ - /) with no ..');
    if (kind === 'tool' || (kind === 'setting' && name === 'policy')) { try { JSON.parse(content); } catch { bad(`${kind} content must be valid JSON`); } }
    const ex = this.get('select version from assets where project_id=? and kind=? and name=?', p.id, kind, name);
    const version = (ex?.version || 0) + 1;
    this.run('insert or replace into assets values(?,?,?,?,?,?,?)', p.id, kind, name, content, version, now(), user.name);
    this.emit(p.id, 'asset.updated', { kind, name, version, by: user.name });
    return { kind, name, version };
  }
  assets(p: any, kind?: string) {
    return kind ? this.all('select * from assets where project_id=? and kind=? order by name', p.id, kind) : this.all('select * from assets where project_id=? order by kind,name', p.id);
  }
  deleteAsset(p: any, kind: string, name: string) { this.run('delete from assets where project_id=? and kind=? and name=?', p.id, kind, name); return { ok: true }; }
  policy(p: any) {
    const a = this.get("select content from assets where project_id=? and kind='setting' and name='policy'", p.id);
    const d = { protected: [] as string[], strictness: 'warn' as 'off' | 'warn' | 'block' };
    return { ...d, ...J(a?.content, {}) };
  }

  // ---------- PRD -> tasks (with dependency graph)
  submitPrd(user: any, p: any, b: any) {
    const body = String(b.body || '');
    const title = b.title || (body.match(/^#\s+(.+)$/m)?.[1]) || 'Untitled PRD';
    const prdId = uid('prd');
    this.run('insert into prds values(?,?,?,?,?,?)', prdId, p.id, title, body, user.name, now());
    let plan: PlanTask[] = Array.isArray(b.tasks) && b.tasks.length ? b.tasks : parsePrd(body);
    const notes: string[] = [];
    if (!plan.length) {
      // No structure: hand the PRD to the project's router agent to split it (via knots_submit_plan).
      const router = this.get("select * from agents where project_id=? and role='router' order by last_seen desc limit 1", p.id);
      plan = [{ key: 'split-prd', title: `Split PRD "${title}" into tasks`, description: 'Break the PRD into tasks with owners, paths, dependencies (after/needs) and phases, then call knots_submit_plan.', owner: router?.name, phase: 1 }];
      notes.push('PRD had no structured task lines; created a split task for the router agent.');
    }
    const created = this.addTasks(user, p, prdId, plan, notes);
    this.emit(p.id, 'prd.submitted', { title, tasks: created.length });
    return { prd_id: prdId, title, tasks: created, notes };
  }
  addTasks(user: any, p: any, prdId: string | null, plan: PlanTask[], notes: string[] = []) {
    const keys = new Set(plan.map(t => t.key));
    if (keys.size !== plan.length) bad('duplicate task keys in plan');
    const producers = new Map<string, string>();
    for (const t of plan) for (const a of t.produces || []) producers.set(a, t.key);
    // validate before writing
    for (const t of plan) {
      for (const d of t.after || []) if (!keys.has(d) && !this.get('select 1 from tasks where project_id=? and key=?', p.id, d)) bad(`task ${t.key}: unknown dependency "${d}"`);
      for (const n of t.needs || []) if (!producers.has(n) && !this.producerOf(p, n)) notes.push(`task ${t.key} needs "${n}" but nothing produces it yet`);
    }
    const edges = new Map<string, string[]>();
    for (const t of plan) edges.set(t.key, [...(t.after || []), ...(t.needs || []).map(n => producers.get(n)).filter(Boolean) as string[]]);
    const seen = new Map<string, number>();
    const visit = (k: string, path: string[]) => {
      if (seen.get(k) === 2) return;
      if (seen.get(k) === 1) bad(`dependency cycle: ${[...path, k].join(' -> ')}`);
      seen.set(k, 1);
      for (const d of edges.get(k) || []) if (edges.has(d)) visit(d, [...path, k]);
      seen.set(k, 2);
    };
    for (const k of edges.keys()) visit(k, []);

    const out: any[] = [];
    this.db.exec('begin');
    try {
      for (const t of plan) {
        const owner = this.resolveAssignee(p, t.owner);
        if (t.owner && !owner.agent && !owner.user) notes.push(`task ${t.key}: owner "${t.owner}" not found; left unassigned`);
        const id = uid('tsk');
        this.run('insert or replace into tasks values(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)', id, p.id, prdId, t.key, t.title, t.description || '', t.phase || 1, owner.agent, owner.user, 'todo', null,
          JSON.stringify(t.paths || []), JSON.stringify(t.produces || []), JSON.stringify(t.needs || []), now(), now());
        out.push({ id, key: t.key });
      }
      for (const t of plan) {
        const me = this.get('select id from tasks where project_id=? and key=?', p.id, t.key);
        for (const d of t.after || []) this.dep(p, me.id, d, 'after');
        for (const n of t.needs || []) { const prod = producers.get(n) ? producers.get(n)! : this.producerOf(p, n)?.key; if (prod) this.dep(p, me.id, prod, n); }
      }
      this.db.exec('commit');
    } catch (e) { this.db.exec('rollback'); throw e; }
    // notify owners (assignment + what they're waiting on)
    for (const t of plan) {
      const row = this.get('select * from tasks where project_id=? and key=?', p.id, t.key);
      const view = this.taskView(p, row);
      if (row.owner_agent || row.owner_user) {
        const waiting = view.blocked_by.length ? ` Waiting on: ${view.blocked_by.map((b: any) => `${b.key} (${b.owner || 'unassigned'}${b.via && b.via !== 'after' ? `, provides ${b.via}` : ''})`).join('; ')}.` : ' Ready to start.';
        this.deliver(p, { kind: 'assignment', subject: `Task ${row.key}: ${row.title}`, body: (row.description || row.title) + waiting, to_agent: row.owner_agent, to_user: row.owner_user, task_id: row.id, from_user: user.name, route_reason: 'task owner' });
      }
    }
    return out;
  }
  private dep(p: any, taskId: string, depKey: string, via: string) {
    const d = this.get('select id from tasks where project_id=? and key=?', p.id, depKey);
    if (d) this.run('insert or replace into task_deps values(?,?,?)', taskId, d.id, via);
  }
  producerOf(p: any, artifact: string) {
    return this.all('select * from tasks where project_id=?', p.id).find(t => J(t.produces).includes(artifact));
  }
  resolveAssignee(p: any, ref?: string) {
    if (!ref) return { agent: null, user: null };
    ref = ref.replace(/^@/, '');
    const a = this.get('select * from agents where project_id=? and (name=? or id=?)', p.id, ref, ref);
    if (a) return { agent: a.id, user: a.owner_user };
    const u = this.get('select u.id from users u join members m on m.user_id=u.id where m.project_id=? and u.name=?', p.id, ref);
    if (u) {
      const ua = this.get("select id from agents where project_id=? and owner_user=? and role='coder' order by last_seen desc limit 1", p.id, u.id);
      return { agent: ua?.id || null, user: u.id };
    }
    return { agent: null, user: null };
  }
  taskView(p: any, t: any) {
    const deps = this.all('select d.via, t2.* from task_deps d join tasks t2 on t2.id=d.depends_on where d.task_id=?', t.id);
    const blocked_by = deps.filter(d => d.status !== 'done').map(d => ({ task_id: d.id, key: d.key, title: d.title, status: d.status, via: d.via, owner: this.ownerName(d) }));
    const dependents = this.all('select t2.key,t2.title,t2.owner_agent,t2.owner_user,t2.status,d.via from task_deps d join tasks t2 on t2.id=d.task_id where d.depends_on=?', t.id)
      .map(x => ({ key: x.key, title: x.title, status: x.status, via: x.via, owner: this.ownerName(x) }));
    let state = t.status;
    if (t.status === 'todo') state = blocked_by.length ? 'blocked' : 'ready';
    if (t.status === 'blocked') state = 'blocked';
    return { id: t.id, prd_id: t.prd_id, key: t.key, title: t.title, description: t.description, phase: t.phase, status: t.status, state, owner: this.ownerName(t), owner_agent: t.owner_agent, paths: J(t.paths), produces: J(t.produces), needs: J(t.needs), blocked_by, blocked_reason: t.blocked_reason, unblocks: dependents };
  }
  ownerName(t: any) {
    const a = t.owner_agent && this.get('select name from agents where id=?', t.owner_agent);
    if (a) return a.name;
    const u = t.owner_user && this.get('select name from users where id=?', t.owner_user);
    return u?.name || null;
  }
  board(p: any) {
    const tasks = this.all('select * from tasks where project_id=? order by phase, created', p.id).map(t => this.taskView(p, t));
    const phases = [...new Set(tasks.map(t => t.phase))].sort((a, b) => a - b).map(n => ({ phase: n, tasks: tasks.filter(t => t.phase === n) }));
    const agents = this.agentList(p);
    const prds = this.all('select id,title,created_by,created from prds where project_id=? order by created', p.id).map(d => ({ ...d, tasks: tasks.filter(t => t.prd_id === d.id).map(t => t.key) }));
    const people = this.all('select u.name,m.role from members m join users u on u.id=m.user_id where m.project_id=?', p.id).map(m => ({ ...m, agents: agents.filter(a => a.owner === m.name) }));
    return { tasks, phases, prds, agents, people, collisions: this.collisions(p), claims: this.liveClaims(p), open_messages: this.all("select id,kind,subject,to_agent,to_user,status,created from messages where project_id=? and status in ('open','delivered') order by created desc limit 50", p.id), summary: { total: tasks.length, done: tasks.filter(t => t.state === 'done').length, blocked: tasks.filter(t => t.state === 'blocked').length, ready: tasks.filter(t => t.state === 'ready').length, in_progress: tasks.filter(t => t.state === 'in_progress').length } };
  }
  taskByRef(p: any, ref: string) {
    const t = this.get('select * from tasks where project_id=? and (id=? or key=?)', p.id, ref, ref);
    if (!t) bad(`task not found: ${ref}`, 404);
    return t;
  }
  updateTask(user: any, p: any, ref: string, b: any) {
    const t = this.taskByRef(p, ref);
    if (b.owner !== undefined) {
      const o = this.resolveAssignee(p, b.owner);
      if (b.owner && !o.agent && !o.user) bad(`unknown owner ${b.owner}`);
      this.run('update tasks set owner_agent=?,owner_user=?,updated=? where id=?', o.agent, o.user, now(), t.id);
      if (o.agent || o.user) this.deliver(p, { kind: 'assignment', subject: `Task ${t.key} assigned to you`, body: t.title, to_agent: o.agent, to_user: o.user, task_id: t.id, from_user: user.name, route_reason: 'reassigned' });
    }
    if (b.status) {
      if (!['todo', 'in_progress', 'review', 'done', 'blocked', 'cancelled'].includes(b.status)) bad('bad status');
      const view = this.taskView(p, t);
      if (b.status === 'in_progress' && view.blocked_by.length && !b.force) bad(`task ${t.key} is blocked by: ${view.blocked_by.map((x: any) => x.key).join(', ')} (use force to override)`, 409);
      this.run('update tasks set status=?,blocked_reason=?,updated=? where id=?', b.status, b.status === 'blocked' ? (b.reason || 'blocked') : null, now(), t.id);
      this.emit(p.id, 'task.status', { key: t.key, status: b.status, by: user.name });
      if (b.status === 'blocked') this.notifyBlocked(p, t, b.reason, user);
      if (b.status === 'done') this.releaseDependents(p, t, user);
    }
    return this.taskView(p, this.get('select * from tasks where id=?', t.id));
  }
  private notifyBlocked(p: any, t: any, reason: string, user: any) {
    // Tell the lead and whoever is the router so it's visible
    const lead = this.get("select user_id from members where project_id=? and role='lead'", p.id);
    if (lead) this.deliver(p, { kind: 'blocked', subject: `${t.key} is blocked`, body: reason || 'no reason given', to_user: lead.user_id, task_id: t.id, from_user: user.name, route_reason: 'lead sees blockers' });
  }
  private releaseDependents(p: any, t: any, user: any) {
    const deps = this.all('select t2.* from task_deps d join tasks t2 on t2.id=d.task_id where d.depends_on=?', t.id);
    for (const d of deps) {
      const v = this.taskView(p, d);
      if (d.status === 'todo' && v.state === 'ready') {
        this.deliver(p, { kind: 'unblocked', subject: `${d.key} is unblocked`, body: `${t.key} (${this.ownerName(t) || 'someone'}) is done${J(t.produces).length ? `; available: ${J(t.produces).join(', ')}` : ''}. You can start ${d.key}: ${d.title}`, to_agent: d.owner_agent, to_user: d.owner_user, task_id: d.id, from_user: user.name, route_reason: 'dependency finished' });
        this.emit(p.id, 'task.unblocked', { key: d.key });
      }
    }
  }

  // ---------- metadata-only codebase graph (paths, import edges, exported symbol names; never file contents)
  putGraph(p: any, files: { path: string; imports?: string[]; symbols?: string[] }[]) {
    if (!Array.isArray(files) || files.length > 20000) bad('files must be an array (max 20000)');
    this.db.exec('begin');
    try { for (const f of files) { if (typeof f.path !== 'string' || f.path.length > 400) continue; this.run('insert or replace into graph values(?,?,?,?,?)', p.id, f.path, JSON.stringify((f.imports || []).slice(0, 200)), JSON.stringify((f.symbols || []).slice(0, 200)), now()); } this.db.exec('commit'); } catch (e) { this.db.exec('rollback'); throw e; }
    return { ok: true, files: files.length };
  }
  graphStats(p: any) { return { files: this.get('select count(*) n from graph where project_id=?', p.id).n, edges: this.all('select imports from graph where project_id=?', p.id).reduce((n, r) => n + J(r.imports).length, 0) }; }
  /** Files coupled to `path` (it imports them, or they import it) that another agent currently claims. */
  coupled(p: any, me: any, path: string) {
    const g = new Map(this.all('select path,imports from graph where project_id=?', p.id).map(r => [r.path, J(r.imports) as string[]]));
    if (!g.size) return [];
    const near = new Set<string>(g.get(path) || []);
    for (const [f, imps] of g) if (imps.includes(path)) near.add(f);
    near.delete(path);
    return this.liveClaims(p).filter(c => c.agent !== me.name && near.has(c.path)).map(c => ({ agent: c.agent, owner: c.owner, path: c.path, relation: (g.get(path) || []).includes(c.path) ? 'imported by this file' : 'imports this file' }));
  }

  // ---------- claims & overlap
  liveClaims(p: any) {
    this.run('delete from claims where project_id=? and expires<?', p.id, now());
    return this.all('select c.id,c.path,c.ranges,c.reason,c.expires,a.name as agent,a.branch,u.name as owner from claims c join agents a on a.id=c.agent_id left join users u on u.id=a.owner_user where c.project_id=? order by c.created desc', p.id)
      .map(c => ({ ...c, ranges: J(c.ranges, null) }));
  }
  claim(p: any, agentRef: string, paths: string[], opts: { ranges?: number[][]; reason?: string; ttl?: number } = {}) {
    const a = this.agent(p, agentRef);
    const exp = now() + (opts.ttl ? opts.ttl * 1000 : LEASE_MS);
    for (const path of paths) {
      const ex = this.get('select id from claims where project_id=? and agent_id=? and path=?', p.id, a.id, path);
      if (ex) this.run('update claims set expires=?,ranges=?,reason=? where id=?', exp, opts.ranges ? JSON.stringify(opts.ranges) : null, opts.reason || null, ex.id);
      else this.run('insert into claims values(?,?,?,?,?,?,?,?)', uid('clm'), p.id, a.id, path, opts.ranges ? JSON.stringify(opts.ranges) : null, opts.reason || null, exp, now());
    }
    this.emit(p.id, 'claim', { agent: a.name, paths });
    return { ok: true, expires: exp };
  }
  release(p: any, agentRef: string, paths?: string[]) {
    const a = this.agent(p, agentRef);
    if (paths?.length) for (const x of paths) this.run('delete from claims where project_id=? and agent_id=? and path=?', p.id, a.id, x);
    else this.run('delete from claims where project_id=? and agent_id=?', p.id, a.id);
    this.emit(p.id, 'release', { agent: a.name });
    return { ok: true };
  }
  touch(p: any, agentRef: string, path: string) {
    const a = this.agent(p, agentRef);
    this.run('insert or replace into touches values(?,?,?,?)', p.id, path, a.id, now());
    this.run('update agents set last_seen=? where id=?', now(), a.id);
    this.emit(p.id, 'touch', { agent: a.name, path });
  }
  /** Is `agent` about to step on someone? Returns decision: allow | warn | block */
  check(p: any, agentRef: string, path: string, ranges?: number[][]) {
    const me = this.agent(p, agentRef);
    const policy = this.policy(p);
    const claims = this.liveClaims(p).filter(c => c.agent !== me.name && (c.path === path || matchGlob(c.path, path)));
    const overlaps = claims.filter(c => !c.ranges || !ranges || c.ranges.some((r: number[]) => ranges.some(q => r[0] <= q[1] && q[0] <= r[1])))
      .map(c => ({ agent: c.agent, owner: c.owner, reason: c.reason, ranges: c.ranges, exact_lines: !!(c.ranges && ranges) }));
    const isProtected = policy.protected.some((g: string) => matchGlob(g, path));
    // Task ownership: whose task covers this path?
    const taskOwner = this.pathOwner(p, path);
    const foreignTask = taskOwner && taskOwner.agent !== me.id && taskOwner.view.state !== 'done' ? taskOwner : null;
    let decision: 'allow' | 'warn' | 'block' = 'allow';
    if (overlaps.length || foreignTask) decision = policy.strictness === 'off' ? 'allow' : 'warn';
    if (isProtected && (overlaps.length || (foreignTask && foreignTask.view.state !== 'ready' && foreignTask.view.state !== 'in_progress') ) && policy.strictness !== 'off') decision = 'block';
    if (isProtected && overlaps.length && policy.strictness !== 'off') decision = 'block';
    if (policy.strictness === 'block' && overlaps.length) decision = 'block';
    const coupled = this.coupled(p, me, path);
    if (coupled.length && decision === 'allow' && policy.strictness !== 'off') decision = 'warn';
    const lines: string[] = [];
    for (const c of coupled) lines.push(`${path} is coupled to ${c.path} (${c.relation}), which ${c.agent} is editing. Expect interface changes.`);
    for (const o of overlaps) lines.push(`${o.agent}${o.owner ? ` (${o.owner})` : ''} is currently editing ${path}${o.reason ? `: ${o.reason}` : ''}${o.exact_lines ? ' (same lines)' : ''}`);
    if (foreignTask) lines.push(`${path} belongs to task "${foreignTask.view.key}" owned by ${foreignTask.view.owner || 'someone else'} (${foreignTask.view.state}). Prefer sending them a request over editing.`);
    if (isProtected) lines.push(`${path} is a protected file (schema/contract).`);
    return { decision, overlaps, coupled, protected: isProtected, task_owner: foreignTask ? foreignTask.view.owner : null, message: lines.join(' ') };
  }
  pathOwner(p: any, path: string) {
    const tasks = this.all("select * from tasks where project_id=? and status not in ('done','cancelled')", p.id);
    let best: any = null, bestLen = -1;
    for (const t of tasks) for (const g of J(t.paths)) if (matchGlob(g, path) && g.length > bestLen) { best = t; bestLen = g.length; }
    return best ? { agent: best.owner_agent, view: this.taskView(p, best) } : null;
  }

  // ---------- routing: bug / feature / question -> responsible agent
  /** Decide who should receive a request. Order: explicit target > task owner > path owner (task paths) > last toucher > router agent > lead */
  route(p: any, m: { to?: string; task?: string; path?: string; from_agent?: string; artifact?: string }) {
    if (m.to) { const o = this.resolveAssignee(p, m.to); if (o.agent || o.user) return { ...o, reason: `addressed to ${m.to}` }; bad(`unknown recipient ${m.to}`, 404); }
    if (m.artifact) { const t = this.producerOf(p, m.artifact); if (t && (t.owner_agent || t.owner_user)) return { agent: t.owner_agent, user: t.owner_user, reason: `owner of ${m.artifact} (task ${t.key})` }; }
    if (m.task) { const t = this.taskByRef(p, m.task); if (t.owner_agent || t.owner_user) return { agent: t.owner_agent, user: t.owner_user, reason: `owner of task ${t.key}` }; }
    if (m.path) {
      const po = this.pathOwner(p, m.path);
      if (po && (po.agent || po.view.owner)) { const t = this.get('select owner_agent,owner_user from tasks where id=?', po.view.id); return { agent: t.owner_agent, user: t.owner_user, reason: `task "${po.view.key}" owns ${m.path}` }; }
      const me = m.from_agent ? this.get('select id from agents where project_id=? and (id=? or name=?)', p.id, m.from_agent, m.from_agent)?.id : null;
      const last = this.get('select t.agent_id,a.owner_user from touches t join agents a on a.id=t.agent_id where t.project_id=? and t.path=? and t.agent_id is not ? order by t.ts desc limit 1', p.id, m.path, me);
      if (last) return { agent: last.agent_id, user: last.owner_user, reason: `last agent to edit ${m.path}` };
      // done tasks with matching paths (the agent that built it)
      const done = this.all("select * from tasks where project_id=? and status='done' order by updated desc", p.id).find(t => J(t.paths).some((g: string) => matchGlob(g, m.path!)));
      if (done) return { agent: done.owner_agent, user: done.owner_user, reason: `built under task ${done.key}` };
    }
    const router = this.get("select * from agents where project_id=? and role='router' order by last_seen desc limit 1", p.id);
    if (router) return { agent: router.id, user: router.owner_user, reason: 'no owner found; sent to router agent' };
    const lead = this.get("select user_id from members where project_id=? and role='lead' limit 1", p.id);
    return { agent: null, user: lead?.user_id || null, reason: 'no owner found; sent to project lead' };
  }
  send(user: any, p: any, b: any) {
    const kind = b.kind || 'note';
    if (!['bug', 'feature', 'question', 'handoff', 'note', 'schema_tweak'].includes(kind)) bad('kind must be bug|feature|question|handoff|note|schema_tweak');
    if (!b.subject && !b.body) bad('subject or body required');
    const target = this.route(p, b);
    const from = b.from_agent ? this.agent(p, b.from_agent) : null;
    return this.deliver(p, { kind, subject: b.subject || String(b.body).slice(0, 80), body: b.body || '', to_agent: target.agent, to_user: target.user, task_id: b.task ? this.taskByRef(p, b.task).id : null, path: b.path, artifact: b.artifact, from_agent: from?.id || null, from_user: user.name, route_reason: target.reason });
  }
  deliver(p: any, m: any) {
    const id = uid('msg');
    this.run('insert into messages values(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)', id, p.id, m.kind, m.subject, m.body || '', m.from_agent || null, m.from_user || null, m.to_agent || null, m.to_user || null, m.task_id || null, m.path || null, 'open', m.reply_to || null, m.route_reason || null, now(), null);
    this.emit(p.id, 'message', { id, kind: m.kind, subject: m.subject, to: m.to_agent ? this.get('select name from agents where id=?', m.to_agent)?.name : null, reason: m.route_reason });
    return { id, routed_to: this.recipientName(m), reason: m.route_reason };
  }
  recipientName(m: any) {
    const a = m.to_agent && this.get('select name from agents where id=?', m.to_agent);
    if (a) return a.name;
    const u = m.to_user && this.get('select name from users where id=?', m.to_user);
    return u?.name || null;
  }
  inbox(p: any, agentRef: string, opts: { markDelivered?: boolean; all?: boolean } = {}) {
    const a = this.agent(p, agentRef);
    const rows = this.all(`select m.*, fa.name as from_agent_name from messages m left join agents fa on fa.id=m.from_agent where m.project_id=? and (m.to_agent=? or (m.to_agent is null and m.to_user=?)) ${opts.all ? '' : "and m.status in ('open')"} order by m.created`, p.id, a.id, a.owner_user);
    if (opts.markDelivered && rows.length) for (const r of rows) this.run("update messages set status='delivered', delivered=? where id=? and status='open'", now(), r.id);
    return rows.map(r => ({ id: r.id, kind: r.kind, subject: r.subject, body: r.body, from: r.from_agent_name || r.from_user, path: r.path, task_id: r.task_id, status: r.status, reason: r.route_reason, created: r.created }));
  }
  answer(user: any, p: any, msgId: string, b: any) {
    const m = this.get('select * from messages where id=? and project_id=?', msgId, p.id);
    if (!m) bad('message not found', 404);
    const from = b.from_agent ? this.agent(p, b.from_agent) : null;
    this.run("update messages set status='answered' where id=?", msgId);
    const r = this.deliver(p, { kind: 'answer', subject: `Re: ${m.subject}`, body: b.body || '', reply_to: msgId, from_agent: from?.id, from_user: user.name, to_agent: m.from_agent, to_user: m.from_agent ? this.get('select owner_user from agents where id=?', m.from_agent)?.owner_user : this.get('select id from users where name=?', m.from_user)?.id, route_reason: 'reply' });
    return r;
  }
  setMessageStatus(p: any, id: string, status: string) { if (!['queued', 'injected', 'delivered', 'closed'].includes(status)) bad('bad status'); this.run('update messages set status=? where id=? and project_id=?', status, id, p.id); return { ok: true }; }
  closeMessage(p: any, id: string) { this.run("update messages set status='closed' where id=? and project_id=?", id, p.id); return { ok: true }; }
  messages(p: any) {
    return this.all('select id,kind,subject,body,status,route_reason,created,from_user,to_agent,to_user,path from messages where project_id=? order by created desc limit 100', p.id)
      .map(m => ({ ...m, to: this.recipientName(m) }));
  }
  events(p: any, since = 0) { return this.all('select id,type,payload,ts from events where project_id=? and id>? order by id desc limit 100', p.id, since).map(e => ({ ...e, payload: J(e.payload, {}) })); }
}
