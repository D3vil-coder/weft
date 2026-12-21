// MCP gateway: Weft as an MCP *client* to the servers a user registered (Jira, Linear, Figma, Stripe, ...).
// Agents and Slack reach them only through Weft, and anything riskier than "read" waits for a human click.
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { listMcp } from './extras.ts';
import type { Harness } from './harness.ts';

const TIMEOUT = 30_000;
interface Reg { name: string; transport: 'stdio' | 'http'; command?: string; url?: string; risk: string; env?: Record<string, string>; headers?: Record<string, string>; }

class McpClient {
  reg: Reg; proc?: ChildProcess; buf = ''; next = 1; waiting = new Map<number, (m: any) => void>(); ready?: Promise<void>; sid?: string;
  constructor(reg: Reg) { this.reg = reg; }
  async rpc(method: string, params: any = {}, notify = false): Promise<any> {
    if (this.reg.transport === 'http') return this.http(method, params, notify);
    this.ensure(); const id = notify ? undefined : this.next++;
    const line = JSON.stringify({ jsonrpc: '2.0', ...(id !== undefined ? { id } : {}), method, params }) + '\n';
    if (notify) { this.proc!.stdin!.write(line); return; }
    return new Promise((res, rej) => { const t = setTimeout(() => { this.waiting.delete(id!); rej(new Error(`${this.reg.name}: ${method} timed out`)); }, TIMEOUT); this.waiting.set(id!, m => { clearTimeout(t); m.error ? rej(new Error(m.error.message || 'MCP error')) : res(m.result); }); this.proc!.stdin!.write(line); });
  }
  private ensure() {
    if (this.proc && this.proc.exitCode === null) return;
    this.buf = ''; this.ready = undefined;
    this.proc = spawn(this.reg.command!, { shell: true, windowsHide: true, env: { ...process.env, ...(this.reg.env || {}) }, stdio: ['pipe', 'pipe', 'ignore'] });
    this.proc.stdout!.setEncoding('utf8'); this.proc.stdout!.on('data', (d: string) => { this.buf += d; let i: number; while ((i = this.buf.indexOf('\n')) >= 0) { const l = this.buf.slice(0, i).trim(); this.buf = this.buf.slice(i + 1); if (!l) continue; try { const m = JSON.parse(l); if (m.id !== undefined && this.waiting.has(m.id)) { const f = this.waiting.get(m.id)!; this.waiting.delete(m.id); f(m); } } catch {} } });
    this.proc.on('exit', () => { for (const f of this.waiting.values()) f({ error: { message: `${this.reg.name} exited` } }); this.waiting.clear(); });
    this.proc.on('error', () => {});
  }
  private async http(method: string, params: any, notify: boolean) {
    const id = notify ? undefined : this.next++;
    const r = await fetch(this.reg.url!, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(this.sid ? { 'mcp-session-id': this.sid } : {}), ...(this.reg.headers || {}) }, body: JSON.stringify({ jsonrpc: '2.0', ...(id !== undefined ? { id } : {}), method, params }), signal: AbortSignal.timeout(TIMEOUT) });
    this.sid = r.headers.get('mcp-session-id') || this.sid; if (notify) return;
    const text = await r.text(); if (!r.ok) throw new Error(`${this.reg.name}: HTTP ${r.status}`);
    let m: any; if ((r.headers.get('content-type') || '').includes('event-stream')) { for (const l of text.split('\n')) if (l.startsWith('data:')) { try { const j = JSON.parse(l.slice(5)); if (j.id === id) m = j; } catch {} } } else { try { m = JSON.parse(text); } catch {} }
    if (!m) throw new Error(`${this.reg.name}: empty response`); if (m.error) throw new Error(m.error.message || 'MCP error'); return m.result;
  }
  async init() { if (!this.ready) this.ready = (async () => { await this.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'weft', version: '0.1.0' } }); await this.rpc('notifications/initialized', {}, true); })(); return this.ready; }
  stop() { try { this.proc?.kill(); } catch {} }
}

export interface Pending { id: string; server: string; tool: string; args: any; by: string; ts: number; status: 'pending' | 'approved' | 'denied' | 'error'; result?: any; error?: string; }
export class Gateway {
  h: Harness; clients = new Map<string, McpClient>(); pending = new Map<string, Pending>();
  constructor(h: Harness) { this.h = h; }
  private client(name: string) { const reg = listMcp(this.h).find((x: any) => x.name === name) as Reg | undefined; if (!reg) throw new Error(`no MCP server named ${name}`); let c = this.clients.get(name); if (!c || JSON.stringify(c.reg) !== JSON.stringify(reg)) { c?.stop(); c = new McpClient(reg); this.clients.set(name, c); } return { c, reg }; }
  async tools(server: string) { const { c } = this.client(server); await c.init(); const r = await c.rpc('tools/list'); return (r.tools || []).map((t: any) => ({ name: t.name, description: String(t.description || '').slice(0, 400), inputSchema: t.inputSchema })); }
  private async run(server: string, tool: string, args: any) { const { c } = this.client(server); await c.init(); return c.rpc('tools/call', { name: tool, arguments: args || {} }); }
  /** human=true only from the owner's UI. Agents/Slack get a pending approval unless the server is registered as read-only. */
  async call(server: string, tool: string, args: any, by: string, human: boolean) {
    const { reg } = this.client(server);
    if (human || reg.risk === 'read') return { status: 'done', result: await this.run(server, tool, args) };
    const id = 'ap_' + randomBytes(5).toString('hex'); const p: Pending = { id, server, tool, args: args || {}, by, ts: Date.now(), status: 'pending' };
    this.pending.set(id, p); if (this.pending.size > 100) this.pending.delete(this.pending.keys().next().value!);
    this.h.emit('gateway', p); this.h.emit('log', `${by} wants to run ${server}/${tool} (${reg.risk}): approve it in Settings > MCP & tools`);
    return { status: 'pending', approval: id };
  }
  async decide(id: string, ok: boolean) { const p = this.pending.get(id); if (!p || p.status !== 'pending') throw new Error('no such pending request'); if (!ok) { p.status = 'denied'; return p; } try { p.result = await this.run(p.server, p.tool, p.args); p.status = 'approved'; } catch (e: any) { p.status = 'error'; p.error = e.message; } return p; }
  list() { return [...this.pending.values()].reverse().map(({ result, ...p }) => p); }
  get(id: string) { return this.pending.get(id); }
  stop() { for (const c of this.clients.values()) c.stop(); this.clients.clear(); }
}
