// Self-contained demo: a relay, two "laptops" (alice with the UI, bob headless), real PTY sessions running a mock agent.
//   node scripts/demo.ts   → open the printed URL
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { openDb } from '../src/db.ts';
import { Core } from '../src/core.ts';
import { createServer } from '../src/server.ts';
import { Harness, installCrashGuards } from '../src/harness/harness.ts';
installCrashGuards();
import { createHarnessServer } from '../src/harness/server.ts';

const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.email=d@k', '-c', 'user.name=demo', ...a], { cwd, encoding: 'utf8' }).trim();
const mkRepo = (name: string) => { const d = mkdtempSync(path.join(tmpdir(), 'knots-demo-')); const r = path.join(d, name); mkdirSync(r); git(r, 'init', '-q', '-b', 'main'); writeFileSync(path.join(r, 'README.md'), `# ${name}\n`); git(r, 'add', '-A'); git(r, 'commit', '-qm', 'init'); return r; };

const core = new Core(openDb(':memory:')); const relay = createServer(core);
await new Promise<void>(r => relay.listen(0, '127.0.0.1', r)); const url = `http://127.0.0.1:${(relay.address() as AddressInfo).port}`;
const call = async (t: string, m: string, p: string, b?: any) => { const r = await fetch(url + '/api' + p, { method: m, headers: { 'content-type': 'application/json', authorization: 'Bearer ' + t }, body: b ? JSON.stringify(b) : undefined }); return await r.json() as any; };
const alice = (await call('', 'POST', '/signup', { name: 'alice' })).token, bob = (await call('', 'POST', '/signup', { name: 'bob' })).token, priya = (await call('', 'POST', '/signup', { name: 'priya' })).token;
await call(alice, 'POST', '/projects', { name: 'Shop App' });
for (const t of [bob, priya]) await call(t, 'POST', '/join', { code: (await call(alice, 'POST', '/projects/shop-app/invites', {})).code });
await call(alice, 'PUT', '/projects/shop-app/assets/rule/commits', { content: 'Small commits. No new dependencies without asking.' });
await call(alice, 'PUT', '/projects/shop-app/assets/file/contract.md', { content: 'POST /orders {items:[{sku:string,qty:int}], currency:"USD"|"EUR"} -> 201 {id:string,total:int}\norders table: id uuid pk, total int, currency text' });
await call(alice, 'PUT', '/projects/shop-app/assets/setting/policy', { content: JSON.stringify({ protected: ['db/schema.prisma'] }) });
await call(alice, 'POST', '/projects/shop-app/prds', { title: 'Checkout flow', body: `# Checkout flow
## Phase 1: contract and data
- [schema] Orders schema and migration @alice paths:db/** produces:schema
- [seed] Seed + fixtures script @alice paths:scripts/** produces:seedscript
## Phase 2: build in parallel
- [orders-api] POST /orders endpoint @bob needs:schema paths:src/api/**
- [checkout-ui] Checkout page @priya needs:schema,seedscript paths:web/**
## Phase 3: verify
- [e2e] End-to-end checkout test @bob after:orders-api,checkout-ui paths:tests/**
` });

const hB = new Harness({ server: url, token: bob, project: 'shop-app', repos: [] }); hB.extraCaps = [{ name: 'elevenlabs', kind: 'mcp' }, { name: 'figma', kind: 'mcp' }]; await hB.start();
const hP = new Harness({ server: url, token: priya, project: 'shop-app', repos: [] }); hP.extraCaps = [{ name: 'stripe', kind: 'mcp' }, { name: 'playwright', kind: 'mcp' }, { name: 'aws', kind: 'cli' }]; await hP.start();
const repoA = mkRepo('shop-app');
const hA = new Harness({ server: url, token: alice, project: 'shop-app', repos: [repoA] }); hA.extraCaps = [{ name: 'supabase', kind: 'mcp' }, { name: 'docker', kind: 'cli' }]; await hA.start();
hA.on('log', m => console.log('[alice]', m)); hB.on('log', m => console.log('[bob]', m)); hP.on('log', m => console.log('[priya]', m));
await hB.spawn({ kind: 'mock', repo: mkRepo('shop-app'), slice: 'orders-api', task: 'orders-api' });
await hP.spawn({ kind: 'mock', repo: mkRepo('shop-app'), slice: 'checkout-ui', task: 'checkout-ui' });
await hA.spawn({ kind: 'mock', repo: repoA, slice: 'schema', task: 'schema' });
await hA.spawn({ kind: 'shell', repo: repoA, slice: 'scratch' });

await new Promise(r => setTimeout(r, 1800));
await call(bob, 'POST', '/projects/shop-app/delegate', { capability: 'supabase', from_agent: 'bob/mock-1', inputs: { sql: 'select count(*) from orders_staging' }, subject: 'verify staging orders table' }).catch(e => console.log('seed delegate:', e.message));
await call(priya, 'POST', '/projects/shop-app/delegate', { capability: 'elevenlabs', from_agent: 'priya/mock-1', inputs: { text: 'Order confirmed', voice: 'calm' } }).catch(() => {});

const ui = createHarnessServer(hA, { port: +(process.env.PORT || 4748), key: 'a1'.repeat(16) });
const port = await ui.listen();
console.log(`\nKnots demo running (alice's laptop). Open:\n  http://127.0.0.1:${port}/#k=${ui.key}\nbob and priya run headless harnesses with their own agents.`);
export { hA, hB, hP, call, alice, bob, priya, url };
