// Weft Phase A laptop test: drives the real agent CLIs installed on this machine through the harness and writes
// weft-laptop-report.json. One pass, fixed steps, no network except each agent's own model calls.
//   node scripts/laptop-test.ts                       # all of claude, codex, opencode, kilo, hermes that are installed
//   node scripts/laptop-test.ts --agents claude,opencode --timeout 240
//   node scripts/laptop-test.ts --team claude,opencode  # also the two-agent relay flow (brief, commit, unblock)
// When an agent shows a dialog (trust this folder, allow a file write), the script asks YOU here; Enter answers yes.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import type { AddressInfo } from 'node:net';
import { Harness, installCrashGuards } from '../src/harness/harness.ts';
import { CATALOG, resolveBinary } from '../src/harness/catalog.ts';
import { stripAnsi } from '../src/harness/state.ts';
import { ptyAvailable } from '../src/harness/term.ts';
import { skillTarget } from '../src/harness/skill.ts';
import { ensureSlots, slotPaths } from '../src/harness/slots.ts';
import { killAllSessions, type Session } from '../src/harness/session.ts';

installCrashGuards(m => console.error(m));
const argv = process.argv.slice(2);
const opt = (k: string, d = '') => { const i = argv.indexOf('--' + k); return i >= 0 ? (argv[i + 1] || '') : d; };
const TEAM = opt('team', '');
// Default: every one of the five CLIs that is installed, then the team flow with the first two that passed solo.
// --agents picks the solo list; --team a,b picks the team pair (and, without --agents, tests just those two).
const AGENTS = [...new Set(opt('agents', TEAM || 'claude,codex,opencode,kilo,hermes').split(',').map(s => s.trim()).filter(Boolean))];
// All worktrees go in fixed slot folders under one root that you trusted once (docs/trust-once.md). Never %TEMP%.
const ROOT = path.resolve(process.env.WEFT_WORK_ROOT || (process.platform === 'win32' ? 'C:\\Ansh\\AI\\KNOTS\\weft-work' : path.join(os.homedir(), 'weft-work')));
process.env.WEFT_WORK_ROOT = ROOT;
const RUN = path.join(ROOT, '.runs', new Date().toISOString().replace(/[:.]/g, '-'));
const runRepos: string[] = [];
const TIMEOUT = +(opt('timeout', '240')) * 1000;
// hard cap per agent, so one CLI that never answers cannot stall the whole run
const AGENT_CAP = +(opt('agent-timeout', '300')) * 1000;
let deadline = Infinity;
// Dialogs (trust folder, update now, allow a write) are only ever answered by a person at this console.
const INTERACTIVE = !!process.stdin.isTTY && !argv.includes('--no-prompt');
const OUT = path.resolve(opt('out', 'weft-laptop-report.json'));
const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.email=weft@test', '-c', 'user.name=weft-test', ...a], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
function mkRepo(tag: string) { const r = path.join(RUN, tag, 'app'); mkdirSync(r, { recursive: true }); runRepos.push(r); git(r, 'init', '-q', '-b', 'main'); writeFileSync(path.join(r, 'README.md'), '# weft laptop test\n'); git(r, 'add', '-A'); git(r, 'commit', '-qm', 'init'); return r; }
const rl = INTERACTIVE ? readline.createInterface({ input: process.stdin, output: process.stdout }) : null;
let rlClosed = !rl; rl?.on('close', () => { rlClosed = true; });
const ask = (q: string) => new Promise<string>(res => { if (!rl || rlClosed) return res('skip'); try { rl.question(q, a => res(a.trim())); } catch { res('skip'); } });
const tailOf = (s: Session, n = 25) => stripAnsi(s.buffer).split('\n').map(l => l.trimEnd()).filter(l => l.trim()).slice(-n);

const TASK1 = 'Create a file named weft-check.txt in the current folder containing exactly the text phase-a-ok on one line. Do nothing else, then stop and wait.';
const TASK2 = 'Append a second line with exactly the text second-ok to weft-check.txt. Do nothing else, then stop and wait.';

