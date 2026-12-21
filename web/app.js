'use strict';
// Weft desktop UI. Talks to the local harness (/rt/*, owns the terminals) and, through its proxy, the team relay (/api/*).
const $ = (s, r = document) => r.querySelector(s);
function h(tag, a, ...kids) { const e = document.createElement(tag); for (const [k, v] of Object.entries(a || {})) { if (v == null || v === false) continue; if (k === 'class') e.className = v; else if (k.startsWith('on')) e.addEventListener(k.slice(2), v); else if (k === 'value') e.value = v; else e.setAttribute(k, v === true ? '' : v); } for (const c of kids.flat(9)) if (c != null && c !== false) e.append(c.nodeType ? c : document.createTextNode(String(c))); return e; }
const ago = t => { if (!t) return 'never'; const s = (Date.now() - t) / 1000; return s < 60 ? 'just now' : s < 3600 ? Math.floor(s / 60) + 'm ago' : Math.floor(s / 3600) + 'h ago'; };
const KEY = (() => { const m = location.hash.match(/k=([0-9a-f]+)/); if (m) { sessionStorage.knotsKey = m[1]; history.replaceState(null, '', location.pathname); } return sessionStorage.knotsKey || ''; })();
const rt = async (m, p, b) => { const r = await fetch(p, { method: m, headers: { 'content-type': 'application/json', 'x-knots-key': KEY }, body: b === undefined ? undefined : JSON.stringify(b) }); const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error || r.status); return j; };
const toast = m => { const t = h('div', { class: 'toast' }, m); document.body.append(t); setTimeout(() => t.remove(), 4200); };
const guard = f => async (...a) => { try { await f(...a); } catch (e) { toast(e.message); } };

const S = { status: null, sessions: [], board: null, overview: null, messages: [], assets: [], events: [], view: localStorage.knotsView || 'mission', open: JSON.parse(localStorage.knotsOpen || '[]'), focus: null, drawer: null, detect: null };
const terms = new Map(); // session id -> {el, term, fit, ws}
const P = () => `/api/projects/${S.status.project}`;

async function boot() {
  if (!KEY) return $('#app').replaceChildren(h('div', { class: 'center' }, h('h1', {}, 'Weft'), h('p', { class: 'mut' }, 'Open Weft from the desktop app or run ', h('code', {}, 'knots app'), ' — it opens this page with a private key that protects your local agent sessions.')));
  try { S.status = await rt('GET', '/rt/status'); } catch (e) { return $('#app').replaceChildren(h('div', { class: 'center' }, h('h1', {}, 'Weft'), h('p', { class: 'mut' }, 'Cannot reach the local harness: ' + e.message))); }
  if (!S.status.connected) return connectScreen();
  const me = await rt('GET', '/api/me').catch(() => null);
  if (!me) { S.status.connected = false; return connectScreen('Relay rejected your login; reconnect.'); }
  S.me = me;
  if (!S.status.project || !me.projects.find(p => p.slug === S.status.project)) { if (me.projects.length) { await rt('PUT', '/rt/project', { slug: me.projects[0].slug }); S.status.project = me.projects[0].slug; } else return projectScreen(); }
  await refresh(); connectWs(); connectEvents(); render();
  setInterval(() => { S.detect = null; }, 60000);
}
async function refresh() {
  const p = P();
  [S.board, S.overview, S.messages, S.assets, S.events] = await Promise.all([rt('GET', p + '/board'), rt('GET', p), rt('GET', p + '/messages'), rt('GET', p + '/assets'), rt('GET', p + '/events')]);
  S.sessions = await rt('GET', '/rt/sessions');
  S.chats = await rt('GET', '/rt/chats').catch(() => S.chats || []);
  [S.caps, S.approvals, S.ledger, S.mstats] = await Promise.all([rt('GET', p + '/capabilities').catch(() => []), rt('GET', p + '/approvals').catch(() => []), rt('GET', p + '/ledger?limit=40').catch(() => ({ entries: [], verified: { ok: true, entries: 0 } })), rt('GET', p + '/mesh').catch(() => ({}))]);
}
let ws, evs, rtimer;
function connectWs() {
  ws = new WebSocket(`ws://${location.host}/rt/ws?k=${KEY}`);
  ws.onopen = () => window.dispatchEvent(new CustomEvent('weft:ws', { detail: { up: true } }));
  ws.onmessage = e => { const m = JSON.parse(e.data); if (m.t === 'sessions') { S.sessions = m.data; softRender(); } else if (m.t === 'chat') chatEvent(m); else if (m.t === 'chats') chatsChanged(); else if (m.t === 'collision') toast('Collision: ' + m.message); };
  ws.onclose = () => { window.dispatchEvent(new CustomEvent('weft:ws', { detail: { up: false } })); setTimeout(connectWs, 1500); };
}
function connectEvents() {
  if (evs) evs.close();
  evs = new EventSource(`${P()}/events?stream=1&k=${KEY}`);
  evs.onmessage = () => { clearTimeout(rtimer); rtimer = setTimeout(async () => { await refresh().catch(() => {}); softRender(); }, 300); };
}
let softT; function softRender() { clearTimeout(softT); softT = setTimeout(() => { if (S.view === 'chat') { renderSide(); return; } if (S.view === 'terminals' && !S.drawer) { updatePanes(); renderSide(); } else if (!document.querySelector('.dlg')) render(); }, 120); }

// ---------------- onboarding
function connectScreen(err) {
  const server = h('input', { value: S.status.server || 'http://localhost:4747', 'aria-label': 'relay server' }), email = h('input', { type: 'email', placeholder: 'you@company.com', autocomplete: 'username', 'aria-label': 'email' }), pw = h('input', { type: 'password', placeholder: 'password (10+ characters)', autocomplete: 'current-password', 'aria-label': 'password' }), name = h('input', { placeholder: 'username (name-only signup, if the relay allows it)', 'aria-label': 'username' }), tok = h('input', { placeholder: 'paste a token (from Google sign-in or knots login)', 'aria-label': 'token' });
  const go_ = (b) => guard(async () => { await rt('POST', '/rt/login', { server: server.value, ...b() }); boot(); });
  const prov = h('div', { class: 'mut' }); fetch(server.value.replace(/\/$/, '') + '/api/auth/providers').then(r => r.json()).then(p => { prov.replaceChildren(...[p.google ? h('button', { onclick: () => window.open(server.value.replace(/\/$/, '') + '/api/auth/google/start', '_blank', 'noopener') }, 'Continue with Google (opens a tab, then paste the token below)') : null].filter(Boolean)); }).catch(() => {});
  $('#app').replaceChildren(h('div', { class: 'center' }, h('h1', {}, 'Welcome to Weft'), h('p', { class: 'mut' }, 'Weft runs your coding agents in their own worktrees and keeps your team’s agents in sync through a relay. Only metadata (paths, task states, messages) leaves this machine.'), err ? h('div', { class: 'warnbar' }, err) : null,
    h('label', { class: 'mut' }, 'Relay server', server), h('label', { class: 'mut' }, 'Email', email), h('label', { class: 'mut' }, 'Password', pw),
    h('div', { class: 'row' }, h('button', { class: 'pri', onclick: go_(() => ({ email: email.value, password: pw.value })) }, 'Sign in'), h('button', { onclick: go_(() => ({ email: email.value, password: pw.value, register: true })) }, 'Create account')), prov,
    h('label', { class: 'mut' }, 'Token', tok), h('button', { onclick: go_(() => ({ token: tok.value })) }, 'Connect with token'),
    h('details', {}, h('summary', { class: 'mut' }, 'Dev / LAN relay without accounts'), name, h('button', { onclick: go_(() => ({ name: name.value })) }, 'Name-only signup'))));
}
function projectScreen() {
  const name = h('input', { placeholder: 'Project name, e.g. Shop App' }), code = h('input', { placeholder: 'invite code' });
  $('#app').replaceChildren(h('div', { class: 'center' }, h('h1', {}, 'Pick a project'), h('p', { class: 'mut' }, 'Everything — teammates, rules, skills, tools, agents — is per project. You can be in many.'), name, h('button', { class: 'pri', onclick: guard(async () => { const p = await rt('POST', '/api/projects', { name: name.value }); await rt('PUT', '/rt/project', { slug: p.slug }); boot(); }) }, 'Create project'), h('p', { class: 'mut' }, '— or join a teammate’s —'), code, h('button', { onclick: guard(async () => { const p = await rt('POST', '/api/join', { code: code.value.trim() }); await rt('PUT', '/rt/project', { slug: p.slug }); boot(); }) }, 'Join with invite code')));
}

// ---------------- shell

