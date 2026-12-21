// Phase A: per-vendor control, confirmed injection, expiring leases, offline outbox, weft.md skill, dead ends, crash guards.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { openDb } from '../src/db.ts';
import { Core } from '../src/core.ts';
import { createServer } from '../src/server.ts';
import { Harness, deadEndsFor } from '../src/harness/harness.ts';
import { Session } from '../src/harness/session.ts';
import { detectState } from '../src/harness/state.ts';
import { chunksFor, needleOf, squash, profileFor, writeClaudeStateHooks, claudeHooksFile, STATE_HOOK, type VendorProfile } from '../src/harness/vendors.ts';
import { mapEvent } from '../src/harness/state-hook.ts';
import { Outbox, isNetworkError } from '../src/harness/outbox.ts';
import { installSkill, WEFT_SKILL } from '../src/harness/skill.ts';
import { pickSlot, releaseSlot, slotPaths } from '../src/harness/slots.ts';
process.env.WEFT_WORK_ROOT ||= mkdtempSync(path.join(tmpdir(), 'weft-work-'));

const here = path.dirname(fileURLToPath(import.meta.url));
const FLAKY = path.join(here, 'fixtures', 'flaky-agent.ts');
const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd, encoding: 'utf8' }).trim();
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
async function waitFor(fn: () => any, ms = 15000, what = 'condition') { const t = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t > ms) throw new Error('timeout waiting for ' + what); await sleep(100); } }
function mkRepo() { const d = mkdtempSync(path.join(tmpdir(), 'weft-a-')); const r = path.join(d, 'app'); mkdirSync(r); git(r, 'init', '-q', '-b', 'main'); writeFileSync(path.join(r, 'README.md'), '# app\n'); git(r, 'add', '-A'); git(r, 'commit', '-qm', 'init'); return r; }
const netErr = () => Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });

// ---------- vendor profiles
test('vendor profiles: paste vs typed input, ready gating, echo fingerprint survives wrapping and box borders', () => {
  assert.equal(profileFor('kilo').input, 'type');
  assert.equal(profileFor('claude').hookState, true);
  assert.equal(profileFor('unknown-cli').input, 'paste');
  const text = 'line one\nline two that is long enough to need more than one chunk when typed into a box';
  const p = chunksFor(profileFor('claude'), text); assert.equal(p.length, 1); assert.ok(p[0].startsWith('\x1b[200~') && p[0].endsWith('\x1b[201~'));
  const t = chunksFor(profileFor('kilo'), text); assert.ok(t.length > 1 && t.every(c => c.length <= 64 && !/[\r\n]/.test(c)));
  assert.ok(squash('│ line one line t\n│ wo that is long enough │').includes(needleOf(text)));
  const args = profileFor('codex').launchArgs!({ node: 'C:\\node.exe', hook: 'C:\\w\\state-hook.ts' });
  assert.deepEqual(args, ['-c', 'check_for_update_on_startup=false', '-c', "notify=['C:\\node.exe','C:\\w\\state-hook.ts','codex','turn']"]);
});

test('state detection: hooks win over terminal guesses, dialogs win over hooks, no idle before the agent is ready', () => {
  const base = { tail: 'some output', exited: undefined, started: 0, kind: 'claude', now: 100_000 };
  assert.equal(detectState({ ...base, lastOutputAt: 99_900, hook: { state: 'idle', ts: 1 } }).state, 'working'); // still redrawing
  assert.equal(detectState({ ...base, lastOutputAt: 99_000, hook: { state: 'idle', ts: 1 } }).state, 'idle');
  assert.equal(detectState({ ...base, lastOutputAt: 10_000, hook: { state: 'working', ts: 1 } }).state, 'working');
  assert.equal(detectState({ ...base, lastOutputAt: 10_000, hook: { state: 'needs-you', ts: 1 } }).state, 'needs-you');
  assert.equal(detectState({ ...base, tail: 'Do you trust the files in this folder?\n❯ 1. Yes, I trust this folder', lastOutputAt: 90_000, hook: { state: 'idle', ts: 1 } }).state, 'needs-you');
  // cold start: 25 s in, quiet for 10 s, ready text not seen yet -> starting, not idle (the old 7 s quiet guess)
  assert.equal(detectState({ ...base, tail: 'loading', now: 25_000, lastOutputAt: 15_000, ready: false }).state, 'starting');
  assert.equal(detectState({ ...base, tail: 'loading', now: 25_000, lastOutputAt: 15_000, ready: true }).state, 'idle');
  assert.equal(detectState({ ...base, tail: 'loading', now: 50_000, lastOutputAt: 30_000, ready: false }).state, 'idle'); // 45 s cap
});