interface Step { name: string; ok: boolean; ms?: number; note?: string; }
const report: any = { started: new Date().toISOString(), platform: process.platform, node: process.version, pty: ptyAvailable(), interactive: INTERACTIVE, args: argv, agents: [] as any[], team: null as any };
const summary = () => report.agents.map((a: any) => `${a.kind}: ${a.steps.filter((s: Step) => s.ok).length}/${a.steps.length} passed${a.stoppedAt ? ' (stopped: ' + a.stoppedAt + ')' : ''}`)
  .concat([!report.team ? 'team: not run yet' : report.team.skipped ? `team: skipped (${report.team.reason})` : `team: ${report.team.steps.filter((s: Step) => s.ok).length}/${report.team.steps.length} passed${report.team.stoppedAt ? ' (stopped: ' + report.team.stoppedAt + ')' : ''}`]);
/** The report is rewritten after every step, so an interrupted run still leaves everything it learned. */
function save() { report.summary = summary(); report.updated = new Date().toISOString(); try { writeFileSync(OUT, JSON.stringify(report, null, 2)); } catch {} }
let summarized = false;
function finish(why: string) {
  if (summarized) return; summarized = true; report.finished = new Date().toISOString(); report.ended = why; save();
  console.log(`\nSummary (${why}):\n` + (report.summary.length ? report.summary.join('\n') : 'no agent finished a step') + `\nReport: ${OUT}`);
}
/** End every agent this run started: on Windows the whole process tree, then sweep anything still running
 *  from this run's temp folders (matched by command line, so the person's other node.exe processes are untouched). */