const ICON = { mission: 'M3 12l9-8 9 8M5 10v10h14V10', terminals: 'M4 5h16v14H4zM8 10l3 2-3 2M13 15h3', board: 'M5 4v16M5 6h9M5 12h14M5 18h7', requests: 'M4 6h16v10H8l-4 4z', mesh: 'M12 5a2 2 0 100 .01M5 18a2 2 0 100 .01M19 18a2 2 0 100 .01M12 7v4M12 11l-6 5M12 11l6 5', settings: 'M12 9a3 3 0 100 6 3 3 0 000-6zM4 12h2M18 12h2M12 4v2M12 18v2', sun: 'M12 8a4 4 0 100 8 4 4 0 000-8zM12 2v2M12 20v2M2 12h2M20 12h2', plus: 'M12 5v14M5 12h14', chat: 'M4 5h16v11H9l-5 4zM8 9h8M8 12h5', moon: 'M20 14A8 8 0 0110 4a8 8 0 1010 10z', sys: 'M4 5h16v11H4zM9 20h6M12 16v4', search: 'M11 4a7 7 0 100 14 7 7 0 000-14zM20 20l-4-4' };
const icon = n => { const e = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); e.setAttribute('viewBox', '0 0 24 24'); e.setAttribute('class', 'i'); const p = document.createElementNS('http://www.w3.org/2000/svg', 'path'); p.setAttribute('d', ICON[n]); e.append(p); return e; };
const NAV = [['mission', 'mission', 'Mission Control'], ['terminals', 'terminals', 'Terminals'], ['chat', 'chat', 'Chat'], ['board', 'board', 'Board & graph'], ['requests', 'requests', 'Requests'], ['mesh', 'mesh', 'Team mesh'], ['settings', 'settings', 'Settings']];
function attention() {
  const out = [];
  for (const s of S.sessions) if (s.state === 'needs-you') out.push({ kind: 'needs', s });
  for (const c of S.board.collisions) out.push({ kind: 'collision', c });
  for (const t of S.board.tasks) if (t.state === 'review') out.push({ kind: 'review', t });
  return out;
}
function render() {
  if (!S.status || !S.board) return;
  const att = attention().length;
  $('#app').replaceChildren(h('div', { class: 'shell' }, h('aside', {}, h('div', { class: 'brand' }, h('i', {}, icon('board')), 'Weft'),
    h('select', { onchange: guard(async e => { if (e.target.value === '__new') { projectScreen(); return; } await rt('PUT', '/rt/project', { slug: e.target.value }); S.status.project = e.target.value; await refresh(); connectEvents(); render(); }) }, ...S.me.projects.map(p => h('option', { value: p.slug, selected: p.slug === S.status.project }, p.name)), h('option', { value: '__new' }, '+ new / join project…')),
    h('nav', {}, ...NAV.map(([k, ic, l]) => h('a', { class: S.view === k ? 'on' : '', onclick: () => go(k) }, icon(ic), l, k === 'mission' && att ? h('span', { class: 'n' }, att) : null))),
    h('div', { class: 'sess', id: 'side' }), h('div', { class: 'foot' }, h('span', {}, `${S.status.user || ''} / ${S.status.server.replace(/^https?:\/\//, '')}`), h('span', { class: 'sp' }), themeBtn())),
    h('main', { id: 'main' })));
  renderSide(); renderMain(); countUp(document);
}
const THEME_LABEL = { system: 'Theme: follow system', dark: 'Theme: dark', light: 'Theme: light' };
function themeBtn() { const m = themeMode(); const b = h('button', { class: 'ghost sm', 'aria-label': THEME_LABEL[m] + '. Click to change', 'data-tip': THEME_LABEL[m], onclick: () => { cycleTheme(); b.replaceWith(themeBtn()); } }, icon(m === 'system' ? 'sys' : m === 'dark' ? 'moon' : 'sun')); return b; }
function go(v) { S.animate = true; S.view = v; localStorage.knotsView = v; render(); }
function renderSide() {
  const side = $('#side'); if (!side) return;
  const chats = S.chats || [];
  const chatGroup = chats.length ? [h('h4', {}, 'Chats', h('button', { class: 'sm', onclick: () => { go('chat'); newChatDlg(); }, 'aria-label': 'New chat' }, icon('plus'), 'New')), ...chats.map(c => h('div', { class: 'srow' + (S.view === 'chat' && S.chatId === c.id ? ' on' : ''), onclick: () => { S.chat = null; S.chatId = c.id; go('chat'); } }, h('span', { class: 'dot ' + (c.busy ? 'working' : 'idle') }), h('b', {}, c.name), h('div', { class: 'sub' }, `${c.kind}${c.model ? ' / ' + c.model : ''}`)))] : [];
  side.replaceChildren(h('h4', {}, 'Local agents', h('button', { class: 'sm', onclick: newAgentDlg }, icon('plus'), 'New')),
    ...(S.sessions.length ? S.sessions.map(s => h('div', { class: 'srow' + (S.open.includes(s.id) ? ' on' : ''), onclick: () => openSession(s.id) }, h('span', { class: 'dot ' + s.state }), h('b', {}, s.name), h('div', { class: 'sub' }, `${s.kind} / ${s.branch || 'no branch'}${s.task ? ' / ' + s.task : ''}${s.queued ? ' / ' + s.queued + ' queued' : ''}`))) : [h('div', { class: 'foot' }, 'No agents running. Click + New to launch one in its own worktree.')]), ...chatGroup);
}
function renderMain() {
  const m = $('#main'); m.replaceChildren();
  const anim = S.animate; S.animate = false;
  const view = { mission, terminals, chat: chatView, board, requests, mesh, settings }[S.view] || mission; view(m);
  if (anim) { m.classList.add('enter'); m.querySelectorAll('.page>*, .trow, .arow, .cap').forEach((e, i) => e.style.setProperty('--i', Math.min(i, 16))); setTimeout(() => m.classList.remove('enter'), 900); }
}
const bar = (title, ...right) => h('div', { class: 'top' }, h('h1', {}, title), h('span', { class: 'sp' }), ...right);

