import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { openDb } from '../src/db.ts';
import { Core } from '../src/core.ts';
import { createServer } from '../src/server.ts';

const BIN = path.resolve('bin/knots.js');
const PRD = `# Shop
## Phase 1: foundations
- [schema] Design DB schema @priya paths:db/** produces:schema
- [helper] Seed script @priya paths:scripts/** produces:seedscript
## Phase 2: build
- [api] REST routes @sam after:schema needs:schema paths:src/api/**
- [ui] Storefront @sam needs:schema,seedscript paths:web/**
`;

async function setup() {
  const core = new Core(openDb(':memory:'));
  const server = createServer(core);
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (token: string, m: string, p: string, b?: any) => {
    const r = await fetch(url + '/api' + p, { method: m, headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token }, body: b ? JSON.stringify(b) : undefined });
    return { status: r.status, body: (await r.json()) as any };
  };
  const signup = async (name: string) => (await call('', 'POST', '/signup', { name })).body.token as string;
  return { core, server, url, call, signup };
}
// async spawn: the relay lives in this same process, so a blocking spawnSync would starve it
function runProc(args: string[], cwd: string, env: any, input: string, timeout = 6000): Promise<{ stdout: string; stderr: string; status: number | null }> {
  return new Promise(res => {
    const c = spawn(process.execPath, [BIN, ...args], { cwd, env });
    let stdout = '', stderr = '';
    c.stdout.on('data', d => stdout += d); c.stderr.on('data', d => stderr += d);
    const t = setTimeout(() => c.kill('SIGKILL'), timeout);
    c.on('close', code => { clearTimeout(t); res({ stdout, stderr, status: code }); });
    c.stdin.end(input);
  });
}
function repo(url: string, token: string, project: string, agent: string) {
  const dir = mkdtempSync(path.join(tmpdir(), 'knots-repo-'));
  const home = mkdtempSync(path.join(tmpdir(), 'knots-home-'));
  mkdirSync(path.join(dir, '.knots'));
  writeFileSync(path.join(dir, '.knots', 'project.json'), JSON.stringify({ server: url, project }));
  writeFileSync(path.join(dir, '.knots', 'local.json'), JSON.stringify({ agent, kind: 'claude' }));
  writeFileSync(path.join(home, 'config.json'), JSON.stringify({ token, server: url }));
  const env = { ...process.env, KNOTS_HOME: home };
  delete env.KNOTS_URL; delete env.KNOTS_TOKEN; delete env.KNOTS_PROJECT; delete env.KNOTS_AGENT;
  return { dir, home, env, run: (args: string[], input?: any) => runProc(args, dir, env, input === undefined ? '' : typeof input === 'string' ? input : JSON.stringify(input)) };
}

