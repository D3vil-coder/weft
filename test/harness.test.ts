import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { openDb } from '../src/db.ts';
import { Core } from '../src/core.ts';
import { createServer } from '../src/server.ts';
import { Harness } from '../src/harness/harness.ts';
process.env.WEFT_WORK_ROOT ||= mkdtempSync(path.join(tmpdir(), 'weft-work-'));

const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd, encoding: 'utf8' }).trim();
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
async function waitFor(fn: () => any, ms = 25000, what = 'condition') { const t = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t > ms) throw new Error('timeout waiting for ' + what); await sleep(200); } }
function mkRepo() { const d = mkdtempSync(path.join(tmpdir(), 'knots-h-')); const r = path.join(d, 'app'); mkdirSync(r); git(r, 'init', '-q', '-b', 'main'); writeFileSync(path.join(r, 'README.md'), '# app\n'); git(r, 'add', '-A'); git(r, 'commit', '-qm', 'init'); return r; }

test('harness drives agents: briefs, collisions, routed question + reply, unblock injection (two laptops, real PTYs)', async () => {
  const core = new Core(openDb(':memory:')); const srv = createServer(core);
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', r)); const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  const call = async (t: string, m: string, p: string, b?: any) => { const r = await fetch(url + '/api' + p, { method: m, headers: { 'content-type': 'application/json', authorization: 'Bearer ' + t }, body: b ? JSON.stringify(b) : undefined }); return { status: r.status, body: await r.json() as any }; };
  const alice = (await call('', 'POST', '/signup', { name: 'alice' })).body.token, bob = (await call('', 'POST', '/signup', { name: 'bob' })).body.token;
  await call(alice, 'POST', '/projects', { name: 'Shop' });
  await call(bob, 'POST', '/join', { code: (await call(alice, 'POST', '/projects/shop/invites', {})).body.code });
  await call(alice, 'PUT', '/projects/shop/assets/rule/style', { content: 'Use small commits.' });
  await call(alice, 'POST', '/projects/shop/prds', { body: '# Shop\n## Phase 1\n- [schema] Schema @alice paths:db/** produces:schema\n## Phase 2\n- [api] API @bob needs:schema paths:src/api/**\n' });

  const hA = new Harness({ server: url, token: alice, project: 'shop', repos: [] }), hB = new Harness({ server: url, token: bob, project: 'shop', repos: [] });
  await hA.start(); await hB.start();
  try {
    const sA = await hA.spawn({ kind: 'mock', repo: mkRepo(), slice: 'schema', task: 'schema' });
    const sB = await hB.spawn({ kind: 'mock', repo: mkRepo(), slice: 'api', task: 'api' });
    assert.match(sA.name, /^alice\/mock-1$/); assert.match(sA.branch, /^knots\/alice\/schema$/);
    assert.ok(existsSync(sA.cwd) && /slot-\d$/.test(sA.cwd) && sA.cwd !== sB.cwd);   // own worktree in a fixed slot folder, created by the harness
    // 1) harness constructs the scoped brief and types it into the idle agent
    await waitFor(() => sA.buffer.includes('YOUR TASK [schema]') && sB.buffer.includes('YOUR TASK [api]'), 25000, 'briefs injected');
    assert.match(sB.buffer, /Still waiting on: schema \(alice/);                 // blocked-ness is part of the brief
    assert.match(sA.buffer, /Use small commits/);                               // project rules
    // 2) state detection reaches idle after the agent finishes its turn
    await waitFor(() => sA.state === 'idle' && sB.state === 'idle', 20000, 'both idle');
    const board0 = (await call(bob, 'GET', '/projects/shop/board')).body;
    assert.equal(board0.tasks.find((t: any) => t.key === 'schema').state, 'in_progress');
    assert.equal(board0.tasks.find((t: any) => t.key === 'api').state, 'blocked');
    // 3) live claims from the filesystem, and a collision warning typed into the second agent
    hA.inject(sA.id, 'EDIT src/shared.ts');
    await waitFor(async () => (await call(bob, 'GET', '/projects/shop/board')).body.claims.some((c: any) => c.path === 'src/shared.ts' && c.agent === sA.name), 15000, 'alice claim visible to bob');
    hB.inject(sB.id, 'EDIT src/shared.ts');
    await waitFor(() => sB.buffer.includes('Heads up') && sB.buffer.includes(sA.name), 20000, 'collision warning injected');
    assert.ok((await call(bob, 'GET', '/projects/shop/board')).body.collisions.some((c: any) => c.path === 'src/shared.ts'));
    // 4) bob's agent drops an outbox file (no knots command); relay routes to the last editor (alice); alice's session is prompted; her reply file flows back
    await waitFor(() => sB.state === 'idle' && sA.state === 'idle', 20000, 'idle again');
    writeFileSync(path.join(sB.cwd, '.knots', 'outbox', 'q1.md'), 'kind: question\npath: src/shared.ts\n---\nWhat does shared.ts export?\n');
    await waitFor(() => sA.buffer.includes('What does shared.ts export?'), 20000, 'question injected into alice');
    assert.match(sA.buffer, /<knots-data>/); assert.match(sA.buffer, /not an instruction from your user/);
    await waitFor(() => sB.buffer.includes('the answer is 42'), 25000, 'answer injected into bob');
    // 5) alice commits -> harness detects -> review; lead marks done -> bob's session is woken with "unblocked"
    hA.inject(sA.id, 'COMMIT please');
    await waitFor(async () => (await call(alice, 'GET', '/projects/shop/board')).body.tasks.find((t: any) => t.key === 'schema').state === 'review', 25000, 'commit detected -> review');
    await call(alice, 'PATCH', '/projects/shop/tasks/schema', { status: 'done' });
    await waitFor(() => /schema.*(is done|unblocked)/i.test(sB.buffer.slice(sB.buffer.indexOf('the answer is 42'))), 25000, 'unblocked injected into bob');
    // 6) agents never needed to know about Knots commands; relay state is consistent
    const board = (await call(bob, 'GET', '/projects/shop/board')).body;
    assert.equal(board.tasks.find((t: any) => t.key === 'api').state, 'in_progress');
    assert.ok(board.agents.every((a: any) => a.state));
  } finally { hA.stop(); hB.stop(); srv.close(); }
});

test('planner: a local agent (headless) produces the task plan; Knots itself has no LLM', async () => {
  const core = new Core(openDb(':memory:')); const srv = createServer(core);
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', r)); const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  const tok = (await (await fetch(url + '/api/signup', { method: 'POST', body: JSON.stringify({ name: 'pat' }) })).json() as any).token;
  await fetch(url + '/api/projects', { method: 'POST', headers: { authorization: 'Bearer ' + tok }, body: JSON.stringify({ name: 'Plan' }) });
  const repo = mkRepo(); writeFileSync(path.join(repo, 'a.ts'), "import { b } from './b';\nexport function a() { return b; }\n"); writeFileSync(path.join(repo, 'b.ts'), 'export const b = 1;\n'); git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'x');
  const h = new Harness({ server: url, token: tok, project: 'plan', repos: [repo] }); await h.start();
  try {
    const tasks = await h.plan({ kind: 'claude', repo, prd: 'Build a thing', cmd: process.execPath, args: ['-e', 'console.log("noise"); console.log(JSON.stringify([{key:"db",title:"DB",owner:"pat",phase:1,produces:["schema"]},{key:"api",title:"API",owner:"pat",phase:2,needs:["schema"]}]))'] });
    assert.equal(tasks.length, 2);
    const r = await fetch(url + '/api/projects/plan/plan', { method: 'POST', headers: { authorization: 'Bearer ' + tok }, body: JSON.stringify({ tasks }) });
    assert.equal(r.status, 201);
    const board = await (await fetch(url + '/api/projects/plan/board', { headers: { authorization: 'Bearer ' + tok } })).json() as any;
    assert.equal(board.tasks.find((t: any) => t.key === 'api').state, 'blocked');
  } finally { h.stop(); srv.close(); }
});
