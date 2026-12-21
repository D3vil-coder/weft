'use strict';
// Chat view: talk to an agent turn by turn (model picker, context meter, slash commands, images, dictation, shell).
const SLASH = [
  ['/model', 'Switch model for the next turn', '<name>'], ['/perm', 'Permission mode (claude)', 'acceptEdits | plan | bypassPermissions'], ['/clear', 'Start a fresh conversation', ''], ['/rollback', 'Restore files to before a turn', '<turn>'], ['/continue', 'Allow 15 more turns after the limit', ''],
  ['/context', 'Show context size and cost', ''], ['/status', 'Branch, task, model', ''], ['/diff', 'Uncommitted changes in this worktree', ''],
  ['/task', 'Attach a task: its brief goes with your next message', '<key>'], ['/spawn', 'Start a helper agent (subagent) in a new worktree', '<kind> [task]'],
  ['/handoff', 'Pass this conversation to another agent', '<kind>'], ['/stop', 'Stop the current answer', ''], ['/help', 'List commands', ''],
];
const CTX_WINDOW = { claude: 200000, mock: 200000 };
let chatLog, chatMap = new Map(), recog = null, chatImgs = [], chatHist = [], busyT;

async function loadChats() { try { S.chats = await rt('GET', '/rt/chats'); } catch { S.chats = S.chats || []; } }
async function openChat(id) { S.chatId = id; localStorage.weftChat = id; try { S.chat = await rt('GET', '/rt/chats/' + id); } catch (e) { S.chat = null; toast(e.message); } if (S.view !== 'chat') go('chat'); else renderMain(); }
function chatsChanged() { loadChats().then(() => { if (S.view === 'chat') drawChatList(); renderSide?.(); }); }
function chatEvent(m) {
  if (m.id !== S.chatId || !S.chat) { if (m.ev === 'busy') chatsChanged(); return; }
  if (m.ev === 'message') { S.chat.messages.push(m.data); if (chatLog) { chatLog.append(msgEl(m.data)); stick(); } }
  else if (m.ev === 'delta') { const e = chatMap.get(m.data.id); const msg = S.chat.messages.find(x => x.id === m.data.id); if (msg) msg.text += m.data.text; if (e && msg) { fillBody(e.body, msg.text); stick(); } }
  else if (m.ev === 'busy') { S.chat.busy = m.data; drawComposerState(); if (!m.data) rt('GET', '/rt/chats/' + S.chatId).then(c => { S.chat = { ...S.chat, usage: c.usage, turns: c.turns }; drawMeter(); }); chatsChanged(); }
  else if (m.ev === 'reset') { S.chat.messages = []; drawLog(); }
  drawMeter();
}
const stick = () => { if (chatLog && chatLog.scrollHeight - chatLog.scrollTop - chatLog.clientHeight < 160) chatLog.scrollTop = chatLog.scrollHeight; };

// ---- minimal safe markdown: fences, inline code, bold, bullets, headings (DOM only, no innerHTML)
function fillBody(el, text) {
  el.replaceChildren();
  const parts = text.split(/```/);
  parts.forEach((p, i) => {
    if (i % 2) { const nl = p.indexOf('\n'); const lang = nl > -1 ? p.slice(0, nl).trim() : ''; const code = nl > -1 ? p.slice(nl + 1) : p; const pre = h('pre', {}, h('code', {}, code.replace(/\n$/, ''))); if (lang) pre.prepend(h('span', { class: 'lang' }, lang)); pre.append(h('button', { class: 'ghost sm copy', 'data-tip': 'Copy', 'aria-label': 'Copy code', onclick: e => { navigator.clipboard?.writeText(code); e.currentTarget.dataset.tip = 'Copied'; } }, 'copy')); el.append(pre); return; }
    for (const line of p.split('\n')) {
      if (!line.trim()) continue;
      const bullet = line.match(/^\s*[-*]\s+(.*)/), head = line.match(/^#{1,4}\s+(.*)/);
      const d = h('div', { class: bullet ? 'li' : head ? 'hd' : '' }); inline(d, bullet ? bullet[1] : head ? head[1] : line); el.append(d);
    }
  });
}
function inline(d, t) { for (const tok of t.split(/(`[^`]+`|\*\*[^*]+\*\*)/)) { if (!tok) continue; if (tok[0] === '`' && tok.length > 2) d.append(h('code', {}, tok.slice(1, -1))); else if (tok.startsWith('**') && tok.length > 4) d.append(h('b', {}, tok.slice(2, -2))); else d.append(tok); } }