test('two teammates: PRD split, dependency visibility, routing, hooks, unblock', async () => {
  const { server, call, signup, url } = await setup();
  const priya = await signup('priya'), sam = await signup('sam');
  const prj = (await call(priya, 'POST', '/projects', { name: 'Shop App' })).body;
  assert.equal(prj.slug, 'shop-app');
  // non-members are locked out; invite flow joins sam
  assert.equal((await call(sam, 'GET', '/projects/shop-app/board')).status, 403);
  const code = (await call(priya, 'POST', '/projects/shop-app/invites', {})).body.code;
  assert.equal((await call(sam, 'POST', '/join', { code })).status, 200);
  // agents of different vendors
  const A = (t: string, name: string, kind: string, role = 'coder') => call(t, 'POST', '/projects/shop-app/agents', { name, kind, role });
  await A(priya, 'priya-claude', 'claude'); await A(sam, 'sam-hermes', 'hermes'); await A(priya, 'router', 'opencode', 'router');
  assert.equal((await A(sam, 'x', 'bogus')).status, 400);

  // PRD -> tasks with dependency graph
  const r = await call(priya, 'POST', '/projects/shop-app/prds', { body: PRD });
  assert.equal(r.body.tasks.length, 4);
  let board = (await call(sam, 'GET', '/projects/shop-app/board')).body;
  const t = (k: string) => board.tasks.find((x: any) => x.key === k);
  assert.equal(t('schema').state, 'ready');
  assert.equal(t('api').state, 'blocked');
  assert.deepEqual(t('api').blocked_by.map((b: any) => b.key), ['schema']);
  assert.equal(t('api').blocked_by[0].owner, 'priya-claude');         // visible to everyone: who blocks me
  assert.deepEqual(t('schema').unblocks.map((b: any) => b.key).sort(), ['api', 'ui']); // and who waits on me
  assert.equal(board.phases.length, 2);
  // sam cannot start blocked work without force
  const start = await call(sam, 'PATCH', '/projects/shop-app/tasks/api', { status: 'in_progress' });
  assert.equal(start.status, 409);

  // sam's agent inbox: assignments mention what they wait for
  let inbox = (await call(sam, 'GET', '/projects/shop-app/inbox?agent=sam-hermes&mark=1')).body;
  assert.equal(inbox.length, 2);
  assert.match(inbox.find((m: any) => m.subject.includes('api')).body, /Waiting on: schema \(priya-claude/);

  // finishing helper alone does not free ui (needs schema too); finishing schema frees api, ui
  await call(priya, 'PATCH', '/projects/shop-app/tasks/helper', { status: 'done' });
  assert.equal((await call(sam, 'GET', '/projects/shop-app/inbox?agent=sam-hermes')).body.length, 0);
  await call(priya, 'PATCH', '/projects/shop-app/tasks/schema', { status: 'done' });
  inbox = (await call(sam, 'GET', '/projects/shop-app/inbox?agent=sam-hermes&mark=1')).body;
  assert.deepEqual(inbox.map((m: any) => m.kind).sort(), ['unblocked', 'unblocked']);
  assert.match(inbox[0].body, /available: schema/);
  assert.equal((await call(sam, 'PATCH', '/projects/shop-app/tasks/api', { status: 'in_progress' })).status, 200);

  // routing: bug on a path goes to the task that owns it; question about built code goes to its builder
  let m = (await call(sam, 'POST', '/projects/shop-app/messages', { kind: 'bug', subject: 'migration fails on orders', path: 'db/migrations/001.sql', from_agent: 'sam-hermes' })).body;
  assert.equal(m.routed_to, 'priya-claude'); assert.match(m.reason, /schema/);
  m = (await call(priya, 'POST', '/projects/shop-app/messages', { kind: 'question', subject: 'does /orders paginate?', path: 'src/api/orders.ts' })).body;
  assert.equal(m.routed_to, 'sam-hermes');
  m = (await call(priya, 'POST', '/projects/shop-app/messages', { kind: 'feature', subject: 'need dark mode' })).body;
  assert.equal(m.routed_to, 'router');                                  // nothing owns it → router agent
  // answer flows back to asker
  const q = (await call(sam, 'GET', '/projects/shop-app/inbox?agent=sam-hermes&mark=1')).body.find((x: any) => x.kind === 'question');
  await call(sam, 'POST', `/projects/shop-app/messages/${q.id}/answer`, { body: 'yes, cursor based', from_agent: 'sam-hermes' });
  const ans = (await call(priya, 'GET', '/projects/shop-app/inbox?agent=priya-claude')).body.find((x: any) => x.kind === 'answer');
  assert.equal(ans.body, 'yes, cursor based');

  // policy + overlap: protected schema file blocks, others warn
  await call(priya, 'PUT', '/projects/shop-app/assets/setting/policy', { content: JSON.stringify({ protected: ['db/schema.prisma'] }) });
  await call(priya, 'POST', '/projects/shop-app/claims', { agent: 'priya-claude', paths: ['db/schema.prisma', 'src/api/orders.ts'], reason: 'editing' });
  assert.equal((await call(sam, 'POST', '/projects/shop-app/check', { agent: 'sam-hermes', path: 'db/schema.prisma' })).body.decision, 'block');
  const warn = (await call(sam, 'POST', '/projects/shop-app/check', { agent: 'sam-hermes', path: 'src/api/orders.ts' })).body;
  assert.equal(warn.decision, 'warn'); assert.match(warn.message, /priya-claude/);
  assert.equal((await call(sam, 'POST', '/projects/shop-app/check', { agent: 'sam-hermes', path: 'README.md' })).body.decision, 'allow');
  // hunk-level: non-overlapping line ranges are allowed
  await call(priya, 'POST', '/projects/shop-app/claims', { agent: 'priya-claude', paths: ['src/big.ts'], ranges: [[1, 50]] });
  assert.equal((await call(sam, 'POST', '/projects/shop-app/check', { agent: 'sam-hermes', path: 'src/big.ts', ranges: [[100, 120]] })).body.decision, 'allow');
  assert.equal((await call(sam, 'POST', '/projects/shop-app/check', { agent: 'sam-hermes', path: 'src/big.ts', ranges: [[40, 60]] })).body.decision, 'warn');

  // real hook processes (what Claude Code / Hermes actually run)
  const samRepo = repo(url, sam, 'shop-app', 'sam-hermes');
  const deny = await samRepo.run(['hook', 'claude', 'pre'], { tool_name: 'Edit', tool_input: { file_path: path.join(samRepo.dir, 'db/schema.prisma') }, cwd: samRepo.dir });
  assert.equal(JSON.parse(deny.stdout).hookSpecificOutput.permissionDecision, 'deny');
  const hw = await samRepo.run(['hook', 'hermes', 'pre'], { tool_name: 'write_file', args: { path: 'db/schema.prisma' }, cwd: samRepo.dir });
  assert.equal(JSON.parse(hw.stdout).decision, 'block');
  const w = await samRepo.run(['hook', 'claude', 'pre'], { tool_name: 'Write', tool_input: { file_path: path.join(samRepo.dir, 'src/api/orders.ts') }, cwd: samRepo.dir });
  assert.match(JSON.parse(w.stdout).hookSpecificOutput.additionalContext, /priya-claude/);
  assert.equal((await samRepo.run(['hook', 'claude', 'pre'], { tool_name: 'Read', tool_input: { file_path: 'x' }, cwd: samRepo.dir })).stdout, '');
  const ctx = await samRepo.run(['hook', 'claude', 'context'], { hook_event_name: 'UserPromptSubmit', cwd: samRepo.dir });
  assert.match(JSON.parse(ctx.stdout).hookSpecificOutput.additionalContext, /\[Knots/);
  // hook with the server down must fail open
  const dead = repo('http://127.0.0.1:1', sam, 'shop-app', 'sam-hermes');
  const t0 = Date.now(); const d = await dead.run(['hook', 'claude', 'pre'], { tool_name: 'Edit', tool_input: { file_path: 'a.ts' }, cwd: dead.dir });
  assert.equal(d.status, 0); assert.equal(d.stdout, ''); assert.ok(Date.now() - t0 < 4000);

  // MCP stdio server speaks the protocol
  const mcp = await runProc(['mcp'], samRepo.dir, samRepo.env, [JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }), JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })].join('\n') + '\n');
  assert.match(mcp.stdout, /knots_check_overlap/);
  server.close();
});