test('state hook: Claude and Codex events map to states and land in .knots/state.json', () => {
  assert.equal(mapEvent('claude', 'Stop', {}), 'idle');
  assert.equal(mapEvent('claude', 'UserPromptSubmit', {}), 'working');
  assert.equal(mapEvent('claude', 'Notification', { message: 'Claude needs your permission to use Bash' }), 'needs-you');
  assert.equal(mapEvent('claude', 'Notification', { notification_type: 'idle_prompt' }), 'idle');
  assert.equal(mapEvent('codex', 'turn', { type: 'agent-turn-complete' }), 'idle');
  assert.equal(mapEvent('codex', 'turn', { type: 'something-else' }), null);
  const d = mkdtempSync(path.join(tmpdir(), 'weft-hook-'));
  spawnSync(process.execPath, [STATE_HOOK, 'claude', 'Stop'], { input: JSON.stringify({ cwd: d, hook_event_name: 'Stop' }), timeout: 10000 });
  assert.equal(JSON.parse(readFileSync(path.join(d, '.knots', 'state.json'), 'utf8')).state, 'idle');
  const d2 = mkdtempSync(path.join(tmpdir(), 'weft-hook-'));
  spawnSync(process.execPath, [STATE_HOOK, 'codex', 'turn', JSON.stringify({ type: 'agent-turn-complete' })], { cwd: d2, timeout: 10000 });
  assert.equal(JSON.parse(readFileSync(path.join(d2, '.knots', 'state.json'), 'utf8')).vendor, 'codex');
});

test('Claude state hooks merge into the worktree settings, keep the user\'s own hooks, and stay out of git', () => {
  const r = mkRepo();
  mkdirSync(path.join(r, '.claude'));
  writeFileSync(path.join(r, '.claude', 'settings.local.json'), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'say done' }] }] }, model: 'x' }));
  writeClaudeStateHooks(r); writeClaudeStateHooks(r); // idempotent
  const s = JSON.parse(readFileSync(path.join(r, '.claude', 'settings.local.json'), 'utf8'));
  assert.equal(s.model, 'x');
  assert.equal(s.hooks.Stop.length, 2);
  assert.equal(s.hooks.Stop.filter((e: any) => e.hooks[0].command.includes('state-hook.ts')).length, 1);
  for (const ev of ['SessionStart', 'UserPromptSubmit', 'Notification']) assert.ok(s.hooks[ev][0].hooks[0].command.includes(`claude ${ev}`));
  assert.equal(git(r, 'status', '--porcelain'), '');
});

// ---------- confirmed injection on real child processes (pipe terminal)
const fast = (o: Partial<VendorProfile> = {}): VendorProfile => ({ ...profileFor('opencode'), confirmMs: 900, submitDelayMs: 50, ready: [/READY>/], hookState: false, ...o });
function drive(s: Session) { const t = setInterval(() => { s.refresh(); s.flush(); }, 50); return () => { clearInterval(t); s.kill(); }; }
function agent(env: Record<string, string>, profile: VendorProfile, kind = 'opencode') {
  const s = new Session({ id: 't', name: 't', kind, cwd: tmpdir(), branch: '', repo: '', file: process.execPath, args: [FLAKY], env, profile, backend: 'pipe' });
  // make the quiet/idle path quick in tests: pretend the session started long ago once ready
  s.on('ready', () => { s.started = Date.now() - 30_000; });
  return s;
}
const events = (s: Session) => { const e: any[] = []; for (const k of ['delivered', 'retry', 'inject-failed']) s.on(k, (x: any) => e.push({ k, ...x })); return e; };

test('injection is confirmed by echo plus a reaction to submit, and waits for the ready text', async () => {
  const s = agent({ READY_AFTER: '600' }, fast()); const ev = events(s); const stop = drive(s);
  try {
    s.enqueue({ id: 'b1', text: 'Build the orders API please', kind: 'brief' });
    await sleep(300); assert.equal(s.injected, 0, 'nothing typed before the agent is ready');
    await waitFor(() => ev.some(e => e.k === 'delivered'), 10000, 'delivered');
    assert.equal(ev[0].via, 'echo'); assert.equal(ev[0].tries, 0);
    assert.match(s.buffer, /working on: Build the orders API/);
  } finally { stop(); }
});