// ---------------- Mission Control
function mission(m) {
  const b = S.board, sess = S.sessions;
  const online = b.agents.filter(a => a.status === 'online').length;
  const needs = b.agents.filter(a => a.state === 'needs-you').length;
  const open = S.messages.filter(x => ['open', 'delivered', 'queued', 'injected'].includes(x.status) && x.kind !== 'assignment').length;
  m.append(bar(S.overview.project.name, h('button', { onclick: newAgentDlg, class: 'pri' }, icon('plus'), 'New agent'), h('button', { onclick: guard(async () => { const r = await rt('POST', P() + '/invites', {}); toast('Invite code: ' + r.code + '  (teammate: Connect → Join project)'); }) }, 'Invite teammate')));
  const att = attention();
  const page = h('div', { class: 'page' }, hero(),
    h('div', { class: 'stats' }, stat('Agents online', online, 'ok'), stat('Need you', needs, needs ? 'bad' : ''), stat('Collisions', b.collisions.length, b.collisions.length ? 'bad' : ''), stat('Blocked tasks', b.summary.blocked, b.summary.blocked ? 'warn' : ''), stat('In progress', b.summary.in_progress), stat('Done', `${b.summary.done}/${b.summary.total}`, 'ok'), stat('Open requests', open)),
    h('div', { class: 'card' }, h('h3', {}, 'Needs attention'), ...(att.length ? att.map(attnRow) : [h('div', { class: 'empty' }, 'Nothing waiting on you.')])),
    h('div', { class: 'card' }, h('h3', {}, 'Team / every agent session in this project'), h('div', { class: 'people' }, ...b.people.map(personCard))),
    h('div', { class: 'card topo' }, h('h3', {}, 'Feature topology'), ...topology()),
    h('div', { class: 'card feed' }, h('h3', {}, 'Live activity'), ...S.events.slice(0, 14).map(e => h('div', {}, h('span', { class: 'mut' }, ago(e.ts) + '  '), evText(e)))));
  m.append(page);
}
function hero() {
  const ts = S.board.tasks, n = c => ts.filter(t => t.state === c).length, total = ts.length;
  if (!total) return h('div', { class: 'hero' }, h('h2', {}, 'No work split yet.'), h('p', { class: 'lede' }, 'Submit a PRD in Project & settings. Weft turns it into owned tasks that wait on each other.'));
  const waits = [...new Set(ts.filter(t => t.state === 'blocked').flatMap(t => t.blocked_by.map(x => x.key)))];
  const parts = [`${n('done')} of ${total} tasks done`]; if (n('in_progress')) parts.push(`${n('in_progress')} in progress`);
  const head = h('h2', {}, parts.join(', ') + '. ', n('blocked') ? h('em', {}, `${n('blocked')} blocked${waits.length ? ', waiting on ' + waits.slice(0, 2).join(' and ') : ''}.`) : 'Nothing is blocked.');
  const order = ['done', 'review', 'in_progress', 'ready', 'blocked', 'todo'];
  const segs = [...ts].sort((a, b) => order.indexOf(a.state) - order.indexOf(b.state) || a.phase - b.phase);
  return h('div', { class: 'hero' }, head, h('div', { class: 'thread' }, ...segs.map((t, i) => h('div', { class: 'seg ' + t.state, style: `--i:${i}`, title: `${t.key}: ${t.title} (${t.state.replace('_', ' ')})`, onclick: () => showTask(t.key) }))),
    h('div', { class: 'legend' }, ...['done', 'review', 'in_progress', 'ready', 'blocked'].map(k => h('span', { class: 'st ' + k }, k.replace('_', ' ')))));
}
const stat = (l, v, c = '') => h('div', { class: 'stat ' + c }, h('b', {}, v), h('span', { class: 'mut' }, l));
function evText(e) { const p = e.payload; switch (e.type) { case 'agent.state': return `${p.agent} → ${p.state}`; case 'claim': return `${p.agent} is editing ${p.paths.join(', ')}`; case 'message': return `${p.kind}: ${p.subject} → ${p.to || 'lead'} (${p.reason})`; case 'task.status': return `${p.key} → ${p.status} (${p.by})`; case 'task.unblocked': return `${p.key} unblocked`; case 'agent.registered': return `${p.name} joined (${p.kind})`; case 'prd.submitted': return `PRD "${p.title}" → ${p.tasks} tasks`; case 'override': return `override by ${p.by} on ${p.path}: ${p.reason}`; default: return e.type; } }
function attnRow(a) {
  if (a.kind === 'needs') return h('div', { class: 'attn bad' }, h('span', { class: 'dot needs-you' }), h('b', {}, a.s.name), h('span', { class: 'mut' }, a.s.detail || 'is waiting for your input'), h('span', { class: 'sp' }), h('button', { class: 'sm pri', onclick: () => openSession(a.s.id) }, 'Open terminal'));
  if (a.kind === 'collision') return h('div', { class: 'attn bad' }, h('span', { class: 'dot needs-you' }), h('b', {}, a.c.path), h('span', { class: 'mut' }, a.c.agents.map(x => x.name).join(' + ') + (a.c.protected ? ' / protected file' : '') + ' / ' + a.c.severity));
  return h('div', { class: 'attn ok' }, h('span', { class: 'dot done' }), h('b', {}, a.t.key), h('span', { class: 'mut' }, `${a.t.owner || ''} committed work — ready for review`), h('span', { class: 'sp' }), h('button', { class: 'sm', onclick: () => showTask(a.t.key) }, 'Details'), h('button', { class: 'sm pri', onclick: guard(() => setTask(a.t.key, 'done')) }, 'Mark done'));
}
function personCard(p) {
  return h('div', { class: 'card person' }, h('h3', {}, h('span', { class: 'av' }, p.name[0].toUpperCase()), p.name, h('span', { class: 'chip' }, p.role), h('span', { class: 'sp' }), p.name === S.status.user ? h('span', { class: 'chip k' }, 'you') : null),
    ...(p.agents.length ? p.agents.map(a => { const loc = S.sessions.find(s => s.name === a.name); return h('div', { class: 'arow' + (loc ? ' local' : ''), onclick: loc ? () => openSession(loc.id) : null },
      h('span', { class: 'dot ' + (a.state && a.status !== 'offline' ? a.state : 'offline') }), h('b', {}, a.name.split('/').pop()), h('span', { class: 'chip k' }, a.kind),
      h('div', { class: 'sub' }, [a.branch || '', a.task ? 'task ' + a.task.key : '', a.claims.length ? a.claims.length + ' file' + (a.claims.length > 1 ? 's' : '') + ' claimed' : '', a.state === 'needs-you' ? '⚠ needs them' : '', ago(a.last_seen)].filter(Boolean).join(' / '))); }) : [h('div', { class: 'mut' }, 'No agents yet')]));
}
function taskRow(t) {
  const rel = new Set([...t.blocked_by.map(x => x.key), ...t.unblocks.map(x => x.key)]);
  const set = on => { const topo = document.querySelector('.topo'); if (!topo) return; topo.classList.toggle('focus', on); topo.querySelectorAll('.trow').forEach(r => { r.classList.toggle('rel', on && rel.has(r.dataset.key)); r.classList.toggle('self', on && r.dataset.key === t.key); }); };
  return h('div', { class: 'trow ' + t.state, 'data-key': t.key, onclick: () => showTask(t.key), onmouseenter: () => set(true), onmouseleave: () => set(false) }, h('b', {}, t.key), h('span', {}, t.title), h('span', { class: 'sp' }),
    ...t.blocked_by.map(x => h('span', { class: 'chip wait' }, `waits on ${x.key}${x.via !== 'after' && x.via !== x.key ? ' for ' + x.via : ''}`)), h('span', { class: 'chip' }, t.owner || 'unassigned'), h('span', { class: 'st ' + t.state }, t.state.replace('_', ' ')));
}
function topology() {
  const b = S.board, out = [];
  const contract = S.assets.find(a => a.kind === 'file' && /^contract/i.test(a.name));
  if (contract) out.push(h('div', { class: 'trow done', style: 'opacity:1' }, h('b', {}, '' + contract.name), h('span', { class: 'mut' }, `locked contract v${contract.version} / injected into every agent brief`)));
  if (!b.tasks.length) return [...out, h('div', { class: 'mut' }, 'No work split yet. Submit a PRD in Project & settings — Weft turns it into owned, dependency-linked tasks.')];
  const groups = b.prds.length ? b.prds : [{ id: null, title: 'Tasks', tasks: b.tasks.map(t => t.key) }];
  for (const prd of groups) { out.push(h('div', { style: 'font-weight:600;margin-top:6px' }, '' + prd.title)); const ts = b.tasks.filter(t => prd.tasks.includes(t.key) || (!prd.id)); for (const ph of [...new Set(ts.map(t => t.phase))].sort()) { out.push(h('div', { class: 'phase' }, 'Phase ' + ph)); ts.filter(t => t.phase === ph).forEach(t => out.push(taskRow(t))); } }
  return out;
}

// ---------------- Tasks (drawer + actions)
async function setTask(key, status, extra = {}) { await rt('PATCH', `${P()}/tasks/${key}`, { status, ...extra }); await refresh(); render(); if (S.drawer === key) showTask(key); }
function showTask(key) {
  S.drawer = key; document.querySelector('.drawer')?.remove();
  const t = S.board.tasks.find(x => x.key === key); if (!t) return;
  const mine = S.sessions.filter(s => !s.exited);
  const sel = h('select', {}, h('option', { value: '' }, 'run in agent…'), ...mine.map(s => h('option', { value: s.id }, s.name)));
  const d = h('div', { class: 'drawer' }, h('div', { class: 'row' }, h('h2', { style: 'margin:0' }, t.key), h('span', { class: 'chip ' + (t.state === 'blocked' ? 'wait' : 'k') }, t.state.replace('_', ' ')), h('span', { class: 'sp' }), h('button', { class: 'sm', onclick: () => { S.drawer = null; d.remove(); } }, '✕')),
    h('div', {}, t.title), t.description && h('div', { class: 'mut' }, t.description),
    h('div', { class: 'row' }, h('span', { class: 'mut' }, 'Owner'), h('span', { class: 'chip' }, t.owner || 'unassigned'), h('span', { class: 'mut' }, 'Phase'), h('span', { class: 'chip' }, t.phase)),
    t.paths.length ? h('div', {}, h('span', { class: 'mut' }, 'Owns paths '), ...t.paths.map(p => h('code', {}, p + ' '))) : null,
    t.produces.length ? h('div', {}, h('span', { class: 'mut' }, 'Produces '), ...t.produces.map(p => h('span', { class: 'chip un' }, p))) : null,
    h('div', { class: 'card' }, h('h3', {}, 'Waiting on'), ...(t.blocked_by.length ? t.blocked_by.map(x => h('div', { class: 'row' }, h('span', { class: 'chip wait' }, x.key), h('span', {}, x.owner || 'unassigned'), h('span', { class: 'mut' }, `${x.status}${x.via !== 'after' ? ' / provides ' + x.via : ''}`))) : [h('span', { class: 'mut' }, 'Nothing — free to run.')])),
    h('div', { class: 'card' }, h('h3', {}, 'Others waiting on this'), ...(t.unblocks.length ? t.unblocks.map(x => h('div', { class: 'row' }, h('span', { class: 'chip k' }, x.key), h('span', {}, x.owner || 'unassigned'), h('span', { class: 'mut' }, x.status))) : [h('span', { class: 'mut' }, 'No one.')])),
    t.blocked_reason ? h('div', { class: 'warnbar' }, 'Blocked: ' + t.blocked_reason) : null,
    h('div', { class: 'row' }, sel, h('button', { class: 'pri', onclick: guard(async () => { if (!sel.value) throw new Error('pick a local agent session first'); await rt('POST', `/rt/sessions/${sel.value}/task`, { task: key }); toast('Brief queued — it is typed into the agent when it is idle'); openSession(sel.value); }) }, 'Start with brief')),
    h('div', { class: 'row' }, ...['in_progress', 'review', 'done', 'todo'].filter(s => s !== t.status).map(s => h('button', { class: 'sm', onclick: guard(() => setTask(key, s, { force: true })) }, '→ ' + s.replace('_', ' '))), h('button', { class: 'sm', onclick: guard(async () => { const r = prompt('Why is it blocked?'); if (r) await setTask(key, 'blocked', { reason: r }); }) }, 'Block…')));
  document.body.append(d);
}