test('validation: cycles, unknown deps, unstructured PRD goes to router, asset names', async () => {
  const { server, call, signup } = await setup();
  const t = await signup('lead'); await call(t, 'POST', '/projects', { name: 'P' });
  await call(t, 'POST', '/projects/p/agents', { name: 'r', kind: 'ollama', role: 'router' });
  assert.equal((await call(t, 'POST', '/projects/p/plan', { tasks: [{ key: 'a', title: 'a', after: ['b'] }, { key: 'b', title: 'b', after: ['a'] }] })).status, 400);
  assert.equal((await call(t, 'POST', '/projects/p/plan', { tasks: [{ key: 'a', title: 'a', after: ['zzz'] }] })).status, 400);
  const un = await call(t, 'POST', '/projects/p/prds', { body: '# Free-form\nBuild a thing somehow.' });
  assert.equal(un.body.tasks.length, 1); assert.equal((await call(t, 'GET', '/projects/p/inbox?agent=r')).body[0].kind, 'assignment');
  assert.equal((await call(t, 'PUT', '/projects/p/assets/file/..%2F..%2Fetc%2Fpasswd', { content: 'x' })).status, 400);
  assert.equal((await call(t, 'PUT', '/projects/p/assets/tool/ctx', { content: 'not json' })).status, 400);
  assert.equal((await call('nope', 'GET', '/me')).status, 401);
  server.close();
});

