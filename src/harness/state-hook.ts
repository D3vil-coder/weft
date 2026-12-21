// Tiny hook target that agent CLIs call to report their turn state. It writes <cwd>/.knots/state.json, which the
// harness Session reads. Must never break the agent: every failure is silent and it exits 0 fast.
//   Claude Code hooks: node state-hook.ts claude <SessionStart|UserPromptSubmit|Stop|Notification>  (JSON on stdin)
//   Codex notify:      node state-hook.ts codex turn '<json>'                                         (JSON as last argv)
import { mkdirSync, writeFileSync, renameSync } from 'node:fs';
import path from 'node:path';

export type HookState = 'idle' | 'working' | 'needs-you';

/** Map a vendor event to a state. Exported for tests. */
export function mapEvent(vendor: string, event: string, payload: any): HookState | null {
  const e = String(event || payload?.hook_event_name || payload?.type || '').toLowerCase();
  if (vendor === 'claude') {
    if (e === 'userpromptsubmit' || e === 'pretooluse') return 'working';
    if (e === 'stop' || e === 'sessionstart') return 'idle';
    if (e === 'notification') {
      const kind = String(payload?.notification_type || payload?.matcher || '').toLowerCase();
      const msg = String(payload?.message || '').toLowerCase();
      if (kind.includes('idle') || /waiting for your input/.test(msg)) return 'idle';
      return 'needs-you'; // permission prompts and anything else that asks the user
    }
    return null;
  }
  if (vendor === 'codex') {
    const t = String(payload?.type || e);
    if (t === 'agent-turn-complete' || t === 'turn') return 'idle';
    return null;
  }
  return null;
}

export function writeState(cwd: string, s: { state: HookState; vendor: string; event: string; detail?: string }) {
  const dir = path.join(cwd, '.knots'); mkdirSync(dir, { recursive: true });
  const f = path.join(dir, 'state.json'), tmp = f + '.' + process.pid + '.tmp';
  writeFileSync(tmp, JSON.stringify({ ...s, ts: Date.now() }));
  renameSync(tmp, f);
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return '';
  const chunks: Buffer[] = [];
  const t = setTimeout(() => process.stdin.destroy(), 1500);
  try { for await (const c of process.stdin) chunks.push(c as Buffer); } catch {}
  clearTimeout(t);
  return Buffer.concat(chunks).toString('utf8');
}

async function main() {
  const [vendor = '', event = '', ...rest] = process.argv.slice(2);
  let payload: any = {};
  const argJson = rest.find(a => a.trim().startsWith('{'));
  try { payload = JSON.parse(argJson || (vendor === 'claude' ? await readStdin() : '') || '{}'); } catch { payload = {}; }
  const state = mapEvent(vendor, event, payload);
  if (!state) return;
  const cwd = payload.cwd && typeof payload.cwd === 'string' ? payload.cwd : process.cwd();
  writeState(cwd, { state, vendor, event, detail: String(payload.message || '').slice(0, 120) || undefined });
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('state-hook.ts')) main().catch(() => {}).finally(() => process.exit(0));
