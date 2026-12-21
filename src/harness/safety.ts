import { execFile } from 'node:child_process';
import { resolveBinary } from './catalog.ts';
import { existsSync } from 'node:fs';
import os from 'node:os';

const run = (file: string, args: string[], cwd?: string, timeout = 30_000): Promise<{ ok: boolean; out: string }> => new Promise(res => {
  execFile(file, args, { cwd, timeout, windowsHide: true, maxBuffer: 8 << 20 }, (e, so, se) => res({ ok: !e, out: (String(so) + String(se)).trim() }));
});

// ---------- secret scanner (regex + Shannon entropy) run on a diff before any push
const PATTERNS: [string, RegExp][] = [
  ['AWS access key', /\bAKIA[0-9A-Z]{16}\b/], ['Anthropic key', /\bsk-ant-[\w-]{20,}\b/], ['OpenAI key', /\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}\b/],
  ['Stripe key', /\b(?:sk|rk)_(?:live|test)_[0-9a-zA-Z]{16,}\b/], ['GitHub token', /\bgh[pousr]_[A-Za-z0-9]{30,}\b/], ['Google API key', /\bAIza[0-9A-Za-z_-]{35}\b/],
  ['Slack token', /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/], ['Private key', /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/], ['ElevenLabs key', /\bxi-api-key\s*[:=]\s*['"]?[a-f0-9]{32}/i],
];
export function entropy(s: string) { const f: Record<string, number> = {}; for (const c of s) f[c] = (f[c] || 0) + 1; return -Object.values(f).reduce((a, n) => a + (n / s.length) * Math.log2(n / s.length), 0); }
export function scanSecrets(text: string): { rule: string; line: number; preview: string }[] {
  const hits: { rule: string; line: number; preview: string }[] = [];
  text.split('\n').forEach((ln, i) => {
    if (!ln.startsWith('+') || ln.startsWith('+++')) return;
    const body = ln.slice(1);
    for (const [rule, re] of PATTERNS) { const m = body.match(re); if (m) hits.push({ rule, line: i + 1, preview: m[0].slice(0, 6) + '…' }); }
    const kv = body.match(/(?:secret|token|passwd|password|api[_-]?key)\w*\s*[:=]\s*['"]([^'"\s]{16,})['"]/i);
    if (kv && entropy(kv[1]) > 3.5 && !hits.find(h => h.line === i + 1)) hits.push({ rule: 'High-entropy secret', line: i + 1, preview: kv[1].slice(0, 4) + '…' });
  });
  return hits;
}
export const PROTECTED = /^(main|master|release\/.+)$/;

// ---------- pre-turn checkpoints: refs/knots/checkpoints/<name>/<turn>, 1-click rollback
const safe = (s: string) => s.replace(/[^\w.-]/g, '_').slice(0, 60);
export async function checkpoint(cwd: string, name: string, turn: number) {
  const st = await run('git', ['stash', 'create', 'weft checkpoint'], cwd); // a commit of tracked changes, or empty when clean
  const sha = st.out.trim() || (await run('git', ['rev-parse', 'HEAD'], cwd)).out.trim();
  if (!/^[0-9a-f]{7,40}$/.test(sha)) return null;
  const ref = `refs/knots/checkpoints/${safe(name)}/${turn}`;
  const r = await run('git', ['update-ref', ref, sha], cwd); return r.ok ? { ref, sha } : null;
}
export async function listCheckpoints(cwd: string, name: string) {
  const r = await run('git', ['for-each-ref', '--format=%(refname) %(objectname:short) %(creatordate:unix)', `refs/knots/checkpoints/${safe(name)}/`], cwd);
  return r.out.split('\n').filter(Boolean).map(l => { const [ref, sha, ts] = l.split(' '); return { ref, sha, turn: Number(ref.split('/').pop()), ts: Number(ts) * 1000 }; }).sort((a, b) => b.turn - a.turn);
}
export async function rollback(cwd: string, name: string, turn: number) {
  const ref = `refs/knots/checkpoints/${safe(name)}/${Math.floor(turn)}`;
  const v = await run('git', ['rev-parse', '--verify', ref], cwd); if (!v.ok) throw new Error('no such checkpoint');
  await checkpoint(cwd, name, 100000 + Date.now() % 100000); // keep an undo for the rollback itself
  const r = await run('git', ['reset', '--hard', v.out.trim()], cwd); if (!r.ok) throw new Error(r.out.slice(-300));
  return { restored: v.out.trim().slice(0, 8) };
}

// ---------- doctor
export async function doctor(repos: string[], serverUrl: string) {
  const checks: { name: string; ok: boolean; detail: string; fix?: string }[] = [];
  const g = await run('git', ['--version']); const gv = g.out.match(/(\d+)\.(\d+)/);
  checks.push({ name: 'Git', ok: g.ok && !!gv && (+gv[1] > 2 || +gv[2] >= 25), detail: g.ok ? g.out : 'not found', fix: 'Install Git 2.25 or newer (worktrees).' });
  checks.push({ name: 'Node', ok: Number(process.versions.node.split('.')[0]) >= 22, detail: 'v' + process.versions.node, fix: 'Weft needs Node 22 or newer.' });
  const gh = resolveBinary('gh'); checks.push({ name: 'GitHub CLI', ok: !!gh, detail: gh || 'not found', fix: 'Install from cli.github.com, then gh auth login.' });
  for (const r of repos) {
    const ok = existsSync(r); const br = ok ? await run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], r) : { ok: false, out: '' };
    checks.push({ name: 'Repo ' + r.split(/[\\/]/).pop(), ok: ok && br.ok, detail: ok ? 'on ' + br.out : 'path missing', fix: 'Remove it and add it again in Project settings.' });
  }
  const t0 = Date.now();
  try { const res = await fetch(serverUrl.replace(/\/$/, '') + '/api/health', { signal: AbortSignal.timeout(4000) }); checks.push({ name: 'Relay', ok: res.ok, detail: `${res.status} in ${Date.now() - t0} ms` }); } catch (e: any) { checks.push({ name: 'Relay', ok: false, detail: String(e.message).slice(0, 80), fix: 'Check the relay URL and your network.' }); }
  return { platform: `${os.platform()} ${os.release()}`, checks, ok: checks.every(c => c.ok) };
}
