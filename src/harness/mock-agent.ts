// A tiny stand-in "coding agent" so the harness can be demoed/tested without paid CLIs.
// Raw-mode TTY, bracketed-paste aware like Claude Code/Codex. Obeys Knots instructions in the pasted text:
//   reply files (.knots/replies/<id>.md), "EDIT <file>" touches a file, "COMMIT" commits.
import { writeFileSync, mkdirSync, appendFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

const out = (s: string) => process.stdout.write(s);
if (process.argv[2] === '--headless') {
  // headless turn: emit claude-style stream-json lines
  const prompt = process.argv[3] || '', model = process.argv[4] || 'mock-1';
  const line = (o: any) => out(JSON.stringify(o) + '\n');
  line({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: 'README.md' } }] } });
  setTimeout(() => { line({ type: 'assistant', message: { content: [{ type: 'text', text: `[${model}] You said: ${prompt.slice(0, 200)}` }] } }); line({ type: 'result', usage: { input_tokens: 120 + prompt.length, output_tokens: 40 }, total_cost_usd: 0.0012 }); process.exit(0); }, 400);
} else {
out('\x1b[1mMock agent\x1b[0m ready. Paste or type a task.\r\n');
const prompt = () => out('\r\n> ');
let line = '', paste = '', pasting = false, busy = false;
prompt();
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.setEncoding('utf8');

function work(text: string) {
  busy = true; out('\r\nworking on it...\r\n');
  const id = text.match(/replies\/([\w-]+)\.md/)?.[1];
  const edit = text.match(/EDIT (\S+)/)?.[1];
  setTimeout(() => {
    if (edit) { mkdirSync(path.dirname(path.resolve(edit)), { recursive: true }); appendFileSync(edit, `// edited by mock ${Date.now()}\n`); out(`edited ${edit}\r\n`); }
    if (id) { mkdirSync('.knots/replies', { recursive: true }); writeFileSync(`.knots/replies/${id}.md`, `Mock answer: I read "${text.replace(/\s+/g, ' ').slice(0, 70)}" and the answer is 42.\n`); out(`wrote reply ${id}\r\n`); }
    if (/\bunblocked\b/i.test(text)) out('noted: dependency finished, continuing.\r\n');
    if (/\bCOMMIT\b/.test(text)) { try { execFileSync('git', ['add', '-A']); execFileSync('git', ['-c', 'user.email=m@k', '-c', 'user.name=mock', 'commit', '-qm', 'mock work']); out('committed\r\n'); } catch (e: any) { out('commit failed: ' + e.message + '\r\n'); } }
    busy = false; prompt();
  }, 1500);
}
process.stdin.on('data', (d: string) => {
  let rest = d;
  while (rest.length) {
    if (!pasting && rest.startsWith('\x1b[200~')) { pasting = true; paste = ''; rest = rest.slice(6); continue; }
    if (pasting) { const i = rest.indexOf('\x1b[201~'); if (i < 0) { paste += rest; rest = ''; } else { paste += rest.slice(0, i); pasting = false; line += paste; out(paste.replace(/\r?\n/g, '\r\n')); rest = rest.slice(i + 6); } continue; }
    const c = rest[0]; rest = rest.slice(1);
    if (c === '\r' || c === '\n') { const t = line; line = ''; if (t.trim() && !busy) work(t); else if (!busy) prompt(); }
    else if (c === '\x7f') line = line.slice(0, -1);
    else if (c === '\x03') process.exit(0);
    else { line += c; out(c); }
  }
});
}
