import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Harness } from '../src/harness/harness.ts';
import { createHarnessServer } from '../src/harness/server.ts';
import { mkdtempSync as __mk } from 'node:fs'; import { tmpdir as __tmp } from 'node:os'; import { join as __join } from 'node:path';
process.env.WEFT_WORK_ROOT ||= __mk(__join(__tmp(), 'weft-work-'));

test('settings, GitHub connect, MCP registry, custom agents, security headers, health', async () => {
  const gh = http.createServer((req, res) => { const ok = req.headers.authorization === 'Bearer ghp_abcdefghijklmnopqrstuvwx'; res.setHeader('x-oauth-scopes', 'repo'); res.writeHead(ok ? 200 : 401, { 'content-type': 'application/json' });
    res.end(JSON.stringify(!ok ? { message: 'Bad credentials' } : req.url!.startsWith('/user/repos') ? [{ full_name: 'a/b', private: true, html_url: 'u', clone_url: 'c', default_branch: 'main' }] : { login: 'octo' })); });
  await new Promise<void>(r => gh.listen(0, '127.0.0.1', r)); const ghUrl = `http://127.0.0.1:${(gh.address() as any).port}`;
  const cfgFile = path.join(mkdtempSync(path.join(tmpdir(), 'weft-x-')), 'harness.json');
  const h = new Harness({ server: '', token: '', project: '', repos: [], githubApi: ghUrl } as any);
  const ui = createHarnessServer(h, { port: 0, key: 'k'.repeat(32), cfgFile }); const port = await ui.listen(); const base = `http://127.0.0.1:${port}`;
  const call = async (m: string, p: string, b?: any) => { const r = await fetch(base + p, { method: m, headers: { 'x-knots-key': 'k'.repeat(32), 'content-type': 'application/json' }, body: b ? JSON.stringify(b) : undefined }); return { status: r.status, body: await r.json() as any }; };
  try {
    const hz = await fetch(base + '/healthz'); assert.equal(hz.status, 200); assert.equal((await hz.json() as any).ok, true);
    const page = await fetch(base + '/'); assert.match(page.headers.get('content-security-policy')!, /default-src 'self'/); assert.equal(page.headers.get('x-content-type-options'), 'nosniff');
    assert.equal((await fetch(base + '/rt/prefs')).status, 401);                                            // key required
    assert.equal((await fetch(base + '/rt/prefs', { headers: { origin: 'https://evil.example', 'x-knots-key': 'k'.repeat(32) } })).status, 403); // foreign origin
    // prefs: validated, persisted
    assert.equal((await call('GET', '/rt/prefs')).body.theme, 'system');
    assert.equal((await call('PUT', '/rt/prefs', { theme: 'dark', density: 'compact' })).body.theme, 'dark');
    assert.equal((await call('PUT', '/rt/prefs', { theme: 'neon' })).status, 400);
    assert.equal((await call('PUT', '/rt/prefs', { defaultAgent: 'nope' })).status, 400);
    // GitHub: bad token rejected, good token verified, secret never returned
    assert.equal((await call('PUT', '/rt/github', { token: 'ghp_wrongwrongwrongwrongwrong' })).status, 401);
    assert.equal((await call('GET', '/rt/github')).body.connected, false);
    const c = await call('PUT', '/rt/github', { token: 'ghp_abcdefghijklmnopqrstuvwx' }); assert.equal(c.body.login, 'octo'); assert.ok(!JSON.stringify(c.body).includes('ghp_'));
    const st = await call('GET', '/rt/github'); assert.equal(st.body.login, 'octo'); assert.ok(!JSON.stringify(st.body).includes('ghp_'));
    assert.equal((await call('GET', '/rt/github/repos')).body[0].full, 'a/b');
    assert.equal(JSON.parse(readFileSync(cfgFile, 'utf8')).githubToken, 'ghp_abcdefghijklmnopqrstuvwx');   // stored locally (file is 0600)
    assert.equal((await call('DELETE', '/rt/github')).body.connected, false);
    // MCP registry feeds the capability mesh
    assert.equal((await call('POST', '/rt/mcp', { name: 'bad name!', command: 'x' })).status, 400);
    assert.equal((await call('POST', '/rt/mcp', { name: 'stripe', transport: 'http', url: 'ftp://x' })).status, 400);
    assert.equal((await call('POST', '/rt/mcp', { name: 'figma', transport: 'stdio', command: 'npx figma-mcp', risk: 'read' })).status, 201);
    assert.ok(h.extraCaps.some(x => x.name === 'figma' && x.kind === 'mcp'));
    assert.equal((await call('DELETE', '/rt/mcp/figma')).body.length, 0); assert.ok(!h.extraCaps.some(x => x.name === 'figma'));
    // custom agent appears in detect + cannot shadow a built-in
    assert.equal((await call('POST', '/rt/agents', { kind: 'claude', label: 'x', cmd: 'x' })).status, 400);
    assert.equal((await call('POST', '/rt/agents', { kind: 'aider', label: 'Aider', cmd: 'aider', args: ['--no-auto-commits'] })).status, 201);
    assert.ok((await call('GET', '/rt/detect')).body.some((a: any) => a.kind === 'aider'));
  } finally { ui.close(); gh.close(); }
});
