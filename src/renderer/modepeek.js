/* VoxStorm — a picture of each mode when the mouse rests on its button in the mode switcher (AI / IDE / DB / SSH).
   A window draws only the mode it shows, so the others are kept as their last picture: the shown mode is
   captured every few seconds and just before switching away (main process, win:snap). A mode moved to
   its own window is captured from that window, live. Uses app.js globals: S, DETACHED, ONLY, rel, $$. */
(() => {
  'use strict';
  const SNAP = {}; // mode -> { url, at }
  const EVERY = 12000;
  let peek = null, showT = null, overBtn = null, busy = false;

  async function snapNow() {
    if (busy || document.visibilityState !== 'visible') return;
    busy = true;
    const m = S.mode;
    try {
      const r = await api.invoke('win:snap');
      if (r && r.url && S.mode === m) SNAP[m] = { url: r.url, at: Date.now() };
    } catch (_) {} finally { busy = false; }
  }
  setInterval(snapNow, EVERY);
  setTimeout(snapNow, 2500);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') setTimeout(snapNow, 800); });

  function hide() {
    clearTimeout(showT); showT = null;
    if (overBtn && overBtn.dataset.peekTip != null) { if (!overBtn.dataset.tip) overBtn.dataset.tip = overBtn.dataset.peekTip; delete overBtn.dataset.peekTip; }
    overBtn = null;
    if (peek) { peek.remove(); peek = null; }
  }
  async function show(btn) {
    const m = btn.dataset.mode;
    let snap = null, live = false;
    if (!ONLY && DETACHED.has(m)) {
      const r = await api.invoke('win:snap', m).catch(() => null);
      if (r && r.url) { snap = { url: r.url, at: Date.now() }; live = true; }
    } else if (m === S.mode) {
      await snapNow();
      snap = SNAP[m]; live = true;
    } else snap = SNAP[m];
    if (overBtn !== btn) return; // the mouse moved on meanwhile
    const name = (btn.textContent || m).trim();
    if (!peek) { peek = document.createElement('div'); peek.className = 'mode-peek'; peek.setAttribute('aria-hidden', 'true'); document.body.appendChild(peek); }
    peek.innerHTML = (snap ? `<img alt="" src="${snap.url}">` : `<div class="mp-none"><i class="fa-regular fa-image"></i>${esc(__('Bu mod henüz açılmadı; açınca görüntüsü burada görünür.'))}</div>`)
      + `<div class="mp-cap"><b>${esc(btn.dataset.peekTip || name)}</b>${snap ? (live ? `<span class="mp-live"><i class="fa-solid fa-circle"></i> ${esc(__('canlı'))}</span>` : `<span>${esc(__('son görünüm: {when}', { when: rel(snap.at) }))}</span>`) : ''}</div>`;
    const r = btn.getBoundingClientRect(), w = 320;
    peek.style.left = Math.max(8, Math.min(window.innerWidth - w - 8, r.left + r.width / 2 - w / 2)) + 'px';
    peek.style.top = (r.bottom + 8) + 'px';
  }
  document.addEventListener('mouseover', e => {
    const b = e.target.closest && e.target.closest('.mode-pill [data-mode]');
    if (b === overBtn) return;
    hide();
    if (!b) return;
    overBtn = b;
    // the picture takes the place of the tooltip bubble (ui.js moves title to data-tip; its text goes under the picture)
    const t = b.dataset.tip || b.title || '';
    if (b.title) b.removeAttribute('title');
    b.dataset.peekTip = t; delete b.dataset.tip;
    showT = setTimeout(() => show(b), 350);
  });
  // a last picture of the mode being left
  document.addEventListener('pointerdown', e => { if (e.target.closest && e.target.closest('.mode-pill [data-mode]')) { hide(); snapNow(); } }, true);
  window.addEventListener('blur', hide);
  window.addEventListener('keydown', e => { if (e.ctrlKey && /^[1-9]$/.test(e.key)) snapNow(); }, true);
})();
