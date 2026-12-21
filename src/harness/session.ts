import pty from 'node-pty';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import { detectState, parseOsc7501, type AgentState } from './state.ts';

export interface Injection { id: string; text: string; kind: string; meta?: any; }
const MAX_BUF = 400_000;

export class Session extends EventEmitter {
  id: string; name: string; kind: string; cwd: string; branch: string; repo: string;
  taskKey: string | null = null;
  term: pty.IPty;
  buffer = '';
  tail = '';
  started = Date.now();
  lastOutputAt = Date.now();
  exited: number | null | undefined = undefined;
  reported: string | undefined;
  state: AgentState = 'starting';
  stateDetail: string | undefined;
  stateSince = Date.now();
  queue: Injection[] = [];
  injected = 0;
  lastInjectAt = 0;
  baseHead = '';
  warnings: { path: string; message: string; ts: number }[] = [];
  cmdline: string;
  rx = 0; // bytes received, used to verify an injection produced any echo/reaction
  pending: { inj: Injection; rx0: number; at: number; tries: number } | null = null;

  constructor(o: { id: string; name: string; kind: string; cwd: string; branch: string; repo: string; file: string; args: string[]; env?: Record<string, string>; cols?: number; rows?: number }) {
    super();
    this.id = o.id; this.name = o.name; this.kind = o.kind; this.cwd = o.cwd; this.branch = o.branch; this.repo = o.repo;
    this.cmdline = [o.file, ...o.args].join(' ');
    let file = o.file, args = o.args;
    if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(file)) { args = ['/c', file, ...args]; file = 'cmd.exe'; }
    this.term = pty.spawn(file, args, { name: 'xterm-256color', cols: o.cols || 120, rows: o.rows || 32, cwd: o.cwd, env: { ...process.env, ...(o.env || {}), TERM: 'xterm-256color', KNOTS_SESSION: o.id, KNOTS_AGENT: o.name } as any });
    this.term.onData(d => {
      this.lastOutputAt = Date.now(); this.rx += d.length;
      this.buffer += d; if (this.buffer.length > MAX_BUF) this.buffer = this.buffer.slice(-MAX_BUF * 0.75);
      this.tail = (this.tail + d).slice(-6000);
      const r = parseOsc7501(d); if (r) this.reported = r;
      this.emit('data', d);
    });
    this.term.onExit(e => { this.exited = e.exitCode; this.emit('exit', e.exitCode); });
  }
  write(d: string) { if (this.exited === undefined) this.term.write(d); }
  resize(c: number, r: number) { try { if (this.exited === undefined && c > 0 && r > 0) this.term.resize(c, r); } catch {} }
  kill() {
    // Windows: node-pty's term.kill() forks a console-list helper that can crash with 'AttachConsole failed' and leaves the child alive (keeps the event loop open). Kill the tree explicitly.
    if (process.platform === 'win32') { try { spawnSync('taskkill', ['/pid', String(this.term.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {} return; }
    try { this.term.kill(); } catch {}
  }

  /** Recompute state; returns true if it changed. */
  refresh(): boolean {
    const s = detectState({ tail: this.tail, lastOutputAt: this.lastOutputAt, exited: this.exited, started: this.started, reported: this.reported, kind: this.kind, now: Date.now() });
    if (s.state !== this.state || s.detail !== this.stateDetail) {
      const changed = s.state !== this.state;
      this.state = s.state; this.stateDetail = s.detail; if (changed) this.stateSince = Date.now();
      return changed;
    }
    return false;
  }
  enqueue(i: Injection) { this.queue.push(i); }
  /** Inject only when idle: never type into a working agent, and never answer a permission prompt (needs-you). */
  flush(): Injection | null {
    // verify the previous injection landed: a live TUI echoes pasted text or starts working; total silence means it was swallowed (still booting) so retry
    if (this.pending && Date.now() - this.pending.at > 5000) { const p = this.pending; this.pending = null; if (this.rx - p.rx0 < 3 && p.tries < 3) { this.queue.unshift(p.inj); this.pending = null; (this as any)._tries = p.tries + 1; } }
    if (this.state !== 'idle' || !this.queue.length || Date.now() - this.lastInjectAt < 2000) return null;
    const i = this.queue.shift()!;
    this.lastInjectAt = Date.now(); this.injected++;
    this.reported = undefined;
    this.pending = { inj: i, rx0: this.rx, at: Date.now(), tries: (this as any)._tries || 0 };
    this.term.write('\x1b[200~' + i.text + '\x1b[201~');
    setTimeout(() => this.write('\r'), 200);
    this.lastOutputAt = Date.now() + 400; // treat as working so we don't double-inject before the agent reacts
    return i;
  }
  info() {
    return { id: this.id, name: this.name, kind: this.kind, cwd: this.cwd, branch: this.branch, repo: this.repo, task: this.taskKey, state: this.state, detail: this.stateDetail, since: this.stateSince, queued: this.queue.length, injected: this.injected, exited: this.exited ?? null, warnings: this.warnings.slice(-5), cmd: this.cmdline };
  }
}
