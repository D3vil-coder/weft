import { readFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

export interface Cfg { server: string; token: string; project?: string; agent?: string; kind?: string; root: string; }
export const GLOBAL_DIR = process.env.KNOTS_HOME || path.join(homedir(), '.knots');
const rd = (f: string) => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return {}; } };

export function findRoot(from: string): string | null {
  let d = path.resolve(from);
  for (;;) {
    if (existsSync(path.join(d, '.knots', 'project.json')) || existsSync(path.join(d, '.knots', 'local.json'))) return d;
    const up = path.dirname(d);
    if (up === d) return null;
    d = up;
  }
}
export function loadCfg(cwd = process.cwd()): Cfg {
  const g = rd(path.join(GLOBAL_DIR, 'config.json'));
  const root = findRoot(cwd);
  const l = root ? { ...rd(path.join(root, '.knots', 'project.json')), ...rd(path.join(root, '.knots', 'local.json')) } : {};
  return {
    server: (process.env.KNOTS_URL || l.server || g.server || 'http://localhost:4747').replace(/\/$/, ''),
    token: process.env.KNOTS_TOKEN || g.token || '',
    project: process.env.KNOTS_PROJECT || l.project,
    agent: process.env.KNOTS_AGENT || l.agent,
    kind: l.kind,
    root: root || path.resolve(cwd),
  };
}
export function saveGlobal(patch: object) {
  mkdirSync(GLOBAL_DIR, { recursive: true });
  const f = path.join(GLOBAL_DIR, 'config.json');
  writeFileSync(f, JSON.stringify({ ...rd(f), ...patch }, null, 2), { mode: 0o600 });
}
/** shared (committed): server+project. local (gitignored): which agent this checkout is. */
export function saveLocal(root: string, data: object, file: 'project.json' | 'local.json' = 'project.json') {
  mkdirSync(path.join(root, '.knots'), { recursive: true });
  const f = path.join(root, '.knots', file);
  writeFileSync(f, JSON.stringify({ ...rd(f), ...data }, null, 2));
}

export async function api(cfg: Cfg, method: string, p: string, body?: any, timeoutMs = 20000): Promise<any> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetch(cfg.server + '/api' + p, { method, signal: ctl.signal, headers: { 'content-type': 'application/json', ...(cfg.token ? { authorization: 'Bearer ' + cfg.token } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const j: any = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
    return j;
  } finally { clearTimeout(t); }
}
export const proj = (cfg: Cfg) => { if (!cfg.project) throw new Error('no project: run `knots init --project <slug>` in this repo'); return `/projects/${cfg.project}`; };
export const toRel = (cfg: Cfg, file: string) => path.relative(cfg.root, path.resolve(cfg.root, file)).split(path.sep).join('/');