test('a swallowed injection is retyped; an unaccepted submit is pressed again', async () => {
  const s = agent({ DROP: '2' }, fast()); const ev = events(s); const stop = drive(s);
  try {
    s.enqueue({ id: 'b2', text: 'First message for a booting TUI', kind: 'brief' });
    await waitFor(() => ev.some(e => e.k === 'delivered'), 12000, 'delivered after retry');
    assert.ok(ev.some(e => e.k === 'retry')); assert.equal(ev.find(e => e.k === 'delivered').tries, 1);
    assert.equal(s.injected, 1);
  } finally { stop(); }
  const s2 = agent({ IGNORE_SUBMIT: '1' }, fast()); const ev2 = events(s2); const stop2 = drive(s2);
  try {
    s2.enqueue({ id: 'b3', text: 'Enter gets lost the first time', kind: 'brief' });
    await waitFor(() => ev2.some(e => e.k === 'delivered'), 10000, 'delivered after resubmit');
    assert.ok(!ev2.some(e => e.k === 'retry'), 'text was not typed twice');
    assert.equal((s2.buffer.match(/Enter gets lost/g) || []).length, 2); // echo + "working on" line, no duplicate typing
  } finally { stop2(); }
});

test('typed input reaches a box that drops pastes; a silent agent fails visibly after 3 tries', async () => {
  const s = agent({ NO_PASTE: '1' }, fast({ input: 'type' })); const ev = events(s); const stop = drive(s);
  try {
    s.enqueue({ id: 'b4', text: 'Typed line one\nand line two', kind: 'brief' });
    await waitFor(() => ev.some(e => e.k === 'delivered'), 10000, 'typed delivered');
    assert.match(s.buffer, /working on: Typed line one and line two/);
  } finally { stop(); }
  const s2 = agent({ SILENT: '1', READY_AFTER: '0' }, fast({ confirmMs: 400 })); const ev2 = events(s2); const stop2 = drive(s2);
  try {
    s2.enqueue({ id: 'b5', text: 'Nobody hears this', kind: 'note' });
    await waitFor(() => ev2.some(e => e.k === 'inject-failed'), 15000, 'failed');
    assert.equal(ev2.filter(e => e.k === 'retry').length, 2);
    await waitFor(() => s2.state === 'needs-you', 3000, 'needs-you');
    assert.match(s2.stateDetail || '', /could not deliver a note message/);
  } finally { stop2(); }
});

// ---------- offline outbox
test('offline outbox: queues while the relay is unreachable, survives restart, delivers in order, drops expired, never queues refusals', async () => {
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'weft-ob-')), 'outbox.json');
  let up = false; const got: string[] = [];
  const sender = async (m: string, p: string, b?: any) => { if (!up) throw netErr(); if (p === '/bad') throw new Error('HTTP 403'); got.push(b.n); return { ok: true }; };
  const ob = new Outbox(file, sender);
  assert.equal(await ob.send('POST', '/m', { n: 'a' }), undefined);
  await ob.send('POST', '/m', { n: 'b' });
  await ob.send('POST', '/m', { n: 'old' }, { ttlMs: 1 });
  assert.equal(ob.size, 3);
  const ob2 = new Outbox(file, sender); assert.equal(ob2.size, 3, 'queue persisted across a restart');
  await sleep(10); up = true;
  const r = await ob2.flush();
  assert.deepEqual(got, ['a', 'b']); assert.equal(r.dropped, 1); assert.equal(ob2.size, 0);
  assert.deepEqual(await ob2.send('POST', '/m', { n: 'c' }), { ok: true });
  await assert.rejects(ob2.send('POST', '/bad', { n: 'x' }), /403/);
  assert.equal(ob2.size, 0);
  assert.ok(isNetworkError(netErr()) && !isNetworkError(new Error('HTTP 500')));
});

