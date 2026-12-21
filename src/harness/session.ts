import { EventEmitter } from 'node:events';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { detectState, parseOsc7501, stripAnsi, type AgentState } from './state.ts';
import { openTerm, type Term } from './term.ts';
import { chunksFor, needleOf, squash, PASTE_MARKER, profileFor, type VendorProfile } from './vendors.ts';

export interface Injection { id: string; text: string; kind: string; meta?: any; }
const MAX_BUF = 400_000;
export const MAX_TRIES = 3;
/** Every live agent process in this Node process, so any exit path (Ctrl+C, crash, a stopped test) can end them all. */
export const liveSessions = new Set<Session>();
export function killAllSessions() { for (const s of [...liveSessions]) { try { s.kill(); } catch {} liveSessions.delete(s); } }

interface Pending { inj: Injection; at: number; tries: number; needle: string; since: string; submittedAt: number; rxAtSubmit: number; echoed: boolean; resubmitted: boolean; }

export class Session extends EventEmitter {
  id: string; name: string; kind: string; cwd: string; branch: string; repo: string;
  taskKey: string | null = null;
  term: Term;
  profile: VendorProfile;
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
  delivered = 0;
  failedInjections: { id: string; kind: string; reason: string; ts: number }[] = [];
  lastInjectAt = 0;
  nextInjectAt = 0;
  baseHead = '';
  warnings: { path: string; message: string; ts: number }[] = [];
  cmdline: string;
  rx = 0; // bytes received
  pending: Pending | null = null;
  /** boot-ready text seen; undefined when the vendor has no ready signal */
  ready: boolean | undefined;
  readyAt = 0;
  hook: { state: string; ts: number } | undefined;
  private hookMtime = 0;
  claimed = new Set<string>();

