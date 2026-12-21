/* VoxStorm DB mode: sessions and running queries of a server (window.dbPanes.activity): who runs what,
   how long, who waits for whom, and stopping one. Refreshes itself while its tab is in front. */
/* global dbApi */
(() => {
  'use strict';
  const B = window.dbApi;
  const PANES = window.dbPanes || (window.dbPanes = {});
  const dur = s => (s < 60 ? `${s} s` : s < 3600 ? `${Math.floor(s / 60)} m ${s % 60} s` : `${Math.floor(s / 3600)} h ${Math.floor(s % 3600 / 60)} m`);

  function open(t) {
    t.act = { items: [], all: false, auto: true, timer: null, sel: '', q: '' };
    t.el.innerHTML = `
      <div class="db-ptools">
        <button class="db-tb" data-a="refresh" title="${esc(__('Yenile (F5)'))}" aria-label="${esc(__('Yenile'))}"><i class="fa-solid fa-rotate-right"></i></button>
        <label class="db-chk"><input type="checkbox" data-c="auto" checked> ${esc(__('3 sn’de bir yenile'))}</label>
        <label class="db-chk"><input type="checkbox" data-c="all"> ${esc(__('Boştaki oturumları da göster'))}</label>
        <span class="db-grow"></span><span class="db-muted da-n"></span>
      </div>
      <div class="da-list"></div><pre class="dd-sql da-sql" hidden></pre>`;
    t.el.addEventListener('change', e => { const k = e.target.dataset.c; if (!k) return; t.act[k] = e.target.checked; draw(t); arm(t); });
    t.el.addEventListener('click', e => {
      if (e.target.closest('[data-a="refresh"]')) { load(t); return; }
      const k = e.target.closest('[data-kill]'); if (k) { kill(t, k.dataset.kill, k.dataset.whole === '1'); return; }
      const tr = e.target.closest('tr[data-id]'); if (tr) { t.act.sel = t.act.sel === tr.dataset.id ? '' : tr.dataset.id; draw(t); }
    });
    load(t);
  }
  function arm(t) { clearTimeout(t.act.timer); if (t.act.auto && B.isActive(t) && !document.hidden && S.mode === 'db') t.act.timer = setTimeout(() => load(t), 3000); }
  async function load(t) {
    clearTimeout(t.act.timer);
    const r = await B.paneCall(t, 'db:activity', t.connId);
    if (t.act.closed) return;
    t.act.error = r.error || ''; t.act.ro = r.readOnly;
    if (!r.error) t.act.items = r.items;
    draw(t); if (!r.error) arm(t);
  }
  function draw(t) {
    const a = t.act, box = t.el.querySelector('.da-list'), sqlBox = t.el.querySelector('.da-sql');
    if (a.error) { box.innerHTML = `<div class="db-msgs"><div class="db-msg error"><i class="fa-solid fa-circle-xmark"></i><span>${esc(a.error)}</span></div></div>`; sqlBox.hidden = true; return; }
    const blockers = new Set(a.items.flatMap(x => x.blockedBy.split(', ').filter(Boolean)));
    const list = a.items.filter(x => a.all || (x.busy && !x.me) || x.blockedBy || blockers.has(x.id));
    t.el.querySelector('.da-n').textContent = __('{n} oturum, {b} çalışan', { n: a.items.length, b: a.items.filter(x => x.busy && !x.me).length });
    const top = box.scrollTop, ms = (B.conn(t.connId) || {}).type === 'mssql';
    box.innerHTML = list.length ? `<table class="da-tab"><thead><tr><th>ID</th><th>${esc(__('Kullanıcı'))}</th><th>${esc(__('İstemci'))}</th><th>${esc(__('Veritabanı'))}</th><th>${esc(__('Durum'))}</th><th class="num">${esc(__('Süre'))}</th><th>${esc(__('Bekliyor'))}</th><th>SQL</th><th></th></tr></thead><tbody>${list.map(x => `<tr data-id="${esc(x.id)}" class="${x.blockedBy ? 'wait' : blockers.has(x.id) ? 'block' : ''}${a.sel === x.id ? ' cur' : ''}"><td>${esc(x.id)}</td><td>${esc(x.user)}</td><td>${esc(x.host)}</td><td>${esc(x.db)}</td><td>${esc(x.state)}</td><td class="num">${x.busy ? esc(dur(x.sec)) : ''}</td><td>${x.blockedBy ? `<i class="fa-solid fa-lock"></i> ${esc(x.blockedBy)}` : ''}</td><td class="q">${esc(x.sql.replace(/\s+/g, ' ').slice(0, 300))}</td><td class="x">${x.me ? `<span class="db-muted">VoxStorm</span>` : a.ro ? '' : `${x.busy && !ms ? `<button class="db-tb sm" data-kill="${esc(x.id)}" data-whole="0">${esc(__('Sorguyu durdur'))}</button>` : ''}<button class="db-tb sm danger" data-kill="${esc(x.id)}" data-whole="1">${esc(__('Oturumu kapat'))}</button>`}</td></tr>`).join('')}</tbody></table>` : `<div class="db-none">${esc(__('Şu an çalışan sorgu yok.'))}</div>`;
    box.scrollTop = top;
    const s = a.items.find(x => x.id === a.sel); sqlBox.hidden = !s || !s.sql; if (s) sqlBox.textContent = s.sql;
    if (B.isActive(t)) B.renderStatus();
  }
  async function kill(t, id, whole) {
    const x = t.act.items.find(q => q.id === id) || { sql: '', user: '' };
    if (!(await uiConfirm({ title: whole ? __('Oturum kapatılsın mı?') : __('Sorgu durdurulsun mu?'), message: __('{id} numaralı oturum ({user}). Yarım kalan işlem geri alınır.', { id, user: x.user }), code: x.sql.slice(0, 1000), ok: whole ? __('Oturumu kapat') : __('Sorguyu durdur'), danger: true }))) return;
    const r = await B.paneCall(t, 'db:kill', t.connId, id, whole);
    if (r.error) uiAlert({ title: __('Yapılamadı'), message: r.error }); else toast(whole ? __('Oturum kapatıldı') : __('Sorgu durduruldu'));
    load(t);
  }
  PANES.activity = { icon: 'fa-gauge-high', open, show: load, hide: t => clearTimeout(t.act.timer), close: t => { t.act && (t.act.closed = true, clearTimeout(t.act.timer)); }, refresh: load };
})();