// ---------------- Terminals
function openSession(id) { if (!S.open.includes(id)) S.open.push(id); S.open = S.open.filter(x => S.sessions.find(s => s.id === x)); S.focus = id; localStorage.knotsOpen = JSON.stringify(S.open); go('terminals'); }
function terminals(m) {
  m.append(bar('Terminals', h('button', { class: 'pri', onclick: newAgentDlg }, '+ New agent'), h('span', { class: 'mut' }, 'Sessions keep running if you close this window.')));
  const wrap = h('div', { class: 'page' }, h('div', { class: 'twrap', id: 'twrap' })); m.append(wrap);
  if (!S.open.length) { $('#twrap').replaceWith(h('div', { class: 'card' }, S.sessions.length ? 'Click an agent in the sidebar to open its terminal.' : 'No agents yet. Click “+ New agent” — Weft creates a git worktree, launches the agent in it and types the task brief in for you.')); return; }
  updatePanes();
}
function updatePanes() {
  const w = $('#twrap'); if (!w) return;
  const ids = S.open.filter(id => S.sessions.find(s => s.id === id));
  const cols = ids.length <= 1 ? 1 : ids.length <= 4 ? 2 : 3; w.style.gridTemplateColumns = `repeat(${cols},minmax(0,1fr))`;
  for (const id of ids) {
    const s = S.sessions.find(x => x.id === id); let t = terms.get(id);
    if (!t) t = makeTerm(s);
    if (t.el.parentNode !== w) w.append(t.el);
    t.head.replaceChildren(...[h('span', { class: 'dot ' + s.state }), h('b', {}, s.name), h('span', { class: 'chip k' }, s.kind), h('span', { class: 'chip' }, s.state + (s.detail && s.state === 'needs-you' ? ': ' + s.detail : '')), s.task ? h('span', { class: 'chip warn' }, 'task ' + s.task) : null, s.queued ? h('span', { class: 'chip' }, s.queued + ' queued') : null, h('span', { class: 'mut', style: 'font-size:12px' }, s.branch), h('span', { class: 'sp' }),
      h('button', { class: 'sm', title: 'Hand this work to another agent', onclick: () => batonDlg(s) }, 'Hand off'),
      h('button', { class: 'sm', title: 'Push this branch and open a GitHub pull request', onclick: guard(async () => { const gs = await rt('GET', '/rt/gh'); if (!gs.connected) { toast('Connect GitHub in Settings first'); return go('prefs'); } if (!confirm('Push ' + s.branch + ' to origin and open a pull request?')) return; const r = await rt('POST', `/rt/sessions/${id}/pr`, { title: s.task ? s.task + ': ' + (S.board.tasks.find(t => t.key === s.task) || {}).title : s.branch }); toast('Pull request #' + r.number + ' opened'); window.open(r.url, '_blank', 'noopener'); }) }, 'Open PR'),
      h('button', { class: 'sm', onclick: guard(async () => { const d = await rt('GET', `/rt/sessions/${id}/diff`); alert(d.diff || 'no changes'); }) }, 'diff'),
      h('button', { class: 'sm', onclick: () => { S.open = S.open.filter(x => x !== id); localStorage.knotsOpen = JSON.stringify(S.open); t.el.remove(); render(); } }, 'hide'),
      h('button', { class: 'sm', onclick: guard(async () => { if (typeof PR !== 'undefined' && PR.confirmKill === false || confirm('Stop ' + s.name + '? The process ends; uncommitted work stays in its worktree.')) { await rt('DELETE', `/rt/sessions/${id}`); S.open = S.open.filter(x => x !== id); t.el.remove(); } }) }, 'stop')].filter(Boolean));
    t.warn.replaceChildren(); s.warnings.slice(-1).forEach(wn => t.warn.append(h('div', { class: 'warnbar' }, '⚠ ' + wn.message)));
    t.el.classList.toggle('focus', S.focus === id);
  }
  for (const [id, t] of terms) if (!ids.includes(id) && t.el.parentNode) t.el.remove();
  requestAnimationFrame(() => ids.forEach(id => { const t = terms.get(id); try { t.fit.fit(); ws2(id, { t: 'resize', cols: t.term.cols, rows: t.term.rows }); } catch {} }));
}
const ws2 = (id, o) => { const t = terms.get(id); if (t?.ws?.readyState === 1) t.ws.send(JSON.stringify(o)); };
function makeTerm(s) {
  const term = new Terminal({ fontFamily: 'ui-monospace,Menlo,Consolas,monospace', fontSize: 13, cursorBlink: true, theme: { background: '#000000', foreground: '#e7eaf0' }, scrollback: 5000, allowProposedApi: true });
  const fit = new FitAddon.FitAddon(); term.loadAddon(fit);
  const head = h('div', { class: 'phead' }), body = h('div', { class: 'pbody' }), warn = h('div'), inp = h('input', { placeholder: 'Send a message to this agent (queued until it is idle)…' });
  const send = guard(async () => { if (!inp.value.trim()) return; await rt('POST', `/rt/sessions/${s.id}/inject`, { text: inp.value }); inp.value = ''; toast('Queued — delivered when the agent is idle'); });
  inp.addEventListener('keydown', e => { if (e.key === 'Enter') send(); });
  const el = h('div', { class: 'pane', onclick: () => { S.focus = s.id; term.focus(); } }, head, warn, body, h('div', { class: 'pfoot' }, inp, h('button', { class: 'sm', onclick: send }, 'Send')));
  term.open(body);
  const sock = new WebSocket(`ws://${location.host}/rt/ws?k=${KEY}&session=${s.id}`);
  sock.onmessage = e => { const m = JSON.parse(e.data); if (m.t === 'out') term.write(m.d); else if (m.t === 'exit') term.write(`\r\n\x1b[33m[process exited ${m.code}]\x1b[0m\r\n`); };
  term.onData(d => sock.readyState === 1 && sock.send(JSON.stringify({ t: 'in', d })));
  term.onResize(({ cols, rows }) => sock.readyState === 1 && sock.send(JSON.stringify({ t: 'resize', cols, rows })));
  new ResizeObserver(() => { try { fit.fit(); } catch {} }).observe(body);
  const t = { el, term, fit, ws: sock, head, warn }; terms.set(s.id, t); return t;
}

// ---------------- Board & graph
function board(m) {
  const b = S.board;
  m.append(bar('Board & dependency graph', h('span', { class: 'mut' }, `${b.summary.done}/${b.summary.total} done / ${b.summary.blocked} blocked`)));
  m.append(h('div', { class: 'page' }, h('div', { class: 'card' }, h('h3', {}, 'Who is waiting on whom'), b.tasks.length ? dag() : h('div', { class: 'mut' }, 'No tasks yet.')),
    ...b.phases.map(ph => h('div', { class: 'card topo' }, h('h3', {}, 'Phase ' + ph.phase), ...ph.tasks.map(taskRow)))));
}
function dag() {
  const ts = S.board.tasks, by = Object.fromEntries(ts.map(t => [t.key, t])), preds = Object.fromEntries(ts.map(t => [t.key, []]));
  for (const t of ts) for (const u of t.unblocks) preds[u.key]?.push(t.key);
  const depth = {}; const d = k => depth[k] ??= (preds[k].length ? Math.max(...preds[k].map(d)) + 1 : 0);
  ts.forEach(t => d(t.key));
  const cols = {}; ts.forEach(t => (cols[depth[t.key]] ||= []).push(t));
  const W = 200, H = 58, GX = 70, GY = 22, pos = {};
  Object.entries(cols).forEach(([c, arr]) => arr.forEach((t, i) => pos[t.key] = { x: 20 + c * (W + GX), y: 20 + i * (H + GY) }));
  const maxC = Math.max(...Object.keys(cols).map(Number)), maxR = Math.max(...Object.values(cols).map(a => a.length));
  const svgNS = 'http://www.w3.org/2000/svg', mk = (n, a = {}, ...k) => { const e = document.createElementNS(svgNS, n); for (const [x, v] of Object.entries(a)) e.setAttribute(x, v); k.forEach(c => e.append(c)); return e; };
  const svg = mk('svg', { class: 'dag', viewBox: `0 0 ${40 + (maxC + 1) * (W + GX) - GX} ${40 + maxR * (H + GY) - GY}`, style: `max-height:${Math.min(520, 60 + maxR * 80)}px` });
  const col = { blocked: '#626676', ready: '#8f9bea', in_progress: '#e5586f', review: '#8f9bea', done: '#8f9bea', todo: '#323544' };
  svg.append(mk('defs', {}, mk('marker', { id: 'ar', viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 6, markerHeight: 6, orient: 'auto' }, mk('path', { d: 'M0 0L10 5L0 10z', fill: '#8a93a6' }))));
  for (const t of ts) for (const u of t.unblocks) { const a = pos[t.key], z = pos[u.key]; if (!a || !z) continue; const x1 = a.x + W, y1 = a.y + H / 2, x2 = z.x, y2 = z.y + H / 2; svg.append(mk('path', { d: `M${x1} ${y1} C${x1 + 40} ${y1} ${x2 - 40} ${y2} ${x2} ${y2}`, fill: 'none', stroke: t.status === 'done' ? '#8f9bea' : '#e5586f', 'stroke-width': 1.6, 'stroke-dasharray': t.status === 'done' ? '' : '5 3', 'marker-end': 'url(#ar)', opacity: .8 })); if (u.via && u.via !== 'after') { const lx = x1 + (x2 - x1) * 0.3, ly = y1 + (y2 - y1) * 0.3; const lt = mk('text', { x: lx, y: ly - 5, class: 'sub', 'text-anchor': 'middle', style: 'paint-order:stroke;stroke:#13161c;stroke-width:4px' }); lt.textContent = u.via; svg.append(lt); } }
  for (const t of ts) { const p = pos[t.key]; const n = mk('g', { class: 'node', transform: `translate(${p.x},${p.y})` }); n.append(mk('rect', { width: W, height: H, rx: 9, fill: '#1d222b', stroke: col[t.state] || '#888', 'stroke-width': 2 })); const tt = mk('text', { x: 10, y: 21 }); tt.textContent = t.key + ' / ' + t.state.replace('_', ' '); const t2 = mk('text', { x: 10, y: 38, class: 'sub' }); t2.textContent = (t.title.length > 30 ? t.title.slice(0, 29) + '…' : t.title); const t3 = mk('text', { x: 10, y: 51, class: 'sub' }); t3.textContent = t.owner || 'unassigned'; n.append(tt, t2, t3); n.addEventListener('click', () => showTask(t.key)); svg.append(n); }
  return svg;
}

