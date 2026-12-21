import { readFileSync, existsSync, watch as fsWatch } from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { api, loadCfg, saveGlobal, saveLocal, proj, toRel, findRoot, type Cfg } from './client.ts';
import { ADAPTERS, installAdapter, installGitHooks, syncProject } from './adapters.ts';
import { runHook } from './hook.ts';
import { runMcp } from './mcp.ts';

const argv = process.argv.slice(2);
const flags: Record<string, string | true> = {};
const pos: string[] = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a.startsWith('--')) { const [k, v] = a.slice(2).split('='); if (v !== undefined) flags[k] = v; else if (argv[i + 1] && !argv[i + 1].startsWith('--')) flags[k] = argv[++i]; else flags[k] = true; }
  else pos.push(a);
}
const json = !!flags.json;
const f = (k: string) => (typeof flags[k] === 'string' ? flags[k] as string : undefined);
const say = (...a: any[]) => console.log(...a);
const die = (m: string): never => { console.error('knots: ' + m); process.exit(1); };
const readArg = (v?: string) => v === '-' ? readFileSync(0, 'utf8') : v && existsSync(v) ? readFileSync(v, 'utf8') : v ?? '';

const HELP = `knots — project-based coordination for teams of coding agents

Desktop harness (primary)
  knots app [--relay]                  start the Knots harness + UI (--relay also runs a relay for solo/LAN use)

Setup (optional CLI)
  knots server                         run the relay + dashboard (PORT, KNOTS_DB)
  knots signup <name> [--server URL]   create your account (saves token to ~/.knots)
  knots project create <name> | list | invite | join <code>
  knots init --project <slug> [--mcp] [--kind claude|codex|hermes|kilo|opencode|ollama|cursor|kiro|gemini|generic]
             [--name agent-name] [--role coder|router|schema|reviewer|bot]
  knots worktree create <slice> [--kind K] [--name you/claude-2] [--task key] [--base main]
                                       new git worktree + branch + its own agent instance (1 human : N agents)
  knots agents | detect | adapters     your agents and status · installed agent CLIs · how each is wired
  knots sync                           pull project rules/skills/tools/files into this repo
  knots rule|skill|tool|file|setting put <name> <file|->   project-scoped config

Work
  knots prd submit <file.md>           split a PRD into tasks (see docs for the task-line format)
  knots board                          phases, owners, who is blocked on whom
  knots task <key> start|done|review|block "why"|assign <who>
  knots send bug|feature|question "text" [--path p] [--task k] [--to who]
  knots inbox | knots answer <msg-id> "text"
  knots claim <paths…> | release | check <path>
  knots watch                          fallback for agents without hooks: report edits from the filesystem
  knots mcp | knots hook …             (called by agents)  knots doctor`;

