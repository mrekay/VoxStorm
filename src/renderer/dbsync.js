/* VoxStorm — schema compare & sync window (like PhpStorm's "Compare / Synchronize"), opened from the DB mode.
   Two sides (connection + database, and a schema for PostgreSQL / MSSQL) are read in the main process
   (dbschema.js through db:schemaSnap) and compared (db:schemaDiff). Every difference gets a direction:
   → make the target like the source, ← make the source like the target, or skip. The script for the
   picked items (db:schemaScript) is shown for review; it runs through db:run after a confirmation, or
   opens in a query tab of the DB mode. */
/* global api, CodeMirror, I18N, Themes, uiConfirm, uiAlert, uiPrompt */
(() => {
  'use strict';
  const $ = s => document.querySelector(s);
  const $$ = s => [...document.querySelectorAll(s)];
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const errText = e => String((e && e.message) || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
  const inv = async (ch, ...a) => { try { return await api.invoke(ch, ...a); } catch (e) { return { error: errText(e) }; } };
  const isMy = t => t === 'mysql' || t === 'mariadb';
  const family = t => (isMy(t) ? 'my' : t);
  const TYPE_NAME = { mssql: 'MSSQL', pg: 'PostgreSQL', mysql: 'MySQL', mariadb: 'MariaDB' };
  const KINDS = [['table', __('Tablolar'), 'fa-table'], ['view', __('Görünümler'), 'fa-eye'], ['proc', __('Saklı yordamlar'), 'fa-gears'], ['func', __('Fonksiyonlar'), 'fa-florin-sign'], ['trigger', __('Tetikleyiciler'), 'fa-bolt']];
  const KIND = Object.fromEntries(KINDS.map(k => [k[0], k]));
  const WHAT = { col: __('sütun'), pk: __('birincil anahtar'), uk: __('benzersiz anahtar'), idx: __('indeks'), fk: __('yabancı anahtar'), chk: __('CHECK kısıtı'), opts: __('tablo seçenekleri'), order: __('sütun sırası') };
  const STATE = { diff: __('Farklı'), onlyA: __('Yalnız kaynakta'), onlyB: __('Yalnız hedefte'), same: __('Aynı') };

  const S = {
    conns: [],
    side: { a: { conn: '', db: '', schema: '', dbs: [], schemas: [] }, b: { conn: '', db: '', schema: '', dbs: [], schemas: [] } },
    tok: null, // { a, b, labels, type }
    items: [], dir: {}, sel: null, open: new Set(),
    show: { diff: true, onlyA: true, onlyB: true, same: false }, q: '', busy: false,
  };
  const connOf = id => S.conns.find(c => c.id === id);

  /* ---------------- password flow (VoxStorm's own dialog) ---------------- */
  async function withPw(call) {
    let r = await call(undefined);
    while (r && r.needPassword) {
      const pw = await uiPrompt({ title: __('Parola gerekli'), message: r.name || '', detail: r.loginFailed ? r.error || '' : '', password: true, ok: __('Bağlan'), icon: 'fa-key' });
      if (pw == null) return { cancelled: true };
      r = await call(pw);
    }
    return r || {};
  }

  /* ---------------- layout ---------------- */
  const sideHtml = k => `<div class="dbs-side" data-side="${k}">
      <span class="dbs-lbl">${k === 'a' ? `<i class="fa-solid fa-database"></i> ${esc(__('Kaynak'))}` : `<i class="fa-solid fa-bullseye"></i> ${esc(__('Hedef'))}`}</span>
      <select data-f="conn" aria-label="${esc(__('Bağlantı'))}"></select>
      <select data-f="db" aria-label="${esc(__('Veritabanı'))}"></select>
      <select data-f="schema" aria-label="${esc(__('Şema'))}" hidden></select>
    </div>`;
  function build() {
    document.title = __('Şema karşılaştırma') + ' · VoxStorm';
    $('#app').innerHTML = `
      <header class="dbs-title">
        <i class="fa-solid fa-code-compare dbs-logo"></i><b>${esc(__('Şema karşılaştırma ve senkronizasyon'))}</b>
        <span class="dbs-sub" id="dbsSub"></span>
        <span class="dbs-grow"></span>
        <div class="win-ctl">
          <button class="tb-btn" data-win="min" aria-label="${esc(__('Küçült'))}"><svg width="12" height="12" viewBox="0 0 12 12"><path d="M1 6h10" stroke="currentColor" stroke-width="1.2"/></svg></button>
          <button class="tb-btn" data-win="max" aria-label="${esc(__('Ekranı kapla'))}"><svg width="12" height="12" viewBox="0 0 12 12" fill="none"><rect x="1.5" y="1.5" width="9" height="9" stroke="currentColor" stroke-width="1.2"/></svg></button>
          <button class="tb-btn close" data-win="close" aria-label="${esc(__('Kapat'))}"><svg width="12" height="12" viewBox="0 0 12 12"><path d="M1.5 1.5l9 9M10.5 1.5l-9 9" stroke="currentColor" stroke-width="1.2"/></svg></button>
        </div>
      </header>
      <div class="dbs-pick">
        ${sideHtml('a')}
        <button class="dbs-ib" data-act="swap" title="${esc(__('Kaynak ile hedefi değiştir'))}" aria-label="${esc(__('Kaynak ile hedefi değiştir'))}"><i class="fa-solid fa-right-left"></i></button>
        ${sideHtml('b')}
        <button class="btn primary dbs-go" data-act="compare"><i class="fa-solid fa-code-compare"></i> ${esc(__('Karşılaştır'))}</button>
      </div>
      <div class="dbs-body">
        <section class="dbs-left">
          <div class="dbs-filters">
            ${Object.entries(STATE).map(([k, l]) => `<label class="dbs-chip st-${k}"><input type="checkbox" data-show="${k}"${S.show[k] ? ' checked' : ''}><span>${esc(l)}</span><b data-cnt="${k}">0</b></label>`).join('')}
            <span class="dbs-grow"></span>
            <input id="dbsQ" class="dbs-q" placeholder="${esc(__('Ara…'))}" spellcheck="false" aria-label="${esc(__('Ara'))}">
          </div>
          <div class="dbs-bulk">
            <span>${esc(__('Görünenlerin tümü:'))}</span>
            <button class="dbs-mini" data-bulk="toB" title="${esc(__('Hedefi kaynağa göre güncelle'))}"><i class="fa-solid fa-arrow-right"></i> ${esc(__('Hedefe'))}</button>
            <button class="dbs-mini" data-bulk="toA" title="${esc(__('Kaynağı hedefe göre güncelle'))}"><i class="fa-solid fa-arrow-left"></i> ${esc(__('Kaynağa'))}</button>
            <button class="dbs-mini" data-bulk="skip"><i class="fa-solid fa-ban"></i> ${esc(__('Atla'))}</button>
          </div>
          <div class="dbs-list" id="dbsList" tabindex="0"></div>
        </section>
        <div class="dbs-split" id="dbsSplit"></div>
        <section class="dbs-right">
          <div class="dbs-dhead"><span id="dbsHa"></span><span id="dbsHb"></span></div>
          <div class="dbs-diff" id="dbsDiff"></div>
        </section>
      </div>
      <footer class="dbs-foot">
        <span id="dbsSum" class="dbs-sum"></span>
        <span class="dbs-grow"></span>
        <button class="btn" data-act="script"><i class="fa-solid fa-scroll"></i> ${esc(__('Script’i göster'))}</button>
        <button class="btn primary" data-act="sync"><i class="fa-solid fa-rotate"></i> ${esc(__('Senkronize et…'))}</button>
      </footer>
      <div class="dbs-layer" id="dbsLayer" hidden></div>`;
    bind();
    renderList(); renderDiff();
  }

  /* ---------------- connection pickers ---------------- */
  function renderPick(k) {
    const sd = S.side[k], el = $(`.dbs-side[data-side="${k}"]`);
    const other = S.side[k === 'a' ? 'b' : 'a'], oc = connOf(other.conn);
    el.querySelector('[data-f=conn]').innerHTML = `<option value="">${esc(__('Bağlantı seç…'))}</option>` + S.conns.map(c => {
      const off = oc && family(oc.type) !== family(c.type);
      return `<option value="${esc(c.id)}"${c.id === sd.conn ? ' selected' : ''}${off ? ' disabled' : ''}>${esc(c.name || c.host)} · ${esc(TYPE_NAME[c.type] || c.type)}${c.readOnly ? ' 🔒' : ''}</option>`;
    }).join('');
    el.querySelector('[data-f=db]').innerHTML = sd.dbs.length ? sd.dbs.map(d => `<option${d === sd.db ? ' selected' : ''}>${esc(d)}</option>`).join('') : `<option value="">${esc(sd.conn ? __('Yükleniyor…') : __('Veritabanı'))}</option>`;
    const c = connOf(sd.conn), sch = el.querySelector('[data-f=schema]');
    sch.hidden = !c || isMy(c.type);
    sch.innerHTML = sd.schemas.map(s => `<option${s === sd.schema ? ' selected' : ''}>${esc(s)}</option>`).join('');
  }
  async function pickConn(k, id, db) {
    const sd = S.side[k];
    Object.assign(sd, { conn: id, db: '', schema: '', dbs: [], schemas: [] });
    renderPick('a'); renderPick('b');
    if (!id) return;
    const r = await withPw(pw => inv('db:connect', id, pw));
    if (r.cancelled) return;
    if (r.error) { uiAlert({ title: __('Bağlanılamadı'), message: (connOf(id) || {}).name || '', detail: r.error }); return; }
    const c = connOf(id);
    sd.dbs = (r.databases || []).filter(d => !d.system).map(d => d.name);
    sd.db = db && sd.dbs.includes(db) ? db : (c && c.database && sd.dbs.includes(c.database) ? c.database : sd.dbs[0] || '');
    renderPick(k);
    await loadSchemas(k);
  }
  async function loadSchemas(k) {
    const sd = S.side[k], c = connOf(sd.conn);
    sd.schemas = []; sd.schema = '';
    if (c && !isMy(c.type) && sd.db) {
      const r = await inv('db:explore', sd.conn, 'schemas', { db: sd.db });
      sd.schemas = (r.items || []).map(x => x.name);
      const def = c.type === 'pg' ? 'public' : 'dbo';
      sd.schema = sd.schemas.includes(def) ? def : sd.schemas[0] || def;
    }
    renderPick(k);
  }

  /* ---------------- compare ---------------- */
  async function compare(keepDirs) {
    const A = S.side.a, B = S.side.b;
    if (!A.conn || !B.conn || !A.db || !B.db) { uiAlert({ title: __('Eksik seçim'), message: __('Kaynak ve hedef için bağlantı ve veritabanı seç.') }); return; }
    if (A.conn === B.conn && A.db === B.db && A.schema === B.schema) { uiAlert({ title: __('Aynı veritabanı'), message: __('Kaynak ve hedef aynı; farklı iki veritabanı seç.') }); return; }
    setBusy(__('Şemalar okunuyor…'));
    try {
      const ra = await withPw(pw => inv('db:schemaSnap', A.conn, A.db, A.schema, pw));
      if (ra.cancelled) return;
      if (ra.error) throw new Error(__('Kaynak: {error}', { error: ra.error }));
      const rb = await withPw(pw => inv('db:schemaSnap', B.conn, B.db, B.schema, pw));
      if (rb.cancelled) return;
      if (rb.error) throw new Error(__('Hedef: {error}', { error: rb.error }));
      setBusy(__('Karşılaştırılıyor…'));
      const d = await inv('db:schemaDiff', ra.token, rb.token);
      if (d.error) throw new Error(d.error);
      const old = S.dir;
      S.tok = { a: ra.token, b: rb.token, la: ra.label, lb: rb.label, type: ra.type, roA: !!(connOf(A.conn) || {}).readOnly, roB: !!(connOf(B.conn) || {}).readOnly };
      S.items = d.items;
      S.dir = {};
      for (const it of S.items) if (it.state !== 'same') S.dir[it.id] = keepDirs && old[it.id] ? old[it.id] : it.state === 'onlyB' ? 'skip' : 'toB';
      if (!S.items.some(x => x.id === S.sel)) S.sel = (S.items.find(x => x.state !== 'same') || {}).id || null;
      $('#dbsSub').textContent = `${ra.label}  ⇄  ${rb.label}`;
      renderList(); renderDiff();
    } catch (e) {
      uiAlert({ title: __('Karşılaştırılamadı'), message: errText(e) });
    } finally { setBusy(''); }
  }
  function setBusy(text) {
    S.busy = !!text;
    $$('[data-act=compare],[data-act=sync],[data-act=script]').forEach(b => { b.disabled = S.busy; });
    const l = $('#dbsList');
    if (text) l.innerHTML = `<div class="dbs-empty"><i class="fa-solid fa-spinner fa-spin"></i>${esc(text)}</div>`;
  }

  /* ---------------- list ---------------- */
  // what a direction does to an item, in words (red when it drops something)
  function action(it, dir) {
    if (!dir || dir === 'skip' || it.state === 'same') return ['', ''];
    const tgt = dir === 'toB' ? __('hedefte') : __('kaynakta');
    const has = dir === 'toB' ? it.state !== 'onlyB' : it.state !== 'onlyA';
    const exists = dir === 'toB' ? it.state !== 'onlyA' : it.state !== 'onlyB';
    if (!has) return [__('{side} sil', { side: tgt }), 'drop'];
    if (!exists) return [__('{side} oluştur', { side: tgt }), 'create'];
    return [__('{side} güncelle', { side: tgt }), 'alter'];
  }
  const visible = () => {
    const q = S.q.toLowerCase();
    return S.items.filter(it => S.show[it.state] && (!q || it.name.toLowerCase().includes(q)));
  };
  function renderList() {
    const el = $('#dbsList'); if (!el || S.busy) return;
    const cnt = { diff: 0, onlyA: 0, onlyB: 0, same: 0 };
    S.items.forEach(it => cnt[it.state]++);
    Object.entries(cnt).forEach(([k, n]) => { const b = $(`[data-cnt="${k}"]`); if (b) b.textContent = n; });
    if (!S.tok) { el.innerHTML = `<div class="dbs-empty"><i class="fa-solid fa-code-compare"></i>${esc(__('Kaynak ve hedefi seçip “Karşılaştır”a bas.'))}</div>`; renderSum(); return; }
    const list = visible();
    if (!list.length) { el.innerHTML = `<div class="dbs-empty"><i class="fa-regular fa-circle-check"></i>${esc(S.items.some(x => x.state !== 'same') ? __('Filtreye uyan fark yok.') : __('İki şema aynı.'))}</div>`; renderSum(); return; }
    let html = '';
    for (const [k, label, icon] of KINDS) {
      const its = list.filter(x => x.kind === k); if (!its.length) continue;
      html += `<div class="dbs-grp"><i class="fa-solid ${icon}"></i>${esc(label)}<b>${its.length}</b></div>`;
      for (const it of its) {
        const d = S.dir[it.id], [txt, cls] = action(it, d), op = S.open.has(it.id);
        const arrow = it.state === 'same' ? '<i class="fa-solid fa-equals"></i>' : d === 'toB' ? '<i class="fa-solid fa-arrow-right"></i>' : d === 'toA' ? '<i class="fa-solid fa-arrow-left"></i>' : '<i class="fa-solid fa-ban"></i>';
        html += `<div class="dbs-it st-${it.state}${S.sel === it.id ? ' on' : ''}" data-id="${esc(it.id)}">`
          + (it.details.length ? `<button class="dbs-car${op ? ' op' : ''}" data-open="${esc(it.id)}" aria-label="${esc(__('Ayrıntılar'))}"><i class="fa-solid fa-chevron-right"></i></button>` : '<span class="dbs-car"></span>')
          + `<button class="dbs-dir d-${d || 'same'}" data-dir="${esc(it.id)}" ${it.state === 'same' ? 'disabled' : ''} title="${esc(__('Yönü değiştir: → hedefe, ← kaynağa, atla'))}">${arrow}</button>`
          + `<span class="dbs-nm" title="${esc(it.name)}">${esc(it.name)}${it.table ? `<small> · ${esc(it.table)}</small>` : ''}</span>`
          + (it.unreadable ? `<i class="fa-solid fa-lock dbs-warn" title="${esc(__('Tanım okunamadı'))}"></i>` : '')
          + `<span class="dbs-st">${esc(STATE[it.state])}</span>`
          + (txt ? `<span class="dbs-act a-${cls}">${esc(txt)}</span>` : '')
          + `</div>`;
        if (op) html += it.details.map(x => `<div class="dbs-det st-${x.state}"><span class="dbs-w">${esc(WHAT[x.what] || x.what)}</span><span>${esc(x.name)}</span><span class="dbs-st">${esc(STATE[x.state])}</span></div>`).join('');
      }
    }
    el.innerHTML = html;
    renderSum();
  }
  function renderSum() {
    const picks = S.items.filter(it => it.state !== 'same' && S.dir[it.id] && S.dir[it.id] !== 'skip');
    const toB = picks.filter(it => S.dir[it.id] === 'toB').length, toA = picks.length - toB;
    const drops = picks.filter(it => action(it, S.dir[it.id])[1] === 'drop').length;
    $('#dbsSum').innerHTML = S.tok ? `${esc(__('{n} değişiklik hedefe, {m} kaynağa uygulanacak', { n: toB, m: toA }))}${drops ? ` · <span class="a-drop">${esc(__('{n} silme', { n: drops }))}</span>` : ''}` : '';
    $$('[data-act=sync],[data-act=script]').forEach(b => { b.disabled = S.busy || !picks.length; });
  }

  /* ---------------- side-by-side text ---------------- */
  // line diff (LCS); long texts fall back to a plain side-by-side view
  function lineDiff(a, b) {
    const A = a ? a.split('\n') : [], B = b ? b.split('\n') : [];
    if (A.length * B.length > 4e6) return { rows: Array.from({ length: Math.max(A.length, B.length) }, (_, i) => [A[i], B[i], A[i] === B[i] ? '' : 'chg']) };
    const n = A.length, m = B.length, L = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    const norm = s => s.trim().replace(/\s+/g, ' ');
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = norm(A[i]) === norm(B[j]) ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
    const rows = []; let i = 0, j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && norm(A[i]) === norm(B[j])) { rows.push([A[i], B[j], '']); i++; j++; }
      else if (j < m && (i >= n || L[i][j + 1] >= L[i + 1][j])) { rows.push([null, B[j], 'add']); j++; }
      else { rows.push([A[i], null, 'del']); i++; }
    }
    // a removed line next to an added one reads better as one changed row
    for (let k = 0; k < rows.length - 1; k++) if (rows[k][2] === 'del' && rows[k + 1][2] === 'add') { rows.splice(k, 2, [rows[k][0], rows[k + 1][1], 'chg']); }
    return { rows };
  }
  function renderDiff() {
    const it = S.items.find(x => x.id === S.sel), el = $('#dbsDiff');
    $('#dbsHa').textContent = S.tok ? __('Kaynak · {label}', { label: S.tok.la }) : __('Kaynak');
    $('#dbsHb').textContent = S.tok ? __('Hedef · {label}', { label: S.tok.lb }) : __('Hedef');
    if (!it) { el.innerHTML = `<div class="dbs-empty"><i class="fa-regular fa-file-code"></i>${esc(__('Farkını görmek için soldan bir nesne seç.'))}</div>`; return; }
    const { rows } = lineDiff(it.aText || '', it.bText || '');
    let na = 0, nb = 0;
    el.innerHTML = `<table class="dbs-tbl"><tbody>${rows.map(([a, b, k]) => {
      const la = a == null ? '' : ++na, lb = b == null ? '' : ++nb;
      return `<tr class="r-${k || 'eq'}"><td class="ln">${la}</td><td class="tx a">${a == null ? '' : esc(a)}</td><td class="ln">${lb}</td><td class="tx b">${b == null ? '' : esc(b)}</td></tr>`;
    }).join('')}</tbody></table>`;
  }

  /* ---------------- script & sync ---------------- */
  const picks = () => S.items.filter(it => it.state !== 'same' && S.dir[it.id] && S.dir[it.id] !== 'skip').map(it => ({ id: it.id, dir: S.dir[it.id] }));
  async function makeScript() {
    const r = await inv('db:schemaScript', S.tok.a, S.tok.b, picks());
    if (r.error) { uiAlert({ title: __('Script oluşturulamadı'), message: r.error }); return null; }
    return r;
  }
  let eds = [];
  async function openScript(runNow) {
    if (!S.tok) return;
    const r = await makeScript(); if (!r) return;
    const parts = ['toB', 'toA'].filter(k => r[k]).map(k => ({ k, ...r[k] }));
    if (!parts.length) return;
    const L = $('#dbsLayer');
    L.hidden = false;
    L.innerHTML = `<div class="dbs-dlg" role="dialog" aria-modal="true">
        <div class="dbs-dh"><i class="fa-solid fa-scroll"></i><b>${esc(__('Senkronizasyon script’i'))}</b><span class="dbs-grow"></span><button class="dbs-ib" data-x="close" aria-label="${esc(__('Kapat'))}"><i class="fa-solid fa-xmark"></i></button></div>
        <div class="dbs-dbody">${parts.map((p, i) => `<section class="dbs-part" data-i="${i}">
          <div class="dbs-ph"><i class="fa-solid ${p.k === 'toB' ? 'fa-arrow-right' : 'fa-arrow-left'}"></i><b>${esc(p.label)}</b><span class="dbs-muted">${esc(__('{n} ifade', { n: p.count }))}</span>${p.readOnly ? `<span class="dbs-ro"><i class="fa-solid fa-lock"></i>${esc(__('Salt okunur'))}</span>` : ''}
            <span class="dbs-grow"></span>
            <button class="dbs-mini" data-x="copy" data-i="${i}"><i class="fa-regular fa-copy"></i> ${esc(__('Kopyala'))}</button>
            <button class="dbs-mini" data-x="editor" data-i="${i}"><i class="fa-solid fa-file-code"></i> ${esc(__('DB editöründe aç'))}</button>
            <button class="btn primary" data-x="run" data-i="${i}" ${p.readOnly ? 'disabled' : ''}><i class="fa-solid fa-play"></i> ${esc(__('Çalıştır'))}</button></div>
          <div class="dbs-ed"></div><div class="dbs-out" hidden></div></section>`).join('')}</div></div>`;
    eds = parts.map((p, i) => {
      const cm = CodeMirror(L.querySelector(`.dbs-part[data-i="${i}"] .dbs-ed`), { value: p.sql, mode: { mssql: 'text/x-mssql', pg: 'text/x-pgsql', mysql: 'text/x-mysql', mariadb: 'text/x-mariadb' }[p.type] || 'text/x-sql', theme: 'claudelot', lineNumbers: true, lineWrapping: false });
      return { p, cm };
    });
    requestAnimationFrame(() => eds.forEach(x => x.cm.refresh()));
    L.onclick = async e => {
      const b = e.target.closest('[data-x]'); if (!b) { if (e.target === L) closeLayer(); return; }
      const x = eds[+b.dataset.i];
      if (b.dataset.x === 'close') closeLayer();
      else if (b.dataset.x === 'copy') { navigator.clipboard.writeText(x.cm.getValue()); b.innerHTML = `<i class="fa-solid fa-check"></i> ${esc(__('Kopyalandı'))}`; }
      else if (b.dataset.x === 'editor') { await inv('dbsync:toEditor', { sql: x.cm.getValue(), connId: x.p.connId, db: x.p.db, title: __('Şema senkronu') }); }
      else if (b.dataset.x === 'run') runPart(x, b);
    };
    if (runNow && eds.length === 1) runPart(eds[0], L.querySelector('[data-x=run]'));
  }
  function closeLayer() { const L = $('#dbsLayer'); L.hidden = true; L.innerHTML = ''; eds = []; }
  async function runPart(x, btn) {
    const sql = x.cm.getValue(), drops = (sql.match(/\bDROP\s+(TABLE|COLUMN|VIEW|PROCEDURE|FUNCTION|TRIGGER|INDEX|CONSTRAINT|FOREIGN KEY|PRIMARY KEY)\b/gi) || []).length;
    const ok = await uiConfirm({
      title: __('Script çalıştırılsın mı?'), icon: drops ? 'fa-triangle-exclamation' : 'fa-play', danger: !!drops,
      message: __('{label} üzerinde {n} ifade çalışacak.', { label: x.p.label, n: x.p.count }),
      detail: (drops ? __('Script {n} silme işlemi içeriyor; silinen sütun ve tablolardaki veri geri gelmez.', { n: drops }) + '\n' : '') + __('Önce yedek almanı öneririz.'),
      ok: __('Çalıştır'), focusCancel: !!drops,
    });
    if (!ok) return;
    btn.disabled = true;
    const out = btn.closest('.dbs-part').querySelector('.dbs-out');
    out.hidden = false; out.innerHTML = `<div><i class="fa-solid fa-spinner fa-spin"></i> ${esc(__('Çalışıyor…'))}</div>`;
    const tab = 'dbsync-' + x.p.k;
    const r = await withPw(pw => inv('db:run', { tab, connId: x.p.connId, db: x.p.db, sql, confirmed: true, password: pw, title: __('Şema senkronu') }));
    inv('db:closeTab', tab);
    btn.disabled = false;
    if (r.cancelled) { out.hidden = true; return; }
    if (r.blocked) { out.innerHTML = `<div class="m-error">${esc(__('Bu bağlantı salt okunur; script çalıştırılmadı.'))}</div>`; return; }
    const msgs = (r.messages || []).map(m => `<div class="m-${esc(m.type)}">${esc(m.text)}</div>`).join('');
    out.innerHTML = (r.error ? `<div class="m-error">${esc(r.error)}</div>` : '')
      + (r.ok ? `<div class="m-ok"><i class="fa-solid fa-check"></i> ${esc(__('Tamamlandı ({ms} ms). Karşılaştırma yenileniyor…', { ms: r.ms || 0 }))}</div>` : '') + msgs;
    if (r.ok) { await compare(true); }
  }

  /* ---------------- events ---------------- */
  function bind() {
    document.addEventListener('click', async e => {
      const w = e.target.closest('[data-win]'); if (w) { api.send('win:' + w.dataset.win); return; }
      const a = e.target.closest('[data-act]');
      if (a) {
        if (a.dataset.act === 'compare') compare(false);
        else if (a.dataset.act === 'swap') { const t = S.side.a; S.side.a = S.side.b; S.side.b = t; renderPick('a'); renderPick('b'); if (S.tok) compare(false); }
        else if (a.dataset.act === 'script') openScript(false);
        else if (a.dataset.act === 'sync') openScript(true);
        return;
      }
      const bk = e.target.closest('[data-bulk]');
      if (bk) { for (const it of visible()) if (it.state !== 'same') S.dir[it.id] = bk.dataset.bulk; renderList(); return; }
      const op = e.target.closest('[data-open]');
      if (op) { const id = op.dataset.open; if (S.open.has(id)) S.open.delete(id); else S.open.add(id); renderList(); return; }
      const d = e.target.closest('[data-dir]');
      if (d) { const id = d.dataset.dir, cyc = ['toB', 'toA', 'skip']; S.dir[id] = cyc[(cyc.indexOf(S.dir[id]) + 1) % 3]; S.sel = id; renderList(); renderDiff(); return; }
      const it = e.target.closest('.dbs-it');
      if (it) { S.sel = it.dataset.id; renderList(); renderDiff(); }
    });
    document.addEventListener('change', async e => {
      const s = e.target.closest('.dbs-side');
      if (s) {
        const k = s.dataset.side, f = e.target.dataset.f;
        if (f === 'conn') await pickConn(k, e.target.value);
        else if (f === 'db') { S.side[k].db = e.target.value; await loadSchemas(k); }
        else if (f === 'schema') S.side[k].schema = e.target.value;
        return;
      }
      if (e.target.dataset.show) { S.show[e.target.dataset.show] = e.target.checked; renderList(); }
    });
    $('#dbsQ').addEventListener('input', e => { S.q = e.target.value.trim(); renderList(); });
    document.addEventListener('keydown', e => {
      if (e.key === 'Escape' && !$('#dbsLayer').hidden) { closeLayer(); return; }
      if (e.key === 'F5' || (e.ctrlKey && e.key === 'r')) { e.preventDefault(); compare(true); return; }
      if (document.activeElement && document.activeElement.closest && document.activeElement.closest('#dbsList') && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
        e.preventDefault();
        const ids = $$('#dbsList .dbs-it').map(x => x.dataset.id), i = ids.indexOf(S.sel);
        const n = ids[Math.max(0, Math.min(ids.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)))];
        if (n) { S.sel = n; renderList(); renderDiff(); const el = $(`#dbsList .dbs-it.on`); if (el) el.scrollIntoView({ block: 'nearest' }); }
      }
    });
    // drag the split between the list and the diff
    $('#dbsSplit').addEventListener('pointerdown', e => {
      const sp = e.currentTarget, left = $('.dbs-left');
      sp.setPointerCapture(e.pointerId);
      const x0 = e.clientX, w0 = left.offsetWidth;
      const mv = ev => { left.style.width = Math.max(280, Math.min(window.innerWidth - 320, w0 + ev.clientX - x0)) + 'px'; };
      const up = () => { sp.removeEventListener('pointermove', mv); sp.removeEventListener('pointerup', up); };
      sp.addEventListener('pointermove', mv); sp.addEventListener('pointerup', up);
    });
  }

  /* ---------------- start ---------------- */
  async function prefill(pre) {
    if (!pre || !pre.connId || !connOf(pre.connId)) return;
    await pickConn('a', pre.connId, pre.db);
    const t = pre.target;
    if (t && t.connId && connOf(t.connId)) { await pickConn('b', t.connId, t.db); if (S.side.a.db && S.side.b.db) compare(false); }
  }
  async function init() {
    try {
      const r = await api.invoke('config:get');
      const st = (r && r.config && r.config.settings) || {};
      const own = String(st.skin || '').startsWith('custom:') && (st.customThemes || []).find(t => 'custom:' + t.id === st.skin);
      if (own && window.Themes) Themes.show(own);
      else if (st.skin && st.skin !== 'violet' && !String(st.skin).startsWith('custom:')) document.documentElement.dataset.skin = st.skin;
    } catch (_) {}
    build();
    const l = await inv('db:list');
    S.conns = l.connections || [];
    renderPick('a'); renderPick('b');
    let pre = null;
    try { pre = JSON.parse(new URLSearchParams(location.search).get('pre') || 'null'); } catch (_) {}
    await prefill(pre);
    api.on('dbsync:prefill', async p => { const l2 = await inv('db:list'); S.conns = l2.connections || S.conns; await prefill(p); });
  }
  init();
})();
