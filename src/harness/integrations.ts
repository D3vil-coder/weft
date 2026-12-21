// GitHub (through the user's own `gh` login), MCP config files and preferences. Nothing here stores or sends secrets to the relay.
import { scanSecrets, PROTECTED } from './safety.ts';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import path from 'node:path';
import { resolveBinary } from './catalog.ts';

const run = (file: string, args: string[], cwd?: string, timeout = 30_000) => new Promise<{ ok: boolean; out: string }>(res => {
  execFile(file, args, { cwd, timeout, windowsHide: true, maxBuffer: 1 << 20 }, (e, so, se) => res({ ok: !e, out: (so + se).trim() }));
});

export async function githubStatus(repos: string[]) {
  const gh = resolveBinary('gh');
  let authed = false, user = '';
  if (gh) { const r = await run(gh, ['auth', 'status']); authed = r.ok; const m = r.out.match(/account\s+(\S+)/i) || r.out.match(/as\s+(\S+)/i); user = m?.[1] || ''; }
  const out = [];
  for (const r of repos) {
    const remote = await run('git', ['remote', 'get-url', 'origin'], r); const br = await run('git', ['branch', '--show-current'], r);
    out.push({ path: r, name: path.basename(r), remote: remote.ok ? remote.out.replace(/\/\/[^@/]+@/, '//') : '', branch: br.out });
  }
  return { gh: !!gh, authed, user, repos: out, login: 'Run `gh auth login` in any terminal once; Weft then uses that login for pushes and pull requests. Weft never sees the token.' };
}

/** Push a worktree branch and open a pull request with the user's gh login. */
export async function openPr(cwd: string, branch: string, title: string, body: string, base?: string) {
  const gh = resolveBinary('gh'); if (!gh) throw new Error('GitHub CLI (gh) is not installed');
  if (!/^[\w./-]+$/.test(branch)) throw new Error('bad branch name');
  if (PROTECTED.test(branch)) throw new Error(`refusing to push the protected branch "${branch}"; work on a feature branch`);
  const remote = await run('git', ['remote', 'get-url', 'origin'], cwd); if (!remote.ok) throw new Error('this repository has no "origin" remote; add one first');
  const diff = await run('git', ['diff', '--unified=0', `origin/${base || 'main'}...${branch}`], cwd, 60_000);
  const hits = diff.ok ? scanSecrets(diff.out) : [];
  if (hits.length) throw new Error('push blocked, possible secrets in the diff: ' + hits.slice(0, 5).map(h => `${h.rule} (${h.preview})`).join(', ') + '. Remove them and commit again.');
  const push = await run('git', ['push', '-u', 'origin', branch], cwd, 120_000); if (!push.ok) throw new Error('push failed: ' + push.out.slice(-400));
  const pr = await run(gh, ['pr', 'create', '--title', title.slice(0, 200), '--body', body.slice(0, 8000), '--head', branch, ...(base ? ['--base', base] : [])], cwd, 60_000);
  if (!pr.ok) throw new Error('gh pr create failed: ' + pr.out.slice(-400));
  return { url: (pr.out.match(/https:\/\/\S+/) || [''])[0] };
}

const NAME = /^[\w.-]{1,40}$/;
export function mcpRead(repo: string) {
  try { return Object.entries(JSON.parse(readFileSync(path.join(repo, '.mcp.json'), 'utf8')).mcpServers || {}).map(([name, v]: any) => ({ name, command: v.command || v.url || '', args: v.args || [], env: Object.keys(v.env || {}) })); } catch { return []; }
}
/** Add an MCP server to the repo's .mcp.json (read by Claude Code and others). Env values stay on this machine: the file is git-excluded. */
export function mcpAdd(repo: string, s: { name: string; command: string; args?: string[]; env?: Record<string, string> }) {
  if (!NAME.test(s.name)) throw new Error('name: letters, digits, . _ - (max 40)');
  if (!s.command || /[\r\n]/.test(s.command)) throw new Error('command required');
  const f = path.join(repo, '.mcp.json'); let j: any = {}; try { j = JSON.parse(readFileSync(f, 'utf8')); } catch {}
  j.mcpServers = j.mcpServers || {}; j.mcpServers[s.name] = { command: s.command, args: (s.args || []).map(String), ...(s.env && Object.keys(s.env).length ? { env: s.env } : {}) };
  writeFileSync(f, JSON.stringify(j, null, 2) + '\n');
  if (s.env && Object.keys(s.env).length) { // keep keys out of git
    const ex = path.join(repo, '.git', 'info', 'exclude'); try { mkdirSync(path.dirname(ex), { recursive: true }); const cur = existsSync(ex) ? readFileSync(ex, 'utf8') : ''; if (!cur.includes('.mcp.json')) appendFileSync(ex, '\n.mcp.json\n'); } catch {}
  }
  return mcpRead(repo);
}
export function mcpRemove(repo: string, name: string) {
  const f = path.join(repo, '.mcp.json'); let j: any = {}; try { j = JSON.parse(readFileSync(f, 'utf8')); } catch { return []; }
  if (j.mcpServers) delete j.mcpServers[name]; writeFileSync(f, JSON.stringify(j, null, 2) + '\n'); return mcpRead(repo);
}
