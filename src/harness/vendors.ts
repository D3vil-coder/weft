// Per-vendor agent control. Each CLI gets a profile: how to type into it, how to tell it finished booting, and the
// most reliable turn-done signal it offers. Hooks / notify are preferred; terminal patterns are the fallback.
// Signals marked "verify" are written from vendor docs and must be confirmed by scripts/laptop-test.ts on real CLIs.
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const STATE_HOOK = path.join(here, 'state-hook.ts');

export interface VendorProfile {
  /** paste = bracketed paste then submit; type = write the text in small chunks (for inputs that drop pastes). */
  input: 'paste' | 'type';
  submit: string;
  submitDelayMs: number;
  /** Text that shows the TUI finished booting and its input box is live. */
  ready: RegExp[];
  /** How long without confirmation before an injection is retried. */
  confirmMs: number;
  /** Turn-state source besides the terminal: a hooks/notify-written .knots/state.json. */
  hookState: boolean;
  /** Extra launch args (e.g. codex -c notify=...). */
  launchArgs?: (o: { node: string; hook: string; workRoot?: string }) => string[];
  /** Files written into the harness-made worktree before launch (e.g. Claude Code hooks). */
  prepare?: (cwd: string, o: { node: string; hook: string }) => string[];
  notes: string;
}

const q = (s: string) => `"${s}"`;

/** Merge Weft's state hooks into <worktree>/.claude/settings.local.json, keeping the user's own entries. */
export function writeClaudeStateHooks(cwd: string, node = process.execPath, hook = STATE_HOOK): string[] {
  const f = path.join(cwd, '.claude', 'settings.local.json');
  let s: any = {}; try { s = JSON.parse(readFileSync(f, 'utf8')); } catch {}
  s.hooks ||= {};
  const mine = (c: string) => c.includes('state-hook.ts');
  const put = (event: string, matcher?: string) => {
    const arr: any[] = (s.hooks[event] ||= []);
    for (const e of arr) e.hooks = (e.hooks || []).filter((h: any) => !mine(h.command || ''));
    s.hooks[event] = arr.filter(e => e.hooks.length);
    s.hooks[event].push({ ...(matcher ? { matcher } : {}), hooks: [{ type: 'command', command: `${q(node)} ${q(hook)} claude ${event}`, timeout: 5 }] });
  };
  put('SessionStart'); put('UserPromptSubmit'); put('Stop'); put('Notification');
  mkdirSync(path.dirname(f), { recursive: true });
  writeFileSync(f, JSON.stringify(s, null, 2) + '\n');
  excludeIfUntracked(cwd, '.claude/settings.local.json');
  return ['.claude/settings.local.json'];
}

/** Weft's Claude Code state hooks as a settings file outside the worktree, passed with --settings. Keeping them out of
 *  the worktree's .claude/settings.local.json means the folder itself declares no hooks (Claude's trust dialog warns
 *  about folders that do), and the worktree stays clean. */
export function claudeHooksFile(dir: string, node = process.execPath, hook = STATE_HOOK): string {
  const f = path.join(dir, 'claude-state-hooks.json');
  const cmd = (ev: string) => ({ hooks: [{ type: 'command', command: `${q(node)} ${q(hook)} claude ${ev}`, timeout: 5 }] });
  mkdirSync(dir, { recursive: true });
  writeFileSync(f, JSON.stringify({ hooks: { SessionStart: [cmd('SessionStart')], UserPromptSubmit: [cmd('UserPromptSubmit')], Stop: [cmd('Stop')], Notification: [cmd('Notification')] } }, null, 2) + '\n');
  return f;
}

