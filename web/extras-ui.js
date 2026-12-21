'use strict';
// Settings pieces ported from the Windows build: behaviour toggles, custom agents, tool gateway, GitHub token, Slack/control, notifications.
let PR = { reduceMotion: false, density: 'comfortable', notify: true, defaultAgent: 'claude', controlMode: 'off', confirmKill: true, autoBrief: true };
function applyExtra() { const r = document.documentElement; r.dataset.motion = PR.reduceMotion ? 'off' : 'on'; r.dataset.density = PR.density; }
const savePrefs = async patch => { PR = { ...PR, ...patch }; applyExtra(); try { PR = { ...PR, ...(await rt('PUT', '/rt/prefs', patch)) }; applyExtra(); } catch (e) { toast(e.message); } };
(async () => { try { await new Promise(r => setTimeout(r, 400)); if (typeof KEY !== 'undefined' && KEY) { PR = { ...PR, ...(await rt('GET', '/rt/prefs')) }; applyExtra(); } } catch {} })();
// ---------- notifications when an agent needs you
const last = new Map();
setInterval(() => {
  if (typeof S === 'undefined' || !S.sessions) return;
  let need = 0;
  for (const s of S.sessions) { if (s.state === 'needs-you') need++; if (last.get(s.id) !== 'needs-you' && s.state === 'needs-you' && last.has(s.id) && PR.notify && document.hidden && 'Notification' in window && Notification.permission === 'granted') new Notification(`${s.name} needs you`, { body: s.detail || 'An agent is waiting for your input.', tag: s.id }); last.set(s.id, s.state); }
  const base = document.title.replace(/^\(\d+\) /, ''); document.title = need ? `(${need}) ${base}` : base;
}, 1500);

const sw = (label, desc, key) => { const i = h('input', { type: 'checkbox', role: 'switch', id: 'sw-' + key }); i.checked = !!PR[key]; i.onchange = () => savePrefs({ [key]: i.checked }); return h('label', { class: 'setrow', for: 'sw-' + key }, h('span', {}, h('b', {}, label), h('span', { class: 'mut' }, desc)), i); };
const sel = (label, desc, key, opts) => { const s = h('select', { 'aria-label': label }, ...opts.map(([v, l]) => h('option', { value: v }, l))); s.value = PR[key]; s.onchange = () => savePrefs({ [key]: s.value }); return h('label', { class: 'setrow' }, h('span', {}, h('b', {}, label), h('span', { class: 'mut' }, desc)), s); };
function pxGeneral(b) {
  b.append(h('div', { class: 'card' }, h('h3', {}, 'Display'),
    
    sel('Density', 'Compact fits more agents and tasks on screen.', 'density', [['comfortable', 'Comfortable'], ['compact', 'Compact']]),
    sw('Reduce motion', 'Turns off animations and the hover glow. Also follows your OS setting.', 'reduceMotion')),
  h('div', { class: 'card' }, h('h3', {}, 'Behaviour'),
    sw('Type each agent its brief automatically', 'Weft pastes the task, rules and contracts when the agent is ready. Turn off to paste it yourself.', 'autoBrief'),
    sw('Confirm before stopping an agent', 'Stopping ends the process; uncommitted work stays in the worktree.', 'confirmKill'),
    sel('Default agent', 'Pre-selected in “Launch an agent”.', 'defaultAgent', (S.status.catalog || []).map(c => [c.kind, c.label]))));
}
function pxAgents(b) {
  const det = h('div', { class: 'mut' }, 'checking…'), custom = h('div', {});
  const kind = h('input', { placeholder: 'id, e.g. aider', 'aria-label': 'agent id' }), label = h('input', { placeholder: 'Label', 'aria-label': 'label' }), cmd = h('input', { placeholder: 'command, e.g. aider', 'aria-label': 'command' }), args = h('input', { placeholder: 'arguments (space separated, optional)', 'aria-label': 'arguments' });
  rt('GET', '/rt/detect').then(d => det.replaceChildren(h('table', {}, ...d.filter(x => x.kind !== 'mock').map(x => h('tr', {}, h('td', {}, h('span', { class: 'dot ' + (x.path ? 'idle' : 'off'), title: x.path ? 'found' : 'not found' })), h('td', {}, h('b', {}, x.label)), h('td', { class: 'mono mut' }, x.path || ('not installed — ' + x.install)), x.install === 'custom agent' ? h('td', {}, h('button', { class: 'sm danger', onclick: guard(async () => { await rt('DELETE', '/rt/agents/' + x.kind); S.status = await rt('GET', '/rt/status'); renderMain(); }) }, 'Remove')) : h('td', {}))))));
  b.append(h('div', { class: 'card' }, h('h3', {}, 'Agent CLIs on this machine'), h('p', { class: 'mut' }, 'Weft launches these in their own git worktree. It never logs in for you: first-run sign-in and “trust this folder” prompts appear in the terminal and mark the agent “needs you”.'), det),
    h('div', { class: 'card' }, h('h3', {}, 'Add any CLI agent'), h('p', { class: 'mut' }, 'Anything that runs in a terminal works: aider, goose, amp, a wrapper script…'), h('div', { class: 'grid2' }, kind, label, cmd, args),
      h('div', { class: 'row' }, h('span', { class: 'sp' }), h('button', { class: 'pri', onclick: guard(async () => { await rt('POST', '/rt/agents', { kind: kind.value, label: label.value || kind.value, cmd: cmd.value, args: args.value.trim() ? args.value.trim().split(/\s+/) : [] }); S.status = await rt('GET', '/rt/status'); toast('Agent added'); renderMain(); }) }, 'Add agent')))); }