test('project isolation: settings, rules and agents are per project', async () => {
  const { server, call, signup } = await setup();
  const t = await signup('dev'); await call(t, 'POST', '/projects', { name: 'One' }); await call(t, 'POST', '/projects', { name: 'Two' });
  await call(t, 'PUT', '/projects/one/assets/rule/style', { content: 'use tabs' });
  assert.equal((await call(t, 'GET', '/projects/one/assets/rule')).body.length, 1);
  assert.equal((await call(t, 'GET', '/projects/two/assets/rule')).body.length, 0);
  await call(t, 'POST', '/projects/one/agents', { name: 'a', kind: 'kilo' }); await call(t, 'POST', '/projects/two/agents', { name: 'a', kind: 'codex' });
  assert.equal((await call(t, 'GET', '/projects/one')).body.agents[0].kind, 'kilo');
  assert.equal((await call(t, 'GET', '/projects/two')).body.agents[0].kind, 'codex');
  server.close();
});

test('metadata graph: coupled-file warnings, schema_tweak routed to the artifact owner', async () => {
  const { server, call, signup } = await setup();
  const a = await signup('ann'), b = await signup('ben');
  await call(a, 'POST', '/projects', { name: 'G' }); await call(b, 'POST', '/join', { code: (await call(a, 'POST', '/projects/g/invites', {})).body.code });
  await call(a, 'POST', '/projects/g/agents', { name: 'ann/claude-1', kind: 'claude' }); await call(b, 'POST', '/projects/g/agents', { name: 'ben/codex-1', kind: 'codex' });
  await call(a, 'POST', '/projects/g/prds', { body: '- [schema] Schema @ann/claude-1 produces:schema paths:db/**\n- [ui] UI @ben/codex-1 needs:schema paths:web/**\n' });
  await call(a, 'POST', '/projects/g/graph', { files: [{ path: 'web/form.ts', imports: ['web/types.ts'], symbols: ['Form'] }, { path: 'web/types.ts', imports: [], symbols: ['Order'] }] });
  assert.equal((await call(a, 'GET', '/projects/g/graph')).body.edges, 1);
  await call(a, 'POST', '/projects/g/claims', { agent: 'ann/claude-1', paths: ['web/types.ts'] });
  const r = (await call(b, 'POST', '/projects/g/check', { agent: 'ben/codex-1', path: 'web/form.ts' })).body;   // different file, but it imports what ann edits
  assert.equal(r.decision, 'warn'); assert.match(r.message, /coupled to web\/types\.ts/);
  const m = (await call(b, 'POST', '/projects/g/messages', { kind: 'schema_tweak', subject: 'need currency column', body: 'orders.currency text', artifact: 'schema', from_agent: 'ben/codex-1' })).body;
  assert.equal(m.routed_to, 'ann/claude-1'); assert.match(m.reason, /schema/);
  server.close();
});