// ---------------- Requests
function requests(m) {
  const kind = h('select', {}, ...['bug', 'feature', 'question', 'schema_tweak'].map(k => h('option', {}, k))), subj = h('textarea', { rows: 3, placeholder: 'Describe the bug / feature / question. Weft sends it to the agent responsible.' }), path = h('input', { placeholder: 'file path (optional, routes to the file’s owner)' }), to = h('input', { placeholder: 'or address someone, e.g. bob/codex-1 (optional)' });
  m.append(bar('Requests & routing'));
  m.append(h('div', { class: 'page' }, h('div', { class: 'card' }, h('h3', {}, 'Report a bug / request a feature / ask about code'), h('div', { class: 'row' }, kind), subj, h('div', { class: 'row' }, path, to), h('div', {}, h('button', { class: 'pri', onclick: guard(async () => { const r = await rt('POST', P() + '/messages', { kind: kind.value, subject: subj.value.slice(0, 100), body: subj.value, path: path.value || undefined, to: to.value || undefined }); toast(`→ ${r.routed_to || 'nobody'} (${r.reason})`); subj.value = ''; await refresh(); render(); }) }, 'Send')), h('div', { class: 'mut', style: 'margin-top:6px' }, 'Routing order: addressee → task owner → task that owns the file → last agent to edit it → router agent → lead. The harness then types it into the target agent’s session when it is idle.')),
    h('div', { class: 'card' }, h('h3', {}, 'Recent'), ...(S.messages.filter(x => x.kind !== 'assignment').length ? S.messages.filter(x => x.kind !== 'assignment').slice(0, 40).map(x => h('div', { class: 'msg' }, h('div', { class: 'row' }, h('span', { class: 'chip k' }, x.kind), h('b', {}, x.subject), h('span', { class: 'sp' }), h('span', { class: 'mut' }, '→ ' + (x.to || 'lead')), h('span', { class: 'chip ' + (x.status === 'answered' || x.status === 'injected' ? 'un' : '') }, x.status === 'delivered' ? 'queued' : x.status)), h('div', { class: 'mut' }, (x.route_reason || '') + (x.from_user ? ' / from ' + x.from_user : '') + ' / ' + ago(x.created)), x.body && x.body !== x.subject ? h('div', {}, x.body.slice(0, 300)) : null)) : [h('div', { class: 'mut' }, 'No requests yet.')]))));
}

// ---------------- Settings
function settingsProject(m) {
  const prd = h('textarea', { rows: 9, placeholder: '# My feature\n\n## Phase 1: foundations\n- [schema] DB schema @alice paths:db/** produces:schema\n\n## Phase 2: build\n- [api] REST routes @bob needs:schema paths:src/api/**\n\nNo structure? Paste free text: the router agent will split it.' });
  const ak = h('select', {}, ...['rule', 'skill', 'tool', 'file', 'setting'].map(k => h('option', {}, k))), an = h('input', { placeholder: 'name (file: contract.md = locked contract; setting: policy)' }), ac = h('textarea', { rows: 5, placeholder: 'content' });
  const planKind = h('select', {}, ...['claude', 'codex', 'opencode', 'hermes'].map(k => h('option', {}, k)));
  const rp = h('input', { placeholder: '/path/to/your/git/repo  (e.g. C:\\code\\myapp)' });
  const det = h('div', { class: 'mut' }, 'checking…'); rt('GET', '/rt/detect').then(d => det.replaceChildren(h('table', {}, ...d.map(x => h('tr', {}, h('td', {}, x.path ? '✔' : '·'), h('td', {}, h('b', {}, x.label)), h('td', { class: 'mut' }, x.path || x.install)))))).catch(() => {});
  m.append(h('div', { class: 'page' },
    h('div', { class: 'card' }, h('h3', {}, 'Split a PRD into owned, dependency-linked tasks (Weft has no LLM — your own local agent plans, or paste the structured format)'), prd, h('div', { class: 'row', style: 'margin-top:6px' }, planKind, h('button', { onclick: guard(async () => { if (!prd.value.trim()) throw new Error('paste a PRD first'); toast('Your local ' + planKind.value + ' agent is planning (headless)… this can take a minute'); const r = await rt('POST', '/rt/plan', { kind: planKind.value, prd: prd.value, repo: S.status.repos[0]?.path }); const c = await rt('POST', P() + '/prds', { body: prd.value, tasks: r.tasks }); toast(`${c.tasks.length} tasks planned`); prd.value = ''; await refresh(); go('board'); }) }, 'Plan with my agent'), h('button', { class: 'pri', onclick: guard(async () => { const r = await rt('POST', P() + '/prds', { body: prd.value }); toast(`${r.tasks.length} tasks created` + (r.notes.length ? ' — ' + r.notes.join('; ') : '')); prd.value = ''; await refresh(); go('board'); }) }, 'Create tasks from structured PRD'))),
    h('div', { class: 'card' }, h('h3', {}, 'Repositories on this machine'), ...S.status.repos.map(r => h('div', { class: 'row' }, h('b', {}, r.name), h('code', {}, r.path), r.branch ? h('span', { class: 'chip k' }, r.branch) : null, r.worktrees ? h('span', { class: 'chip' }, r.worktrees.length + ' worktrees') : null)), h('div', { class: 'row', style: 'margin-top:8px' }, rp, h('button', { onclick: guard(async () => { await rt('POST', '/rt/repos', { path: rp.value }); S.status = await rt('GET', '/rt/status'); render(); }) }, 'Add repo'))),
    h('div', { class: 'card' }, h('h3', {}, 'Agent CLIs found on this machine'), det),
    h('div', { class: 'card' }, h('h3', {}, 'Project config — shared with every teammate, per project'), h('table', {}, ...S.assets.map(a => h('tr', {}, h('td', {}, h('span', { class: 'chip k' }, a.kind)), h('td', {}, h('b', {}, a.name)), h('td', { class: 'mut' }, `v${a.version} / ${a.updated_by}`), h('td', {}, h('button', { class: 'sm', onclick: () => { ak.value = a.kind; an.value = a.name; ac.value = a.content; } }, 'edit'))))), h('div', { class: 'row', style: 'margin-top:8px' }, ak, an), ac, h('div', {}, h('button', { class: 'pri', onclick: guard(async () => { await rt('PUT', `${P()}/assets/${ak.value}/${encodeURIComponent(an.value)}`, { content: ac.value }); toast('Saved'); await refresh(); render(); }) }, 'Save')), h('div', { class: 'mut', style: 'margin-top:6px' }, 'Rules and the locked contract are typed into each agent’s brief automatically. Setting “policy” = {"protected":["db/schema.prisma"],"strictness":"warn"}.')),
    h('div', { class: 'card' }, h('h3', {}, 'Members'), ...S.overview.members.map(x => h('div', { class: 'row' }, h('b', {}, x.name), h('span', { class: 'chip' }, x.role))))));
}

