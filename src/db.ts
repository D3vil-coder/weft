import { DatabaseSync } from 'node:sqlite';
import { randomBytes, createHash } from 'node:crypto';

export const uid = (p: string) => `${p}_${randomBytes(6).toString('hex')}`;
export const sha = (s: string) => createHash('sha256').update(s).digest('hex');
export const now = () => Date.now();

const SCHEMA = `
create table if not exists users(id text primary key, name text unique not null, token_hash text not null, created integer);
create table if not exists projects(id text primary key, slug text unique not null, name text not null, created_by text, created integer);
create table if not exists members(project_id text, user_id text, role text default 'member', primary key(project_id,user_id));
create table if not exists invites(code text primary key, project_id text, created_by text, uses integer default 0, max_uses integer default 20, created integer);
create table if not exists agents(id text primary key, project_id text, owner_user text, name text, kind text, role text default 'coder', meta text default '{}', last_seen integer, created integer, worktree text, branch text, model_label text, host text, state text, state_detail text, state_since integer, unique(project_id,name));
create table if not exists assets(project_id text, kind text, name text, content text, version integer default 1, updated integer, updated_by text, primary key(project_id,kind,name));
create table if not exists prds(id text primary key, project_id text, title text, body text, created_by text, created integer);
create table if not exists tasks(id text primary key, project_id text, prd_id text, key text, title text, description text default '', phase integer default 1, owner_agent text, owner_user text, status text default 'todo', blocked_reason text, paths text default '[]', produces text default '[]', needs text default '[]', created integer, updated integer, unique(project_id,key));
create table if not exists task_deps(task_id text, depends_on text, via text, primary key(task_id,depends_on));
create table if not exists claims(id text primary key, project_id text, agent_id text, path text, ranges text, reason text, expires integer, created integer);
create table if not exists touches(project_id text, path text, agent_id text, ts integer, primary key(project_id,path,agent_id));
create table if not exists messages(id text primary key, project_id text, kind text, subject text, body text, from_agent text, from_user text, to_agent text, to_user text, task_id text, path text, status text default 'open', reply_to text, route_reason text, created integer, delivered integer);
create table if not exists graph(project_id text, path text, imports text, symbols text, updated integer, primary key(project_id,path));
create table if not exists events(id integer primary key autoincrement, project_id text, type text, payload text, ts integer);
create index if not exists idx_msg_to on messages(project_id,to_agent,status);
create index if not exists idx_claims on claims(project_id,path);
`;

export function openDb(file = process.env.KNOTS_DB || ':memory:') {
  const db = new DatabaseSync(file);
  db.exec('pragma journal_mode=WAL; pragma foreign_keys=off;');
  db.exec(SCHEMA);
  return db;
}
export type DB = ReturnType<typeof openDb>;

export function globToRe(g: string): RegExp {
  let r = '';
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*') {
      if (g[i + 1] === '*') { r += '.*'; i++; if (g[i + 1] === '/') i++; } else r += '[^/]*';
    } else if (c === '?') r += '[^/]';
    else r += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp('^' + r + '$');
}
export const matchGlob = (g: string, p: string) => globToRe(g).test(p) || (!g.includes('*') && p.startsWith(g.replace(/\/$/, '') + '/'));