function msgEl(m) {
  let el;
  if (m.role === 'tool') { const det = h('details', { class: 'tool' }, h('summary', {}, h('span', { class: 'st done' }, ''), h('b', {}, m.text), h('span', { class: 'mut mono' }, (m.meta?.input || '').slice(0, 80))), h('pre', {}, h('code', {}, m.meta?.input || ''))); el = det; chatMap.set(m.id, { el }); return el; }
  const body = h('div', { class: 'body' }); fillBody(body, m.text);
  const who = m.role === 'user' ? 'you' : m.role === 'assistant' ? (S.chat?.name || 'agent') : m.role === 'shell' ? 'shell' : 'weft';
  el = h('div', { class: 'msg2 ' + m.role }, h('div', { class: 'who' }, who, h('span', { class: 'mut' }, new Date(m.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }))), body);
  if (m.role === 'shell') body.classList.add('mono');
  chatMap.set(m.id, { el, body }); return el;
}
function drawLog() {
  chatMap = new Map(); if (!chatLog) return;
  const c = S.chat; chatLog.replaceChildren(...(c.messages.length ? c.messages.map(msgEl) : [h('div', { class: 'empty chatempty' }, h('div', {}, h('b', {}, 'Talk to ' + c.name), h('div', { class: 'mut' }, 'Ask for a change, paste a screenshot, or type / for commands and ! to run a shell command in this worktree.'), h('div', { class: 'row', style: 'margin-top:10px' }, ...['/help', '/status', '/diff', '!git log --oneline -5'].map(x => h('button', { class: 'sm', onclick: () => { const t = $('#cin'); t.value = x; t.focus(); slashMenu(); } }, x)))))]));
  chatLog.scrollTop = chatLog.scrollHeight;
}
function drawMeter() {
  const el = $('#meter'); if (!el || !S.chat) return;
  const u = S.chat.usage, win = CTX_WINDOW[S.chat.kind] || 128000, pct = Math.min(100, (u.tokens / win) * 100);
  el.replaceChildren(h('div', { class: 'bar' }, h('i', { style: `width:${pct}%` + (pct > 80 ? ';background:var(--acc)' : '') })), h('span', { class: 'mono' }, `${fmtTok(u.tokens)} / ${fmtTok(win)}`));
  el.dataset.tip = `About ${u.tokens.toLocaleString()} tokens of a ${win.toLocaleString()} window${u.cost ? `, $${u.cost.toFixed(4)} spent` : ''}. Estimated from text size unless the CLI reports usage.`;
}
const fmtTok = n => n >= 1000 ? (n / 1000).toFixed(n >= 10000 ? 0 : 1) + 'k' : String(n);
function drawComposerState() {
  const c = S.chat, b = $('#csend'); if (!b) return;
  b.replaceChildren(c.busy ? 'Stop' : 'Send'); b.className = c.busy ? 'danger' : 'pri'; b.onclick = c.busy ? () => rt('POST', `/rt/chats/${c.id}/stop`, {}) : sendChat;
  const st = $('#cstate'); st.replaceChildren(...(c.busy ? [h('span', { class: 'st in_progress' }, 'working'), ' ', h('span', { class: 'mut mono', id: 'clock' }, '0s')] : []));
  clearInterval(busyT); if (c.busy) { const t0 = Date.now(); busyT = setInterval(() => { const e = $('#clock'); if (e) e.textContent = Math.round((Date.now() - t0) / 1000) + 's'; }, 1000); }
}