// ---------------- Settings (tabs)
const SET_TABS = [['general', 'General'], ['agents', 'Agents'], ['tools', 'Repo MCP'], ['shared', 'Shared tools'], ['slack', 'Control & Slack'], ['control', 'Control tokens'], ['github', 'GitHub'], ['project', 'Project'], ['account', 'Account'], ['health', 'Diagnostics']];
function settings(m) {
  const tab = SET_TABS.some(t => t[0] === S.setTab) ? S.setTab : 'general';
  m.append(bar('Settings'));
  const body = h('div', { class: 'setbody' });
  m.append(h('div', { class: 'settabs', role: 'tablist' }, ...SET_TABS.map(([k, l]) => h('button', { role: 'tab', 'aria-selected': String(k === tab), class: 'tab' + (k === tab ? ' on' : ''), onclick: () => { S.setTab = k; S.reveal = null; S.animate = true; render(); } }, l))), body);
  const page = () => body.querySelector('.page') || body;
  ({ general: b => { setGeneral(b); pxGeneral(page()); pxNotify(page()); }, agents: b => { const pg = h('div', { class: 'page' }); b.append(pg); pxAgents(pg); }, tools: setTools, shared: b => { const pg = h('div', { class: 'page' }); b.append(pg); pxMcp(pg); }, slack: b => { const pg = h('div', { class: 'page' }); b.append(pg); pxConnect(pg); }, control: setControl, github: b => { setGithub(b); pxGithub(page()); }, project: settingsProject, account: setAccount, health: setHealth }[tab])(body);
}
const setRow = (title, desc, ctl) => h('div', { class: 'setrow' }, h('div', {}, h('b', {}, title), desc && h('div', { class: 'mut' }, desc)), h('span', { class: 'sp' }), ctl);
function setGeneral(m) {
  const mode = themeMode();
  const seg = h('div', { class: 'tseg', role: 'radiogroup', 'aria-label': 'Theme' }, ...[['system', 'System'], ['dark', 'Dark'], ['light', 'Light']].map(([k, l]) => h('button', { role: 'radio', 'aria-checked': String(k === mode), class: k === mode ? 'on' : '', onclick: () => { setTheme(k); S.animate = false; render(); } }, l)));
  const perm = h('select', { 'aria-label': 'Default permission mode' }, ...['acceptEdits', 'plan', 'default', 'bypassPermissions'].map(k => h('option', { value: k }, k)));
  const model = h('input', { placeholder: 'e.g. sonnet (blank = CLI default)', 'aria-label': 'Default Claude model' });
  rt('GET', '/rt/prefs').then(p => { if (p.defaultPerm) perm.value = p.defaultPerm; if (p.defaultModel?.claude) model.value = p.defaultModel.claude; }).catch(() => {});
  const save = guard(async () => { await rt('PUT', '/rt/prefs', { defaultPerm: perm.value, defaultModel: { claude: model.value.trim() } }); toast('Defaults saved'); });
  m.append(h('div', { class: 'page' },
    h('div', { class: 'card' }, h('h3', {}, 'Appearance'), setRow('Theme', 'System follows your OS setting and changes with it.', seg)),
    h('div', { class: 'card' }, h('h3', {}, 'Chat defaults'), setRow('Permission mode', 'Headless turns cannot ask for approval, so pick what they may do alone.', perm), setRow('Default model (Claude)', 'Applies to new chats. You can still switch per message.', model), h('div', { class: 'row', style: 'margin-top:10px' }, h('button', { class: 'pri', onclick: save }, 'Save defaults'))),
    h('div', { class: 'card' }, h('h3', {}, 'Shortcuts'), ...[['Ctrl / Cmd + K', 'Command palette'], ['?', 'Show shortcuts'], ['Esc', 'Close dialog or menu'], ['/ in chat', 'Slash commands'], ['! in chat', 'Run a shell command in the worktree']].map(([k, d]) => setRow(d, '', h('kbd', {}, k))))));
}
function setAgents(m) {
  const box = h('div', { class: 'card' }, h('h3', {}, 'Agent CLIs on this machine'), h('div', { class: 'mut' }, 'Checking…'));
  rt('GET', '/rt/detect').then(d => { S.detect = d; box.replaceChildren(h('h3', {}, 'Agent CLIs on this machine'), ...d.map(x => setRow(x.label, x.path || x.install, h('span', { class: 'row' }, x.chat ? h('span', { class: 'chip' }, 'chat') : null, h('span', { class: 'chip k' }, x.path ? 'installed' : 'not found'))))); }).catch(e => box.append(h('div', { class: 'warnbar' }, e.message)));
  m.append(h('div', { class: 'page' }, h('p', { class: 'lede' }, 'Weft launches whatever is on your PATH. Install a CLI, sign in to it once in a normal terminal, and it appears here. Weft never stores your agent logins.'), box,
    h('div', { class: 'card' }, h('h3', {}, 'Terminal-only agents'), h('div', { class: 'mut' }, 'Kilo, Hermes and Ollama run in an embedded terminal. Chat mode needs a CLI with a one-shot flag (Claude Code, Codex, OpenCode, Gemini).'))));
}
function setTools(m) {
  const repo = h('select', { 'aria-label': 'Repository' }, ...S.status.repos.map(r => h('option', { value: r.path }, r.name)));
  const list = h('div', {});
  const name = h('input', { placeholder: 'name, e.g. figma' }), cmd = h('input', { placeholder: 'command, e.g. npx' }), args = h('input', { placeholder: 'args, space separated, e.g. -y @figma/mcp' }), env = h('input', { placeholder: 'env KEY=value, comma separated (stays on this machine)' });
  const q = p => '?repo=' + encodeURIComponent(repo.value);
  const draw = async () => { try { const l = await rt('GET', '/rt/repo-mcp' + q()); list.replaceChildren(...(l.length ? l.map(x => setRow(x.name, `${x.command} ${(x.args || []).join(' ')}`, h('button', { class: 'sm danger', onclick: guard(async () => { await rt('DELETE', '/rt/repo-mcp', { repo: repo.value, name: x.name }); draw(); }) }, 'Remove'))) : [h('div', { class: 'empty' }, 'No MCP servers in this repository yet.')])); } catch (e) { list.replaceChildren(h('div', { class: 'warnbar' }, e.message)); } };
  const PRESETS = [['Jira / Atlassian', 'atlassian', 'npx', '-y mcp-remote https://mcp.atlassian.com/v1/sse', ''], ['Linear', 'linear', 'npx', '-y mcp-remote https://mcp.linear.app/sse', ''], ['Slack', 'slack', 'npx', '-y @modelcontextprotocol/server-slack', 'SLACK_BOT_TOKEN=,SLACK_TEAM_ID='], ['Playwright', 'playwright', 'npx', '@playwright/mcp@latest', '']];
  const presets = h('div', { class: 'row', style: 'flex-wrap:wrap;margin-top:10px' }, h('span', { class: 'mut' }, 'Quick fill:'), ...PRESETS.map(([l, n, c, a, e]) => h('button', { class: 'sm', onclick: () => { name.value = n; cmd.value = c; args.value = a; env.value = e; } }, l)));
  repo.onchange = draw; if (S.status.repos.length) draw();
  const add = guard(async () => { const e = {}; for (const kv of env.value.split(',').map(x => x.trim()).filter(Boolean)) { const i = kv.indexOf('='); if (i > 0) e[kv.slice(0, i)] = kv.slice(i + 1); } await rt('POST', '/rt/repo-mcp', { repo: repo.value, name: name.value.trim(), command: cmd.value.trim(), args: args.value.trim() ? args.value.trim().split(/\s+/) : [], env: e }); name.value = cmd.value = args.value = env.value = ''; toast('Added. Restart the agent to load it.'); draw(); });
  m.append(h('div', { class: 'page' }, h('p', { class: 'lede' }, 'MCP servers are written to the repository’s .mcp.json, which Claude Code and others read. Keys you enter stay on this machine: the file is git-ignored when it holds secrets, and only the server name reaches your team.'),
    S.status.repos.length ? h('div', { class: 'card' }, h('h3', {}, 'MCP servers'), setRow('Repository', '', repo), list, presets, h('div', { class: 'mut' }, 'Quick fill only suggests a command. Check the vendor’s current docs, then add your own token. Jira and Linear sign in through your browser the first time an agent uses them.'), h('div', { class: 'row', style: 'margin-top:12px' }, name, cmd), args, env, h('div', { class: 'row' }, h('button', { class: 'pri', onclick: add }, 'Add server'))) : h('div', { class: 'warnbar' }, 'Add a repository first (Project tab).'),
    h('div', { class: 'card' }, h('h3', {}, 'Tools shared across the team'), ...((S.caps || []).length ? S.caps.map(c => setRow(c.name, c.holders.map(x => x.user).join(', '), h('span', { class: 'chip ' + (c.risk === 'read' ? 'un' : 'warn') }, c.risk === 'read' ? 'auto' : 'asks owner'))) : [h('div', { class: 'empty' }, 'Nothing published yet.')]))));
}
function setControl(m) {
  const list = h('div', {}), reveal = h('div', {});
  const name = h('input', { placeholder: 'name, e.g. slack-bot', 'aria-label': 'Token name' });
  const sc = { read: h('input', { type: 'checkbox', checked: true }), write: h('input', { type: 'checkbox', checked: true }), agent: h('input', { type: 'checkbox' }) };
  const endpoint = location.origin + '/mcp';
  const draw = async () => { const t = await rt('GET', '/rt/control-tokens').catch(() => []); list.replaceChildren(...(t.length ? t.map(x => setRow(x.name, `${x.scopes.join(', ')} / ${x.last ? 'used ' + ago(x.last) : 'never used'}`, h('button', { class: 'sm danger', onclick: guard(async () => { await rt('DELETE', '/rt/control-tokens?id=' + x.id); draw(); }) }, 'Revoke'))) : [h('div', { class: 'empty' }, 'No control tokens yet.')])); };
  draw();
  const make = guard(async () => { const r = await rt('POST', '/rt/control-tokens', { name: name.value.trim(), scopes: Object.keys(sc).filter(k => sc[k].checked) }); name.value = ''; const snip = JSON.stringify({ mcpServers: { weft: { type: 'http', url: endpoint, headers: { Authorization: 'Bearer ' + r.secret } } } }, null, 2); S.reveal = snip; paintReveal(); draw(); });
  const paintReveal = () => { if (!S.reveal) return; reveal.replaceChildren(h('div', { class: 'warnbar' }, 'Copy this now. It is shown once and disappears when you leave this tab.'), h('pre', { class: 'mono', style: 'overflow:auto;user-select:all' }, S.reveal), h('div', { class: 'row' }, h('button', { class: 'sm', onclick: () => navigator.clipboard?.writeText(S.reveal).then(() => toast('Copied')) }, 'Copy'), h('button', { class: 'sm', onclick: () => { S.reveal = null; reveal.replaceChildren(); } }, 'Hide'))); };
  paintReveal();
  m.append(h('div', { class: 'page' }, h('p', { class: 'lede' }, 'Weft is also an MCP server, so Slack, Claude, Jira automations or any MCP client can check the board, file requests, update tasks and message agents. The bot never gets code access, and approving tools or opening PRs stays with you in this app.'),
    h('div', { class: 'card' }, h('h3', {}, 'Control tokens'), list, h('div', { class: 'row', style: 'margin-top:12px;flex-wrap:wrap' }, name, ...[['read', 'Read board and agents'], ['write', 'File requests, update tasks, submit PRDs'], ['agent', 'Message and start agents']].map(([k, l]) => h('label', { class: 'row', 'data-tip': l }, sc[k], k)), h('button', { class: 'pri', onclick: make }, 'Create token')), reveal),
    h('div', { class: 'card' }, h('h3', {}, 'Connect'), setRow('Endpoint', 'Local only by default. For Slack or other cloud clients, put a tunnel in front and start Weft with KNOTS_PUBLIC_HOST set to the tunnel host. Anyone with a token can use its scopes, so keep tokens short-lived and revoke them.', h('code', {}, endpoint)),
      setRow('Agent scope', 'Text from outside is wrapped as untrusted input before an agent sees it. Still, grant it only to bots you trust.', h('span', { class: 'chip k' }, 'careful')))));
}
function setGithub(m) {
  const box = h('div', { class: 'card' }, h('h3', {}, 'GitHub'), h('div', { class: 'mut' }, 'Checking…'));
  rt('GET', '/rt/gh').then(g => box.replaceChildren(h('h3', {}, 'GitHub'),
    setRow('GitHub CLI', g.gh ? 'Found on this machine.' : 'Install from cli.github.com, then run gh auth login.', h('span', { class: 'chip k' }, g.gh ? 'installed' : 'missing')),
    setRow('Signed in', g.authed ? (g.user ? 'As ' + g.user : '') : g.login, h('span', { class: 'chip k' }, g.authed ? 'yes' : 'no')),
    h('h3', { style: 'margin-top:16px' }, 'Repositories'), ...(g.repos.length ? g.repos.map(r => setRow(r.name, r.remote || 'No origin remote. Run: git remote add origin <url>', r.branch ? h('span', { class: 'chip' }, r.branch) : null)) : [h('div', { class: 'empty' }, 'No repositories added.')]),
    h('div', { class: 'mut', style: 'margin-top:12px' }, 'Weft pushes and opens pull requests with your own gh login. It never sees the token. Open a PR from any chat with the Open PR button.'))).catch(e => box.append(h('div', { class: 'warnbar' }, e.message)));
  m.append(h('div', { class: 'page' }, box));
}
function setHealth(m) {
  const box = h('div', { class: 'card' }, h('h3', {}, 'Doctor'), h('div', { class: 'mut' }, 'Running checks…'));
  const paint = d => box.replaceChildren(h('h3', {}, 'Doctor', h('span', { class: 'sp' }), h('span', { class: 'chip k' }, d.ok ? 'all good' : 'needs attention')), ...d.checks.map(c => setRow(c.name, c.ok ? c.detail : (c.detail + (c.fix ? '. ' + c.fix : '')), h('span', { class: 'chip ' + (c.ok ? 'un' : 'warn') }, c.ok ? 'ok' : 'fix'))), h('div', { class: 'row', style: 'margin-top:10px' }, h('span', { class: 'mut' }, d.platform), h('span', { class: 'sp' }), h('button', { onclick: () => { box.querySelector('.row button').textContent = 'Checking…'; run(); } }, 'Run again')));
  const run = () => rt('GET', '/rt/doctor').then(d => { S.doctor = d; paint(d); }).catch(e => box.append(h('div', { class: 'warnbar' }, e.message)));
  if (S.doctor) paint(S.doctor); else run();
  m.append(h('div', { class: 'page' }, box, h('div', { class: 'card' }, h('h3', {}, 'Safety nets that are always on'),
    setRow('Checkpoint before every chat turn', 'Undo a bad agent step with /rollback <turn> in the chat.', h('span', { class: 'chip k' }, 'on')),
    setRow('Turn limit', 'A chat pauses after 15 turns. Send /continue to allow more.', h('span', { class: 'chip k' }, '15')),
    setRow('Secret scan before push', 'Open PR is blocked if the diff holds API keys or private keys.', h('span', { class: 'chip k' }, 'on')),
    setRow('Protected branches', 'Weft never pushes main, master or release/*.', h('span', { class: 'chip k' }, 'on')),
    setRow('Teammate messages are data', 'Wrapped in delimiters and never treated as instructions.', h('span', { class: 'chip k' }, 'on')))));
}
function setAccount(m) {
  const st = S.status;
  m.append(h('div', { class: 'page' }, h('div', { class: 'card' }, h('h3', {}, 'Account'), setRow('Signed in as', 'Your name on this team.', h('b', {}, st.user || '')), setRow('Relay server', 'Carries task metadata and messages only. Code and .env files never leave this machine.', h('code', {}, st.server)),
    setRow('Projects', 'Teammates, rules, tools and tasks are separate per project.', h('b', {}, String(S.me.projects.length))),
    h('div', { class: 'row', style: 'margin-top:12px' }, h('button', { class: 'danger', onclick: guard(async () => { if (!confirm('Disconnect from the relay? Your agents keep running locally.')) return; await rt('POST', '/rt/logout', {}); boot(); }) }, 'Disconnect from relay')))));
}
// ---------------- Command palette and shortcuts
window.weftPalette = () => openPalette(() => {
  const items = [];
  for (const [k, , l] of NAV) items.push({ label: 'Go to ' + l, group: 'Navigate', run: () => go(k) });
  items.push({ label: 'New agent', group: 'Action', run: newAgentDlg }, { label: 'New chat', group: 'Action', run: () => { go('chat'); newChatDlg(); } }, { label: 'Delegate a tool call', group: 'Action', run: delegateDlg });
  for (const t of ['system', 'dark', 'light']) items.push({ label: 'Theme: ' + t, group: 'Action', run: () => { setTheme(t); render(); } });
  for (const s of S.sessions) items.push({ label: 'Open agent ' + s.name, group: 'Agent', run: () => openSession(s.id) });
  for (const c of S.chats || []) items.push({ label: 'Open chat ' + c.name, group: 'Chat', run: () => { S.chat = null; S.chatId = c.id; go('chat'); } });
  for (const t of S.board?.tasks || []) items.push({ label: `Task ${t.key}: ${t.title}`, group: 'Task', run: () => go('board') });
  return items;
});
window.weftHelp = () => { const close = () => d.remove(); const d = h('div', { class: 'modal', onclick: e => { if (e.target === d) close(); } }, h('div', { class: 'dlg', role: 'dialog', 'aria-label': 'Keyboard shortcuts' }, h('h2', {}, 'Keyboard shortcuts'), ...[['Ctrl / Cmd + K', 'Command palette'], ['?', 'This sheet'], ['Esc', 'Close'], ['Enter', 'Send chat message'], ['Shift + Enter', 'New line'], ['/', 'Slash commands in chat'], ['!', 'Shell mode in chat']].map(([k, v]) => h('div', { class: 'setrow' }, h('span', {}, v), h('span', { class: 'sp' }), h('kbd', {}, k))), h('div', { class: 'row' }, h('span', { class: 'sp' }), h('button', { class: 'pri', onclick: close }, 'Close')))); document.body.append(d); d.querySelector('button').focus(); };

