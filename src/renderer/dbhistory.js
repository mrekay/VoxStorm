/* VoxStorm DB mode: query history and saved queries, the "Geçmiş" and "Kayıtlı" views next to the
   explorer (main side: src/main/dbhistory.js). Loaded by db.js; uses window.dbApi (modal, menu, conn,
   conns, live, openSql, runActive, curTab…) and app.js / ui.js globals (esc, toast, uiConfirm).
   History: search (the explorer's search box), scope (all / this connection / this database), grouped
   by day. Saved queries: folders, open, run, edit, duplicate, delete. An agent's run or save refreshes
   the lists; a query saved by Claude / Codex shows a toast and is marked in the list. */
/* global api */
(() => {
  'use strict';
  const B = window.dbApi;
  const loc = () => I18N.locale();
  const fmtN = n => Number(n || 0).toLocaleString(loc());
  const fmtMs = ms => (ms < 1000 ? ms + ' ms' : __('{n} sn', { n: (ms / 1000).toLocaleString(loc(), { maximumFractionDigits: 2 }) }));
  const errText = e => String((e && e.message) || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
  const inv = async (ch, ...a) => { try { return await api.invoke(ch, ...a); } catch (e) { return { error: errText(e) }; } };
  const store = (k, v) => { try { if (v === undefined) return JSON.parse(localStorage.getItem('dbq.' + k)); localStorage.setItem('dbq.' + k, JSON.stringify(v)); } catch (_) {} return null; };

  const css = document.createElement('link'); css.rel = 'stylesheet'; css.href = 'dbhistory.css'; document.head.appendChild(css);

  const Q = {
    history: null, saved: null,
    scope: store('scope') || 'all', // all | conn | db
    closed: new Set(store('closed') || []), // collapsed saved-query folders
  };
  const el = kind => document.getElementById(kind === 'history' ? 'dbHist' : 'dbSaved');
  const visible = kind => { const x = el(kind); return !!(x && !x.hidden); };
  const connName = (id, fallback) => { const c = B.conn(id); return c ? c.name || c.host : fallback || ''; };
  const hl = (s, f) => {
    s = String(s);
    if (!f) return esc(s);
    const i = s.toLowerCase().indexOf(f);
    return i < 0 ? esc(s) : esc(s.slice(0, i)) + '<mark>' + esc(s.slice(i, i + f.length)) + '</mark>' + esc(s.slice(i + f.length));
  };

  async function load(kind) {
    const r = await inv(kind === 'history' ? 'db:history' : 'db:saved');
    Q[kind] = r.items || [];
    render(kind);
  }
  function refresh(kind) { if (Q[kind] != null || visible(kind)) load(kind); }

  /* ---------------- history ---------------- */
  const hm = ms => new Date(ms).toLocaleTimeString(loc(), { hour: '2-digit', minute: '2-digit' });
  function dayLabel(ms) {
    const d = new Date(ms), t = new Date();
    const day = x => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
    const diff = Math.round((day(t) - day(d)) / 86400000);
    if (diff === 0) return __('Bugün');
    if (diff === 1) return __('Dün');
    return d.toLocaleDateString(loc(), { weekday: 'long', day: 'numeric', month: 'long', year: d.getFullYear() === t.getFullYear() ? undefined : 'numeric' });
  }
  function histSummary(h) {
    if (h.error) return h.error;
    if (h.cancelled) return __('İptal');
    const parts = [];
    if (h.rows != null) parts.push(__('{n} satır', { n: fmtN(h.rows) }));
    if (h.affected) parts.push(__('{n} satır etkilendi', { n: fmtN(h.affected) }));
    return parts.join(' · ') || h.summary || '';
  }
  function histItems() {
    const f = B.filter().trim().toLowerCase();
    const t = B.curTab();
    return (Q.history || []).filter(h => {
      if (Q.scope !== 'all' && t) {
        if (h.connId !== t.connId) return false;
        if (Q.scope === 'db' && (h.db || '') !== (t.db || '')) return false;
      }
      return !f || (h.sql + ' ' + connName(h.connId, h.connName) + ' ' + (h.db || '') + ' ' + (h.source || '')).toLowerCase().includes(f);
    });
  }
  function renderHistory() {
    const box = el('history'); if (!box || Q.history == null) return;
    const f = B.filter().trim().toLowerCase();
    const items = histItems();
    const head = `<div class="dbq-bar">
        <select data-qscope aria-label="${esc(__('Kapsam'))}" title="${esc(__('Hangi sorgular gösterilsin'))}">
          <option value="all"${Q.scope === 'all' ? ' selected' : ''}>${esc(__('Tüm bağlantılar'))}</option>
          <option value="conn"${Q.scope === 'conn' ? ' selected' : ''}>${esc(__('Bu bağlantı'))}</option>
          <option value="db"${Q.scope === 'db' ? ' selected' : ''}>${esc(__('Bu veritabanı'))}</option>
        </select>
        <span class="db-grow"></span><span class="dbq-cnt">${esc(__('{n} sorgu', { n: fmtN(items.length) }))}</span>
        ${Q.history.length ? `<button class="db-ib sm" data-qx="clearHistory" title="${esc(__('Geçmişi temizle'))}" aria-label="${esc(__('Geçmişi temizle'))}"><i class="fa-solid fa-trash-can"></i></button>` : ''}
      </div>`;
    if (!items.length) {
      box.innerHTML = head + `<div class="db-none">${esc(Q.history.length ? __('Eşleşen sorgu yok.') : __('Henüz çalıştırılmış sorgu yok.'))}</div>`;
      return;
    }
    const out = [head];
    let last = '';
    for (const h of items.slice(0, 600)) {
      const day = dayLabel(h.at);
      if (day !== last) { out.push(`<div class="dbq-day">${esc(day)}</div>`); last = day; }
      const sum = histSummary(h);
      out.push(`<div class="db-item dbq-h" data-hist="${esc(h.id)}" title="${esc(__('Çift tıkla: yeni sekmede aç · sağ tık: diğer işlemler'))}">
        <div class="db-ih"><span class="db-dot ${h.ok ? 'ok' : 'bad'}"></span><span>${esc(hm(h.at))}</span><span class="db-muted">${esc(connName(h.connId, h.connName))}${h.db ? ' · ' + esc(h.db) : ''}</span>${h.source ? `<span class="dbq-by" title="${esc(__('{agent} çalıştırdı', { agent: h.source }))}"><i class="fa-solid fa-robot"></i>${esc(h.source)}</span>` : ''}<span class="db-grow"></span><span class="db-muted">${esc(fmtMs(h.ms || 0))}</span>
          <span class="dbq-acts"><button class="db-ib sm" data-qx="hRun" title="${esc(__('Yeniden çalıştır'))}"><i class="fa-solid fa-play"></i></button><button class="db-ib sm" data-qx="hSave" title="${esc(__('Kaydet…'))}"><i class="fa-regular fa-bookmark"></i></button></span></div>
        <pre class="db-isql">${hl(h.sql.slice(0, 400), f)}</pre>${sum ? `<div class="db-isum${h.error ? ' dbq-err' : ''}">${esc(sum)}</div>` : ''}</div>`);
    }
    if (items.length > 600) out.push(`<div class="db-none">${esc(__('İlk {n} sorgu gösteriliyor; aramayla daralt.', { n: 600 }))}</div>`);
    box.innerHTML = out.join('');
  }
  const histById = id => (Q.history || []).find(h => h.id === id);
  function openHist(h, run) {
    B.openSql(h.sql, B.conn(h.connId) ? h.connId : '', h.db, __('Geçmişten'));
    if (run) B.runActive();
  }
  async function histMenu(h, x, y) {
    const a = await B.menu(x, y, [
      ['open', __('Yeni sekmede aç'), 'fa-file-circle-plus'], ['insert', __('Düzenleyiciye ekle'), 'fa-i-cursor'], ['run', __('Yeniden çalıştır'), 'fa-play'],
      '-', ['save', __('Kayıtlı sorgulara ekle…'), 'fa-bookmark'], ['copy', __('Kopyala'), 'fa-copy'], '-', ['del', __('Geçmişten sil'), 'fa-trash'],
    ]);
    if (a) histAct(a, h);
  }
  async function histAct(a, h) {
    if (a === 'open') openHist(h);
    else if (a === 'run') openHist(h, true);
    else if (a === 'insert') B.insertSql(h.sql);
    else if (a === 'copy') B.copyText(h.sql, __('Sorgu kopyalandı'));
    else if (a === 'save') saveDialog({ sql: h.sql, connId: B.conn(h.connId) ? h.connId : '', db: h.db || '' });
    else if (a === 'del') { await inv('db:historyDelete', [h.id]); Q.history = Q.history.filter(x => x.id !== h.id); renderHistory(); }
  }
  async function clearHistory() {
    const ok = await uiConfirm({ title: __('Geçmişi temizle'), message: __('Tüm sorgu geçmişi silinsin mi?'), detail: __('Kayıtlı sorgular silinmez.'), ok: __('Temizle'), danger: true });
    if (!ok) return;
    await inv('db:historyClear');
    load('history');
  }

  /* ---------------- saved queries ---------------- */
  // folders as a tree: { name, path, kids: Map, items: [] }
  function folderTree(items) {
    const root = { path: '', kids: new Map(), items: [] };
    for (const q of items) {
      let n = root;
      for (const part of (q.folder || '').split('/').filter(Boolean)) {
        if (!n.kids.has(part)) n.kids.set(part, { name: part, path: n.path ? n.path + '/' + part : part, kids: new Map(), items: [] });
        n = n.kids.get(part);
      }
      n.items.push(q);
    }
    return root;
  }
  const folders = () => [...new Set((Q.saved || []).map(q => q.folder || '').filter(Boolean).flatMap(f => f.split('/').map((_, i, a) => a.slice(0, i + 1).join('/'))))].sort((a, b) => a.localeCompare(b, loc()));
  function renderSaved() {
    const box = el('saved'); if (!box || Q.saved == null) return;
    const f = B.filter().trim().toLowerCase();
    const items = Q.saved.filter(q => !f || (q.name + ' ' + (q.folder || '') + ' ' + q.sql).toLowerCase().includes(f));
    const head = `<div class="dbq-bar"><span class="dbq-cnt">${esc(__('{n} kayıtlı sorgu', { n: fmtN(items.length) }))}</span><span class="db-grow"></span>
      <button class="db-ib sm" data-qx="newSaved" title="${esc(__('Açık sekmedeki sorguyu kaydet (Ctrl+S)'))}" aria-label="${esc(__('Sorguyu kaydet'))}"><i class="fa-solid fa-plus"></i></button></div>`;
    if (!items.length) {
      box.innerHTML = head + `<div class="db-none">${esc(Q.saved.length ? __('Eşleşen kayıtlı sorgu yok.') : __('Kayıtlı sorgu yok. Düzenleyicide Ctrl+S ile kaydedebilirsin; Ctrl+Shift+S her zaman yeni kayıt açar.'))}</div>`;
      return;
    }
    const out = [head];
    const sorted = [...items].sort((a, b) => a.name.localeCompare(b.name, loc()));
    const walk = (n, depth) => {
      for (const k of [...n.kids.values()].sort((a, b) => a.name.localeCompare(b.name, loc()))) {
        const open = f || !Q.closed.has(k.path);
        out.push(`<div class="dbq-folder" data-qfolder="${esc(k.path)}" style="padding-left:${8 + depth * 14}px" role="treeitem" aria-expanded="${!!open}"><i class="db-car fa-solid ${open ? 'fa-chevron-down' : 'fa-chevron-right'}"></i><i class="fa-solid ${open ? 'fa-folder-open' : 'fa-folder'}"></i><span>${hl(k.name, f)}</span><span class="dbq-fcnt">${countIn(k)}</span></div>`);
        if (open) walk(k, depth + 1);
      }
      for (const q of n.items) {
        const c = B.conn(q.connId);
        out.push(`<div class="db-item dbq-s" data-saved="${esc(q.id)}" style="margin-left:${6 + depth * 14}px" title="${esc(__('Çift tıkla: aç · sağ tık: diğer işlemler'))}">
          <div class="db-ih"><i class="fa-regular fa-bookmark"></i><b>${hl(q.name, f)}</b>${q.by ? `<span class="dbq-by" title="${esc(__('{agent} kaydetti', { agent: q.by }))}"><i class="fa-solid fa-robot"></i>${esc(q.by)}</span>` : ''}<span class="db-grow"></span><span class="db-muted">${c ? esc(c.name || c.host) + (q.db ? ' · ' + esc(q.db) : '') : q.db ? esc(q.db) : ''}</span>
            <span class="dbq-acts"><button class="db-ib sm" data-qx="sRun" title="${esc(__('Çalıştır'))}"><i class="fa-solid fa-play"></i></button></span></div>
          <pre class="db-isql">${hl(q.sql.slice(0, 300), f)}</pre></div>`);
      }
    };
    const countIn = n => n.items.length + [...n.kids.values()].reduce((a, k) => a + countIn(k), 0);
    walk(folderTree(sorted), 0);
    box.innerHTML = out.join('');
  }
  const savedById = id => (Q.saved || []).find(q => q.id === id);
  function openSaved(q, run) {
    const ex = B.tabBySaved(q.id);
    if (ex) B.activateTab(ex);
    else B.openSql(q.sql, B.conn(q.connId) ? q.connId : '', q.db, q.name, q.id);
    if (run) B.runActive();
  }
  async function savedMenu(q, x, y) {
    const a = await B.menu(x, y, [
      ['open', __('Aç'), 'fa-folder-open'], ['run', __('Çalıştır'), 'fa-play'], ['insert', __('Düzenleyiciye ekle'), 'fa-i-cursor'],
      '-', ['edit', __('Düzenle (ad, klasör, bağlantı)…'), 'fa-pen'], ['dup', __('Çoğalt'), 'fa-clone'], ['copy', __('Kopyala'), 'fa-copy'],
      '-', ['del', __('Sil'), 'fa-trash'],
    ]);
    if (a) savedAct(a, q);
  }
  async function savedAct(a, q) {
    if (a === 'open') openSaved(q);
    else if (a === 'run') openSaved(q, true);
    else if (a === 'insert') B.insertSql(q.sql);
    else if (a === 'copy') B.copyText(q.sql, __('Sorgu kopyalandı'));
    else if (a === 'edit') saveDialog({ ...q, edit: true });
    else if (a === 'dup') { const r = await inv('db:savedDuplicate', q.id); if (r.error) toast(__('Çoğaltılamadı'), r.error); else load('saved'); }
    else if (a === 'del') {
      const ok = await uiConfirm({ title: __('Kayıtlı sorguyu sil'), message: __('“{name}” silinsin mi?', { name: q.name }), ok: __('Sil'), danger: true });
      if (!ok) return;
      await inv('db:savedDelete', q.id);
      B.syncSaved(q.id, null);
      load('saved');
    }
  }
  async function folderMenu(path, x, y) {
    const a = await B.menu(x, y, [['rename', __('Klasörü yeniden adlandır…'), 'fa-pen'], ['ungroup', __('Klasörü kaldır (sorgular üst klasöre taşınır)'), 'fa-folder-minus']]);
    if (a === 'rename') {
      const leaf = path.split('/').pop(), parent = path.slice(0, -leaf.length).replace(/\/$/, '');
      const name = await uiPrompt({ title: __('Klasörü yeniden adlandır'), message: __('Yeni ad (alt klasör için “/” kullan):'), input: leaf, maxLength: 120 });
      if (name == null || !name.trim()) return;
      const to = (parent ? parent + '/' : '') + name.trim();
      if (Q.closed.delete(path)) { Q.closed.add(to); store('closed', [...Q.closed]); }
      await inv('db:savedFolder', path, to); load('saved');
    } else if (a === 'ungroup') {
      const parent = path.split('/').slice(0, -1).join('/');
      await inv('db:savedFolder', path, parent); load('saved');
    }
  }

  /* ---------------- save dialog ---------------- */
  // o: { sql, connId, db, name?, folder?, id?, edit? } -> the saved item or null
  async function saveDialog(o) {
    if (Q.saved == null) await load('saved');
    const conns = B.conns();
    const live = o.connId ? B.live(o.connId) : null;
    const dbs = (live && live.dbs || []).map(d => d.name);
    const fl = folders();
    const r = await B.modal({
      title: o.edit ? __('Kayıtlı sorguyu düzenle') : __('Sorguyu kaydet'), icon: 'fa-bookmark',
      body: `<label class="db-f"><span>${esc(__('Ad'))}</span><input name="name" value="${esc(o.name || '')}" placeholder="${esc(__('Örn. Günlük satışlar'))}" maxlength="120"></label>
        <label class="db-f"><span>${esc(__('Klasör'))}</span><input name="folder" value="${esc(o.folder || '')}" list="dbqFolders" placeholder="${esc(__('İsteğe bağlı, ör. Raporlar/Aylık'))}" maxlength="120"></label>
        <datalist id="dbqFolders">${fl.map(x => `<option value="${esc(x)}">`).join('')}</datalist>
        <label class="db-f"><span>${esc(__('Bağlantı'))}</span><select name="connId"><option value="">${esc(__('(bağlantıya bağlı değil)'))}</option>${conns.map(c => `<option value="${esc(c.id)}"${c.id === o.connId ? ' selected' : ''}>${esc(c.name || c.host)}</option>`).join('')}</select></label>
        <label class="db-f"><span>${esc(__('Veritabanı'))}</span><input name="db" value="${esc(o.db || '')}" list="dbqDbs" placeholder="${esc(__('İsteğe bağlı'))}" maxlength="128"></label>
        <datalist id="dbqDbs">${dbs.map(x => `<option value="${esc(x)}">`).join('')}</datalist>
        <p class="db-muted dbq-note">${esc(__('Açınca sorgu bu bağlantı ve veritabanıyla açılır. SQL’de :ad biçimindeki parametreleri Claude, run_saved_query ile değer vererek çalıştırabilir.'))}</p>`,
      buttons: [['cancel', __('Vazgeç')], ['ok', __('Kaydet'), 'primary']],
    });
    if (!r || r.value !== 'ok') return null;
    const v = r.form;
    const res = await inv('db:savedSave', { id: o.edit ? o.id : '', name: v.name.trim() || __('Adsız sorgu'), folder: v.folder, sql: o.sql, connId: v.connId, db: v.db.trim() });
    if (res.error) { toast(__('Kaydedilemedi'), res.error); return null; }
    if (o.edit) B.syncSaved(res.item.id, res.item.name);
    toast(o.edit ? __('Kayıtlı sorgu güncellendi') : __('Sorgu kaydedildi'), res.item.name);
    load('saved');
    return res.item;
  }
  // Ctrl+S (asNew false): a tab bound to a saved query updates it; otherwise / Ctrl+Shift+S: the dialog
  async function saveTab(asNew) {
    const t = B.curTab(); if (!t) return;
    if (!t.sql.trim()) { toast(__('Kaydedilecek sorgu yok')); return; }
    if (Q.saved == null) await load('saved');
    const old = !asNew && t.savedId && savedById(t.savedId);
    if (old) {
      const res = await inv('db:savedSave', { id: old.id, name: old.name, folder: old.folder, sql: t.sql, connId: t.connId, db: t.db });
      if (res.error) { toast(__('Kaydedilemedi'), res.error); return; }
      toast(__('Kayıtlı sorgu güncellendi'), res.item.name);
      load('saved');
      return;
    }
    const auto = /^Sorgu \d+$/.test(t.title) || t.title === __('Sorgu {n}', { n: (/\d+/.exec(t.title) || [''])[0] }) || t.title === __('Geçmişten');
    const src = asNew && t.savedId ? savedById(t.savedId) : null;
    const item = await saveDialog({ sql: t.sql, connId: t.connId, db: t.db, name: src ? __('{name} (kopya)', { name: src.name }) : auto ? '' : t.title, folder: src ? src.folder : '' });
    if (item) B.bindTab(t.id, item.id, item.name);
  }

  /* ---------------- events ---------------- */
  function render(kind) { if (kind === 'history') renderHistory(); else renderSaved(); }
  function select(item) {
    const list = item.closest('.db-list');
    list.querySelectorAll('.cur').forEach(x => x.classList.remove('cur'));
    item.classList.add('cur');
    item.scrollIntoView({ block: 'nearest' });
  }
  function bindList(box) {
    if (!box || box._dbq) return;
    box._dbq = true;
    box.tabIndex = 0;
    box.addEventListener('click', e => {
      const x = e.target.closest('[data-qx]');
      const hi = e.target.closest('[data-hist]'), si = e.target.closest('[data-saved]');
      if (x) {
        e.stopPropagation();
        const a = x.dataset.qx;
        if (a === 'clearHistory') clearHistory();
        else if (a === 'newSaved') saveTab(true);
        else if (a === 'hRun' && hi) { const h = histById(hi.dataset.hist); if (h) openHist(h, true); }
        else if (a === 'hSave' && hi) { const h = histById(hi.dataset.hist); if (h) histAct('save', h); }
        else if (a === 'sRun' && si) { const q = savedById(si.dataset.saved); if (q) openSaved(q, true); }
        return;
      }
      const fo = e.target.closest('[data-qfolder]');
      if (fo) { const p = fo.dataset.qfolder; if (Q.closed.has(p)) Q.closed.delete(p); else Q.closed.add(p); store('closed', [...Q.closed]); renderSaved(); return; }
      if (hi || si) select(hi || si);
    });
    box.addEventListener('dblclick', e => {
      if (e.target.closest('[data-qx]')) return;
      const hi = e.target.closest('[data-hist]'); if (hi) { const h = histById(hi.dataset.hist); if (h) openHist(h); return; }
      const si = e.target.closest('[data-saved]'); if (si) { const q = savedById(si.dataset.saved); if (q) openSaved(q); }
    });
    box.addEventListener('contextmenu', e => {
      const hi = e.target.closest('[data-hist]'), si = e.target.closest('[data-saved]'), fo = e.target.closest('[data-qfolder]');
      if (!hi && !si && !fo) return;
      e.preventDefault(); e.stopPropagation();
      if (hi) { select(hi); const h = histById(hi.dataset.hist); if (h) histMenu(h, e.clientX, e.clientY); }
      else if (si) { select(si); const q = savedById(si.dataset.saved); if (q) savedMenu(q, e.clientX, e.clientY); }
      else folderMenu(fo.dataset.qfolder, e.clientX, e.clientY);
    });
    box.addEventListener('change', e => {
      if (e.target.matches('[data-qscope]')) { Q.scope = e.target.value; store('scope', Q.scope); renderHistory(); }
    });
    box.addEventListener('keydown', e => {
      if (e.target.closest('select,input')) return;
      const items = [...box.querySelectorAll('[data-hist],[data-saved]')];
      let i = items.findIndex(x => x.classList.contains('cur'));
      const curEl = items[i];
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); i = Math.max(0, Math.min(items.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1))); if (items[i]) select(items[i]); return; }
      if (!curEl) return;
      const h = curEl.dataset.hist && histById(curEl.dataset.hist), q = curEl.dataset.saved && savedById(curEl.dataset.saved);
      if (e.key === 'Enter') { e.preventDefault(); if (h) openHist(h, e.ctrlKey); else if (q) openSaved(q, e.ctrlKey); }
      else if (e.key === 'Delete') { e.preventDefault(); if (h) histAct('del', h); else if (q) savedAct('del', q); }
      else if (e.key === 'F2' && q) { e.preventDefault(); savedAct('edit', q); }
      else if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) { e.preventDefault(); const b = curEl.getBoundingClientRect(); if (h) histMenu(h, b.left + 40, b.bottom); else if (q) savedMenu(q, b.left + 40, b.bottom); }
    });
  }

  // an agent ran or saved a query (main: dbhistory.js changed())
  api.on('db:queriesChanged', m => {
    m = m || {};
    if (m.what === 'saved' && m.by) toast(m.updated ? __('{agent} kayıtlı bir sorguyu güncelledi: {name}', { agent: m.by, name: m.name }) : __('{agent} bir sorgu kaydetti: {name}', { agent: m.by, name: m.name }));
    refresh(m.what === 'saved' ? 'saved' : 'history');
  });

  window.dbHistory = {
    load(kind) { bindList(el(kind)); return load(kind); },
    render(kind) { bindList(el(kind)); render(kind); },
    refresh,
    saveTab, saveDialog,
  };
})();
