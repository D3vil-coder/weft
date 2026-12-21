import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectState, stripAnsi } from '../src/harness/state.ts';

const probe = (tail: string, kind = 'claude') => ({ tail, lastOutputAt: 0, exited: undefined, started: 0, kind, now: 10_000 });

test('stripAnsi turns cursor-forward into spaces (TUIs draw gaps that way)', () => {
  assert.equal(stripAnsi('Is\x1b[1Cthis\x1b[2Ca\x1b[1Cproject'), 'Is this a project');
});
test('first-run trust / selection dialogs are needs-you, never idle (so briefs are not typed into them)', () => {
  assert.equal(detectState(probe('Quick safety check: Is this a project you trust?\n❯ 1. Yes, I trust this folder\n  2. No, exit\nEnter to confirm · Esc to cancel')).state, 'needs-you');
  assert.equal(detectState(probe('Trust this folder?\n› 1. Trust and continue\n  2. Back\nenter continue · esc back', 'codex')).state, 'needs-you');
  assert.equal(detectState(probe('Select model for Claude Code:\n  (no matches)', 'ollama')).state, 'needs-you');
});