let cleaned = false;
/** Remove only what this run made: its worktrees in the slots (slots are emptied, not deleted, so trust stays) and its .runs folder. */
function removeRunFiles() {
  for (const r of runRepos) {
    let list = ''; try { list = git(r, 'worktree', 'list', '--porcelain'); } catch { continue; }
    for (const m of list.matchAll(/^worktree (.+)$/gm)) {
      const wt = path.resolve(m[1].trim());
      if (slotPaths(ROOT, 5).some(sl => sl.toLowerCase() === wt.toLowerCase())) { try { git(r, 'worktree', 'remove', '--force', wt); } catch {} try { mkdirSync(wt, { recursive: true }); } catch {} }
    }
  }
  if (RUN.startsWith(path.join(ROOT, '.runs') + path.sep)) { try { rmSync(RUN, { recursive: true, force: true }); } catch {} }
}
function cleanup() {
  if (cleaned) return; cleaned = true;
  killAllSessions();
  if (process.platform === 'win32') {
    const ps = (cmd: string) => { try { return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], { encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; } };
    const left = ps(`$p = Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*${ROOT.replace(/'/g, "''")}*' -and $_.ProcessId -ne ${process.pid} }; $p | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }; ($p | Measure-Object).Count`);
    report.cleanup = { sweptByTempPath: Number(left) || 0 };
    report.cleanup.nodeAfter = Number(ps(`(Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Measure-Object).Count`)) || 0;
    report.cleanup.nodeBefore = nodeBefore;
  }
  // give Windows a moment to release file handles of killed agents before removing worktrees
  try { if (process.platform === 'win32') execFileSync('powershell.exe', ['-NoProfile', '-Command', 'Start-Sleep -Milliseconds 1500'], { stdio: 'ignore' }); } catch {}
  removeRunFiles();
}
const nodeBefore = process.platform === 'win32' ? (() => { try { return Number(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Measure-Object).Count`], { encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'ignore'] }).trim()) || 0; } catch { return 0; } })() : 0;
const stopAll = (why: string, code: number) => { cleanup(); finish(why); process.exit(code); };
for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK', 'SIGHUP'] as const) process.on(sig, () => stopAll('interrupted', 130));
process.on('exit', () => { cleanup(); finish('exit'); });

/** Wait for cond; answer dialogs by asking the person at this console. */
async function until(s: Session, cond: () => boolean, ms: number, log: string[]) {
  const t0 = Date.now(); let askedFor = '';
  while (Date.now() - t0 < ms) {
    if (cond()) return true;
    if (Date.now() > deadline) { log.push(`agent time limit reached (${AGENT_CAP / 1000} s)`); (s as any).__stoppedAt = `time limit ${AGENT_CAP / 1000} s`; return false; }
    if (s.exited !== undefined) { log.push(`agent exited with code ${s.exited}`); return false; }
    if (s.state === 'needs-you' && s.stateDetail !== askedFor && !/could not deliver/.test(s.stateDetail || '')) {
      askedFor = s.stateDetail || '';
      console.log(`\n--- ${s.kind} is asking you. Last lines on its screen:\n${tailOf(s, 12).join('\n')}\n---`);
      if (!INTERACTIVE) {
        log.push(`dialog not answered (no console attached): ${askedFor.slice(0, 120)}`);
        (s as any).__stoppedAt = `dialog needs a person: ${askedFor.slice(0, 80)}`;
        console.log(`  ${s.kind} is waiting on a dialog. This run has no console to answer it, so this agent stops here. Run the script in a normal terminal window to answer it.`);
        return false;
      }
      const a = await ask(`Answer for ${s.kind}: Enter = yes/confirm, "2" = pick option 2, "esc" = cancel, "skip" = stop this agent: `);
      log.push(`dialog answered (${a || 'enter'}): ${askedFor.slice(0, 80)}`);
      if (a === 'skip') return false;
      s.write(a === 'esc' ? '\x1b' : a === '2' ? '2' : '\r');
      await sleep(1500);
    }
    await sleep(250);
  }
  return false;
}

async function testAgent(kind: string) {
  const r: any = { kind, steps: [] as Step[], log: [] as string[] };
  report.agents.push(r);
  const bin = CATALOG[kind] && resolveBinary(CATALOG[kind].cmd);
  if (!bin) { r.steps.push({ name: 'installed', ok: false, note: 'not on PATH' }); return; }
  r.binary = bin;
  r.version = await versionOf(bin);
  deadline = Date.now() + AGENT_CAP;
  const repo = mkRepo(kind);
  const h = new Harness({ server: '', token: '', project: '', repos: [repo], outboxFile: path.join(path.dirname(repo), 'ob.json'), workRoot: ROOT });
  h.on('log', (m: string) => r.log.push(m));
  await h.start();
  const t0 = Date.now(); const step = (name: string, ok: boolean, note?: string) => { r.steps.push({ name, ok, ms: Date.now() - t0, note }); if (s && (s as any).__stoppedAt) r.stoppedAt = (s as any).__stoppedAt; save(); console.log(`  ${ok ? 'PASS' : 'FAIL'} ${kind}: ${name}${note ? ' (' + note + ')' : ''}`); return ok; };
  let s: Session | undefined;
  try {
    s = await h.spawn({ kind, repo, slice: 'weft-test', prompt: TASK1 });
    const file = path.join(s.cwd, 'weft-check.txt');
    r.worktree = s.cwd; r.backend = s.backend;
    const st: string[] = []; let last = ''; const watch = setInterval(() => { if (s!.state !== last) { last = s!.state; st.push(`${Date.now() - t0}ms ${last}${s!.stateDetail ? ' (' + s!.stateDetail.slice(0, 60) + ')' : ''}`); } }, 200);
    r.states = st;
    const sk = skillTarget(kind); step('weft.md skill compiled', !!sk && existsSync(path.join(s.cwd, sk)), sk || 'no target file');
    if (kind === 'claude') step('Claude state hooks written', existsSync(path.join(s.cwd, '.claude', 'settings.local.json')));
    const ready = await until(s, () => s!.ready === true || s!.state === 'idle', 60000, r.log);
    step('booted (ready text or idle)', ready, s.ready === undefined ? 'no ready signal for this vendor' : `ready=${s.ready}`);
    const d1 = await until(s, () => s!.delivered >= 1, TIMEOUT, r.log);
    step('task 1 delivered (confirmed)', d1, `injected ${s.injected}, failed ${s.failedInjections.length}`);
    const f1 = d1 && await until(s, () => existsSync(file) && /phase-a-ok/.test(readFileSync(file, 'utf8')), TIMEOUT, r.log);
    step('task 1 done: file written', !!f1);
    if (!f1) {
      // where did it go? an agent that resolves the main repo instead of its worktree writes there
      const where = [s.cwd, repo, path.dirname(repo)].map(d => path.join(d, 'weft-check.txt')).filter(f => existsSync(f));
      r.fileFoundAt = where.length ? where : 'nowhere';
      try { r.gitStatus = { worktree: git(s.cwd, 'status', '--short'), main: git(repo, 'status', '--short') }; } catch {}
    }
    const i1 = f1 && await until(s, () => s!.state === 'idle', 90000, r.log);
    step('back to idle after task 1', !!i1, s.stateDetail);
    if (i1) {
      h.inject(s.id, TASK2, 'message');
      const d2 = await until(s, () => s!.delivered >= 2, TIMEOUT, r.log);
      step('follow-up message delivered', d2);
      const f2 = d2 && await until(s, () => /second-ok/.test(readFileSync(file, 'utf8')), TIMEOUT, r.log);
      step('follow-up done: file appended', !!f2);
    }
    if (profileHasHook(kind)) step('turn-state hook fired', existsSync(path.join(s.cwd, '.knots', 'state.json')), existsSync(path.join(s.cwd, '.knots', 'state.json')) ? readFileSync(path.join(s.cwd, '.knots', 'state.json'), 'utf8').slice(0, 120) : 'no .knots/state.json: hooks/notify did not run, terminal patterns were used');
    clearInterval(watch);
  } catch (e: any) { step('no crash', false, String(e?.stack || e?.message || e).split('\n').slice(0, 3).join(' | ')); }
  finally {
    if (s) { r.screenTail = tailOf(s, 30); r.stateFinal = { state: s.state, detail: s.stateDetail, ready: s.ready, injected: s.injected, delivered: s.delivered, failed: s.failedInjections }; h.kill(s.id); save(); }
    h.stop(); await sleep(800);
  }
}
const profileHasHook = (k: string) => k === 'claude' || k === 'codex';
/** `<cli> --version` with an 8 s cap. Some CLIs open their full UI instead and never exit; on Windows the
 *  grandchild keeps the pipe open, so a sync call would hang the run (what happened with kilo). */
function versionOf(bin: string): Promise<string> {
  return new Promise(res => {
    const win = /\.(cmd|bat)$/i.test(bin);
    let out = '', done = false;
    const p = spawn(win ? 'cmd.exe' : bin, win ? ['/c', bin, '--version'] : ['--version'], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    const end = (v: string) => { if (done) return; done = true; clearTimeout(t); if (p.exitCode === null && p.pid) { if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(p.pid), '/T', '/F'], { stdio: 'ignore' }); else p.kill('SIGKILL'); } res(v); };
    const t = setTimeout(() => end((out.trim().split('\n')[0] || 'unknown (no answer in 8 s)').slice(0, 80)), 8000);
    p.stdout?.on('data', d => { out += d; if (out.includes('\n')) end(out.trim().split('\n')[0].slice(0, 80)); });
    p.on('error', () => end('unknown'));
    p.on('exit', () => end((out.trim().split('\n')[0] || 'unknown').slice(0, 80)));
  });
}

/** Two agents, one relay: A builds the schema and commits, the lead (this script) marks it done, B is unblocked. */
async function testTeam(kinds: string[]) {
  const [ka, kb] = kinds; const t: any = { agents: kinds, steps: [] as Step[], log: [] as string[] }; report.team = t;
  deadline = Date.now() + 2 * AGENT_CAP;
  const t0 = Date.now(); const step = (name: string, ok: boolean, note?: string) => { t.steps.push({ name, ok, ms: Date.now() - t0, note }); save(); console.log(`  ${ok ? 'PASS' : 'FAIL'} team: ${name}${note ? ' (' + note + ')' : ''}`); return ok; };
  const { openDb } = await import('../src/db.ts'); const { Core } = await import('../src/core.ts'); const { createServer } = await import('../src/server.ts');
  const srv = createServer(new Core(openDb(':memory:'))); await new Promise<void>(r => srv.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  const call = async (tok: string, m: string, p: string, b?: any) => { const r = await fetch(url + '/api' + p, { method: m, headers: { 'content-type': 'application/json', authorization: 'Bearer ' + tok }, body: b ? JSON.stringify(b) : undefined }); return await r.json() as any; };
  const tok = (await call('', 'POST', '/signup', { name: 'lead' })).token;
  await call(tok, 'POST', '/projects', { name: 'Laptop Test' });
  await call(tok, 'POST', '/projects/laptop-test/prds', { body: '# Test\n## Phase 1\n- [schema] Write db/schema.sql with one table named orders (id, total). Commit it when done. @lead paths:db/** produces:schema\n## Phase 2\n- [api] Write api/orders.txt listing the columns of the orders table from db/schema.sql. Commit it when done. @lead needs:schema paths:api/**\n' });
  const h = new Harness({ server: url, token: tok, project: 'laptop-test', repos: [], outboxFile: path.join(RUN, 'team-ob.json'), workRoot: ROOT });
  h.on('log', (m: string) => t.log.push(m)); await h.start();
  const repo = mkRepo('team');
  let a: Session | undefined, b: Session | undefined;
  try {
    a = await h.spawn({ kind: ka, repo, slice: 'schema', task: 'schema' });
    b = await h.spawn({ kind: kb, repo, slice: 'api', task: 'api' });
    const both = await until(a, () => a!.delivered >= 1, TIMEOUT, t.log) && await until(b, () => b!.delivered >= 1, TIMEOUT, t.log);
    step('both briefs delivered', !!both);
    const board = async () => (await call(tok, 'GET', '/projects/laptop-test/board')).tasks;
    let review = false; const tw = Date.now();
    while (!review && Date.now() - tw < TIMEOUT) { if (a.state === 'needs-you') await until(a, () => false, 1, t.log); review = (await board()).find((x: any) => x.key === 'schema')?.status === 'review'; await sleep(1000); }
    step(`${ka} committed the schema (task moved to review)`, review);
    if (review) {
      await call(tok, 'PATCH', '/projects/laptop-test/tasks/schema', { status: 'done' });
      const unb = await until(b, () => /unblocked|schema/i.test(stripAnsi(b!.buffer).slice(-20000)) && b!.delivered >= 2, TIMEOUT, t.log);
      step(`${kb} received the unblock message`, unb);
      let done = false; const tw2 = Date.now();
      while (!done && Date.now() - tw2 < TIMEOUT) { if (b.state === 'needs-you') await until(b, () => false, 1, t.log); done = existsSync(path.join(b.cwd, 'api', 'orders.txt')); await sleep(1000); }
      step(`${kb} built on the schema`, done);
    }
  } catch (e: any) { step('no crash', false, String(e?.stack || e?.message || e).split('\n').slice(0, 3).join(' | ')); }
  finally { for (const s of [a, b]) if (s) { t[s.kind + 'Tail'] = tailOf(s, 20); if ((s as any).__stoppedAt) t.stoppedAt = `${s.kind}: ${(s as any).__stoppedAt}`; h.kill(s.id); } h.stop(); srv.close(); save(); }
}

ensureSlots(ROOT, 5);
report.workRoot = ROOT;
console.log(`Weft laptop test: ${AGENTS.join(', ')}${TEAM ? ' + team ' + TEAM : ' + team flow with the first two that pass'}. Terminal backend: ${ptyAvailable() ? 'node-pty' : 'PIPES (node-pty missing: run npm ci first)'}`);
console.log(`Worktrees: ${ROOT}\\slot-1..slot-5 (trust them once first: docs/trust-once.md).`);
if (!INTERACTIVE) console.log('No console attached (stdin is not a terminal): agent dialogs will be recorded, not answered, and that agent will stop. To answer them, run this in a normal terminal window.');
for (const k of AGENTS) { console.log(`\n== ${k}`); await testAgent(k); }
const passed = report.agents.filter((a: any) => a.steps.length && a.steps.every((s: Step) => s.ok)).map((a: any) => a.kind);
const pair = TEAM ? TEAM.split(',').map(s => s.trim()).slice(0, 2) : passed.slice(0, 2);
if (pair.length === 2) { console.log(`\n== team flow ${pair.join(',')}`); await testTeam(pair); }
else { const reason = `needs two agents that passed every solo step; passed: ${passed.join(', ') || 'none'}`; console.log(`\n== team flow skipped: ${reason}`); report.team = { skipped: true, reason, passed }; save(); }
cleanup();
if (report.cleanup) console.log(`Cleanup: node.exe before ${report.cleanup.nodeBefore}, after ${report.cleanup.nodeAfter}, swept from temp folders ${report.cleanup.sweptByTempPath}`);
finish('done');
rl?.close(); process.exit(0);
