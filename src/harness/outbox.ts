// Offline outbox: relay writes from the harness (messages, replies, claims, dead ends) go through a local queue file.
// When the relay is unreachable (laptop asleep, offline, relay restarting) the call is kept and retried in order.
// Entries past their ttl are dropped and reported. HTTP errors (the relay said no) are not retried.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';

export interface OutboxItem { id: string; method: string; path: string; body?: any; created: number; expires: number; tries: number; label?: string; }
export type Sender = (method: string, path: string, body?: any) => Promise<any>;

export function isNetworkError(e: any): boolean {
  if (!e) return false;
  if (e.name === 'AbortError' || e.name === 'TimeoutError') return true;
  const s = `${e.message || ''} ${e.cause?.code || ''} ${e.cause?.message || ''}`;
  return /fetch failed|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|socket hang up|network/i.test(s);
}

export class Outbox {
  items: OutboxItem[] = [];
  dropped: { item: OutboxItem; reason: string }[] = [];
  private flushing = false;
  file: string; private sender: Sender; private log: (m: string) => void; defaultTtlMs: number;
  constructor(file: string, sender: Sender, log: (m: string) => void = () => {}, defaultTtlMs = 24 * 3600_000) {
    this.file = file; this.sender = sender; this.log = log; this.defaultTtlMs = defaultTtlMs;
    try { if (existsSync(file)) this.items = JSON.parse(readFileSync(file, 'utf8')); } catch { this.items = []; }
  }
  get size() { return this.items.length; }
  private save() {
    try { mkdirSync(path.dirname(this.file), { recursive: true }); const tmp = this.file + '.tmp'; writeFileSync(tmp, JSON.stringify(this.items), { mode: 0o600 }); renameSync(tmp, this.file); } catch (e: any) { this.log('outbox save failed: ' + e.message); }
  }
  /** Send now if possible; keeps order behind anything already queued. Resolves with the relay's answer, or
   *  undefined when the call was queued. Rejects only when the relay answered with an error. */
  async send(method: string, p: string, body?: any, o: { ttlMs?: number; label?: string } = {}): Promise<any> {
    const item: OutboxItem = { id: 'ob_' + randomBytes(4).toString('hex'), method, path: p, body, created: Date.now(), expires: Date.now() + (o.ttlMs ?? this.defaultTtlMs), tries: 0, label: o.label };
    if (this.items.length) { this.items.push(item); this.save(); this.flush().catch(() => {}); return undefined; }
    try { return await this.sender(method, p, body); }
    catch (e: any) {
      if (!isNetworkError(e)) throw e;
      item.tries = 1; this.items.push(item); this.save();
      this.log(`relay unreachable, queued ${o.label || method + ' ' + p} (${this.items.length} waiting)`);
      return undefined;
    }
  }
  /** Retry queued calls in order; stops at the first network failure. */
  async flush(): Promise<{ sent: number; dropped: number; left: number }> {
    if (this.flushing) return { sent: 0, dropped: 0, left: this.items.length };
    this.flushing = true; let sent = 0, dropped = 0;
    try {
      while (this.items.length) {
        const it = this.items[0];
        if (Date.now() > it.expires) { this.items.shift(); this.dropped.push({ item: it, reason: 'expired' }); dropped++; this.log(`dropped ${it.label || it.method + ' ' + it.path}: older than its ttl`); continue; }
        try { await this.sender(it.method, it.path, it.body); this.items.shift(); sent++; }
        catch (e: any) {
          if (isNetworkError(e)) { it.tries++; break; }
          this.items.shift(); this.dropped.push({ item: it, reason: e.message }); dropped++; this.log(`dropped ${it.label || it.method + ' ' + it.path}: ${e.message}`);
        }
      }
    } finally { this.save(); this.flushing = false; }
    if (sent) this.log(`outbox: delivered ${sent} queued call(s)`);
    return { sent, dropped, left: this.items.length };
  }
}
