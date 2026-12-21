// "Weft control" MCP server: lets another agent, a chat bot or any MCP client drive this laptop's Weft.
// It talks to the local harness with a *scoped* key: it can never change settings, approve a request, connect GitHub or read secrets.
// What it may do is set by the owner in Settings (off | read | write); the harness enforces it, not this file.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { homedir } from 'node:os';
import { serveStdio } from './mcp.ts';

const S = (props: any, required: string[] = []) => ({ type: 'object', properties: props, required });
const str = (d: string) => ({ type: 'string', description: d });
export const CONTROL_TOOLS = [
  { name: 'weft_status', description: 'Weft overview: connected project, running agent sessions with their state (working/idle/needs-you), and the control mode granted to you.', inputSchema: S({}) },
  { name: 'weft_board', description: 'The team board: tasks by phase, blocked-on, owners, collisions.', inputSchema: S({}) },
  { name: 'weft_launch_agent', description: 'Start a coding agent in its own git worktree. kind: claude|codex|opencode|kilo|hermes|gemini|ollama|<custom>. Give a task key from the board so it receives the scoped brief. Needs write mode.', inputSchema: S({ kind: str('agent kind'), repo: str('absolute path of a registered repo (optional if there is exactly one)'), task: str('task key (optional)'), slice: str('worktree/branch name (optional)'), prompt: str('extra instructions (optional)') }, ['kind']) },
  { name: 'weft_send_to_agent', description: 'Queue text for a running agent session; it is typed in when the agent is idle (never into a permission prompt). Needs write mode.', inputSchema: S({ session: str('session id from weft_status'), text: str('what to tell the agent') }, ['session', 'text']) },
  { name: 'weft_stop_agent', description: 'Stop an agent session (its worktree and uncommitted work are kept). Needs write mode.', inputSchema: S({ session: str('session id') }, ['session']) },
  { name: 'weft_submit_prd', description: 'Submit a PRD in Weft task format (see docs/GUIDE.md) to create owned, dependency-linked tasks. Needs write mode.', inputSchema: S({ prd: str('markdown PRD with [key] task lines'), title: str('title (optional)') }, ['prd']) },
  { name: 'weft_task_status', description: 'Set a task status: in_progress|review|done|blocked. Needs write mode.', inputSchema: S({ task: str('task key'), status: str('new status') }, ['task', 'status']) },
  { name: 'weft_open_pr', description: 'Push a session\'s branch and open a GitHub pull request (GitHub must be connected by the owner). Needs write mode.', inputSchema: S({ session: str('session id'), title: str('PR title') }, ['session']) },
  { name: 'weft_tools', description: 'List the tools of an MCP server the owner registered in Weft (Jira, Linear, Figma...). Weft proxies them.', inputSchema: S({ server: str('registered MCP server name') }, ['server']) },
  { name: 'weft_call_tool', description: 'Call a tool on a registered MCP server through Weft. Read-risk servers run immediately; anything else returns an approval id and waits for the human to click Approve. Poll with weft_approval.', inputSchema: S({ server: str('registered server'), tool: str('tool name'), arguments: { type: 'object' } }, ['server', 'tool']) },
  { name: 'weft_approval', description: 'Check the result of a pending tool-call approval.', inputSchema: S({ id: str('approval id') }, ['id']) },
];
export function controlCfg() {
  if (process.env.WEFT_CONTROL_URL && process.env.WEFT_CONTROL_KEY) return { url: process.env.WEFT_CONTROL_URL, key: process.env.WEFT_CONTROL_KEY };
  const f = path.join(process.env.KNOTS_HOME || path.join(homedir(), '.knots'), 'control.json');
  try { return JSON.parse(readFileSync(f, 'utf8')); } catch { throw new Error('Weft is not running (no control.json). Start the Weft app first.'); }
}
export async function callControl(cfg: { url: string; key: string }, name: string, a: any): Promise<string> {
  const rq = async (m: string, p: string, b?: any) => { const r = await fetch(cfg.url + p, { method: m, headers: { 'x-knots-key': cfg.key, 'content-type': 'application/json' }, body: b === undefined ? undefined : JSON.stringify(b), signal: AbortSignal.timeout(60000) }); const j: any = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error || `Weft HTTP ${r.status}`); return j; };
  const out = (x: any) => JSON.stringify(x, null, 1);
  const st = async () => rq('GET', '/rt/status');
  switch (name) {
    case 'weft_status': { const [s, l] = await Promise.all([st(), rq('GET', '/rt/sessions')]); return out({ project: s.project, user: s.user, repos: s.repos.map((r: any) => r.path), control: s.control, sessions: l.map((x: any) => ({ id: x.id, name: x.name, kind: x.kind, state: x.state, detail: x.detail, task: x.task, branch: x.branch })) }); }
    case 'weft_board': { const s = await st(); const b = await rq('GET', `/api/projects/${s.project}/board`); return out({ summary: b.summary, tasks: b.tasks.map((t: any) => ({ key: t.key, title: t.title, state: t.state, owner: t.owner, phase: t.phase, blocked_by: t.blocked_by })), collisions: b.collisions }); }
    case 'weft_launch_agent': { const s = await st(); const r = await rq('POST', '/rt/sessions', { kind: a.kind, repo: a.repo || (s.repos.length === 1 ? s.repos[0].path : undefined), task: a.task, slice: a.slice || a.task, prompt: a.prompt }); return out({ id: r.id, name: r.name, branch: r.branch }); }
    case 'weft_send_to_agent': return out(await rq('POST', `/rt/sessions/${encodeURIComponent(a.session)}/inject`, { text: String(a.text) }));
    case 'weft_stop_agent': return out(await rq('DELETE', `/rt/sessions/${encodeURIComponent(a.session)}`));
    case 'weft_submit_prd': { const s = await st(); return out(await rq('POST', `/api/projects/${s.project}/prds`, { title: a.title || 'PRD', body: a.prd })); }
    case 'weft_task_status': { const s = await st(); return out(await rq('PATCH', `/api/projects/${s.project}/tasks/${encodeURIComponent(a.task)}`, { status: a.status })); }
    case 'weft_open_pr': return out(await rq('POST', `/rt/sessions/${encodeURIComponent(a.session)}/pr`, { title: a.title }));
    case 'weft_tools': return out(await rq('GET', `/rt/gateway/${encodeURIComponent(a.server)}/tools`));
    case 'weft_call_tool': return out(await rq('POST', '/rt/gateway/call', { server: a.server, tool: a.tool, arguments: a.arguments || {} }));
    case 'weft_approval': return out(await rq('GET', `/rt/gateway/approvals/${encodeURIComponent(a.id)}`));
  }
  throw new Error('unknown tool ' + name);
}
export const runControlMcp = () => serveStdio('weft-control', CONTROL_TOOLS, (n, a) => callControl(controlCfg(), n, a));
