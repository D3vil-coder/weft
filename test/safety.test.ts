import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import os from 'node:os'; import path from 'node:path';
import { scanSecrets, checkpoint, listCheckpoints, rollback } from '../src/harness/safety.ts';

test('secret scanner flags keys, ignores clean lines', () => {
  const d = '+++ b/x\n+const a = 1\n+AWS=AKIAABCDEFGHIJKLMNOP\n-old sk_live_abcdefghijklmnop1234\n+password = "Zx9$kq2LmP0aVb7TnR4w"';
  const h = scanSecrets(d); assert.equal(h.length, 2); assert.equal(h[0].rule, 'AWS access key');
});
test('checkpoint and rollback restore tracked files', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'cp-')); const g = (...a: string[]) => execFileSync('git', a, { cwd: dir });
  g('init', '-q'); g('config', 'user.email', 'a@b.c'); g('config', 'user.name', 'a'); writeFileSync(path.join(dir, 'f.txt'), 'one'); g('add', '.'); g('commit', '-qm', 'i');
  writeFileSync(path.join(dir, 'f.txt'), 'two'); assert.ok(await checkpoint(dir, 'agent-1', 1));
  writeFileSync(path.join(dir, 'f.txt'), 'three');
  assert.equal((await listCheckpoints(dir, 'agent-1')).length, 1);
  await rollback(dir, 'agent-1', 1); assert.equal(readFileSync(path.join(dir, 'f.txt'), 'utf8'), 'two');
});