// ---------- skill + dead ends
test('weft.md skill goes into an untracked vendor file (excluded from git); a tracked file is left alone and the skill rides in the brief', () => {
  const r = mkRepo();
  assert.deepEqual(installSkill(r, 'claude'), { file: 'CLAUDE.md', inBrief: false });
  assert.equal(readFileSync(path.join(r, 'CLAUDE.md'), 'utf8'), WEFT_SKILL);
  assert.equal(git(r, 'status', '--porcelain'), '');
  writeFileSync(path.join(r, 'AGENTS.md'), '# team rules\n'); git(r, 'add', '-A'); git(r, 'commit', '-qm', 'agents');
  assert.deepEqual(installSkill(r, 'codex'), { file: null, inBrief: true });
  assert.equal(readFileSync(path.join(r, 'AGENTS.md'), 'utf8'), '# team rules\n');
  assert.deepEqual(installSkill(r, 'unknown'), { file: null, inBrief: true });
});

test('dead-end ranking prefers the same task and path area', () => {
  const e = [
    { name: 'a', updated: 3, content: 'approach: use redis locks\npath: src/cache/**\nby: x\n\nlost writes' },
    { name: 'b', updated: 1, content: 'approach: raw SQL for orders\npath: src/api/orders.ts\ntask: api\nby: y\n\nbroke the contract types' },
  ];
  const out = deadEndsFor(e, { key: 'api', paths: ['src/api/**'] });
  assert.ok(out.indexOf('raw SQL') < out.indexOf('redis'));
  assert.match(out, /broke the contract types/);
  assert.equal(deadEndsFor([], { key: 'x', paths: [] }), '');
});

// ---------- end to end with the relay: leases, release, dead ends in briefs, skill compiled
test('harness + relay: leases renew while the session lives, lapse when the laptop stops, release on kill; dead ends reach the next brief', async () => {
  const core = new Core(openDb(':memory:')); const srv = createServer(core);
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', r)); const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  const call = async (t: string, m: string, p: string, b?: any) => { const r = await fetch(url + '/api' + p, { method: m, headers: { 'content-type': 'application/json', authorization: 'Bearer ' + t }, body: b ? JSON.stringify(b) : undefined }); return await r.json() as any; };
  const alice = (await call('', 'POST', '/signup', { name: 'alice' })).token;
  await call(alice, 'POST', '/projects', { name: 'Shop' });
  await call(alice, 'POST', '/projects/shop/prds', { body: '# Shop\n## Phase 1\n- [schema] Schema @alice paths:db/**\n- [api] API @alice paths:db/** after:schema\n' });
  const home = mkdtempSync(path.join(tmpdir(), 'weft-home-'));
  const h = new Harness({ server: url, token: alice, project: 'shop', repos: [], leaseSec: 3, outboxFile: path.join(home, 'ob.json') });
  await h.start();
  try {
    const s = await h.spawn({ kind: 'mock', repo: mkRepo(), slice: 'schema', task: 'schema' });
    mkdirSync(path.join(s.cwd, 'db'), { recursive: true }); writeFileSync(path.join(s.cwd, 'db', 'schema.sql'), 'create table x();');
    await waitFor(async () => (await call(alice, 'GET', '/projects/shop/claims')).some((c: any) => c.path === 'db/schema.sql'), 8000, 'claim');
    const c0 = (await call(alice, 'GET', '/projects/shop/claims')).find((c: any) => c.path === 'db/schema.sql');
    assert.ok(c0.expires - Date.now() <= 3500, 'short lease, not 15 minutes: ' + JSON.stringify(c0) + ' now ' + Date.now());
    await sleep(4500);
    assert.ok((await call(alice, 'GET', '/projects/shop/claims')).some((c: any) => c.path === 'db/schema.sql'), 'renewed while alive');
    // dead end from the agent's outbox file -> project asset -> next brief
    writeFileSync(path.join(s.cwd, '.knots', 'outbox', 'de.md'), 'kind: deadend\npath: db/**\n---\nSQLite JSON columns for line items\nquery planner ignores them; use a join table\n');
    await waitFor(async () => (await call(alice, 'GET', '/projects/shop/assets/deadend')).length === 1, 8000, 'dead end saved');
    const brief = await h.brief('api', 'alice/mock-2', 'b', s.cwd);
    assert.match(brief, /Known dead ends[\s\S]*SQLite JSON columns for line items \[db\/\*\*\]: query planner ignores them/);
    // laptop sleeps: timers stop, no release sent -> lease lapses by itself
    h.timers.forEach(clearInterval);
    await sleep(3500);
    assert.ok(!(await call(alice, 'GET', '/projects/shop/claims')).some((c: any) => c.path === 'db/schema.sql'), 'lease lapsed');
    // wake up, edit again, then kill -> released at once
    await h.start();
    writeFileSync(path.join(s.cwd, 'db', 'schema.sql'), 'create table y();');
    await waitFor(async () => (await call(alice, 'GET', '/projects/shop/claims')).some((c: any) => c.path === 'db/schema.sql'), 8000, 'claim again');
    h.kill(s.id);
    await waitFor(async () => !(await call(alice, 'GET', '/projects/shop/claims')).some((c: any) => c.path === 'db/schema.sql'), 5000, 'released on kill');
  } finally { h.stop(); srv.close(); }
});