/** Add a path to the worktree's git info/exclude unless git already tracks it. */
export function excludeIfUntracked(cwd: string, rel: string): boolean {
  try {
    try { execFileSync('git', ['ls-files', '--error-unmatch', rel], { cwd, stdio: 'ignore' }); return false; } catch {}
    const ex = execFileSync('git', ['rev-parse', '--git-path', 'info/exclude'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const file = path.resolve(cwd, ex); mkdirSync(path.dirname(file), { recursive: true });
    const cur = existsSync(file) ? readFileSync(file, 'utf8') : '';
    if (!cur.split(/\r?\n/).includes(rel)) appendFileSync(file, (cur && !cur.endsWith('\n') ? '\n' : '') + rel + '\n');
    return true;
  } catch { return false; }
}

export const VENDORS: Record<string, VendorProfile> = {
  claude: {
    input: 'paste', submit: '\r', submitDelayMs: 250, confirmMs: 6000, hookState: true,
    ready: [/\? for shortcuts/, /│\s*>\s/, /try "/i],
    launchArgs: o => ['--settings', claudeHooksFile(path.join(o.workRoot || path.join(here, '..', '..', '.weft'), '.weft'), o.node, o.hook)],
    notes: 'Hooks via --settings (file outside the worktree): SessionStart/Stop = idle, UserPromptSubmit = working, Notification = needs-you or idle.',
  },
  codex: {
    input: 'paste', submit: '\r', submitDelayMs: 300, confirmMs: 7000, hookState: true,
    ready: [/send a message/i, /context left/i, /▌/, /›\s*$/m],
    // TOML literal strings avoid escaping Windows backslashes. verify: quoting through cmd.exe when codex is a .cmd shim.
    // skip the startup update check: its "Update now / Skip" dialog would stop an unattended agent (a run-only override, user config untouched)
    launchArgs: o => ['-c', 'check_for_update_on_startup=false', '-c', `notify=['${o.node}','${o.hook}','codex','turn']`],
    notes: 'notify = agent-turn-complete -> idle (verify). Trust prompt still shows on first run: answer it in the terminal.',
  },
  opencode: {
    input: 'paste', submit: '\r', submitDelayMs: 250, confirmMs: 6000, hookState: false,
    ready: [/ask anything/i, /ctrl\+p/i, /tab\s+(agents|switch)/i],
    notes: 'Terminal patterns (works end to end on Windows as of Dec 21).',
  },
  kilo: {
    input: 'type', submit: '\r', submitDelayMs: 400, confirmMs: 8000, hookState: false,
    ready: [/ask anything/i, /ctrl\+p/i, /kilo/i],
    notes: 'Bracketed paste never reached its input box, so text is typed in chunks (newlines become spaces).',
  },
  hermes: {
    input: 'type', submit: '\r', submitDelayMs: 300, confirmMs: 8000, hookState: false,
    ready: [/^(you|›|>)\s*$/im, /hermes/i],
    notes: 'Terminal patterns; backend config errors on the PC are reported by the laptop test.',
  },
  gemini: {
    input: 'paste', submit: '\r', submitDelayMs: 250, confirmMs: 6000, hookState: false,
    ready: [/type your message/i], notes: 'Not installed on the PC; untested.',
  },
};
export const DEFAULT_PROFILE: VendorProfile = {
  input: 'paste', submit: '\r', submitDelayMs: 200, confirmMs: 5000, hookState: false,
  ready: [/[$#>%❯›]\s*$/m], notes: 'Generic terminal patterns.',
};
export const profileFor = (kind: string): VendorProfile => VENDORS[kind] || DEFAULT_PROFILE;

/** Text as it should be written to the terminal for this profile. Typed input cannot carry newlines (they submit). */
export function chunksFor(p: VendorProfile, text: string): string[] {
  if (p.input === 'paste') return ['\x1b[200~' + text + '\x1b[201~'];
  const flat = text.replace(/\r?\n+/g, ' ').replace(/\s{2,}/g, ' ');
  const out: string[] = []; for (let i = 0; i < flat.length; i += 64) out.push(flat.slice(i, i + 64));
  return out;
}

/** A short whitespace-insensitive fingerprint of injected text, used to see it echoed back. */
export const needleOf = (text: string) => text.replace(/[\s\u2500-\u257f]+/g, '').slice(0, 24);
export const squash = (s: string) => s.replace(/[\s\u2500-\u257f]+/g, '');
/** TUIs that collapse long pastes show a placeholder instead of the text. */
export const PASTE_MARKER = /\[pasted (text|content)/i;
