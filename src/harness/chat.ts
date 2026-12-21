// Chat mode: drive an agent one headless turn at a time (claude -p, codex exec, opencode run) and stream it to the UI.
// The PTY terminal stays available for the same worktree. Flags per CLI are best-effort and must be verified on a real install.
import { checkpoint } from './safety.ts';
import { EventEmitter } from 'node:events';
import { spawn, execFile, spawnSync as require_spawnSync, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CATALOG, resolveBinary } from './catalog.ts';

export interface ChatMsg { id: string; role: 'user' | 'assistant' | 'tool' | 'system' | 'shell'; text: string; ts: number; meta?: any; }
export interface TurnOpts { prompt: string; model?: string; sessionId: string; first: boolean; perm: string; }

/** Per-kind headless command lines. Returns null when the CLI has no known headless mode (terminal only). */
export const CHAT_SPECS: Record<string, { models: string[]; args: (o: TurnOpts) => string[]; json?: boolean } | null> = {
  claude: { models: ['opus', 'sonnet', 'haiku'], json: true, args: o => ['-p', o.prompt, '--output-format', 'stream-json', '--verbose', ...(o.model ? ['--model', o.model] : []), ...(o.first ? ['--session-id', o.sessionId] : ['--resume', o.sessionId]), '--permission-mode', o.perm] },
  codex: { models: [], args: o => ['exec', ...(o.model ? ['-m', o.model] : []), o.prompt] },
  opencode: { models: [], args: o => ['run', ...(o.model ? ['-m', o.model] : []), o.prompt] },
  gemini: { models: [], args: o => ['-p', o.prompt, ...(o.model ? ['-m', o.model] : [])] },
  mock: { models: ['mock-1', 'mock-fast'], json: true, args: o => [path.join(path.dirname(fileURLToPath(import.meta.url)), 'mock-agent.ts'), '--headless', o.prompt, o.model || ''] },
  kilo: null, hermes: null, ollama: null, shell: null,
};

export class Chat extends EventEmitter {
  id = 'c_' + randomUUID().slice(0, 8);
  name: string; kind: string; cwd: string; branch: string; taskKey: string | null = null;
  model = ''; perm = 'acceptEdits';
  messages: ChatMsg[] = [];
  busy = false; turns = 0; sessionId = randomUUID();
  usage = { chars: 0, tokens: 0, cost: 0 };
  proc: ChildProcess | null = null;
  constructor(o: { name: string; kind: string; cwd: string; branch: string; model?: string; perm?: string }) {
    super(); this.name = o.name; this.kind = o.kind; this.cwd = o.cwd; this.branch = o.branch; this.model = o.model || ''; this.perm = o.perm || 'acceptEdits';
  }
  info() { return { id: this.id, name: this.name, kind: this.kind, cwd: this.cwd, branch: this.branch, task: this.taskKey, model: this.model, models: CHAT_SPECS[this.kind]?.models || [], busy: this.busy, turns: this.turns, usage: this.usage, perm: this.perm, messages: this.messages.slice(-300) }; }
  push(role: ChatMsg['role'], text: string, meta?: any) { const m = { id: 'm' + this.messages.length + '_' + Date.now().toString(36), role, text, ts: Date.now(), meta }; this.messages.push(m); this.emit('message', m); return m; }
  /** Context size estimate: ~4 chars per token. Real counts come from the CLI result when it reports usage. */
  private account(text: string) { this.usage.chars += text.length; if (!this.usage.tokens || this.usage.tokens < this.usage.chars / 4) this.usage.tokens = Math.round(this.usage.chars / 4); }

  clear() { this.messages = []; this.sessionId = randomUUID(); this.turns = 0; this.usage = { chars: 0, tokens: 0, cost: 0 }; this.emit('reset'); }