test('crash guards keep the process alive and log the error', () => {
  const mod = path.join(here, '..', 'src', 'harness', 'harness.ts').split(path.sep).join('/');
  const code = `import('file://${mod.startsWith('/') ? '' : '/'}${mod}').then(m => { m.installCrashGuards(x => console.log(x.split('\\n')[0])); setTimeout(() => { throw new Error('cold start boom'); }, 10); Promise.reject(new Error('second boom')); setTimeout(() => { console.log('alive', m.crashLog.length); process.exit(0); }, 200); });`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', timeout: 20000 });
  assert.match(r.stdout, /kept running\): Error: cold start boom/);
  assert.match(r.stdout, /alive 2/);
  assert.equal(r.status, 0);
});

test('cleanup: every live session is tracked and killAllSessions ends them (Ctrl+C, crash, stopped run)', async () => {
  const { liveSessions, killAllSessions } = await import('../src/harness/session.ts');
  const a = new Session({ id: 'k1', name: 'k1', kind: 'opencode', cwd: tmpdir(), branch: '', repo: '', file: process.execPath, args: [FLAKY], backend: 'pipe' });
  const b = new Session({ id: 'k2', name: 'k2', kind: 'opencode', cwd: tmpdir(), branch: '', repo: '', file: process.execPath, args: [FLAKY], backend: 'pipe' });
  assert.ok(liveSessions.has(a) && liveSessions.has(b));
  killAllSessions();
  await waitFor(() => a.exited !== undefined && b.exited !== undefined, 5000, 'both exited');
  assert.equal(liveSessions.size, 0);
});

test('worktrees live in fixed slot folders: reused for the same branch, freed only when clean', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'weft-slots-')); const repo = mkRepo();
  const a = pickSlot(repo, 'knots/me/a', root, 2, new Set());
  assert.equal(a.dir, slotPaths(root, 2)[0]); assert.equal(a.existing, false);
  git(repo, 'worktree', 'add', '-b', 'knots/me/a', a.dir);
  assert.deepEqual(pickSlot(repo, 'knots/me/a', root, 2, new Set()), { dir: a.dir, existing: true });
  const b = pickSlot(repo, 'knots/me/b', root, 2, new Set()); assert.equal(b.dir, slotPaths(root, 2)[1]);
  git(repo, 'worktree', 'add', '-b', 'knots/me/b', b.dir);
  assert.throws(() => pickSlot(repo, 'knots/me/c', root, 2, new Set()), /slots .* are in use/);
  writeFileSync(path.join(b.dir, 'wip.txt'), 'not committed');
  assert.equal(releaseSlot(b.dir), false, 'uncommitted work keeps the slot');
  assert.equal(releaseSlot(a.dir), true);
  assert.ok(existsSync(a.dir) && readdirSync(a.dir).length === 0, 'slot folder stays, empty, so trust survives');
  assert.ok(git(repo, 'branch', '--list', 'knots/me/a').includes('knots/me/a'), 'branch and commits kept');
});

test('Claude state hooks ride in a --settings file outside the worktree', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'weft-root-'));
  const args = profileFor('claude').launchArgs!({ node: process.execPath, hook: STATE_HOOK, workRoot: root });
  assert.equal(args[0], '--settings'); assert.ok(args[1].startsWith(root));
  const j = JSON.parse(readFileSync(args[1], 'utf8'));
  for (const ev of ['SessionStart', 'UserPromptSubmit', 'Stop', 'Notification']) assert.match(j.hooks[ev][0].hooks[0].command, new RegExp(`claude ${ev}$`));
  assert.equal(profileFor('claude').prepare, undefined, 'nothing written into the worktree');
});
