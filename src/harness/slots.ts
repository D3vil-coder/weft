// All Weft worktrees live in a small, fixed set of slot folders under one root (WEFT_WORK_ROOT). Agent CLIs that
// ask "do you trust this folder?" per exact path (Codex) are then trusted once per slot, not once per task; CLIs that
// accept a trusted parent folder (Claude Code) are trusted once at the root.
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_SLOTS = 5;
export function workRoot(cfgRoot?: string): string {
  return path.resolve(cfgRoot || process.env.WEFT_WORK_ROOT || path.join(os.homedir(), 'weft-work'));
}
export const slotDir = (root: string, n: number) => path.join(root, `slot-${n}`);
export const slotPaths = (root: string, count = DEFAULT_SLOTS) => Array.from({ length: count }, (_, i) => slotDir(root, i + 1));

const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const isEmpty = (d: string) => { try { return readdirSync(d).length === 0; } catch { return true; } };
const norm = (p: string) => path.resolve(p).toLowerCase();

/** Create the root and its empty slot folders (so they can be trusted before first use). */
export function ensureSlots(root: string, count = DEFAULT_SLOTS) {
  mkdirSync(root, { recursive: true });
  for (const d of slotPaths(root, count)) mkdirSync(d, { recursive: true });
  return slotPaths(root, count);
}

/** Find the slot already holding this branch for this repo, or the first empty slot. `busy` = slots held by live sessions. */
export function pickSlot(repo: string, branch: string, root: string, count: number, busy: Set<string>): { dir: string; existing: boolean } {
  ensureSlots(root, count);
  const wts = git(repo, 'worktree', 'list', '--porcelain').split(/\r?\n\r?\n/).map(b => ({ path: (b.match(/^worktree (.+)$/m) || [])[1] || '', branch: ((b.match(/^branch (.+)$/m) || [])[1] || '').replace('refs/heads/', '') }));
  const mine = wts.find(w => w.branch === branch && w.path && slotPaths(root, count).some(s => norm(s) === norm(w.path)));
  if (mine) return { dir: path.resolve(mine.path), existing: true };
  for (const d of slotPaths(root, count)) if (!busy.has(norm(d)) && isEmpty(d)) return { dir: d, existing: false };
  throw new Error(`all ${count} Weft worktree slots under ${root} are in use; finish or release one, or raise "slots" in the harness config`);
}

/** Free a slot after its session ends, but only when nothing uncommitted would be lost. Returns true when freed. */
export function releaseSlot(dir: string): boolean {
  try {
    if (!existsSync(dir) || isEmpty(dir)) return true;
    if (git(dir, 'status', '--porcelain', '--untracked-files=normal').split(/\r?\n/).some(l => l.trim() && !/\s\.knots\//.test(l) && !/^\?\? \.knots\/?$/.test(l.trim()))) return false;
    const common = path.resolve(dir, git(dir, 'rev-parse', '--git-common-dir'));
    git(path.dirname(common), 'worktree', 'remove', '--force', dir);
    mkdirSync(dir, { recursive: true });
    return true;
  } catch { return false; }
}
export const normSlot = norm;
