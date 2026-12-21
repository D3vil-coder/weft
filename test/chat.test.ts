import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Harness } from '../src/harness/harness.ts';
import { mkdtempSync as __mk } from 'node:fs'; import { tmpdir as __tmp } from 'node:os'; import { join as __join } from 'node:path';
process.env.WEFT_WORK_ROOT ||= __mk(__join(__tmp(), 'weft-work-'));

const wait = async (f: () => boolean, ms = 8000) => { const t = Date.now(); while (!f()) { if (Date.now() - t > ms) throw new Error('timeout'); await new Promise(r => setTimeout(r, 50)); } };

test('chat mode: headless turns, model switch, slash commands, shell, image attach, context estimate', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'weft-chat-'));
  const g = (...a: string[]) => execFileSync('git', a, { cwd: dir, stdio: 'ignore' });
  g('init', '-q'); writeFileSync(path.join(dir, 'README.md'), 'hi'); g('add', '-A'); g('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init');
  const h = new Harness({ server: '', token: '', project: '', repos: [] });
  const c = await h.createChat({ kind: 'mock', cwd: dir, model: 'mock-1' });
  await h.chatSend(c, 'hello world');
  await wait(() => !c.busy && c.turns === 1);
  assert.ok(c.messages.some(m => m.role === 'tool' && m.text === 'Read'));
  assert.ok(c.messages.some(m => m.role === 'assistant' && /\[mock-1\] You said: hello world/.test(m.text)));
  assert.ok(c.usage.tokens > 100 && c.usage.cost > 0);
  await h.chatSend(c, '/model mock-fast'); assert.equal(c.model, 'mock-fast');
  await h.chatSend(c, 'again'); await wait(() => !c.busy && c.turns === 2);
  assert.ok(c.messages.some(m => /\[mock-fast\] You said: again/.test(m.text)));
  await h.chatSend(c, '!echo from-shell'); assert.ok(c.messages.some(m => m.role === 'shell' && /from-shell/.test(m.text)));
  const png = 'data:image/png;base64,' + Buffer.from('fakepng').toString('base64');
  await h.chatSend(c, 'look at this', [{ name: 'shot.png', data: png }]); await wait(() => !c.busy && c.turns === 3);
  assert.ok(c.messages.some(m => m.role === 'assistant' && /Attached image files/.test(m.text)));
  assert.ok(existsSync(path.join(dir, '.knots', 'attachments')));
  await h.chatSend(c, '/status'); assert.ok(c.messages.some(m => m.role === 'system' && /Model: mock-fast/.test(m.text)));
  await h.chatSend(c, '/bogus'); assert.ok(c.messages.some(m => /Unknown command/.test(m.text)));
  await h.chatSend(c, '/clear'); assert.equal(c.messages.filter(m => m.role === 'user').length, 0);
  await assert.rejects(h.createChat({ kind: 'kilo', cwd: dir }), /no headless chat mode/);
  h.stop();
});