async function main() {
  const [cmd, sub, ...rest] = pos;
  if (cmd === 'mcp') return runMcp();
  if (cmd === 'mcp-control') return (await import('./mcp-control.ts')).runControlMcp();
  if (cmd === 'hook') return runHook([sub, rest[0]]);
  if (!cmd || cmd === 'help' || flags.help) return say(HELP);
  if (cmd === 'server') { process.env.PORT ||= f('port') || '4747'; process.env.KNOTS_DB ||= f('db') || path.join(process.cwd(), 'knots.db'); (await import('./server.ts')).startServer(); return; }

  if (cmd === 'app') {
    const { Harness, installCrashGuards } = await import('./harness/harness.ts'); const hs = await import('./harness/server.ts');
    installCrashGuards();
    const hc = hs.loadHarnessCfg(); if (f('server')) hc.server = f('server')!.replace(/\/$/, '');
    if (flags.relay) { // solo / LAN mode: run the relay inside this process
      process.env.KNOTS_DB ||= path.join(path.dirname(hs.harnessConfigPath()), 'relay.db'); process.env.PORT ||= '4747';
      (await import('./server.ts')).startServer(); hc.server ||= 'http://localhost:4747'; if (!hc.server.includes('localhost') && !hc.server.includes('127.0.0.1')) hc.server = 'http://localhost:4747';
    }
    const h = new Harness(hc); h.on('log', (m: string) => console.log('[knots]', m)); h.on('config', () => hs.saveHarnessCfg(hc));
    await h.start();
    const srv = hs.createHarnessServer(h, { port: +(f('port') || 4748) }); const port = await srv.listen();
    const url = `http://127.0.0.1:${port}/#k=${srv.key}`;
    say(`Knots is running. Open ${url}\n(the key in the URL protects your local sessions; keep it private)`);
    if (!flags['no-open']) { try { const { spawn } = await import('node:child_process'); const o = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]]; spawn(o[0] as string, o[1] as string[], { stdio: 'ignore', detached: true }).unref(); } catch {} }
    const end = () => { h.stop(); process.exit(0); };
    for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK', 'SIGHUP'] as const) process.on(sig, end);
    process.on('exit', () => { try { h.stop(); } catch {} });
    await new Promise(() => {}); return;
  }

  const cfg = loadCfg();
  if (f('server')) cfg.server = f('server')!.replace(/\/$/, '');

  if (cmd === 'signup') {
    if (!sub) die('usage: knots signup <name>');
    const r = await api(cfg, 'POST', '/signup', { name: sub });
    saveGlobal({ server: cfg.server, token: r.token, user: r.user.name });
    return say(`Welcome ${r.user.name}. Token saved to ~/.knots/config.json (server ${cfg.server}).`);
  }
  if (cmd === 'login') { if (!f('token')) die('usage: knots login --server URL --token T'); saveGlobal({ server: cfg.server, token: f('token') }); return say('saved'); }

  if (cmd === 'adapters') { for (const [k, v] of Object.entries(ADAPTERS)) say(`${k.padEnd(9)} ${v.hooks.padEnd(8)} ${v.note}`); return; }

  if (cmd === 'project') {
    if (sub === 'create') { const p = await api(cfg, 'POST', '/projects', { name: rest.join(' ') }); return say(`Created project "${p.name}" (slug: ${p.slug}). Next: knots init --project ${p.slug}`); }
    if (sub === 'list') { for (const p of await api(cfg, 'GET', '/projects')) say(`${p.slug.padEnd(24)} ${p.role.padEnd(7)} ${p.name}`); return; }
    if (sub === 'invite') { const r = await api(cfg, 'POST', `${proj(cfg)}/invites`, {}); return say(`Invite code: ${r.code}\nTeammate runs: knots signup <name> --server ${cfg.server} && knots join ${r.code}`); }
    if (sub === 'join') return joinCmd(cfg, rest[0]);
  }
  if (cmd === 'join') return joinCmd(cfg, sub);

  if (cmd === 'init') {
    const slug = f('project') || cfg.project; if (!slug) die('usage: knots init --project <slug>');
    const kind = f('kind') || 'claude'; if (!ADAPTERS[kind]) die(`unknown kind; one of: ${Object.keys(ADAPTERS).join(', ')}`);
    let root = process.cwd();
    try { root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch {}
    const me = await api(cfg, 'GET', '/me');
    const branch = (() => { try { return execFileSync('git', ['branch', '--show-current'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; } })();
    const a = await api(cfg, 'POST', `/projects/${slug}/agents`, { name: f('name'), kind, role: f('role') || 'coder', worktree: root, branch, model_label: f('model') });
    saveLocal(root, { server: cfg.server, project: slug });
    saveLocal(root, { agent: a.name, kind }, 'local.json');
    const c2 = { ...cfg, project: slug, agent: a.name, root };
    say(`Registered agent "${a.name}" (${kind}/${a.role}) in project ${slug}.`);
    for (const n of installAdapter(kind, root, !!flags.mcp)) say('  ' + n);
    for (const n of installGitHooks(root)) say('  ' + n);
    for (const n of await syncProject(c2)) say('  ' + n);
    return say('Done. Run `knots doctor` to verify.');
  }
  if (cmd === 'sync') { for (const n of await syncProject(cfg)) say(n); return; }

  if (['rule', 'skill', 'tool', 'file', 'setting'].includes(cmd)) {
    if (sub === 'put') { const [name, src] = rest; if (!name) die(`usage: knots ${cmd} put <name> <file|->`); return say(JSON.stringify(await api(cfg, 'PUT', `${proj(cfg)}/assets/${cmd}/${encodeURIComponent(name)}`, { content: readArg(src) }))); }
    if (sub === 'list') { for (const a of await api(cfg, 'GET', `${proj(cfg)}/assets/${cmd}`)) say(`${a.name} v${a.version} (${a.updated_by})`); return; }
    if (sub === 'rm') { await api(cfg, 'DELETE', `${proj(cfg)}/assets/${cmd}/${encodeURIComponent(rest[0])}`); return say('removed'); }
  }

  if (cmd === 'prd' && sub === 'submit') {
    const r = await api(cfg, 'POST', `${proj(cfg)}/prds`, { body: readArg(rest[0]), title: f('title') });
    say(`PRD "${r.title}" → ${r.tasks.length} tasks.`); r.notes.forEach((n: string) => say('  note: ' + n)); return board(cfg);
  }
  if (cmd === 'board') return board(cfg);
  if (cmd === 'task') {
    const key = sub, action = rest[0]; if (!key || !action) die('usage: knots task <key> start|done|review|block "why"|assign <who>');
    const body: any = action === 'assign' ? { owner: rest[1] } : { status: ({ start: 'in_progress', done: 'done', review: 'review', block: 'blocked', todo: 'todo' } as any)[action], reason: rest[1], force: !!flags.force };
    if (!action || (action !== 'assign' && !body.status)) die('unknown action');
    const t = await api(cfg, 'PATCH', `${proj(cfg)}/tasks/${key}`, body); return say(`${t.key}: ${t.state}${t.owner ? ' · ' + t.owner : ''}`);
  }
  if (cmd === 'send') {
    const kind = sub; const text = rest.join(' '); if (!['bug', 'feature', 'question', 'handoff', 'note'].includes(kind) || !text) die('usage: knots send bug|feature|question "text" [--path p] [--task k] [--to who]');
    const r = await api(cfg, 'POST', `${proj(cfg)}/messages`, { kind, subject: text.slice(0, 100), body: text, path: f('path'), task: f('task'), to: f('to'), from_agent: cfg.agent });
    return say(`Routed to ${r.routed_to || 'nobody (no owner)'} — ${r.reason}`);
  }
  if (cmd === 'inbox') {
    if (!cfg.agent) die('run knots init first'); const m = await api(cfg, 'GET', `${proj(cfg)}/inbox?agent=${encodeURIComponent(cfg.agent)}&mark=${flags.peek ? 0 : 1}`);
    if (json) return say(JSON.stringify(m)); if (!m.length) return say('Inbox empty.'); for (const x of m) say(`(${x.id}) [${x.kind}] from ${x.from}: ${x.subject}\n   ${x.body}`); return;
  }
  if (cmd === 'answer') { const r = await api(cfg, 'POST', `${proj(cfg)}/messages/${sub}/answer`, { body: rest.join(' '), from_agent: cfg.agent }); return say('Sent to ' + r.routed_to); }
  if (cmd === 'claim') { await api(cfg, 'POST', `${proj(cfg)}/claims`, { agent: cfg.agent, paths: [sub, ...rest].filter(Boolean).map(x => toRel(cfg, x)), reason: f('reason') }); return say('claimed'); }
  if (cmd === 'release') { await api(cfg, 'POST', `${proj(cfg)}/release`, { agent: cfg.agent, paths: [sub, ...rest].filter(Boolean).map(x => toRel(cfg, x)) }); return say('released'); }
  if (cmd === 'check') { const r = await api(cfg, 'POST', `${proj(cfg)}/check`, { agent: cfg.agent, path: toRel(cfg, sub) }); return say(json ? JSON.stringify(r) : `${r.decision}${r.message ? ': ' + r.message : ''}`); }
  if (cmd === 'plan') { const r = await api(cfg, 'POST', `${proj(cfg)}/plan`, { tasks: JSON.parse(readArg(sub)) }); return say(`created ${r.length} tasks`); }
  if (cmd === 'detect') { for (const k of ['claude', 'codex', 'opencode', 'kilo', 'hermes', 'ollama', 'cursor-agent', 'gemini', 'kiro-cli']) { let p = ''; try { p = execFileSync(process.platform === 'win32' ? 'where' : 'which', [k], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split('\n')[0].trim(); } catch {} say(`${p ? '✔' : '·'} ${k.padEnd(13)} ${p}`); } return; }
  if (cmd === 'agents') { const o = await api(cfg, 'GET', proj(cfg)); if (json) return say(JSON.stringify(o.agents)); for (const a of o.agents) say(`${a.status === 'online' ? '●' : a.status === 'idle' ? '◐' : '○'} ${a.name.padEnd(22)} ${a.kind.padEnd(9)} ${a.role.padEnd(8)} ${a.branch || ''}  ${a.worktree || ''}`); return; }
  if (cmd === 'worktree') {
    if (sub === 'list') { say(execFileSync('git', ['worktree', 'list'], { cwd: cfg.root, encoding: 'utf8' })); return; }
    if (sub !== 'create' || !rest[0]) die('usage: knots worktree create <slice> [--kind claude] [--name you/claude-2] [--base main]');
    const slice = rest[0].replace(/[^\w.-]/g, '-'), kind = f('kind') || 'claude';
    const me = await api(cfg, 'GET', '/me');
    const branch = f('branch') || `knots/${me.user.name}/${slice}`;
    const dir = path.resolve(f('dir') || path.join(path.dirname(cfg.root), `${path.basename(cfg.root)}--${slice}`));
    execFileSync('git', ['worktree', 'add', '-b', branch, dir, ...(f('base') ? [f('base')!] : [])], { cwd: cfg.root, stdio: 'inherit' });
    const a = await api(cfg, 'POST', `${proj(cfg)}/agents`, { name: f('name'), kind, role: f('role') || 'coder', worktree: dir, branch, model_label: f('model') });
    saveLocal(dir, { server: cfg.server, project: cfg.project });
    saveLocal(dir, { agent: a.name, kind }, 'local.json');
    for (const n of installAdapter(kind, dir, !!flags.mcp)) say('  ' + n);
    for (const n of installGitHooks(dir)) say('  ' + n);
    await syncProject({ ...cfg, root: dir, agent: a.name });
    if (f('task')) await api(cfg, 'PATCH', `${proj(cfg)}/tasks/${f('task')}`, { owner: a.name }).catch((e: any) => say('  could not assign task: ' + e.message));
    return say(`Agent ${a.name} (${kind}) ready on branch ${branch}\n  cd ${dir} && ${kind}`);
  }
  if (cmd === 'watch') return watchCmd(cfg);
  if (cmd === 'doctor') return doctor(cfg);
  say(HELP);
}

async function joinCmd(cfg: Cfg, code?: string) { if (!code) die('usage: knots join <code>'); const p = await api(cfg, 'POST', '/join', { code }); say(`Joined "${p.name}". Next: cd <repo> && knots init --project ${p.slug} --kind <your agent>`); }

async function board(cfg: Cfg) {
  const b = await api(cfg, 'GET', `${proj(cfg)}/board`);
  if (json) return say(JSON.stringify(b));
  const icon: any = { done: '✔', in_progress: '▶', review: '◉', ready: '○', blocked: '⛔', todo: '○', cancelled: '✖' };
  say(`\n${b.summary.done}/${b.summary.total} done · ${b.summary.in_progress} in progress · ${b.summary.ready} ready · ${b.summary.blocked} blocked`);
  for (const ph of b.phases) {
    say(`\nPhase ${ph.phase}`);
    for (const t of ph.tasks) {
      say(`  ${icon[t.state] || '?'} ${t.key.padEnd(18)} ${(t.owner || 'unassigned').padEnd(14)} ${t.title}`);
      if (t.blocked_by.length) say(`      waiting on ${t.blocked_by.map((x: any) => `${x.key} (${x.owner || 'unassigned'}${x.via !== 'after' ? ', provides ' + x.via : ''})`).join(', ')}`);
      if (t.blocked_reason) say(`      blocked: ${t.blocked_reason}`);
      if (t.unblocks.length && t.state !== 'done') say(`      unblocks ${t.unblocks.map((x: any) => `${x.key} (${x.owner || '?'})`).join(', ')}`);
    }
  }
  if (b.claims.length) { say('\nLive claims'); for (const c of b.claims) say(`  ${c.agent} → ${c.path}`); }
}

async function watchCmd(cfg: Cfg) {
  if (!cfg.agent) die('run knots init first');
  const root = cfg.root; const last = new Map<string, number>();
  say(`watching ${root} as ${cfg.agent} (Ctrl-C to stop)`);
  fsWatch(root, { recursive: true }, async (_e, name) => {
    if (!name || /(^|[\\/])(\.git|node_modules|\.knots|dist|build|\.next|target)([\\/]|$)/.test(name)) return;
    const rel = name.split(path.sep).join('/'); const t = Date.now();
    if ((last.get(rel) || 0) > t - 2000) return; last.set(rel, t);
    try {
      const r = await api(cfg, 'POST', `${proj(cfg)}/check`, { agent: cfg.agent, path: rel }, 3000);
      if (r.decision !== 'allow') console.error(`⚠ ${rel}: ${r.message}`);
      await api(cfg, 'POST', `${proj(cfg)}/claims`, { agent: cfg.agent, paths: [rel], ttl: 600 }); await api(cfg, 'POST', `${proj(cfg)}/touch`, { agent: cfg.agent, path: rel });
    } catch (e: any) { console.error('knots watch:', e.message); }
  });
  setInterval(() => api(cfg, 'POST', `${proj(cfg)}/agents/${encodeURIComponent(cfg.agent!)}/heartbeat`, {}).catch(() => {}), 60000);
  await new Promise(() => {});
}

async function doctor(cfg: Cfg) {
  const ok = (b: boolean, m: string) => say(`${b ? '✔' : '✖'} ${m}`);
  ok(!!cfg.token, `logged in (server ${cfg.server})`);
  try { const h = await fetch(cfg.server + '/healthz'); ok(h.ok, 'relay reachable'); } catch { ok(false, 'relay unreachable'); return; }
  try { const me = await api(cfg, 'GET', '/me'); ok(true, `user ${me.user.name}`); } catch (e: any) { ok(false, 'auth: ' + e.message); return; }
  ok(!!cfg.project, `project ${cfg.project || '(run knots init)'}  agent ${cfg.agent || '-'}`);
  if (cfg.project && cfg.agent) { const t0 = Date.now(); try { await api(cfg, 'POST', `${proj(cfg)}/check`, { agent: cfg.agent, path: '.doctor' }); ok(true, `hook round-trip ${Date.now() - t0}ms`); } catch (e: any) { ok(false, 'check failed: ' + e.message); } }
  ok(existsSync(path.join(cfg.root, '.git', 'hooks', 'pre-push')) && readFileSync(path.join(cfg.root, '.git', 'hooks', 'pre-push'), 'utf8').includes('knots'), 'git pre-push hook installed');
}

main().catch(e => die(e.message));
