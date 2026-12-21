import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { openDb } from '../src/db.ts';
import { Core } from '../src/core.ts';
import { createServer } from '../src/server.ts';

test('mesh: capability delegation + approval, baton, env drift, tamper-evident ledger', async () => {
  const core = new Core(openDb(':memory:'));
  const server = createServer(core);
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (t: string, m: string, p: string, b?: any) => { const r = await fetch(url + '/api' + p, { method: m, headers: { 'content-type': 'application/json', authorization: 'Bearer ' + t }, body: b ? JSON.stringify(b) : undefined }); return { status: r.status, body: (await r.json()) as any }; };
  const rahul = (await call('', 'POST', '/signup', { name: 'rahul' })).body.token;
  const priya = (await call('', 'POST', '/signup', { name: 'priya' })).body.token;
  const proj = (await call(rahul, 'POST', '/projects', { name: 'Voice' })).body; const P = `/projects/${proj.slug}`;
  const inv = (await call(rahul, 'POST', P + '/invites')).body; await call(priya, 'POST', '/join', { code: inv.code });
  const ra = (await call(rahul, 'POST', P + '/agents', { name: 'hermes-1', kind: 'hermes' })).body;
  const pa = (await call(priya, 'POST', P + '/agents', { name: 'claude-1', kind: 'claude' })).body;
  await call(rahul, 'POST', `${P}/agents/${ra.name}/state`, { state: 'idle' });

  // registry: names only, risk defaults to write for unknown tools
  await call(rahul, 'PUT', P + '/capabilities', { capabilities: [{ name: 'elevenlabs', kind: 'mcp' }, { name: 'stripe', kind: 'mcp' }, { name: 'bad name!', kind: 'mcp' }] });
  const caps = (await call(priya, 'GET', P + '/capabilities')).body;
  assert.deepEqual(caps.map((c: any) => c.name).sort(), ['elevenlabs', 'stripe']);
  assert.equal(caps.find((c: any) => c.name === 'elevenlabs').risk, 'read');
  assert.equal(caps.find((c: any) => c.name === 'stripe').risk, 'write');
  assert.equal(caps[0].holders[0].user, 'rahul');

  // read-risk tool: delivered straight to rahul's agent, no approval
  const d1 = (await call(priya, 'POST', P + '/delegate', { capability: 'elevenlabs', from_agent: pa.name, inputs: { text: 'hello' } })).body;
  assert.equal(d1.needs_approval, false); assert.equal(d1.routed_to, ra.name);
  const inbox = (await call(rahul, 'GET', `${P}/inbox?agent=${ra.name}`)).body;
  assert.equal(inbox[0].kind, 'delegate');

  // write-risk tool: held until the owner approves; only the owner can decide
  const d2 = (await call(priya, 'POST', P + '/delegate', { capability: 'stripe', from_agent: pa.name, inputs: { op: 'refund' } })).body;
  assert.equal(d2.needs_approval, true);
  assert.equal((await call(rahul, 'GET', `${P}/inbox?agent=${ra.name}`)).body.some((m: any) => m.id === d2.id), false);
  assert.equal((await call(priya, 'POST', `${P}/approvals/${d2.id}/approve`, {})).status, 403);
  assert.equal((await call(rahul, 'GET', P + '/approvals')).body.length, 1);
  assert.equal((await call(rahul, 'POST', `${P}/approvals/${d2.id}/approve`, {})).body.status, 'approved');
  assert.equal((await call(rahul, 'GET', `${P}/inbox?agent=${ra.name}`)).body.some((m: any) => m.id === d2.id), true);
  assert.equal((await call(priya, 'POST', P + '/delegate', { capability: 'nope' })).status, 404);

  // env drift reaches the other agent only
  const ed = (await call(priya, 'POST', P + '/envdelta', { agent: pa.name, deps: ['zod'], env: ['STRIPE_SECRET'] })).body;
  assert.equal(ed.sent, 1);
  assert.ok((await call(rahul, 'GET', `${P}/inbox?agent=${ra.name}&all=1`)).body.some((m: any) => m.kind === 'env_delta' && /zod/.test(m.body)));

  // baton to an idle agent reassigns the task
  await call(priya, 'POST', P + '/prds', { title: 't', body: '- [x1] Build thing @priya' });
  const b = (await call(priya, 'POST', P + '/baton', { from_agent: pa.name, task: 'x1', summary: 'half done, hit the rate limit' })).body;
  assert.equal(b.to, ra.name);
  assert.equal((await call(priya, 'GET', P + '/board')).body.tasks.find((t: any) => t.key === 'x1').owner_agent, (core.get('select id from agents where name=?', ra.name)).id);

  // ledger: recorded and tamper-evident
  const led = (await call(priya, 'GET', P + '/ledger')).body;
  assert.equal(led.verified.ok, true);
  for (const t of ['delegation', 'approval', 'baton', 'env_delta']) assert.ok(led.entries.some((e: any) => e.type === t), t);
  core.run('update ledger set actor=? where seq=(select min(seq) from ledger)', 'mallory');
  assert.equal((await call(priya, 'GET', P + '/ledger')).body.verified.ok, false);
  server.closeAllConnections?.(); server.close();
});
