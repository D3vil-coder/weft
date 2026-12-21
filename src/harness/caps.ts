// Local capability + environment scanners. Names only: never keys, tokens or file contents.
import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CATALOG, resolveBinary } from './catalog.ts';

const rd = (f: string) => { try { return readFileSync(f, 'utf8'); } catch { return ''; } };
const json = (f: string): any => { try { return JSON.parse(rd(f)); } catch { return {}; } };

export function detectCapabilities(repos: string[] = [], home = os.homedir()) {
  const out = new Map<string, { name: string; kind: string }>();
  const add = (name: string, kind: string) => { name = name.toLowerCase().replace(/[^\w.:-]/g, '-').slice(0, 48); if (name && !out.has(name)) out.set(name, { name, kind }); };
  for (const [k, s] of Object.entries(CATALOG)) if (!['mock', 'shell'].includes(k) && resolveBinary(s.cmd)) add(k, 'cli');
  for (const c of ['docker', 'gh', 'aws', 'gcloud', 'kubectl', 'supabase', 'vercel', 'stripe', 'psql']) if (resolveBinary(c)) add(c, 'cli');
  const cj = json(path.join(home, '.claude.json'));
  for (const n of Object.keys(cj.mcpServers || {})) add(n, 'mcp');
  for (const pr of Object.values<any>(cj.projects || {})) for (const n of Object.keys(pr?.mcpServers || {})) add(n, 'mcp');
  for (const m of rd(path.join(home, '.codex', 'config.toml')).matchAll(/^\[mcp_servers\.([\w-]+)\]/gm)) add(m[1], 'mcp');
  for (const f of ['opencode.json', 'opencode.jsonc']) for (const n of Object.keys(json(path.join(home, '.config', 'opencode', f)).mcp || {})) add(n, 'mcp');
  for (const r of repos) for (const n of Object.keys(json(path.join(r, '.mcp.json')).mcpServers || {})) add(n, 'mcp');
  return [...out.values()];
}

/** Dependency / env-var names in a worktree (for drift detection). */
export function envSnapshot(cwd: string) {
  const deps = new Set<string>(), env = new Set<string>();
  const pj = json(path.join(cwd, 'package.json'));
  for (const k of Object.keys({ ...(pj.dependencies || {}), ...(pj.devDependencies || {}) })) deps.add(k);
  for (const l of rd(path.join(cwd, 'requirements.txt')).split('\n')) { const m = l.match(/^([A-Za-z0-9_.-]+)/); if (m && !l.startsWith('#')) deps.add(m[1]); }
  for (const m of rd(path.join(cwd, 'Cargo.toml')).matchAll(/^([\w-]+)\s*=\s*["{]/gm)) deps.add(m[1]);
  for (const f of ['.env.example', '.env.sample']) if (existsSync(path.join(cwd, f))) for (const m of rd(path.join(cwd, f)).matchAll(/^\s*([A-Z][A-Z0-9_]+)\s*=/gm)) env.add(m[1]);
  return { deps, env };
}
