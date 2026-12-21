import { loadCfg, api, proj } from './client.ts';
import { renderContext } from './hook.ts';

const S = (props: any, required: string[] = []) => ({ type: 'object', properties: props, required });
const str = (d: string) => ({ type: 'string', description: d });

const TOOLS = [
  { name: 'knots_board', description: 'Show the team board: tasks by phase, who is blocked on whom, live file claims. Check this before starting work.', inputSchema: S({}) },
  { name: 'knots_inbox', description: 'Read messages routed to you (assignments, bug reports, feature requests, questions about code you wrote, unblock notices).', inputSchema: S({}) },
  { name: 'knots_check_overlap', description: 'Check whether a teammate agent is editing a file (or owns it via a task) before you edit it.', inputSchema: S({ path: str('repo-relative path') }, ['path']) },
  { name: 'knots_claim_files', description: 'Claim files you are about to edit so teammates\' agents see it. Leases expire after 15 minutes.', inputSchema: S({ paths: { type: 'array', items: { type: 'string' } }, reason: str('what you are doing') }, ['paths']) },
  { name: 'knots_release_files', description: 'Release your file claims when done.', inputSchema: S({ paths: { type: 'array', items: { type: 'string' } } }) },
  { name: 'knots_task_update', description: 'Update a task: status in_progress|review|done|blocked. Marking done unblocks dependents and notifies their owners. Use blocked with a reason when you are waiting on something.', inputSchema: S({ task: str('task key'), status: str('in_progress|review|done|blocked|todo'), reason: str('why blocked') }, ['task', 'status']) },
  { name: 'knots_send', description: 'Send a bug report, feature request, question or handoff. It is auto-routed to the agent responsible (task owner, path owner, last editor, router). Give `path` or `task` when you can; use `to` to address someone directly.', inputSchema: S({ kind: str('bug|feature|question|handoff|note'), subject: str('short title'), body: str('details'), path: str('file the issue is about'), task: str('task key'), to: str('agent or person name') }, ['kind', 'subject']) },
  { name: 'knots_answer', description: 'Answer a message from your inbox (e.g. a question about code you built).', inputSchema: S({ id: str('message id'), body: str('your answer') }, ['id', 'body']) },
  { name: 'knots_submit_plan', description: 'Router agents: split a PRD into tasks with owners, phases and dependencies. Each task: {key,title,owner,phase,paths[],after[],needs[],produces[]}. `needs`/`produces` name artifacts (e.g. schema) so waiting is shown to everyone.', inputSchema: S({ tasks: { type: 'array', items: { type: 'object' } } }, ['tasks']) },
  { name: 'knots_rules', description: 'Read the project\'s shared rules, skills and settings.', inputSchema: S({}) },
];

async function call(name: string, a: any): Promise<string> {
  const cfg = loadCfg();
  const P = proj(cfg);
  switch (name) {
    case 'knots_board': { const b = await api(cfg, 'GET', `${P}/board`); return JSON.stringify({ summary: b.summary, phases: b.phases.map((ph: any) => ({ phase: ph.phase, tasks: ph.tasks.map((t: any) => ({ key: t.key, title: t.title, state: t.state, owner: t.owner, waiting_on: t.blocked_by.map((x: any) => `${x.key}(${x.owner})`), others_waiting_on_this: t.unblocks.map((x: any) => `${x.key}(${x.owner})`) })) })), claims: b.claims.map((c: any) => `${c.agent}: ${c.path}`) }, null, 1); }
    case 'knots_inbox': { const m = await api(cfg, 'GET', `${P}/inbox?agent=${encodeURIComponent(cfg.agent!)}&mark=1`); return m.length ? JSON.stringify(m, null, 1) : 'Inbox empty.'; }
    case 'knots_check_overlap': return JSON.stringify(await api(cfg, 'POST', `${P}/check`, { agent: cfg.agent, path: a.path }));
    case 'knots_claim_files': return JSON.stringify(await api(cfg, 'POST', `${P}/claims`, { agent: cfg.agent, paths: a.paths, reason: a.reason }));
    case 'knots_release_files': return JSON.stringify(await api(cfg, 'POST', `${P}/release`, { agent: cfg.agent, paths: a.paths }));
    case 'knots_task_update': return JSON.stringify(await api(cfg, 'PATCH', `${P}/tasks/${a.task}`, { status: a.status, reason: a.reason }));
    case 'knots_send': return JSON.stringify(await api(cfg, 'POST', `${P}/messages`, { ...a, from_agent: cfg.agent }));
    case 'knots_answer': return JSON.stringify(await api(cfg, 'POST', `${P}/messages/${a.id}/answer`, { body: a.body, from_agent: cfg.agent }));
    case 'knots_submit_plan': return JSON.stringify(await api(cfg, 'POST', `${P}/plan`, { tasks: a.tasks }));
    case 'knots_rules': { const as = await api(cfg, 'GET', `${P}/assets`); return as.filter((x: any) => ['rule', 'skill', 'setting'].includes(x.kind)).map((x: any) => `## ${x.kind}: ${x.name}\n${x.content}`).join('\n\n') || 'No shared rules yet.'; }
  }
  throw new Error('unknown tool ' + name);
}

/** Minimal MCP stdio server (newline-delimited JSON-RPC). Works with any MCP client: Claude Code, Codex, Hermes, Kilo, OpenCode, Cursor... */
export function runMcp() { return serveStdio('knots', TOOLS, call); }
export function serveStdio(serverName: string, TOOLS: any[], call: (n: string, a: any) => Promise<string>) {
  let buf = '';
  const send = (o: any) => process.stdout.write(JSON.stringify(o) + '\n');
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', async (d: string) => {
    buf += d;
    let i: number;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line) continue;
      let msg: any; try { msg = JSON.parse(line); } catch { continue; }
      if (msg.id === undefined) continue; // notification
      try {
        if (msg.method === 'initialize') send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: msg.params?.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: serverName, version: '0.1.0' } } });
        else if (msg.method === 'ping') send({ jsonrpc: '2.0', id: msg.id, result: {} });
        else if (msg.method === 'tools/list') send({ jsonrpc: '2.0', id: msg.id, result: { tools: TOOLS } });
        else if (msg.method === 'tools/call') {
          try { const text = await call(msg.params.name, msg.params.arguments || {}); send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text }] } }); }
          catch (e: any) { send({ jsonrpc: '2.0', id: msg.id, result: { isError: true, content: [{ type: 'text', text: `Knots error: ${e.message}` }] } }); }
        } else send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'method not found' } });
      } catch (e: any) { send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: e.message } }); }
    }
  });
}
