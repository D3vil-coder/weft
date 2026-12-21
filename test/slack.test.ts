import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { openDb } from '../src/db.ts';
import { Core } from '../src/core.ts';
import { createServer } from '../src/server.ts';

test('Slack /weft: signed requests only, read board, route a question, lead-only setup', async () => {
  const core = new Core(openDb(':memory:')); const srv = createServer(core); await new Promise<void>(r => srv.listen(0, '127.0.0.1', r)); const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  const api = async (t: string, m: string, p: string, b?: any) => { const r = await fetch(url + '/api' + p, { method: m, headers: { 'content-type': 'application/json', authorization: 'Bearer ' + t }, body: b ? JSON.stringify(b) : undefined }); return { status: r.status, body: await r.json() as any }; };
  const lead = (await api('', 'POST', '/signup', { name: 'lena' })).body.token, mem = (await api('', 'POST', '/signup', { name: 'max' })).body.token;
  await api(lead, 'POST', '/projects', { name: 'Shop' }); await api(mem, 'POST', '/join', { code: (await api(lead, 'POST', '/projects/shop/invites', {})).body.code });
  await api(lead, 'POST', '/projects/shop/prds', { body: '# P\n## Phase 1\n- [schema] Schema @lena paths:db/** produces:schema\n- [api] API @max needs:schema\n' });
  const secret = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
  assert.equal((await api(mem, 'PUT', '/projects/shop/integrations/slack', { signing_secret: secret })).status, 403);   // members cannot
  assert.equal((await api(lead, 'PUT', '/projects/shop/integrations/slack', { signing_secret: 'short' })).status, 400);
  assert.equal((await api(lead, 'PUT', '/projects/shop/integrations/slack', { signing_secret: secret })).status, 200);
  const slack = async (text: string, o: { ts?: number; secret?: string } = {}) => { const raw = new URLSearchParams({ text, user_name: 'dana' }).toString(), ts = String(o.ts ?? Math.floor(Date.now() / 1000)); const sig = 'v0=' + createHmac('sha256', o.secret || secret).update(`v0:${ts}:${raw}`).digest('hex'); const r = await fetch(url + '/api/integrations/slack/shop/command', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-slack-request-timestamp': ts, 'x-slack-signature': sig }, body: raw }); return { status: r.status, body: await r.json() as any }; };
  assert.equal((await slack('board', { secret: 'ffffffffffffffffffffffffffffffff' })).status, 401);                          // wrong signature
  assert.equal((await slack('board', { ts: Math.floor(Date.now() / 1000) - 3600 })).status, 401);                            // replay
  const b = await slack('board'); assert.equal(b.status, 200); assert.match(b.body.text, /schema/); assert.match(b.body.text, /api.*blocked|waiting on schema/i);
  const a = await slack('ask schema what is the orders pk?'); assert.match(a.body.text, /lena/);
  assert.ok((await api(lead, 'GET', '/projects/shop/messages')).body.some((m: any) => m.from_user === 'slack:dana' && /orders pk/.test(m.body)));
  assert.match((await slack('wat')).body.text, /commands/);
  srv.close();
});
