'use strict';
// Interaction layer: theme, tooltips, cursor spotlight, count-up numbers, command palette, shortcuts, connection banner.
(function () {
  const root = document.documentElement, mq = matchMedia('(prefers-color-scheme: light)');
  const MODES = ['system', 'dark', 'light'];
  window.themeMode = () => MODES.includes(localStorage.weftTheme) ? localStorage.weftTheme : 'system';
  window.applyTheme = () => { const m = themeMode(); root.dataset.theme = m === 'system' ? (mq.matches ? 'light' : 'dark') : m; root.dataset.themeMode = m; };
  window.setTheme = m => { localStorage.weftTheme = m; applyTheme(); document.dispatchEvent(new Event('weft:theme')); };
  window.cycleTheme = () => { const n = MODES[(MODES.indexOf(themeMode()) + 1) % 3]; setTheme(n); return n; };
  mq.addEventListener('change', () => themeMode() === 'system' && applyTheme());
  applyTheme();

  // ---- tooltips: [data-tip] (and any title=, converted) with optional shortcut hint [data-kbd]
  const tip = document.createElement('div'); tip.className = 'tip'; tip.setAttribute('role', 'tooltip'); document.addEventListener('DOMContentLoaded', () => document.body.append(tip));
  let tipT, tipEl;
  const showTip = el => { const t = el.dataset.tip; if (!t) return; tip.textContent = t; if (el.dataset.kbd) { const k = document.createElement('kbd'); k.textContent = el.dataset.kbd; tip.append(' ', k); } tip.classList.add('on'); const r = el.getBoundingClientRect(), tr = tip.getBoundingClientRect(); let x = r.left + r.width / 2 - tr.width / 2, y = r.top - tr.height - 8; if (y < 4) y = r.bottom + 8; x = Math.max(6, Math.min(innerWidth - tr.width - 6, x)); tip.style.transform = `translate(${x}px,${y}px)`; };
  const hideTip = () => { clearTimeout(tipT); tipEl = null; tip.classList.remove('on'); };
  document.addEventListener('mouseover', e => { const el = e.target.closest?.('[data-tip]'); if (el === tipEl) return; hideTip(); if (!el) return; tipEl = el; tipT = setTimeout(() => showTip(el), 380); });
  document.addEventListener('mouseleave', hideTip, true); document.addEventListener('scroll', hideTip, true); document.addEventListener('keydown', hideTip); document.addEventListener('mousedown', hideTip);
  new MutationObserver(ms => { for (const m of ms) for (const n of m.addedNodes) if (n.nodeType === 1) for (const el of [n, ...n.querySelectorAll('[title]')]) if (el.hasAttribute?.('title')) { el.dataset.tip = el.getAttribute('title'); el.removeAttribute('title'); if (!el.getAttribute('aria-label') && !el.textContent.trim()) el.setAttribute('aria-label', el.dataset.tip); } }).observe(document, { childList: true, subtree: true });

  // ---- cursor spotlight: a hairline brightens around the pointer on interactive rows and cards
  document.addEventListener('pointermove', e => { const el = e.target.closest?.('.trow,.arow.local,.card.person,.cap,.srow,.attn,.chatitem,.cmd'); if (!el) return; const r = el.getBoundingClientRect(); el.style.setProperty('--mx', (e.clientX - r.left) + 'px'); el.style.setProperty('--my', (e.clientY - r.top) + 'px'); }, { passive: true });

  // ---- count-up for stat figures (only when the number changes)
  window.countUp = (scope = document) => scope.querySelectorAll('.stat b').forEach(el => { const t = el.textContent, m = t.match(/^(\d+)(.*)$/); if (!m || matchMedia('(prefers-reduced-motion: reduce)').matches) return; const to = +m[1], suf = m[2], from = +(el.dataset.v ?? 0); if (from === to) return; el.dataset.v = to; const t0 = performance.now(), d = 520; const step = n => { const p = Math.min(1, (n - t0) / d), e = 1 - Math.pow(1 - p, 3); el.textContent = Math.round(from + (to - from) * e) + suf; if (p < 1) requestAnimationFrame(step); }; requestAnimationFrame(step); });

  // ---- connection banner
  let banner; const setBanner = on => { if (on && !banner) { banner = document.createElement('div'); banner.className = 'banner'; banner.setAttribute('role', 'alert'); banner.textContent = 'Lost the connection to the local Weft harness. Retrying…'; document.body.append(banner); } else if (!on && banner) { banner.remove(); banner = null; } };
  window.addEventListener('weft:ws', e => setBanner(!e.detail.up));
  window.addEventListener('offline', () => setBanner(true)); window.addEventListener('online', () => setBanner(false));

  // ---- command palette (Ctrl/Cmd+K) and shortcut sheet (?)
  let pal;
  window.closePalette = () => { pal?.remove(); pal = null; };
  window.openPalette = (items) => {
    if (pal) return closePalette();
    const input = document.createElement('input'); input.placeholder = 'Type a command, agent or task'; input.setAttribute('aria-label', 'Command palette'); input.className = 'palin';
    const list = document.createElement('div'); list.className = 'pallist'; list.setAttribute('role', 'listbox');
    pal = document.createElement('div'); pal.className = 'modal pal'; pal.append(Object.assign(document.createElement('div'), { className: 'dlg palbox' }));
    pal.firstChild.append(input, list, Object.assign(document.createElement('div'), { className: 'palfoot', innerHTML: '<span><kbd>↑</kbd><kbd>↓</kbd> move</span><span><kbd>Enter</kbd> run</span><span><kbd>Esc</kbd> close</span>' }));
    let sel = 0, shown = [];
    const score = (q, s) => { q = q.toLowerCase(); s = s.toLowerCase(); if (!q) return 1; let i = 0, sc = 0, last = -2; for (const ch of s) { if (ch === q[i]) { sc += last === 1 ? 3 : 1; last = 1; i++; if (i === q.length) return sc + (s.startsWith(q) ? 10 : 0); } else last = 0; } return 0; };
    const draw = () => { shown = items().map(it => ({ it, s: score(input.value, it.label + ' ' + (it.group || '')) })).filter(x => x.s).sort((a, b) => b.s - a.s).slice(0, 12).map(x => x.it); sel = Math.min(sel, Math.max(0, shown.length - 1)); list.replaceChildren(...(shown.length ? shown.map((it, i) => { const d = document.createElement('div'); d.className = 'cmd' + (i === sel ? ' on' : ''); d.setAttribute('role', 'option'); d.innerHTML = '<span class="g"></span><b></b><span class="mut"></span>'; d.children[0].textContent = it.group || ''; d.children[1].textContent = it.label; d.children[2].textContent = it.hint || ''; d.onclick = () => { closePalette(); it.run(); }; d.onmousemove = () => { if (sel !== i) { sel = i; draw(); } }; return d; }) : [Object.assign(document.createElement('div'), { className: 'empty', textContent: 'No matches.' })])); list.querySelector('.on')?.scrollIntoView({ block: 'nearest' }); };
    input.oninput = () => { sel = 0; draw(); };
    input.onkeydown = e => { if (e.key === 'ArrowDown') { sel = Math.min(shown.length - 1, sel + 1); draw(); e.preventDefault(); } else if (e.key === 'ArrowUp') { sel = Math.max(0, sel - 1); draw(); e.preventDefault(); } else if (e.key === 'Enter') { const it = shown[sel]; if (it) { closePalette(); it.run(); } } else if (e.key === 'Escape') closePalette(); };
    pal.onclick = e => { if (e.target === pal) closePalette(); };
    document.body.append(pal); draw(); input.focus();
  };
  document.addEventListener('keydown', e => {
    const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName) || document.activeElement?.isContentEditable;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); window.weftPalette?.(); }
    else if (e.key === 'Escape') { document.querySelector('.modal:not(.pal)')?.remove(); document.querySelector('.drawer')?.remove(); }
    else if (e.key === '?' && !typing) { window.weftHelp?.(); }
  });
})();