  maxTurns = 15; paused = false;
  async send(text: string) {
    if (this.busy) throw new Error('the agent is still answering; wait or stop it');
    if (this.turns >= this.maxTurns && !this.paused) { this.paused = true; this.push('system', `Paused after ${this.turns} turns to protect your token budget. Send /continue to allow ${this.maxTurns} more.`); throw new Error('turn limit reached; send /continue'); }
    if (this.paused) throw new Error('paused at the turn limit; send /continue');
    await checkpoint(this.cwd, this.name, this.turns + 1).catch(() => null);
    const spec = CHAT_SPECS[this.kind]; if (!spec) throw new Error(`${this.kind} has no headless chat mode here; use its terminal`);
    const file = resolveBinary(CATALOG[this.kind].cmd); if (!file) throw new Error(`${CATALOG[this.kind].label} is not installed`);
    this.push('user', text); this.account(text);
    this.busy = true; this.emit('busy', true);
    let args = spec.args({ prompt: text, model: this.model || undefined, sessionId: this.sessionId, first: this.turns === 0, perm: this.perm });
    let exe = file;
    if (this.kind === 'mock') { args = [...CATALOG.mock.args.slice(0, 0), ...args]; exe = process.execPath; }
    if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(exe)) { args = ['/c', exe, ...args]; exe = 'cmd.exe'; }
    await new Promise<void>(resolve => {
      const p = spawn(exe, args, { cwd: this.cwd, env: { ...process.env, KNOTS_AGENT: this.name }, stdio: ['ignore', 'pipe', 'pipe'] });
      this.proc = p; let buf = '', plain = '', err = ''; let streamId: string | null = null;
      const emitText = (t: string) => { if (!t) return; if (!streamId) { streamId = this.push('assistant', '').id; } const m = this.messages.find(x => x.id === streamId)!; m.text += t; this.account(t); this.emit('delta', { id: streamId, text: t }); };
      const handle = (line: string) => {
        if (!line.trim()) return;
        if (!spec.json) { plain += line + '\n'; emitText(line + '\n'); return; }
        let j: any; try { j = JSON.parse(line); } catch { emitText(line + '\n'); return; }
        // Claude stream-json: {type:'assistant', message:{content:[{type:'text'|'tool_use',...}]}}, {type:'result', usage, total_cost_usd}
        if (j.type === 'assistant') for (const c of j.message?.content || []) { if (c.type === 'text') { streamId = null; this.push('assistant', c.text); this.account(c.text); } else if (c.type === 'tool_use') { streamId = null; this.push('tool', `${c.name}`, { input: JSON.stringify(c.input ?? {}).slice(0, 600) }); } }
        else if (j.type === 'result') { if (j.usage) { const u = j.usage; const t = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.output_tokens || 0); if (t) this.usage.tokens = t; } if (j.total_cost_usd) this.usage.cost += j.total_cost_usd; if (j.is_error && j.result) this.push('system', String(j.result)); }
        else if (j.type === 'text' && j.text) { streamId = null; this.push('assistant', j.text); this.account(j.text); }
      };
      p.stdout.on('data', d => { buf += d.toString('utf8'); let i; while ((i = buf.indexOf('\n')) >= 0) { handle(buf.slice(0, i).replace(/\r$/, '')); buf = buf.slice(i + 1); } });
      p.stderr.on('data', d => { err += d.toString('utf8'); });
      p.on('error', e => { this.push('system', `could not start ${this.kind}: ${e.message}`); resolve(); });
      p.on('close', code => { if (buf.trim()) handle(buf.trim()); if (code && code !== 0) this.push('system', `${this.kind} exited with code ${code}${err.trim() ? ': ' + err.trim().slice(-600) : ''}`); this.proc = null; resolve(); });
    });
    this.turns++; this.busy = false; this.emit('busy', false);
  }
  stop() {
    const p = this.proc; if (!p) return;
    if (process.platform === 'win32' && p.pid) { try { require_spawnSync('taskkill', ['/pid', String(p.pid), '/T', '/F'], { stdio: 'ignore' }); return; } catch {} }
    p.kill();
  }

  /** "!cmd" in the composer: run a shell command in the worktree and show the output in the chat. */
  shell(cmd: string) {
    this.push('shell', '$ ' + cmd);
    return new Promise<void>(res => {
      const sh = process.platform === 'win32' ? ['cmd.exe', ['/c', cmd]] as const : ['/bin/sh', ['-c', cmd]] as const;
      execFile(sh[0], [...sh[1]], { cwd: this.cwd, timeout: 60_000, maxBuffer: 1 << 20, windowsHide: true }, (e, so, se) => { this.push('shell', (so + se).trimEnd().slice(-6000) || (e ? String(e.message) : '(no output)'), { code: e ? (e as any).code ?? 1 : 0 }); res(); });
    });
  }
  /** Save an attached image into the worktree (git-ignored) and return its path for the prompt. */
  saveImage(name: string, b64: string) {
    const safe = name.replace(/[^\w.-]/g, '_').slice(-60) || 'image.png';
    const dir = path.join(this.cwd, '.knots', 'attachments'); mkdirSync(dir, { recursive: true });
    const file = path.join(dir, Date.now().toString(36) + '-' + safe);
    const buf = Buffer.from(b64.replace(/^data:[^,]+,/, ''), 'base64'); if (buf.length > 8_000_000) throw new Error('image over 8 MB');
    writeFileSync(file, buf); return file;
  }
}