function pxMcp(b) {
  const name = h('input', { placeholder: 'name, e.g. figma', 'aria-label': 'name' }), tr = h('select', { 'aria-label': 'transport' }, h('option', { value: 'stdio' }, 'Local command'), h('option', { value: 'http' }, 'HTTP URL')), target = h('input', { placeholder: 'npx some-mcp-server   or   https://…', 'aria-label': 'command or url' }), risk = h('select', { 'aria-label': 'risk' }, ...['read', 'write', 'spend'].map(x => h('option', {}, x))), env = h('textarea', { rows: 2, placeholder: 'Secrets for this server, one per line: JIRA_API_TOKEN=…  (stored locally, never shown again)', 'aria-label': 'environment variables', autocomplete: 'off' });
  const list = h('div', {}, h('span', { class: 'mut' }, 'loading…'));
  const load = () => rt('GET', '/rt/mcp').then(l => list.replaceChildren(...(l.length ? l.map(x => h('div', { class: 'row' }, h('b', {}, x.name), h('span', { class: 'chip k' }, x.transport), h('span', { class: 'chip' }, x.risk), h('code', { class: 'mut' }, x.command || x.url), (x.env || x.headers) ? h('span', { class: 'chip', title: 'Secrets stored locally: ' + [...(x.env || []), ...(x.headers || [])].join(', ') }, 'secrets') : null, h('span', { class: 'sp' }), h('button', { class: 'sm danger', onclick: guard(async () => { await rt('DELETE', '/rt/mcp/' + encodeURIComponent(x.name)); load(); }) }, 'Remove'))) : [h('div', { class: 'mut' }, 'None yet. Add the MCP servers you have set up in your agents.')])));
  load();
  b.append(h('div', { class: 'card' }, h('h3', {}, 'Tools this laptop shares with the team'), h('p', { class: 'mut' }, 'Registering an MCP server here publishes it to the Team mesh so a teammate’s agent can ask yours to run it. Every call needs your approval and is written to the ledger. Credentials never leave this machine and this does not edit your agents’ own MCP config.'), list),
    h('div', { class: 'card' }, h('h3', {}, 'Register a tool'), h('div', { class: 'grid2' }, name, tr, target, risk), env, h('div', { class: 'row' }, h('span', { class: 'mut' }, 'Risk: read (looks), write (changes things), spend (costs money).'), h('span', { class: 'sp' }), h('button', { class: 'pri', onclick: guard(async () => { await rt('POST', '/rt/mcp', { name: name.value, transport: tr.value, command: tr.value === 'stdio' ? target.value : undefined, url: tr.value === 'http' ? target.value : undefined, risk: risk.value, ...(tr.value === 'stdio' ? { env: Object.fromEntries(env.value.split('\n').map(l => l.trim()).filter(Boolean).map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)])) } : { headers: Object.fromEntries(env.value.split('\n').map(l => l.trim()).filter(Boolean).map(l => [l.slice(0, l.indexOf(':')).trim(), l.slice(l.indexOf(':') + 1).trim()])) }) }); env.value = ''; name.value = target.value = ''; toast('Registered'); load(); }) }, 'Register'))));
}
function pxGithub(b) {
  const box = h('div', {}, h('span', { class: 'mut' }, 'checking…')), tok = h('input', { type: 'password', placeholder: 'Personal access token (repo scope)', autocomplete: 'off', 'aria-label': 'GitHub token' });
  const draw = async () => { const s = await rt('GET', '/rt/github').catch(() => ({ connected: false }));
    if (!s.connected) return box.replaceChildren(h('p', { class: 'mut' }, 'Connect GitHub so finished work can become a pull request in one click. Create a token at github.com/settings/tokens (classic: “repo”, or fine-grained: Contents + Pull requests read/write for your repo). It is stored only in this machine’s Weft config (owner-only file) and is never sent to the browser or to teammates.'), s.error ? h('div', { class: 'warnbar' }, s.error) : null, h('div', { class: 'row' }, tok, h('button', { class: 'pri', onclick: guard(async () => { await rt('PUT', '/rt/github', { token: tok.value }); tok.value = ''; toast('GitHub connected'); draw(); }) }, 'Connect')));
    const repos = h('div', { class: 'mut' }, 'loading repositories…'); rt('GET', '/rt/github/repos').then(r => repos.replaceChildren(...r.slice(0, 12).map(x => h('div', { class: 'row' }, h('b', {}, x.full), h('span', { class: 'chip' }, x.private ? 'private' : 'public'), h('span', { class: 'sp' }), h('code', { class: 'mut' }, x.clone))))).catch(e => repos.textContent = e.message);
    box.replaceChildren(h('div', { class: 'row' }, h('span', { class: 'dot idle' }), h('b', {}, 'Connected as ' + s.login), h('span', { class: 'chip' }, s.scopes || 'fine-grained token'), h('span', { class: 'sp' }), h('button', { class: 'danger sm', onclick: guard(async () => { await rt('DELETE', '/rt/github'); draw(); }) }, 'Disconnect')), h('h4', {}, 'Recent repositories'), repos, h('p', { class: 'mut' }, 'Open a pull request from any agent terminal with “Open PR” — Weft pushes that agent’s branch and links the PR to its task.')); };
  draw(); b.append(h('div', { class: 'card' }, h('h3', {}, 'GitHub'), box));
}
function pxNotify(b) {
  const perm = 'Notification' in window ? Notification.permission : 'unsupported';
  b.append(h('div', { class: 'card' }, h('h3', {}, 'Notifications'), sw('Alert me when an agent needs me', 'Desktop notification and a count in the tab title, only while this tab is in the background.', 'notify'),
    h('div', { class: 'row' }, h('span', { class: 'mut' }, 'Browser permission: ' + perm), h('span', { class: 'sp' }), perm === 'default' ? h('button', { onclick: () => Notification.requestPermission().then(renderMain) }, 'Allow notifications') : null)));
}
function pxConnect(b) {
  const ap = h('div', {}, h('span', { class: 'mut' }, 'loading…'));
  const drawAp = () => rt('GET', '/rt/gateway/approvals').then(l => ap.replaceChildren(...(l.length ? l.slice(0, 15).map(a => h('div', { class: 'attn' }, h('div', {}, h('b', {}, a.by + ' → ' + a.server + ' / ' + a.tool), h('div', { class: 'mut mono' }, JSON.stringify(a.args).slice(0, 220))), a.status === 'pending' ? h('div', { class: 'row' }, h('button', { class: 'danger sm', onclick: guard(async () => { await rt('POST', '/rt/gateway/approvals/' + a.id + '/deny'); drawAp(); }) }, 'Deny'), h('button', { class: 'pri sm', onclick: guard(async () => { await rt('POST', '/rt/gateway/approvals/' + a.id + '/approve'); drawAp(); }) }, 'Approve & run')) : h('span', { class: 'chip' }, a.status))) : [h('div', { class: 'mut' }, 'Nothing waiting.')]))).catch(e => ap.textContent = e.message);
  drawAp();
  const mode = sel('Let other agents and tools control Weft', 'Off: nothing outside this window can act. Read: view the board, sessions and registered tools. Write: also launch/stop agents, send them text, create tasks and open PRs. Your settings, GitHub token and approvals are never reachable.', 'controlMode', [['off', 'Off'], ['read', 'Read only'], ['write', 'Read & write']]);
  const slackSecret = h('input', { type: 'password', placeholder: 'Slack app Signing Secret', autocomplete: 'off', 'aria-label': 'Slack signing secret' });
  const relay = (S.status.server || '').replace(/\/$/, '');
  const cfgBlock = (t) => h('pre', { class: 'mono diag' }, t);
  b.append(h('div', { class: 'card' }, h('h3', {}, 'Control Weft from other agents and tools (MCP)'), mode,
      h('p', { class: 'mut' }, 'Weft exposes a “weft-control” MCP server. Add it to Claude Code, Codex, OpenCode, Cursor or any MCP client on this machine:'),
      cfgBlock('claude mcp add weft-control -- node ' + '<weft folder>/bin/knots.js mcp-control\n\n# or any client that speaks MCP over HTTP:\nPOST http://127.0.0.1:' + location.port + '/mcp   Authorization: Bearer <key in ~/.knots/control.json>'),
      h('p', { class: 'mut' }, 'The control key is separate from the key in your browser URL and can never change settings or approve anything.')),
    h('div', { class: 'card' }, h('h3', {}, 'Tool calls waiting for you', h('span', { class: 'sp' }), h('button', { class: 'sm', onclick: drawAp }, 'Refresh')), h('p', { class: 'mut' }, 'When an agent or Slack asks to run a registered tool that is not read-only (create a Jira issue, spend money), it waits here until you approve.'), ap),
    h('div', { class: 'card' }, h('h3', {}, 'Slack'), h('p', { class: 'mut' }, 'Teammates can run /weft board, /weft tasks, /weft agents and /weft ask <task> <question> in Slack. Questions are routed to whoever owns the work. Slack cannot change tasks or run code. Create a Slack app with a slash command /weft pointing at the URL below, then paste its Signing Secret (project leads only).'),
      cfgBlock(relay + '/api/integrations/slack/' + (S.status.project || '<project>') + '/command   (must be reachable from Slack: use your public relay URL)'),
      h('div', { class: 'row' }, slackSecret, h('button', { class: 'pri', onclick: guard(async () => { await rt('PUT', P() + '/integrations/slack', { signing_secret: slackSecret.value }); slackSecret.value = ''; toast('Slack configured'); }) }, 'Save'))));
}

// ---------- tell the owner when an outside agent / Slack is waiting on an approval
const seenAp = new Set();
setInterval(async () => { if (typeof S === 'undefined' || !S.status || !S.sessions || (PR.controlMode || 'off') === 'off' && !seenAp.size) return; try { for (const a of await rt('GET', '/rt/gateway/approvals')) if (a.status === 'pending' && !seenAp.has(a.id)) { seenAp.add(a.id); toast(`${a.by} wants to run ${a.server}/${a.tool} — approve in Settings › Control & Slack`); } } catch {} }, 5000);