  constructor(o: { id: string; name: string; kind: string; cwd: string; branch: string; repo: string; file: string; args: string[]; env?: Record<string, string>; cols?: number; rows?: number; profile?: VendorProfile; backend?: 'pty' | 'pipe' }) {
    super();
    this.id = o.id; this.name = o.name; this.kind = o.kind; this.cwd = o.cwd; this.branch = o.branch; this.repo = o.repo;
    this.profile = o.profile || profileFor(o.kind);
    this.ready = this.profile.ready.length && o.kind !== 'mock' && o.kind !== 'shell' ? false : undefined;
    this.cmdline = [o.file, ...o.args].join(' ');
    let file = o.file, args = o.args;
    if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(file)) { args = ['/c', file, ...args]; file = 'cmd.exe'; }
    this.term = openTerm({ backend: o.backend, file, args, cols: o.cols || 120, rows: o.rows || 32, cwd: o.cwd, env: { ...process.env, ...(o.env || {}), TERM: 'xterm-256color', KNOTS_SESSION: o.id, KNOTS_AGENT: o.name } as any });
    this.term.onData(d => {
      this.lastOutputAt = Date.now(); this.rx += d.length;
      this.buffer += d; if (this.buffer.length > MAX_BUF) this.buffer = this.buffer.slice(-MAX_BUF * 0.75);
      this.tail = (this.tail + d).slice(-6000);
      if (this.pending) this.pending.since = (this.pending.since + d).slice(-20000);
      const r = parseOsc7501(d); if (r) this.reported = r;
      if (this.ready === false && this.profile.ready.some(re => re.test(stripAnsi(this.tail).slice(-2000)))) { this.ready = true; this.readyAt = Date.now(); this.emit('ready'); }
      this.emit('data', d);
    });
    liveSessions.add(this);
    this.term.onExit(e => { this.exited = e.exitCode; liveSessions.delete(this); this.emit('exit', e.exitCode); });
  }
  get backend() { return this.term.backend; }
  write(d: string) { if (this.exited === undefined) this.term.write(d); }
  resize(c: number, r: number) { try { if (this.exited === undefined && c > 0 && r > 0) this.term.resize(c, r); } catch {} }
  kill() { this.term.kill(); liveSessions.delete(this); }

  /** Read .knots/state.json written by vendor hooks; only states newer than this session's start count. */
  readHook() {
    if (!this.profile.hookState) return;
    const f = path.join(this.cwd, '.knots', 'state.json');
    try {
      const m = statSync(f).mtimeMs; if (m === this.hookMtime) return; this.hookMtime = m;
      const j = JSON.parse(readFileSync(f, 'utf8'));
      if (j.ts >= this.started) {
        this.hook = { state: j.state, ts: j.ts };
        if (this.ready === false && j.state === 'idle') { this.ready = true; this.readyAt = Date.now(); this.emit('ready'); }
      }
    } catch {}
  }

  /** Recompute state; returns true if it changed. */
  refresh(): boolean {
    this.readHook();
    this.checkPending();
    // a hook state older than the last injection says nothing about the current turn
    const hook = this.hook && this.hook.ts >= this.lastInjectAt ? this.hook : undefined;
    let s = detectState({ tail: this.tail, lastOutputAt: this.lastOutputAt, exited: this.exited, started: this.started, reported: this.reported, kind: this.kind, now: Date.now(), hook, ready: this.ready });
    const lastFail = this.failedInjections[this.failedInjections.length - 1];
    if (s.state === 'idle' && lastFail && lastFail.ts >= this.lastInjectAt && Date.now() - lastFail.ts < 20000) s = { state: 'needs-you', detail: `could not deliver a ${lastFail.kind} message: ${lastFail.reason}` };
    if (s.state !== this.state || s.detail !== this.stateDetail) {
      const changed = s.state !== this.state;
      this.state = s.state; this.stateDetail = s.detail; if (changed) this.stateSince = Date.now();
      return changed;
    }
    return false;
  }
  enqueue(i: Injection) { this.queue.push(i); }

  /** Confirm the last injection landed: its text echoed (or a paste placeholder) and the agent reacted to submit,
   *  or a hook says it started working. Otherwise press submit once more, then retype, then give up visibly. */
  checkPending() {
    const p = this.pending; if (!p) return;
    const now = Date.now();
    const seen = stripAnsi(p.since);
    if (!p.echoed && (squash(seen).includes(p.needle) || PASTE_MARKER.test(seen))) p.echoed = true;
    const afterSubmit = p.submittedAt ? this.rx - p.rxAtSubmit : 0;
    const hookWorking = !!this.hook && this.hook.ts >= p.at && this.hook.state === 'working';
    const reacted = p.submittedAt > 0 && now - p.submittedAt > 300 && afterSubmit > 0;
    if (hookWorking || (p.echoed && reacted) || afterSubmit > 1500) {
      this.pending = null; this.delivered++;
      this.emit('delivered', { inj: p.inj, tries: p.tries, ms: now - p.at, via: hookWorking ? 'hook' : p.echoed ? 'echo' : 'output' });
      return;
    }
    if (now - p.at < this.profile.confirmMs) return;
    if (p.echoed && !p.resubmitted) { p.resubmitted = true; p.at = now; p.submittedAt = now; p.rxAtSubmit = this.rx; this.write(this.profile.submit); return; }
    this.pending = null;
    if (!p.echoed && p.tries + 1 < MAX_TRIES) {
      p.inj.meta = { ...(p.inj.meta || {}), tries: p.tries + 1 };
      this.queue.unshift(p.inj);
      this.nextInjectAt = now + 1500 * (p.tries + 1);
      this.emit('retry', { inj: p.inj, tries: p.tries + 1 });
      return;
    }
    const reason = p.echoed ? 'the text reached the input box but submit was not accepted' : `no echo after ${MAX_TRIES} tries`;
    this.failedInjections.push({ id: p.inj.id, kind: p.inj.kind, reason, ts: now });
    this.emit('inject-failed', { inj: p.inj, reason });
  }

  /** Inject only when idle: never type into a working agent, and never answer a dialog (needs-you). */
  flush(): Injection | null {
    if (this.pending || this.state !== 'idle' || !this.queue.length) return null;
    const now = Date.now();
    if (now < this.nextInjectAt || now - this.lastInjectAt < 1500) return null;
    const i = this.queue.shift()!;
    const tries = i.meta?.tries || 0;
    this.lastInjectAt = now; if (!tries) this.injected++;
    this.reported = undefined;
    const p: Pending = { inj: i, at: now, tries, needle: needleOf(i.text), since: '', submittedAt: 0, rxAtSubmit: 0, echoed: false, resubmitted: false };
    this.pending = p;
    const chunks = chunksFor(this.profile, i.text);
    let k = 0;
    const next = () => {
      if (this.exited !== undefined || this.pending !== p) return;
      if (k < chunks.length) { this.write(chunks[k++]); setTimeout(next, this.profile.input === 'type' ? 15 : 0); return; }
      setTimeout(() => { if (this.pending !== p) return; p.submittedAt = Date.now(); p.rxAtSubmit = this.rx; this.write(this.profile.submit); }, this.profile.submitDelayMs);
    };
    next();
    this.lastOutputAt = now + 400; // treat as working so we don't double-inject before the agent reacts
    return i;
  }
  info() {
    return { id: this.id, name: this.name, kind: this.kind, cwd: this.cwd, branch: this.branch, repo: this.repo, task: this.taskKey, state: this.state, detail: this.stateDetail, since: this.stateSince, queued: this.queue.length, injected: this.injected, delivered: this.delivered, failed: this.failedInjections.length, ready: this.ready ?? null, backend: this.term.backend, exited: this.exited ?? null, warnings: this.warnings.slice(-5), cmd: this.cmdline };
  }
}
