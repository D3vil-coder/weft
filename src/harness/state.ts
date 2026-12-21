// Agent state detection from the PTY stream. Same idea as herdr: prefer an explicit program-reported status
// (OSC 7501), fall back to output cadence + prompt patterns. Patterns are heuristics and need tuning per agent version.
export type AgentState = 'starting' | 'working' | 'idle' | 'needs-you' | 'done' | 'failed';

const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][A-Za-z0-9]|\x1b[=>]/g;
// CSI n C (cursor forward) is how TUIs draw spaces; dropping it glues words together and breaks every prompt regex.
export const stripAnsi = (s: string) => s.replace(/\x1b\[\d*C/g, ' ').replace(ANSI, '').replace(/\r(?!\n)/g, '\n');

const NEEDS_YOU = [/select (a )?model\b/i, /use (the )?arrow keys|↑\/↓/i, /trust (this|the) (folder|workspace|directory)/i, /yes, i trust/i, /trust and continue/i, /update (now|available)/i, /skip (this version|until next)/i, /\b1\.\s*(yes|trust)/i, /enter to confirm/i, /esc(ape)? to cancel/i, /not logged in|please (log ?in|sign ?in)|(log ?in|sign ?in) (to|with|required)|run .{0,20}(login|auth)|api key (is )?(required|missing|not set)/i, /\(y\/n\)/i, /\[y\/n\]/i, /\bdo you want to (proceed|continue|allow|make this edit|run)/i, /\ballow (this|once|always)\b/i, /press enter to (continue|confirm)/i, /\bapprove\b.*\?\s*$/im, /❯\s*1\.\s*yes/i, /waiting for (your )?(approval|input|confirmation)/i];
const PROMPTS: Record<string, RegExp[]> = {
  claude: [/\? for shortcuts/, /│\s*>\s*│?\s*$/m, /^>\s*$/m],
  codex: [/▌\s*$/m, /send a message/i, /^›\s*$/m],
  opencode: [/ask anything/i, /^>\s*$/m],
  hermes: [/^(you|›|>)\s*$/im],
  generic: [/[$#>%❯›]\s*$/],
};

export interface Probe { tail: string; lastOutputAt: number; exited: number | null | undefined; started: number; reported?: string; kind: string; now: number;
  /** state written by vendor hooks / notify (.knots/state.json), only when newer than the last injection */
  hook?: { state: string; ts: number };
  /** the vendor's boot-ready text has been seen (undefined = vendor has no ready signal) */
  ready?: boolean; }

export function detectState(p: Probe): { state: AgentState; detail?: string } {
  if (p.exited !== undefined && p.exited !== null) return p.exited === 0 ? { state: 'done', detail: 'process exited 0' } : { state: 'failed', detail: `process exited ${p.exited}` };
  const quiet = p.now - p.lastOutputAt;
  if (p.reported) return { state: p.reported as AgentState, detail: 'reported by agent (OSC 7501)' };
  const text = stripAnsi(p.tail).slice(-1500);
  const last = text.split('\n').filter(l => l.trim()).slice(-6).join('\n');
  if (p.hook) {
    // Hooks are the vendor telling us directly. A terminal dialog (trust, permission) still wins once output settles.
    if (quiet >= 1200 && NEEDS_YOU.some(r => r.test(last))) return { state: 'needs-you', detail: last.split('\n').pop()!.trim().slice(0, 120) };
    if (p.hook.state === 'working') return { state: 'working', detail: 'hook' };
    if (p.hook.state === 'needs-you') return { state: 'needs-you', detail: 'hook: agent is asking you' };
    if (p.hook.state === 'idle' && quiet >= 600) return { state: 'idle', detail: 'hook' };
    if (p.hook.state === 'idle') return { state: 'working' };
  }
  if (quiet < 1200) return { state: 'working' };
  if (NEEDS_YOU.some(r => r.test(last))) return { state: 'needs-you', detail: last.split('\n').pop()!.trim().slice(0, 120) };
  if (p.ready === false && p.now - p.started <= 45000) return { state: 'starting', detail: 'waiting for the agent to finish booting' };
  const pats = [...(PROMPTS[p.kind] || []), ...PROMPTS.generic];
  if (quiet > 1800 && pats.some(r => r.test(last))) return { state: 'idle' };
  // boot grace: TUIs are silent for several seconds while loading; do not call that idle (and inject a brief into the void)
  // Vendors with a known ready text must show it first (up to 45 s), so a slow cold start is not mistaken for idle.
  if (quiet > 7000 && p.now - p.started > 20000 && (p.ready !== false || p.now - p.started > 45000)) return { state: 'idle', detail: 'quiet' };
  if (p.now - p.started < 4000 && p.lastOutputAt === p.started) return { state: 'starting' };
  return { state: 'working' };
}
export function parseOsc7501(chunk: string): string | undefined {
  const m = chunk.match(/\x1b\]7501;([a-z-]+)(?:\x07|\x1b\\)/g);
  if (!m) return undefined;
  const v = m[m.length - 1].replace(/\x1b\]7501;/, '').replace(/(\x07|\x1b\\)$/, '');
  return ({ working: 'working', idle: 'idle', blocked: 'needs-you', 'needs-you': 'needs-you', done: 'idle' } as any)[v];
}