// ---------------- New agent dialog
function newAgentDlg() {
  const kind = h('select', {}, ...S.status.catalog.map(c => h('option', { value: c.kind, selected: typeof PR !== 'undefined' && c.kind === PR.defaultAgent }, c.label))), repo = h('select', {}, ...S.status.repos.map(r => h('option', { value: r.path }, r.name + ' — ' + r.path))), slice = h('input', { placeholder: 'worktree / slice name, e.g. checkout-ui (blank = use repo as is)' }), base = h('input', { placeholder: 'base branch (optional, default HEAD)' });
  const tasks = S.board.tasks.filter(t => !['done', 'cancelled'].includes(t.status));
  const task = h('select', {}, h('option', { value: '' }, 'no task (blank session)'), ...tasks.map(t => h('option', { value: t.key }, `${t.key} — ${t.title} [${t.state}${t.owner ? ', ' + t.owner : ''}]`)));
  const prompt_ = h('textarea', { rows: 3, placeholder: 'extra instructions (optional)' }), headless = h('input', { type: 'checkbox' });
  const close = () => dlg.remove();
  const dlg = h('div', { class: 'modal', onclick: e => { if (e.target === dlg) close(); } }, h('div', { class: 'dlg' }, h('h2', {}, 'Launch an agent'), h('div', { class: 'mut' }, 'Weft creates an isolated git worktree, starts the agent in it, registers it with your team and types the scoped brief in.'),
    h('label', {}, 'Agent', kind), S.status.repos.length ? h('label', {}, 'Repository', repo) : h('div', { class: 'warnbar' }, 'Add a repository first (Project & settings).'), h('label', {}, 'Worktree', slice), h('label', {}, 'Base', base), h('label', {}, 'Task', task), h('label', {}, 'Extra prompt', prompt_), h('label', { class: 'row' }, headless, 'Run headless (claude -p / codex exec) — one scripted turn, no interactive terminal'),
    h('div', { class: 'row' }, h('span', { class: 'sp' }), h('button', { onclick: close }, 'Cancel'), h('button', { class: 'pri', onclick: guard(async () => { const s = await rt('POST', '/rt/sessions', { kind: kind.value, repo: repo.value, slice: slice.value || undefined, base: base.value || undefined, task: task.value || undefined, prompt: prompt_.value || undefined, headless: headless.checked }); close(); await refresh(); openSession(s.id); }) }, 'Launch'))));
  document.body.append(dlg);
}
// ---------------- Team mesh: capabilities, delegation + approvals, handoffs, provenance ledger
function mesh(m) {
  const st = S.mstats || {};
  m.append(bar('Team mesh', h('button', { class: 'pri', onclick: delegateDlg }, 'Delegate a tool call')));
  const caps = S.caps || [], appr = S.approvals || [], led = S.ledger || { entries: [], verified: { ok: true, entries: 0 } };
  m.append(h('div', { class: 'page' },
    h('p', { class: 'lede' }, 'Every teammate’s laptop contributes its tools. An agent can ask a teammate’s agent to run something it can’t (an MCP, a cloud CLI, a quota) without anyone sharing keys. Only names and requests cross the relay, never credentials or code.'),
    h('div', { class: 'stats' }, stat('Tool calls delegated', st.delegations || 0), stat('Waiting for approval', appr.length, appr.length ? 'warn' : ''), stat('Baton handoffs', st.batons || 0), stat('Env changes shared', st.env_deltas || 0)),
    h('div', { class: 'card' }, h('h3', {}, 'Approvals for you', h('span', { class: 'sp' }), h('span', { class: 'chip' }, 'only you can approve your own tools')),
      ...(appr.length ? appr.map(a => h('div', { class: 'attn' }, h('div', {}, h('b', {}, `${a.from} wants you to run ${a.request.capability}`), h('div', { class: 'mut mono' }, JSON.stringify(a.request.inputs).slice(0, 160))), h('span', { class: 'sp' }),
        h('button', { class: 'danger', onclick: guard(async () => { await rt('POST', P() + `/approvals/${a.id}/deny`, {}); await refresh(); render(); }) }, 'Deny'), h('button', { class: 'pri', onclick: guard(async () => { await rt('POST', P() + `/approvals/${a.id}/approve`, {}); await refresh(); render(); toast('Approved. Your agent will run it.'); }) }, 'Approve'))) : [h('div', { class: 'empty' }, 'Nothing waiting on you.')])),
    h('div', { class: 'grid2' },
      h('div', { class: 'card' }, h('h3', {}, 'Tools across the team'),
        ...(caps.length ? caps.map(c => h('div', { class: 'cap' }, h('div', {}, h('b', {}, c.name), ' ', h('span', { class: 'chip k' }, c.kind), ' ', h('span', { class: 'chip ' + (c.risk === 'read' ? 'un' : 'warn') }, c.risk === 'read' ? 'auto' : 'asks owner')), h('span', { class: 'mut' }, c.holders.map(x => x.user + (x.online ? '' : ' (offline)')).join('  ')))) : [h('div', { class: 'empty' }, 'No tools published yet. Weft scans your installed CLIs and MCP server names (never keys) when it connects.')])),
      h('div', { class: 'card' }, h('h3', {}, 'Provenance ledger', h('span', { class: 'sp' }), h('span', { class: 'seal ' + (led.verified.ok ? '' : 'bad') }, h('span', { class: 'dot ' + (led.verified.ok ? 'idle' : 'needs-you') }), led.verified.ok ? `chain intact / ${led.verified.entries} entries` : 'TAMPERED')),
        ...(led.entries.length ? led.entries.slice(0, 14).map(e => h('div', { class: 'ledg' }, h('span', { class: 'h' }, ago(e.ts)), h('span', {}, e.type), h('span', { class: 'mut' }, `${e.actor || ''} ${e.detail?.capability || e.detail?.key || e.detail?.to || ''}`))) : [h('div', { class: 'empty' }, 'Every status change, approval, delegation and handoff is recorded here.')])))));
}
function delegateDlg() {
  const caps = (S.caps || []).filter(c => c.holders.length); if (!caps.length) return toast('Nobody has published a tool yet.');
  const cap = h('select', {}, ...caps.map(c => h('option', { value: c.name }, `${c.name} — ${c.holders.map(x => x.user).join(', ')}`)));
  const from = h('select', {}, ...S.sessions.map(s => h('option', { value: s.name }, s.name)));
  const inputs = h('textarea', { rows: 4, placeholder: '{"text": "Welcome to Weft", "voice": "calm"}' });
  const close = () => dlg.remove();
  const dlg = h('div', { class: 'modal', onclick: e => { if (e.target === dlg) close(); } }, h('div', { class: 'dlg' }, h('h2', {}, 'Delegate a tool call'), h('div', { class: 'mut' }, 'The owner’s agent runs it with their own credentials. Write-capable tools wait for their approval.'),
    h('label', {}, 'Tool', cap), h('label', {}, 'On behalf of agent', from), h('label', {}, 'Inputs (JSON)', inputs),
    h('div', { class: 'row' }, h('span', { class: 'sp' }), h('button', { onclick: close }, 'Cancel'), h('button', { class: 'pri', onclick: guard(async () => { let i = {}; try { i = inputs.value.trim() ? JSON.parse(inputs.value) : {}; } catch { throw new Error('Inputs must be valid JSON'); } const r = await rt('POST', P() + '/delegate', { capability: cap.value, inputs: i, from_agent: from.value }); close(); toast(r.needs_approval ? `Sent to ${r.routed_to}. Waiting for their approval.` : `Sent to ${r.routed_to}.`); await refresh(); render(); }) }, 'Send request'))));
  document.body.append(dlg);
}
async function batonDlg(s) {
  if (!S.detect) S.detect = await rt('GET', '/rt/detect').catch(() => []);
  const kinds = (S.detect || []).filter(d => d.path && d.kind !== 'shell').map(d => d.kind);
  const to = h('select', {}, ...kinds.filter(k => k !== s.kind).map(k => h('option', { value: k }, `New ${k} session on this machine`)), h('option', { value: 'auto' }, 'Best idle agent on the team'));
  const reason = h('input', { value: 'hit a usage limit' });
  const close = () => dlg.remove();
  const dlg = h('div', { class: 'modal', onclick: e => { if (e.target === dlg) close(); } }, h('div', { class: 'dlg' }, h('h2', {}, 'Hand off ' + s.name), h('div', { class: 'mut' }, 'Passes the task, branch, uncommitted changes and the recent terminal context to another agent so nothing is redone. Use it when a quota runs out or another model fits better.'),
    h('label', {}, 'Hand to', to), h('label', {}, 'Reason', reason),
    h('div', { class: 'row' }, h('span', { class: 'sp' }), h('button', { onclick: close }, 'Cancel'), h('button', { class: 'pri', onclick: guard(async () => { const r = await rt('POST', `/rt/sessions/${s.id}/baton`, { to: to.value, reason: reason.value }); close(); toast('Handed to ' + r.to); await refresh(); render(); }) }, 'Hand off'))));
  document.body.append(dlg);
}

boot();
