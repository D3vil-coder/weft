import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Harness } from '../src/harness/harness.ts';
import { createHarnessServer } from '../src/harness/server.ts';
import { mkdtempSync as __mk } from 'node:fs'; import { tmpdir as __tmp } from 'node:os'; import { join as __join } from 'node:path';
process.env.WEFT_WORK_ROOT ||= __mk(__join(__tmp(), 'weft-work-'));

test('control MCP + gateway: scoped key, owner-chosen mode, approvals only a human can grant, secrets stay write-only', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'weft-c-')), cfgFile = path.join(dir, 'harness.json');
  const h = new Harness({ server: '', token: '', project: '', repos: [] } as any);
  const ui = createHarnessServer(h, { port: 0, key: 'o'.repeat(32), cfgFile }); const port = await ui.listen(); const base = `http://127.0.0.1:${port}`;
  const ck = JSON.parse(readFileSync(path.join(dir, 'control.json'), 'utf8')); assert.equal(ck.key, ui.controlKey);
  const rq = async (key: string, m: string, p: string, b?: any) => { const r = await fetch(base + p, { method: m, headers: { 'x-knots-key': key, 'content-type': 'application/json' }, body: b ? JSON.stringify(b) : undefined }); return { status: r.status, body: await r.json() as any }; };
  const own = (m: string, p: string, b?: any) => rq('o'.repeat(32), m, p, b), ext = (m: string, p: string, b?: any) => rq(ck.key, m, p, b);
  const mock = `${JSON.stringify(process.execPath)} ${JSON.stringify(path.resolve('test/fixtures/mock-mcp.ts'))}`;
  try {
    assert.equal((await own('POST', '/rt/mcp', { name: 'jira', transport: 'stdio', command: mock, risk: 'read', env: { JIRA_TOKEN: 'sekret-value' } })).status, 201);
    assert.equal((await own('POST', '/rt/mcp', { name: 'jira-admin', transport: 'stdio', command: mock, risk: 'write' })).status, 201);
    const list = JSON.stringify((await own('GET', '/rt/mcp')).body); assert.ok(!list.includes('sekret-value')); assert.ok(list.includes('JIRA_TOKEN'));  // names only
    // default: external control is OFF
    assert.equal((await ext('GET', '/rt/status')).status, 403);
    assert.equal((await rq('wrong'.padEnd(32, 'x'), 'GET', '/rt/status')).status, 401);
    await own('PUT', '/rt/prefs', { controlMode: 'read' });
    assert.equal((await ext('GET', '/rt/status')).status, 200);
    assert.equal((await ext('PUT', '/rt/prefs', { controlMode: 'write' })).status, 403);                     // cannot raise its own privileges
    assert.equal((await ext('GET', '/rt/github')).status, 403); assert.equal((await ext('GET', '/rt/mcp')).status, 403);
    assert.equal((await ext('POST', '/rt/sessions', { kind: 'shell', cwd: dir })).status, 403);              // read mode: no launching
    // gateway: tools list, read-risk call runs, secret env reached the child
    assert.equal((await ext('GET', '/rt/gateway/jira/tools')).body[0].name, 'search_issues');
    assert.match((await ext('POST', '/rt/gateway/call', { server: 'jira', tool: 'search_issues', arguments: { q: 'bug' } })).body.result.content[0].text, /PROJ-1 \{"q":"bug"\}/);
    assert.match((await ext('POST', '/rt/gateway/call', { server: 'jira', tool: 'whoami' })).body.result.content[0].text, /token:present/);
    // write-risk server: held for approval; external key cannot approve; owner can
    const pend = (await ext('POST', '/rt/gateway/call', { server: 'jira-admin', tool: 'search_issues', arguments: { x: 1 } })).body; assert.equal(pend.status, 'pending');
    assert.equal((await ext('POST', `/rt/gateway/approvals/${pend.approval}/approve`)).status, 403);
    assert.equal((await ext('GET', `/rt/gateway/approvals/${pend.approval}`)).body.status, 'pending');
    assert.equal((await own('POST', `/rt/gateway/approvals/${pend.approval}/approve`)).body.status, 'approved');
    assert.match((await ext('GET', `/rt/gateway/approvals/${pend.approval}`)).body.result.content[0].text, /PROJ-1/);
    // write mode: launch / inject / stop allowed, settings still not
    await own('PUT', '/rt/prefs', { controlMode: 'write' });
    const s = await ext('POST', '/rt/sessions', { kind: 'shell', cwd: dir }); assert.equal(s.status, 201);
    assert.equal((await ext('POST', `/rt/sessions/${s.body.id}/inject`, { text: 'echo hi' })).status, 200);
    assert.equal((await ext('PUT', '/rt/prefs', { theme: 'dark' })).status, 403);
    assert.equal((await ext('POST', '/rt/login', { token: 'x' })).status, 403);
    assert.equal((await ext('DELETE', `/rt/sessions/${s.body.id}`)).status, 200);
    // the same tools over MCP/HTTP
    const rpc = async (method: string, params?: any) => (await (await fetch(base + '/mcp', { method: 'POST', headers: { authorization: 'Bearer ' + ck.key, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json() as any);
    assert.ok((await rpc('tools/list')).result.tools.some((t: any) => t.name === 'weft_launch_agent'));
    assert.match((await rpc('tools/call', { name: 'weft_status', arguments: {} })).result.content[0].text, /"control": "write"/);
    await own('PUT', '/rt/prefs', { controlMode: 'off' });
    assert.equal((await ext('GET', '/rt/status')).status, 403);                                               // owner can switch it off instantly
  } finally { ui.close(); h.stop(); }
});