// ---- composer
function slashMenu() {
  const t = $('#cin'), menu = $('#smenu'); const v = t.value;
  t.parentElement.classList.toggle('shellmode', v.startsWith('!'));
  if (!/^\/\w*$/.test(v)) { menu.hidden = true; return; }
  const items = SLASH.filter(s => s[0].startsWith(v)); menu.hidden = !items.length; menu.dataset.sel = 0;
  menu.replaceChildren(...items.map((s, i) => h('div', { class: 'cmd' + (i === 0 ? ' on' : ''), role: 'option', onclick: () => { t.value = s[0] + ' '; menu.hidden = true; t.focus(); } }, h('b', {}, s[0]), h('span', { class: 'mut' }, s[1]), h('span', { class: 'mut mono' }, s[2]))));
}
function menuKey(e) {
  const menu = $('#smenu'); if (menu.hidden) return false; const rows = [...menu.children]; let i = +menu.dataset.sel;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { i = (i + (e.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length; menu.dataset.sel = i; rows.forEach((r, j) => r.classList.toggle('on', j === i)); e.preventDefault(); return true; }
  if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) { rows[i]?.click(); e.preventDefault(); return true; }
  if (e.key === 'Escape') { menu.hidden = true; e.preventDefault(); return true; }
  return false;
}
async function sendChat() {
  const t = $('#cin'), text = t.value.trim(); if ((!text && !chatImgs.length) || !S.chat) return;
  const images = chatImgs.splice(0); drawThumbs(); t.value = ''; t.style.height = ''; chatHist.unshift(text); $('#smenu').hidden = true;
  try { await rt('POST', `/rt/chats/${S.chat.id}/send`, { text, images }); } catch (e) { toast(e.message); t.value = text; }
}
function addImage(file) {
  if (!file || !/^image\//.test(file.type)) return toast('Only images can be attached.');
  if (file.size > 8_000_000) return toast('Image is over 8 MB.'); if (chatImgs.length >= 4) return toast('Up to 4 images per message.');
  const r = new FileReader(); r.onload = () => { chatImgs.push({ name: file.name || 'pasted.png', data: r.result }); drawThumbs(); }; r.readAsDataURL(file);
}
function drawThumbs() { const el = $('#thumbs'); if (!el) return; el.replaceChildren(...chatImgs.map((im, i) => h('div', { class: 'thumb' }, h('img', { src: im.data, alt: im.name }), h('button', { class: 'ghost sm', 'aria-label': 'Remove image', onclick: () => { chatImgs.splice(i, 1); drawThumbs(); } }, 'x')))); }
function toggleMic() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition; const b = $('#cmic');
  if (!SR) return toast('Dictation is not available in this browser. Windows: press Win+H to dictate into the box.');
  if (recog) { recog.stop(); return; }
  recog = new SR(); recog.interimResults = true; recog.continuous = true; const t = $('#cin'); const base = t.value ? t.value + ' ' : '';
  recog.onresult = e => { t.value = base + [...e.results].map(r => r[0].transcript).join(''); };
  recog.onend = () => { recog = null; b?.classList.remove('rec'); }; recog.onerror = e => { toast('Dictation: ' + e.error); };
  recog.start(); b.classList.add('rec');
}

// ---- view
function chatView(m) {
  m.append(bar('Chat', h('button', { class: 'pri', onclick: newChatDlg }, icon('plus'), 'New chat')));
  const wrap = h('div', { class: 'chatwrap' }, h('div', { class: 'chatlist', id: 'clist' }), h('div', { class: 'convo', id: 'convo' }));
  m.append(wrap); drawChatList();
  if (!S.chat && S.chatId) openChat(S.chatId); else if (!S.chat && S.chats?.length) openChat(S.chats[0].id);
  if (S.chat) drawConvo(); else $('#convo').append(h('div', { class: 'empty chatempty' }, h('div', {}, h('b', {}, 'No chat open'), h('div', { class: 'mut' }, 'Start a chat with an agent in its own worktree. Claude, Codex, OpenCode and Gemini run one turn at a time; Kilo and Hermes are terminal-only for now.'), h('button', { class: 'pri', style: 'margin-top:10px', onclick: newChatDlg }, 'New chat'))));
}
function drawChatList() {
  const l = $('#clist'); if (!l) return;
  l.replaceChildren(...(S.chats?.length ? S.chats.map(c => h('div', { class: 'chatitem' + (c.id === S.chatId ? ' on' : ''), onclick: () => openChat(c.id) }, h('span', { class: 'dot ' + (c.busy ? 'working' : 'idle') }), h('b', {}, c.name), h('div', { class: 'mut sub' }, `${c.kind}${c.model ? ' / ' + c.model : ''}${c.task ? ' / ' + c.task : ''}`), c.last ? h('div', { class: 'mut sub2' }, c.last) : null)) : [h('div', { class: 'empty' }, 'No chats yet.')]));
}
function drawConvo() {
  const c = S.chat, root = $('#convo'); root.replaceChildren();
  const model = h('select', { id: 'cmodel', 'aria-label': 'Model', 'data-tip': 'Model for the next turn', onchange: e => { if (e.target.value === '__custom') { const v = prompt('Model name as the CLI expects it'); if (v) rt('PATCH', '/rt/chats/' + c.id, { model: v }).then(x => { S.chat.model = v; drawConvo(); }); else e.target.value = c.model; } else rt('PATCH', '/rt/chats/' + c.id, { model: e.target.value }).then(() => { S.chat.model = e.target.value; chatsChanged(); }); } },
    h('option', { value: '' }, 'default model'), ...[...new Set([...c.models, c.model].filter(Boolean))].map(x => h('option', { value: x }, x)), h('option', { value: '__custom' }, 'custom…')); model.value = c.model || '';
  const perm = c.kind === 'claude' ? h('select', { 'aria-label': 'Permission mode', 'data-tip': 'What the agent may do without asking (headless turns cannot prompt)', onchange: e => rt('PATCH', '/rt/chats/' + c.id, { perm: e.target.value }) }, ...['acceptEdits', 'plan', 'default', 'bypassPermissions'].map(x => h('option', { value: x }, x))) : null; if (perm) perm.value = c.perm;
  root.append(h('div', { class: 'chead' }, h('b', {}, c.name), h('span', { class: 'chip' }, c.branch || 'no branch'), c.task ? h('span', { class: 'st in_progress' }, c.task) : null, h('span', { class: 'sp' }), model, perm, h('div', { id: 'meter', class: 'meter' }),
    h('button', { class: 'sm', 'data-tip': 'Push the branch and open a pull request with your gh login', onclick: guard(async () => { const r = await rt('POST', '/rt/pr', { chat: c.id, title: c.task ? `${c.task}: ${S.board.tasks.find(t => t.key === c.task)?.title || ''}` : undefined }); toast('Pull request opened'); window.open(r.url, '_blank', 'noopener'); }) }, 'Open PR'),
    h('button', { class: 'ghost sm', 'data-tip': 'Close this chat (the worktree stays)', 'aria-label': 'Close chat', onclick: guard(async () => { await rt('DELETE', '/rt/chats/' + c.id); S.chat = null; S.chatId = null; await loadChats(); renderMain(); }) }, 'close')));
  chatLog = h('div', { class: 'clog', role: 'log', 'aria-live': 'polite', 'aria-label': 'Conversation' }); root.append(chatLog);
  const t = h('textarea', { id: 'cin', rows: 1, placeholder: 'Message ' + c.name + '   /  commands    !  shell', 'aria-label': 'Message', oninput: e => { e.target.style.height = 'auto'; e.target.style.height = Math.min(220, e.target.scrollHeight) + 'px'; slashMenu(); },
    onkeydown: e => { if (menuKey(e)) return; if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); if (!S.chat.busy || /^[!/]/.test(e.target.value.trim())) sendChat(); } else if (e.key === 'ArrowUp' && !t.value && chatHist.length) { t.value = chatHist[0]; e.preventDefault(); } },
    onpaste: e => { for (const it of e.clipboardData.items) if (it.type.startsWith('image/')) { addImage(it.getAsFile()); e.preventDefault(); } } });
  const file = h('input', { type: 'file', accept: 'image/*', hidden: true, onchange: e => { [...e.target.files].forEach(addImage); e.target.value = ''; } });
  root.append(h('div', { class: 'composer' }, h('div', { id: 'smenu', class: 'smenu', hidden: true, role: 'listbox' }), h('div', { id: 'thumbs', class: 'thumbs' }), t,
    h('div', { class: 'crow' }, h('button', { class: 'ghost sm', 'data-tip': 'Attach image (or paste one)', 'aria-label': 'Attach image', onclick: () => file.click() }, 'image'), file,
      h('button', { id: 'cmic', class: 'ghost sm', 'data-tip': 'Dictate with your microphone', 'aria-label': 'Dictate', onclick: toggleMic }, 'mic'),
      h('button', { class: 'ghost sm', 'data-tip': 'Run a shell command in this worktree', onclick: () => { t.value = '!' + t.value.replace(/^!/, ''); t.focus(); slashMenu(); } }, '! shell'),
      h('button', { class: 'ghost sm', 'data-tip': 'Start a helper agent', onclick: () => { t.value = '/spawn '; t.focus(); } }, '/spawn'),
      h('span', { id: 'cstate', class: 'sp cstate' }), h('button', { id: 'csend', class: 'pri' }, 'Send'))));
  drawLog(); drawMeter(); drawComposerState(); t.focus();
}
function newChatDlg() {
  rt('GET', '/rt/detect').then(det => {
    const ok = det.filter(d => d.chat && d.path);
    const kind = h('select', {}, ...ok.map(d => h('option', { value: d.kind }, d.label))), repo = h('select', {}, ...S.status.repos.map(r => h('option', { value: r.path }, r.name + ' / ' + r.path)));
    const slice = h('input', { placeholder: 'worktree name, e.g. checkout-ui (blank = the repo as is)' }), model = h('input', { placeholder: 'model (blank = default)' });
    const tasks = S.board.tasks.filter(t => !['done', 'cancelled'].includes(t.status)); const task = h('select', {}, h('option', { value: '' }, 'no task'), ...tasks.map(t => h('option', { value: t.key }, `${t.key}: ${t.title} [${t.state}]`)));
    const close = () => dlg.remove();
    const dlg = h('div', { class: 'modal', onclick: e => { if (e.target === dlg) close(); } }, h('div', { class: 'dlg', role: 'dialog', 'aria-label': 'New chat' }, h('h2', {}, 'New chat'), h('div', { class: 'mut' }, ok.length ? 'The agent works in its own git worktree and registers with your team like any other agent.' : 'No chat-capable agent CLI was found on this machine. Install Claude Code, Codex, OpenCode or Gemini CLI, or use the terminal.'),
      h('label', {}, 'Agent', kind), S.status.repos.length ? h('label', {}, 'Repository', repo) : h('div', { class: 'warnbar' }, 'Add a repository first in Settings.'), h('label', {}, 'Worktree', slice), h('label', {}, 'Task', task), h('label', {}, 'Model', model),
      h('div', { class: 'row' }, h('span', { class: 'sp' }), h('button', { onclick: close }, 'Cancel'), h('button', { class: 'pri', onclick: guard(async () => { const c = await rt('POST', '/rt/chats', { kind: kind.value, repo: repo.value, slice: slice.value || undefined, task: task.value || undefined, model: model.value || undefined }); close(); await loadChats(); S.chat = c; S.chatId = c.id; go('chat'); }) }, 'Start chat'))));
    document.body.append(dlg); kind.focus();
  }).catch(e => toast(e.message));
}
