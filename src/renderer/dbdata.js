/* VoxStorm DB mode: the rows of a table or view, with editing. A tab kind of db.js (window.dbPanes.data).
   Reading, sorting, filtering and paging happen on the server (db:data). Edits collect here and are
   shown as SQL before they run in one transaction (db:dataSave); the statements are built in the main
   process (src/main/dbtable.js). The grid itself (rows, selection, copy) is renderGrid of db.js:
   r.edit holds the hooks it calls. */
/* global api, dbApi */
(() => {
  'use strict';
  const B = window.dbApi, RH = 24;
  const PANES = window.dbPanes || (window.dbPanes = {});
  const fmtN = n => Number(n || 0).toLocaleString(I18N.locale());
  const NUMT = /^(tinyint|smallint|mediumint|int|integer|bigint|decimal|numeric|float|double|real|money|smallmoney|year|bit|serial|bigserial)/i;
  const TEXTT = /char|text|enum|set|json|xml|clob/i;
  const at = t => ({ db: t.db, schema: t.obj.schema, table: t.obj.name });

  function open(t) {
    t.data = { page: 0, size: 200, sort: [], where: '', total: null, orig: new Map(), added: new Set(), gone: new Set(), r: null, ...(t.start || {}) };
    t.start = null;
    t.el.innerHTML = `
      <div class="db-ptools">
        <button class="db-tb" data-d="refresh" title="${esc(__('Yenile (F5)'))}" aria-label="${esc(__('Yenile'))}"><i class="fa-solid fa-rotate-right"></i></button>
        <span class="dd-edit">
          <button class="db-tb" data-d="add" title="${esc(__('Yeni satır (Alt+Insert)'))}"><i class="fa-solid fa-plus"></i>${esc(__('Satır'))}</button>
          <button class="db-tb" data-d="del" title="${esc(__('Seçili satırları silmek için işaretle (Ctrl+Delete)'))}" aria-label="${esc(__('Satırı sil'))}"><i class="fa-solid fa-minus"></i></button>
          <button class="db-tb" data-d="revert" title="${esc(__('Kaydedilmemiş değişiklikleri geri al'))}" aria-label="${esc(__('Geri al'))}"><i class="fa-solid fa-rotate-left"></i></button>
          <button class="db-run" data-d="save" title="${esc(__('Değişiklikleri göster ve kaydet (Ctrl+S)'))}"><i class="fa-solid fa-floppy-disk"></i><span></span></button>
        </span>
        <form class="dd-where"><b>WHERE</b><input spellcheck="false" autocomplete="off" placeholder="${esc(__('koşul yaz, Enter ile süz'))}" aria-label="WHERE"><button type="button" class="db-ib sm" data-d="nowhere" title="${esc(__('Filtreyi temizle'))}" hidden><i class="fa-solid fa-xmark"></i></button></form>
        <button class="db-tb" data-d="tosql" title="${esc(__('Bu görünümün SELECT sorgusunu yeni sekmede aç'))}"><i class="fa-solid fa-code"></i>SQL</button>
        ${t.obj.nk === 'views' ? '' : `<button class="db-tb" data-d="design" title="${esc(__('Tabloyu tasarla'))}" aria-label="${esc(__('Tabloyu tasarla'))}"><i class="fa-solid fa-pen-ruler"></i></button>`}
      </div>
      <div class="dd-note" hidden></div>
      <div class="dd-grid"></div>
      <div class="dd-foot"><button class="db-ib sm" data-d="first" title="${esc(__('İlk sayfa'))}"><i class="fa-solid fa-angles-left"></i></button><button class="db-ib sm" data-d="prev" title="${esc(__('Önceki sayfa'))}"><i class="fa-solid fa-chevron-left"></i></button><span class="dd-range"></span><button class="db-ib sm" data-d="next" title="${esc(__('Sonraki sayfa'))}"><i class="fa-solid fa-chevron-right"></i></button><button class="db-link" data-d="count"></button><span class="db-grow"></span><span class="db-muted db-selinfo"></span><label>${esc(__('Sayfa boyutu'))} <select>${[100, 200, 500, 1000, 5000].map(n => `<option>${n}</option>`).join('')}</select></label></div>`;
    const el = t.el, w = el.querySelector('.dd-where input');
    w.value = t.data.where; el.querySelector('select').value = String(t.data.size);
    el.addEventListener('click', e => { const b = e.target.closest('[data-d]'); if (b && !b.disabled) act(t, b.dataset.d); });
    el.querySelector('.dd-where').addEventListener('submit', async e => { e.preventDefault(); if (!(await leave(t))) return; t.data.where = w.value.trim(); t.data.page = 0; t.data.total = null; load(t); });
    w.addEventListener('keydown', e => { if (e.key === 'Escape') { e.stopPropagation(); w.value = t.data.where; focusGrid(t); } if (e.key === 'ArrowDown') { e.preventDefault(); focusGrid(t); } });
    el.querySelector('select').addEventListener('change', async e => { if (!(await leave(t))) { e.target.value = String(t.data.size); return; } t.data.size = +e.target.value; t.data.page = 0; load(t); });
    load(t);
  }
  const gridOf = t => t.el.querySelector('.db-grid');
  const focusGrid = t => { const g = gridOf(t); if (g) g.focus({ preventScroll: true }); };
  const count = t => { const d = t.data; let n = d.added.size; for (const r of d.orig.keys()) if (!d.gone.has(r)) n++; return n + d.gone.size; };
  const dirty = t => !!t.data && count(t) > 0;
  // before the rows on screen are replaced
  async function leave(t) {
    commitOpen(t);
    if (!dirty(t)) return true;
    return uiConfirm({ title: t.title, message: __('Kaydedilmemiş {n} satır değişikliği var. Devam edersen kaybolur.', { n: count(t) }), ok: __('Değişiklikleri bırak'), danger: true });
  }

  async function load(t, keep) {
    const d = t.data, seq = d.seq = (d.seq || 0) + 1, box = t.el.querySelector('.dd-grid');
    if (!d.r) box.innerHTML = `<div class="db-wait"><i class="fa-solid fa-spinner fa-spin"></i> ${esc(__('Satırlar okunuyor…'))}</div>`;
    t.running = true; B.renderTabs();
    const res = await B.paneCall(t, 'db:data', t.connId, { ...at(t), page: d.page, size: d.size, sort: d.sort, where: d.where });
    t.running = false;
    if (seq !== d.seq) return;
    if (res.error) {
      // a bad filter: the message, and the rows already on screen are gone
      d.r = null; d.res = null; reset(t);
      box.innerHTML = `<div class="db-msgs"><div class="db-msg error"><i class="fa-solid fa-circle-xmark"></i><span>${esc(res.error)}</span></div></div>`;
      paintBar(t); return;
    }
    const old = d.r;
    d.res = res; reset(t);
    d.cut = new Set(res.cut);
    d.canEdit = !res.readOnly && !res.view;
    d.keyed = res.key.length > 0;
    const same = old && old.columns.length === res.columns.length && old.columns.every((c, i) => c.name === res.columns[i].name);
    d.r = { columns: res.columns, rows: res.rows, total: res.rows.length, fetched: res.rows.length, shown: res.rows.length, sel: keep && same && old.sel && old.sel.r1 < res.rows.length && old.sel.r0 < res.rows.length ? old.sel : res.rows.length ? { r0: 0, r1: 0, c0: 0, c1: 0 } : null, widths: same ? old.widths : null, scroll: keep && old ? old.scroll : 0, scrollX: same ? old.scrollX : 0 };
    d.r.edit = hooks(t);
    draw(t);
    if (B.isActive(t) && !t.el.contains(document.activeElement)) focusGrid(t);
  }
  function reset(t) { const d = t.data; d.orig = new Map(); d.added = new Set(); d.gone = new Set(); d.ed = null; }
  function draw(t) {
    const box = t.el.querySelector('.dd-grid');
    t.data.ed = null;
    B.renderGrid(t, t.data.r, box);
    if (!t.data.r.shown) { const e = document.createElement('div'); e.className = 'dd-none'; e.textContent = t.data.where ? __('Filtreye uyan satır yok.') : __('Tabloda satır yok.'); box.querySelector('.db-grid').appendChild(e); }
    paintBar(t);
  }
  function paintBar(t) {
    const d = t.data, n = count(t), el = t.el, q = s => el.querySelector(s), res = d.res;
    q('.dd-edit').hidden = !d.canEdit;
    q('[data-d="save"]').disabled = q('[data-d="revert"]').disabled = !n;
    q('[data-d="save"] span').textContent = n ? __('Kaydet ({n})', { n }) : __('Kaydet');
    q('[data-d="nowhere"]').hidden = !d.where;
    q('.dd-where').classList.toggle('on', !!d.where);
    const note = q('.dd-note'), msg = !res ? '' : res.readOnly ? __('Bu bağlantı salt okunur: satırlar yalnızca görüntülenir.') : res.view ? '' : !d.keyed ? __('Bu tabloda birincil anahtar yok: yeni satır eklenebilir ama var olan satırlar değiştirilemez ve silinemez.') : '';
    note.hidden = !msg; note.textContent = msg;
    const from = res ? res.offset + 1 : 0, to = res ? res.offset + res.rows.length : 0;
    if (res && !res.more && (res.rows.length || !d.page)) d.total = to;
    q('.dd-range').textContent = res ? (res.rows.length ? `${fmtN(from)}–${fmtN(to)}` : '0') : '';
    const c = q('[data-d="count"]');
    c.textContent = d.total != null ? __('/ {n} satır', { n: fmtN(d.total) }) : d.counting ? '…' : res && res.estimate && !d.where ? __('/ yaklaşık {n}', { n: fmtN(res.estimate) }) : __('/ toplamı say');
    c.title = d.total != null ? '' : __('Kesin satır sayısını say');
    q('[data-d="first"]').disabled = q('[data-d="prev"]').disabled = !d.page;
    q('[data-d="next"]').disabled = !res || !res.more;
    t.status = res ? `<span>${res.ms} ms</span>` : '';
    if (!!n !== !!t.unsaved) t.unsaved = !!n;
    B.renderTabs(); if (B.isActive(t)) B.renderStatus();
  }
  const repaint = t => { B.paint(gridOf(t)); paintBar(t); };

  /* ---------------- hooks of the grid ---------------- */
  function hooks(t) {
    const d = t.data, r = () => d.r;
    const changed = (row, j) => { const o = d.orig.get(row); return !!o && o[j] !== row[j]; };
    return {
      head: j => {
        const c = r().columns[j], s = d.sort.findIndex(x => x.col === c.name);
        return (c.pk ? '<i class="fa-solid fa-key dd-k"></i>' : c.fk ? '<i class="fa-solid fa-link dd-k"></i>' : '') + (s >= 0 ? `<i class="fa-solid ${d.sort[s].desc ? 'fa-arrow-down-long' : 'fa-arrow-up-long'} dd-s"></i>${d.sort.length > 1 ? `<small>${s + 1}</small>` : ''}` : '');
      },
      cls: (row, j) => (d.added.has(row) ? (row[j] === undefined ? '' : ' chg') : changed(row, j) ? ' chg' : ''),
      rowCls: row => (d.gone.has(row) ? ' gone' : d.added.has(row) ? ' added' : d.orig.has(row) ? ' edited' : ''),
      num: (row, i) => (d.gone.has(row) ? '<i class="fa-solid fa-minus"></i>' : d.added.has(row) ? '<i class="fa-solid fa-plus"></i>' : d.orig.has(row) ? '<i class="fa-solid fa-pen"></i>' : fmtN((d.res ? d.res.offset : 0) + i + 1)),
      unset: j => { const c = r().columns[j]; return `<span class="db-null">${esc(c.ident ? __('otomatik') : c.def ? __('varsayılan') : 'NULL')}</span>`; },
      sort: async (j, more) => {
        if (!(await leave(t))) return;
        const name = r().columns[j].name, old = d.sort.find(x => x.col === name);
        const next = !old ? { col: name } : old.desc ? null : { col: name, desc: true };
        d.sort = more ? d.sort.filter(x => x !== old).concat(next || []) : next ? [next] : [];
        d.page = 0; load(t);
      },
      start: (i, j) => startEdit(t, i, j),
      key: e => key(t, e),
      menu: (i, j) => menuItems(t, i, j),
      action: (a, i, j) => action(t, a, i, j),
    };
  }
  function why(t, i, j) { // why a cell cannot be edited, or ''
    const d = t.data, c = d.r.columns[j], row = d.r.rows[i];
    if (!d.canEdit) return d.res.view ? __('Görünümler burada düzenlenemez.') : __('Bu bağlantı salt okunur; değişiklik yapılamaz.');
    if (d.gone.has(row)) return __('Bu satır silinmek üzere işaretli.');
    if (c.ro) return __('“{name}” sütunu düzenlenemez.', { name: c.name });
    if (d.added.has(row)) return '';
    if (!d.keyed) return __('Bu tabloda birincil anahtar yok; satırlar güvenle ayırt edilemediği için düzenlenemez.');
    if (d.cut.has(i + ':' + j)) return __('Değer çok uzun olduğu için tamamı okunmadı; SQL ile düzenle.');
    return '';
  }
  // v: a string, null, a boolean, or undefined (new rows: leave it to the server)
  function setCell(t, i, j, v) {
    const d = t.data, row = d.r.rows[i];
    if (d.added.has(row)) { row[j] = v; return; }
    if (v === undefined) return;
    let o = d.orig.get(row);
    const was = o ? o[j] : row[j];
    if (v !== null && was !== null && typeof was !== 'boolean' && String(v) === String(was)) v = was; // typed back to what it was
    if (v === was && !o) return;
    if (!o) d.orig.set(row, o = row.slice());
    row[j] = v;
    if (row.every((x, k) => x === o[k])) d.orig.delete(row);
  }
  const parseIn = (c, s) => (/^bool/i.test(c.type) && /^(true|false|t|f|1|0)$/i.test(s) ? /^(true|t|1)$/i.test(s) : s === '' && !TEXTT.test(c.type) ? null : s);

  /* ---------------- editing a cell ---------------- */
  function startEdit(t, i, j, typed) {
    const d = t.data, r = d.r, row = r.rows[i], c = r.columns[j], no = why(t, i, j);
    if (no) { if (typed == null && !d.canEdit) { bigEdit(t, i, j, true); return; } toast(no); return; }
    commitOpen(t);
    const v = row[j], text = v == null ? '' : typeof v === 'boolean' ? String(v) : String(v);
    if (typed == null && (/\n/.test(text) || text.length > 300)) { bigEdit(t, i, j); return; }
    const grid = gridOf(t), rn = parseInt(grid.style.getPropertyValue('--rn'), 10) || 44;
    const en = /^enum\((.*)\)$/i.exec(c.type), list = /^bool/i.test(c.type) ? ['true', 'false'] : en ? [...en[1].matchAll(/'((?:[^']|'')*)'/g)].map(x => x[1].replace(/''/g, "'")) : null;
    const box = document.createElement('div');
    box.className = 'db-cedit';
    box.style.cssText = `left:${rn + r.widths.slice(0, j).reduce((a, b) => a + b, 0)}px;top:${i * RH}px;width:${Math.max(r.widths[j], list ? 90 : 140)}px`;
    const inp = document.createElement(list ? 'select' : 'input');
    if (list) inp.innerHTML = (c.nullable ? '<option value="\0">NULL</option>' : '') + list.map(x => `<option value="${esc(x)}">${esc(x)}</option>`).join('');
    else { inp.spellcheck = false; inp.placeholder = v === null ? 'NULL' : c.def ? __('varsayılan') : ''; }
    if (list) inp.value = v == null ? (c.nullable ? '\0' : list[0]) : text; else inp.value = typed != null ? typed : text;
    box.appendChild(inp);
    grid.querySelector('.db-gb').appendChild(box);
    r.sel = { r0: i, r1: i, c0: j, c1: j };
    const ed = d.ed = {
      box, done: false,
      end(save) {
        if (ed.done) return; ed.done = true; d.ed = null;
        const s = inp.value; box.remove();
        if (save && !(s === text && typed == null) && !(s === '' && v == null)) setCell(t, i, j, list && s === '\0' ? null : list && /^bool/i.test(c.type) ? s === 'true' : parseIn(c, s));
        else if (save && list && v == null && s !== '\0') setCell(t, i, j, /^bool/i.test(c.type) ? s === 'true' : s);
        repaint(t);
      },
    };
    inp.addEventListener('keydown', e => {
      if (e.isComposing) return;
      const go = (di, dj) => { e.preventDefault(); e.stopPropagation(); ed.end(true); move(t, di, dj); focusGrid(t); };
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); ed.end(false); focusGrid(t); }
      else if (e.key === 'Enter' && e.shiftKey && !list) { e.preventDefault(); e.stopPropagation(); ed.end(true); bigEdit(t, i, j); }
      else if (e.key === 'Enter') go(1, 0);
      else if (e.key === 'Tab') go(0, e.shiftKey ? -1 : 1);
      else if ((e.ctrlKey || e.metaKey) && e.key === '0') { e.preventDefault(); e.stopPropagation(); ed.end(false); setCell(t, i, j, null); repaint(t); focusGrid(t); }
      else if ((e.ctrlKey || e.metaKey) && /^s$/i.test(e.key)) ed.end(true); // the shortcut goes on and saves
      else e.stopPropagation();
    });
    inp.addEventListener('blur', () => ed.end(true));
    if (list) inp.addEventListener('change', () => { ed.end(true); focusGrid(t); });
    inp.focus({ preventScroll: true });
    if (!list && typed == null) inp.select();
    // the editor may reach past the visible part
    const x = box.offsetLeft + box.offsetWidth; if (x > grid.scrollLeft + grid.clientWidth) grid.scrollLeft = x - grid.clientWidth;
    B.paint(grid);
  }
  function commitOpen(t) { if (t.data && t.data.ed) t.data.ed.end(true); }
  function move(t, di, dj) {
    const r = t.data.r, s = r.sel; if (!s) return;
    let i = s.r1 + di, j = s.c1 + dj;
    if (j >= r.columns.length) { j = 0; i++; } else if (j < 0) { j = r.columns.length - 1; i--; }
    i = Math.max(0, Math.min(r.shown - 1, i));
    r.sel = { r0: i, r1: i, c0: j, c1: j };
    show(t, i, j); B.paint(gridOf(t));
  }
  function show(t, i, j) {
    const g = gridOf(t), r = t.data.r, rn = parseInt(g.style.getPropertyValue('--rn'), 10) || 44, y = i * RH, x = r.widths.slice(0, j).reduce((a, b) => a + b, 0), head = g.querySelector('.db-gh').offsetHeight;
    if (y < g.scrollTop) g.scrollTop = y; else if (y + RH + head > g.scrollTop + g.clientHeight) g.scrollTop = y + RH + head - g.clientHeight + 4;
    if (x < g.scrollLeft) g.scrollLeft = x; else if (rn + x + r.widths[j] > g.scrollLeft + g.clientWidth) g.scrollLeft = rn + x + r.widths[j] - g.clientWidth;
  }
  async function bigEdit(t, i, j, view) {
    const d = t.data, c = d.r.columns[j], row = d.r.rows[i], v = row[j];
    let s = v == null ? '' : String(v), json = false;
    if (typeof v === 'string' && /^\s*[[{]/.test(v)) { try { JSON.parse(v); json = true; } catch (_) {} }
    const res = await B.modal({
      title: c.name, wide: true,
      body: `<div class="db-muted db-vmeta">${esc(c.type)}${v === null ? ' · <b>NULL</b>' : ''}${json && !view ? ` · <button type="button" class="db-link" data-json>${esc(__('JSON’u biçimlendir'))}</button>` : ''}</div><textarea class="db-val" name="v" spellcheck="false"${view ? ' readonly' : ''}>${esc(s)}</textarea>`,
      buttons: view ? [['copy', __('Kopyala')], ['ok', __('Kapat'), 'primary']] : [...(c.nullable ? [['null', __('NULL yap')]] : []), ['cancel', __('Vazgeç')], ['ok', __('Tamam'), 'primary']],
      onOpen: f => { const b = f.querySelector('[data-json]'); if (b) b.addEventListener('click', () => { const ta = f.querySelector('[name=v]'); try { ta.value = JSON.stringify(JSON.parse(ta.value), null, 2); } catch (_) { toast(__('Geçerli bir JSON değil')); } }); },
    });
    if (res && res.value === 'copy') B.copyText(s);
    if (view || !res || d.r.rows[i] !== row) { focusGrid(t); return; }
    if (res.value === 'null') setCell(t, i, j, null);
    // the text box turns \r\n into \n: untouched text must not count as a change
    else if (res.form.v !== s.replace(/\r\n?/g, '\n')) setCell(t, i, j, parseIn(c, /\r\n/.test(s) ? res.form.v.replace(/\n/g, '\r\n') : res.form.v));
    repaint(t); focusGrid(t);
  }

  /* ---------------- rows ---------------- */
  function addRow(t, from) {
    const d = t.data, r = d.r; if (!r || !d.canEdit) return;
    commitOpen(t);
    const row = from ? from.map((v, j) => (r.columns[j].ident || r.columns[j].ro || (r.columns[j].pk && d.res.key.length === 1) ? undefined : v)) : r.columns.map(() => undefined);
    r.rows.push(row); d.added.add(row);
    r.shown = r.fetched = r.total = r.rows.length;
    const j = Math.max(0, r.columns.findIndex(c => !c.ident && !c.ro));
    r.sel = { r0: r.shown - 1, r1: r.shown - 1, c0: j, c1: j };
    draw(t); show(t, r.shown - 1, j); B.paint(gridOf(t)); focusGrid(t);
  }
  function range(t) { const s = t.data.r && t.data.r.sel; return s ? { r0: Math.min(s.r0, s.r1), r1: Math.max(s.r0, s.r1), c0: Math.min(s.c0, s.c1), c1: Math.max(s.c0, s.c1) } : null; }
  function delRows(t) {
    const d = t.data, s = range(t); if (!s || !d.canEdit) return;
    commitOpen(t);
    const rows = d.r.rows.slice(s.r0, s.r1 + 1), old = rows.filter(x => !d.added.has(x));
    if (old.length && !d.keyed) { toast(__('Bu tabloda birincil anahtar yok; satırlar güvenle ayırt edilemediği için düzenlenemez.')); return; }
    const all = old.length && old.every(x => d.gone.has(x)); // marked again: unmark
    for (const x of old) if (all) d.gone.delete(x); else d.gone.add(x);
    const fresh = rows.filter(x => d.added.has(x));
    if (fresh.length) {
      for (const x of fresh) d.added.delete(x);
      d.r.rows = d.r.rows.filter(x => !fresh.includes(x));
      d.r.shown = d.r.fetched = d.r.total = d.r.rows.length;
      const i = Math.min(s.r0, d.r.shown - 1); d.r.sel = i < 0 ? null : { r0: i, r1: i, c0: s.c0, c1: s.c0 };
      draw(t); focusGrid(t);
    } else repaint(t);
  }
  function revert(t) {
    const d = t.data; if (d.ed) d.ed.end(false);
    for (const [row, o] of d.orig) row.splice(0, row.length, ...o);
    d.r.rows = d.r.rows.filter(x => !d.added.has(x));
    d.r.shown = d.r.fetched = d.r.total = d.r.rows.length;
    if (d.r.sel && Math.max(d.r.sel.r0, d.r.sel.r1) >= d.r.shown) d.r.sel = null;
    reset(t); draw(t); focusGrid(t);
  }
  const fill = (t, fn) => { const s = range(t), d = t.data; if (!s) return; commitOpen(t); let no = ''; for (let i = s.r0; i <= s.r1; i++) for (let j = s.c0; j <= s.c1; j++) { const w = why(t, i, j); if (w) no = w; else fn(i, j, d.r.columns[j]); } repaint(t); if (no) toast(no); };
  // tab-separated text (Excel, this grid) goes over the cells from the selected one on
  async function paste(t) {
    const d = t.data, s = range(t); if (!s || !d.canEdit) return;
    let text = ''; try { text = await navigator.clipboard.readText(); } catch (_) { return; }
    if (!text) return;
    const rows = []; let row = [], cell = '', q = false;
    text = text.replace(/\r\n?/g, '\n').replace(/\n$/, '');
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (q) { if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += ch; } else if (ch === '"' && !cell) q = true; else if (ch === '\t') { row.push(cell); cell = ''; } else if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; } else cell += ch;
    }
    row.push(cell); rows.push(row);
    if (rows.length === 1 && row.length === 1) { fill(t, (i, j, c) => setCell(t, i, j, parseIn(c, row[0]))); return; }
    let no = '';
    rows.forEach((x, a) => {
      let i = s.r0 + a;
      if (i >= d.r.rows.length) { const n = d.r.columns.map(() => undefined); d.r.rows.push(n); d.added.add(n); d.r.shown = d.r.fetched = d.r.total = d.r.rows.length; i = d.r.rows.length - 1; }
      x.forEach((v, b) => { const j = s.c0 + b; if (j >= d.r.columns.length) return; const w = why(t, i, j); if (w) no = w; else setCell(t, i, j, parseIn(d.r.columns[j], v)); });
    });
    d.r.sel = { r0: s.r0, r1: Math.min(d.r.shown - 1, s.r0 + rows.length - 1), c0: s.c0, c1: Math.min(d.r.columns.length - 1, s.c0 + Math.max(...rows.map(x => x.length)) - 1) };
    draw(t); focusGrid(t);
    if (no) toast(no);
  }

  /* ---------------- keys and menu ---------------- */
  function key(t, e) { // true: handled here, the grid's own keys do not run
    const d = t.data, s = d.r && d.r.sel, mod = e.ctrlKey || e.metaKey;
    const done = f => { e.preventDefault(); e.stopPropagation(); f(); return true; };
    if (e.altKey && e.key === 'Insert') return done(() => addRow(t));
    if (!s) return false;
    if (mod && e.key === 'Delete') return done(() => delRows(t));
    if (mod && e.key === '0') return done(() => fill(t, (i, j, c) => setCell(t, i, j, c.nullable ? null : d.r.rows[i][j])));
    if (mod && /^v$/i.test(e.key)) return done(() => paste(t));
    if (mod || e.altKey) return false;
    if (e.key === 'Enter' && e.shiftKey) return done(() => { const no = why(t, s.r1, s.c1); bigEdit(t, s.r1, s.c1, !!no); });
    if (e.key === 'Enter' || e.key === 'F2') return done(() => startEdit(t, s.r1, s.c1));
    if (e.key === 'Tab') return done(() => move(t, 0, e.shiftKey ? -1 : 1));
    if (e.key === 'Delete' || e.key === 'Backspace') return done(() => fill(t, (i, j, c) => setCell(t, i, j, TEXTT.test(c.type) && !c.nullable ? '' : c.nullable ? null : d.r.rows[i][j])));
    if (e.key.length === 1 && d.canEdit) return done(() => startEdit(t, s.r1, s.c1, e.key));
    return false;
  }
  // a condition for the WHERE box
  function cond(t, j, v, op = '=') {
    const c = B.conn(t.connId), col = t.data.r.columns[j], n = B.qi(c.type, col.name);
    if (v == null) return `${n} IS ${op === '=' ? '' : 'NOT '}NULL`;
    const s = String(v), my = B.isMy(c.type);
    const lit = typeof v === 'boolean' ? (c.type === 'pg' ? s : v ? '1' : '0') : NUMT.test(col.type) && /^-?\d+(\.\d+)?$/.test(s) ? s : (c.type === 'mssql' ? 'N' : '') + "'" + (my ? s.replace(/\\/g, '\\\\') : s).replace(/'/g, "''") + "'";
    return `${n} ${op} ${lit}`;
  }
  function menuItems(t, i, j) {
    const d = t.data, c = d.r.columns[j], v = d.r.rows[i][j], no = why(t, i, j), ed = d.canEdit;
    return [
      ...(ed ? [['e:edit', __('Düzenle'), 'fa-pen', !!no, 'F2'], ['e:null', __('NULL yap'), 'fa-ban', !!no || !c.nullable, 'Ctrl+0'], ['e:dup', __('Satırı çoğalt'), 'fa-clone'], ['e:del', d.gone.has(d.r.rows[i]) ? __('Silmekten vazgeç') : __('Satırı sil'), 'fa-trash', !d.keyed && !d.added.has(d.r.rows[i]), 'Ctrl+Delete'], '-'] : []),
      ...(c.fk && v != null ? [['e:fk', __('İlişkili satıra git ({table})', { table: c.fk.refTable }), 'fa-link']] : []),
      ['e:only', __('Yalnızca bu değer'), 'fa-filter', v === undefined], ['e:not', __('Bu değer hariç'), 'fa-filter-circle-xmark', v === undefined],
    ];
  }
  async function action(t, a, i, j) {
    const d = t.data, c = d.r.columns[j], v = d.r.rows[i][j];
    if (a === 'e:edit') startEdit(t, i, j);
    else if (a === 'e:null') fill(t, (x, y, k) => { if (k.nullable) setCell(t, x, y, null); });
    else if (a === 'e:dup') addRow(t, d.r.rows[i]);
    else if (a === 'e:del') delRows(t);
    else if (a === 'e:fk') {
      const conn = B.conn(t.connId), rc = c.fk.refCols[0];
      const where = cond({ ...t, data: { r: { columns: [{ name: rc, type: c.type }] } } }, 0, v);
      const other = B.isMy(conn.type) && c.fk.refSchema;
      B.openPane('data', t.connId, other || t.db, { schema: other ? '' : c.fk.refSchema, name: c.fk.refTable, nk: 'tables' }, c.fk.refTable, { start: { where } });
    } else {
      if (!(await leave(t))) return;
      const w = cond(t, j, v, a === 'e:only' ? '=' : '<>');
      d.where = d.where ? `${/\bor\b/i.test(d.where) ? `(${d.where})` : d.where} AND ${w}` : w;
      t.el.querySelector('.dd-where input').value = d.where;
      d.page = 0; d.total = null; load(t);
    }
  }
  async function act(t, a) {
    const d = t.data;
    if (a === 'refresh') { if (await leave(t)) { if (d.total != null) d.total = null; load(t, true); } }
    else if (a === 'add') addRow(t);
    else if (a === 'del') delRows(t);
    else if (a === 'revert') revert(t);
    else if (a === 'save') save(t);
    else if (a === 'design') dbApi.openPane('design', t.connId, t.db, { schema: t.obj.schema, name: t.obj.name }, t.obj.name);
    else if (a === 'tosql') { if (d.res) B.openSql(d.res.sql + ';', t.connId, t.db, t.obj.name); }
    else if (a === 'nowhere') { if (await leave(t)) { d.where = ''; t.el.querySelector('.dd-where input').value = ''; d.page = 0; d.total = null; load(t); } }
    else if (a === 'count') {
      if (d.total != null || d.counting) return;
      d.counting = true; paintBar(t);
      const where = d.where, r = await B.paneCall(t, 'db:dataCount', t.connId, { ...at(t), where });
      d.counting = false; if (r.error) toast(__('Sayılamadı'), r.error); else if (where === d.where) d.total = r.n;
      paintBar(t);
    } else if (['first', 'prev', 'next'].includes(a) && (await leave(t))) { d.page = a === 'first' ? 0 : Math.max(0, d.page + (a === 'next' ? 1 : -1)); load(t); }
  }

  /* ---------------- saving ---------------- */
  function changes(t) {
    const d = t.data, cs = d.r.columns, out = [];
    const keyOf = row => { const o = d.orig.get(row) || row, k = {}; for (const n of d.res.key) k[n] = o[cs.findIndex(c => c.name === n)]; return k; };
    d.r.rows.forEach((row, i) => {
      if (d.gone.has(row)) out.push({ op: 'delete', id: i, key: keyOf(row) });
      else if (d.added.has(row)) { const set = {}; row.forEach((v, j) => { if (v !== undefined) set[cs[j].name] = v; }); out.push({ op: 'insert', id: i, set }); }
      else if (d.orig.has(row)) { const o = d.orig.get(row), set = {}; row.forEach((v, j) => { if (v !== o[j]) set[cs[j].name] = v; }); out.push({ op: 'update', id: i, key: keyOf(row), set }); }
    });
    return out;
  }
  async function save(t) {
    commitOpen(t);
    if (!dirty(t) || t.saving) return;
    const c = B.conn(t.connId), list = changes(t);
    t.saving = true;
    try {
      const p = await B.paneCall(t, 'db:dataSave', t.connId, { ...at(t), changes: list }, false);
      if (p.error) { uiAlert({ title: __('Kaydedilemedi'), message: p.error }); return; }
      const n = op => p.statements.filter(x => x.op === op).length;
      const sum = [n('insert') && __('{n} yeni satır', { n: n('insert') }), n('update') && __('{n} değişen satır', { n: n('update') }), n('delete') && __('{n} silinen satır', { n: n('delete') })].filter(Boolean).join(' · ');
      const ok = await B.modal({
        title: __('Değişiklikleri kaydet'), icon: 'fa-floppy-disk', wide: true, danger: n('delete') > 0,
        body: `<p><b>${esc(sum)}</b> <span class="db-muted">${esc((c.name || c.host) + ' / ' + t.db)}</span></p><pre class="dd-sql">${esc(p.statements.slice(0, 500).map(x => x.sql + ';').join('\n'))}${p.statements.length > 500 ? '\n…' : ''}</pre><p class="db-muted">${esc(__('Hepsi tek işlemde çalışır: biri hata verirse hiçbiri kaydedilmez.'))}</p>`,
        buttons: [['cancel', __('Vazgeç')], ['ok', __('Kaydet'), n('delete') ? 'danger' : 'primary']], focus: 'ok',
      });
      if (!ok || ok.value !== 'ok') { focusGrid(t); return; }
      const r = await B.paneCall(t, 'db:dataSave', t.connId, { ...at(t), changes: list }, true);
      if (r.error) {
        const bad = r.sql && p.statements.find(x => x.sql === r.sql);
        if (bad) { t.data.r.sel = { r0: bad.id, r1: bad.id, c0: 0, c1: t.data.r.columns.length - 1 }; show(t, bad.id, 0); repaint(t); }
        uiAlert({ title: __('Kaydedilemedi'), message: r.error, detail: __('Hiçbir değişiklik uygulanmadı; düzenlemelerin duruyor.'), code: r.sql ? r.sql.slice(0, 2000) : '' });
        return;
      }
      toast(__('Kaydedildi'), sum);
      t.data.total = null;
      await load(t, true); focusGrid(t);
    } finally { t.saving = false; }
  }

  PANES.data = {
    icon: 'fa-table-cells', open, dirty, save,
    show: t => { B.paint(gridOf(t)); focusGrid(t); }, hide: commitOpen,
    refresh: t => act(t, 'refresh'),
    reload: t => { reset(t); t.data.total = null; load(t); }, // the table changed outside this tab
    reopen: async t => { if (!t.start) return; const s = t.start; t.start = null; if (!(await leave(t))) return; Object.assign(t.data, { page: 0, total: null }, s); t.el.querySelector('.dd-where input').value = t.data.where; load(t); },
  };
})();
