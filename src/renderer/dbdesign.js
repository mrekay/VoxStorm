/* VoxStorm DB mode: the table designer (window.dbPanes.design). Columns, indexes and foreign keys of a
   new or an existing table are edited here; the main process (src/main/dbtable.js) turns the wish into
   DDL, which is shown before it runs. */
/* global dbApi */
(() => {
  'use strict';
  const B = window.dbApi;
  const PANES = window.dbPanes || (window.dbPanes = {});
  const TYPES = {
    my: ['int', 'int unsigned', 'bigint', 'bigint unsigned', 'tinyint(1)', 'smallint', 'decimal(10,2)', 'double', 'varchar(255)', 'varchar(100)', 'char(36)', 'text', 'mediumtext', 'longtext', 'json', 'date', 'datetime', 'timestamp', 'time', 'enum(\'a\',\'b\')', 'blob', 'varbinary(255)'],
    pg: ['integer', 'bigint', 'smallint', 'boolean', 'numeric(10,2)', 'double precision', 'text', 'varchar(255)', 'uuid', 'date', 'timestamp', 'timestamptz', 'time', 'jsonb', 'json', 'bytea', 'inet', 'text[]'],
    mssql: ['int', 'bigint', 'smallint', 'tinyint', 'bit', 'decimal(10,2)', 'float', 'money', 'nvarchar(255)', 'nvarchar(max)', 'varchar(255)', 'nchar(10)', 'uniqueidentifier', 'date', 'datetime2', 'datetimeoffset', 'time', 'varbinary(max)', 'xml'],
  };
  const RULES = ['NO ACTION', 'RESTRICT', 'CASCADE', 'SET NULL', 'SET DEFAULT'];
  const at = t => ({ db: t.db, schema: t.obj.schema, table: t.obj.name });
  const fam = t => { const c = B.conn(t.connId); return !c ? 'my' : B.isMy(c.type) ? 'my' : c.type; };
  const clone = o => JSON.parse(JSON.stringify(o));
  const blank = t => ({ name: '', type: fam(t) === 'my' ? 'varchar(255)' : fam(t) === 'pg' ? 'text' : 'nvarchar(255)', nullable: true, def: '', ident: false, comment: '' });

  function open(t) {
    t.des = { want: null, base: '', sub: t.sub || 'cols', tables: null, sel: 0 };
    t.sub = null;
    t.el.addEventListener('input', e => edit(t, e));
    t.el.addEventListener('change', e => edit(t, e));
    t.el.addEventListener('click', e => click(t, e));
    t.el.addEventListener('focusin', e => { const tr = e.target.closest('tr[data-i]'); if (tr && t.des.sub === 'cols') { t.des.sel = +tr.dataset.i; t.el.querySelectorAll('tr.cur').forEach(x => x.classList.remove('cur')); tr.classList.add('cur'); } });
    t.el.addEventListener('keydown', e => {
      if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown') && t.des.sub === 'cols') { e.preventDefault(); moveCol(t, e.key === 'ArrowUp' ? -1 : 1); }
      if (e.key === 'Enter' && e.target.matches('.dt-cols input')) { e.preventDefault(); const i = +e.target.closest('tr').dataset.i; if (i === t.des.want.columns.length - 1) addCol(t); else focusCol(t, i + 1); }
    });
    load(t);
  }
  async function load(t) {
    const d = t.des;
    if (!d.want) t.el.innerHTML = `<div class="db-wait"><i class="fa-solid fa-spinner fa-spin"></i> ${esc(__('Tablo okunuyor…'))}</div>`;
    if (!t.obj.name) {
      const f = fam(t);
      d.info = null; // a new table starts with an id
      d.want = { name: '', comment: '', columns: [{ name: 'id', type: f === 'my' ? 'int unsigned' : f === 'pg' ? 'integer' : 'int', nullable: false, def: '', ident: true, comment: '' }, blank(t)], pk: ['id'], indexes: [], fks: [], triggers: [] };
    } else {
      const r = await B.paneCall(t, 'db:table', t.connId, at(t));
      if (r.error) { t.el.innerHTML = `<div class="db-msgs"><div class="db-msg error"><i class="fa-solid fa-circle-xmark"></i><span>${esc(r.error)}</span></div></div>`; d.want = null; return; }
      const i = d.info = r.info;
      d.want = { name: i.name, comment: i.comment || '', columns: i.columns.map(c => ({ ...c, h: undefined, from: c.name })), pk: [...i.pk], indexes: i.indexes.map(x => ({ ...x, from: x.name })), fks: i.fks.map(x => ({ ...x, from: x.name })), triggers: i.triggers };
    }
    d.want = clone(d.want);
    d.base = t.obj.name ? JSON.stringify(d.want) : '';
    draw(t);
    if (!t.obj.name) t.el.querySelector('[data-t="name"]').focus();
  }
  const ro = t => { const c = B.conn(t.connId); return !c || !!c.readOnly; };
  const dirty = t => !!(t.des && t.des.want) && (t.obj.name ? JSON.stringify(t.des.want) !== t.des.base : t.des.want.name !== '' || t.des.want.columns.some(c => c.name && c.name !== 'id'));

  /* ---------------- drawing ---------------- */
  const chk = (k, on, dis, label) => `<input type="checkbox" data-k="${k}"${on ? ' checked' : ''}${dis ? ' disabled' : ''} aria-label="${esc(label)}">`;
  const txt = (k, v, dis, label, list, ph) => `<input data-k="${k}" value="${esc(v || '')}"${dis ? ' disabled' : ''} spellcheck="false" autocomplete="off" aria-label="${esc(label)}"${list ? ` list="${list}"` : ''}${ph ? ` placeholder="${esc(ph)}"` : ''}>`;
  function draw(t) {
    const d = t.des, w = d.want, f = fam(t), lock = ro(t), id = 'dt' + t.id;
    const subs = [['cols', __('Sütunlar'), w.columns.length, 'fa-table-columns'], ['idx', __('İndeksler'), w.indexes.length, 'fa-bolt'], ['fks', __('Yabancı anahtarlar'), w.fks.length, 'fa-link'], ...(w.triggers.length ? [['trg', __('Tetikleyiciler'), w.triggers.length, 'fa-wand-sparkles']] : [])];
    if (!subs.some(x => x[0] === d.sub)) d.sub = 'cols';
    t.el.innerHTML = `
      <div class="db-ptools dt-top">
        <label>${esc(__('Tablo'))} <input data-t="name" value="${esc(w.name)}" maxlength="128" spellcheck="false" placeholder="${esc(__('tablo_adi'))}"${lock ? ' disabled' : ''}></label>
        ${f !== 'mssql' ? `<label class="dt-cm">${esc(__('Açıklama'))} <input data-t="comment" value="${esc(w.comment)}"${lock ? ' disabled' : ''}></label>` : '<span class="db-grow"></span>'}
        <button class="db-tb" data-a="reload" title="${esc(__('Sunucudaki hâline dön'))}"${t.obj.name ? '' : ' hidden'}><i class="fa-solid fa-rotate-left"></i></button>
        ${t.obj.name ? `<button class="db-tb" data-a="rows"><i class="fa-solid fa-table-cells"></i>${esc(__('Veriler'))}</button>` : ''}
        <button class="db-run" data-a="save" title="${esc(__('Script’i göster ve uygula (Ctrl+S)'))}"><i class="fa-solid fa-floppy-disk"></i>${esc(t.obj.name ? __('Uygula…') : __('Oluştur…'))}</button>
      </div>
      <div class="db-rtabs">${subs.map(([k, l, n, i]) => `<button class="db-rtab${d.sub === k ? ' on' : ''}" data-sub="${k}" role="tab"><i class="fa-solid ${i}"></i>${esc(l)}<small>${n}</small></button>`).join('')}</div>
      <datalist id="${id}t">${TYPES[f].map(x => `<option value="${esc(x)}">`).join('')}</datalist>
      <datalist id="${id}n">${w.columns.map(c => `<option value="${esc(c.name)}">`).join('')}</datalist>
      <datalist id="${id}r">${(d.tables || []).map(x => `<option value="${esc(x)}">`).join('')}</datalist>
      <div class="dt-body">${{ cols: colsHtml, idx: idxHtml, fks: fksHtml, trg: trgHtml }[d.sub](t, id, lock)}</div>`;
    paintBar(t);
    if (d.sub === 'fks' && !d.tables) loadTables(t);
  }
  function paintBar(t) {
    const on = dirty(t);
    const b = t.el.querySelector('[data-a="save"]'), r = t.el.querySelector('[data-a="reload"]');
    if (b) b.disabled = ro(t) || !on; if (r) r.disabled = !on;
    t.status = ro(t) ? '' : on ? `<span class="db-warn">${esc(__('uygulanmamış değişiklik var'))}</span>` : '';
    if (!!t.unsaved !== on) { t.unsaved = on; B.renderTabs(); }
    if (B.isActive(t)) B.renderStatus();
  }
  function colsHtml(t, id, lock) {
    const w = t.des.want, f = fam(t);
    return `<table class="dt-tab dt-cols"><thead><tr><th></th><th title="${esc(__('Birincil anahtar'))}"><i class="fa-solid fa-key"></i></th><th>${esc(__('Ad'))}</th><th>${esc(__('Tür'))}</th><th>NULL</th><th>${esc(__('Varsayılan'))}</th><th title="${esc(__('Otomatik artan'))}">${esc(__('Oto'))}</th>${f === 'mssql' ? '' : `<th>${esc(__('Açıklama'))}</th>`}<th></th></tr></thead><tbody>
      ${w.columns.map((c, i) => {
        const l = lock || c.locked, pk = c.name !== '' && w.pk.includes(c.name);
        return `<tr data-i="${i}" class="${c.from ? '' : 'new'}${i === t.des.sel ? ' cur' : ''}"><td class="n">${i + 1}</td><td>${chk('pk', pk, l || !c.name, __('Birincil anahtar'))}</td><td>${txt('name', c.name, l, __('Ad'))}</td><td>${txt('type', c.type, l, __('Tür'), id + 't')}</td><td>${chk('nullable', c.nullable && !pk, l || pk, 'NULL')}</td><td>${txt('def', c.def, l || c.ident, __('Varsayılan'), '', c.computed ? __('hesaplanan') : '')}</td><td>${chk('ident', c.ident, l || (f === 'mssql' && !!c.from), __('Otomatik artan'))}</td>${f === 'mssql' ? '' : `<td>${txt('comment', c.comment, l, __('Açıklama'))}</td>`}<td class="x">${lock ? '' : `<button class="db-ib sm" data-del="${i}" title="${esc(__('Sütunu sil'))}" aria-label="${esc(__('Sütunu sil'))}"><i class="fa-solid fa-trash"></i></button>`}</td></tr>`;
      }).join('')}</tbody></table>
      ${lock ? '' : `<div class="dt-acts"><button class="db-tb" data-a="addcol"><i class="fa-solid fa-plus"></i>${esc(__('Sütun ekle'))}</button>${f === 'my' || !t.obj.name ? `<button class="db-tb" data-a="up" title="${esc(__('Yukarı taşı (Alt+↑)'))}" aria-label="${esc(__('Yukarı taşı (Alt+↑)'))}"><i class="fa-solid fa-arrow-up"></i></button><button class="db-tb" data-a="down" title="${esc(__('Aşağı taşı (Alt+↓)'))}" aria-label="${esc(__('Aşağı taşı (Alt+↓)'))}"><i class="fa-solid fa-arrow-down"></i></button>` : ''}</div>`}`;
  }
  const pick = (w, x, lock) => `<span class="dt-pick">${x.cols.map((c, k) => `<button class="dt-chip" data-unpick="${k}"${lock ? ' disabled' : ''} title="${esc(__('Kaldır'))}">${esc(c)}<i class="fa-solid fa-xmark"></i></button>`).join('')}${lock ? '' : `<select data-pick aria-label="${esc(__('Sütun ekle'))}"><option value="">+</option>${w.columns.filter(c => c.name && !x.cols.includes(c.name)).map(c => `<option>${esc(c.name)}</option>`).join('')}</select>`}</span>`;
  function idxHtml(t, id, lock) {
    const w = t.des.want;
    return `${w.indexes.length ? `<table class="dt-tab"><thead><tr><th>${esc(__('Ad'))}</th><th>${esc(__('Tekil'))}</th><th>${esc(__('Sütunlar (sırasıyla)'))}</th><th></th></tr></thead><tbody>${w.indexes.map((x, i) => { const l = lock || !!x.special; return `<tr data-i="${i}" class="${x.from ? '' : 'new'}"><td>${txt('name', x.name, l, __('Ad'), '', __('boşsa kendiliğinden'))}</td><td>${chk('unique', x.unique, l, __('Tekil'))}</td><td>${pick(w, x, l)}${x.special ? `<span class="db-muted" title="${esc(__('Bu tür indeksler burada değiştirilemez, yalnızca silinebilir.'))}"> ${esc(x.special)}</span>` : ''}</td><td class="x">${lock ? '' : `<button class="db-ib sm" data-del="${i}" title="${esc(__('Sil'))}" aria-label="${esc(__('Sil'))}"><i class="fa-solid fa-trash"></i></button>`}</td></tr>`; }).join('')}</tbody></table>` : `<div class="db-none">${esc(__('İndeks yok.'))}</div>`}
      ${lock ? '' : `<div class="dt-acts"><button class="db-tb" data-a="addidx"><i class="fa-solid fa-plus"></i>${esc(__('İndeks ekle'))}</button></div>`}`;
  }
  function fksHtml(t, id, lock) {
    const w = t.des.want;
    return `${w.fks.length ? `<table class="dt-tab"><thead><tr><th>${esc(__('Ad'))}</th><th>${esc(__('Sütunlar'))}</th><th>${esc(__('Hedef tablo'))}</th><th>${esc(__('Hedef sütunlar'))}</th><th>ON DELETE</th><th>ON UPDATE</th><th></th></tr></thead><tbody>${w.fks.map((x, i) => `<tr data-i="${i}" class="${x.from ? '' : 'new'}"><td>${txt('name', x.name, lock, __('Ad'), '', __('boşsa kendiliğinden'))}</td><td>${pick(w, x, lock)}</td><td>${txt('refTable', x.refTable, lock, __('Hedef tablo'), id + 'r')}</td><td>${txt('refCols', x.refCols.join(', '), lock, __('Hedef sütunlar'))}</td>${['onDelete', 'onUpdate'].map(k => `<td><select data-k="${k}"${lock ? ' disabled' : ''}>${RULES.map(r => `<option${r === (x[k] || 'NO ACTION') ? ' selected' : ''}>${r}</option>`).join('')}</select></td>`).join('')}<td class="x">${lock ? '' : `<button class="db-ib sm" data-del="${i}" title="${esc(__('Sil'))}" aria-label="${esc(__('Sil'))}"><i class="fa-solid fa-trash"></i></button>`}</td></tr>`).join('')}</tbody></table>` : `<div class="db-none">${esc(__('Yabancı anahtar yok.'))}</div>`}
      ${lock ? '' : `<div class="dt-acts"><button class="db-tb" data-a="addfk"><i class="fa-solid fa-plus"></i>${esc(__('Yabancı anahtar ekle'))}</button></div>`}`;
  }
  const trgHtml = t => t.des.want.triggers.map(x => `<div class="dt-trg"><b>${esc(x.name)}</b> <span class="db-muted">${esc(x.when)}</span><pre class="dd-sql">${esc(x.def)}</pre></div>`).join('');
  async function loadTables(t) {
    const r = await B.paneCall(t, 'db:explore', t.connId, 'objects', { db: t.db, schema: t.obj.schema, kind: 'tables' });
    t.des.tables = (r.items || []).map(x => x.name);
    const l = t.el.querySelector(`#dt${t.id}r`); if (l) l.innerHTML = t.des.tables.map(x => `<option value="${esc(x)}">`).join('');
  }

  /* ---------------- editing ---------------- */
  function edit(t, e) {
    const w = t.des.want, el = e.target; if (!w) return;
    if (el.dataset.t) { w[el.dataset.t] = el.value; paintBar(t); return; }
    const tr = el.closest('tr[data-i]'); if (!tr) return;
    const i = +tr.dataset.i, sub = t.des.sub, x = sub === 'cols' ? w.columns[i] : sub === 'idx' ? w.indexes[i] : w.fks[i];
    if (el.matches('[data-pick]')) { if (e.type === 'change' && el.value) { x.cols.push(el.value); draw(t); const s = t.el.querySelector(`tr[data-i="${i}"] [data-pick]`); if (s) s.focus(); } return; }
    const k = el.dataset.k; if (!k) return;
    if (el.type === 'checkbox') {
      if (e.type !== 'change') return;
      if (k === 'pk') { w.pk = el.checked ? w.columns.filter(c => c === x || w.pk.includes(c.name)).map(c => c.name) : w.pk.filter(n => n !== x.name); if (el.checked) x.nullable = false; } else x[k] = el.checked;
      if (k === 'ident' && el.checked) { x.def = ''; x.nullable = false; if (fam(t) === 'my' && !w.pk.length && x.name) w.pk = [x.name]; }
      draw(t);
      const b = t.el.querySelector(`tr[data-i="${i}"] [data-k="${k}"]`); if (b) b.focus();
      return;
    }
    if (k === 'refCols') x.refCols = el.value.split(',').map(s => s.trim()).filter(Boolean);
    else if (k === 'name' && sub === 'cols') { // keys and indexes follow the new name
      const old = x.name, v = el.value; x.name = v;
      if (old !== '' && !w.columns.some(c => c !== x && c.name === old)) for (const list of [w.pk, ...w.indexes.map(q => q.cols), ...w.fks.map(q => q.cols)]) list.forEach((n, q) => { if (n === old) list[q] = v; });
      const box = tr.querySelector('[data-k="pk"]'); box.disabled = !v; box.checked = v !== '' && w.pk.includes(v);
    } else x[k] = el.value;
    if (k === 'refTable' && !x.refCols.length && e.type === 'change' && x.refTable) guessRef(t, x, i);
    paintBar(t);
  }
  async function guessRef(t, x, i) { // the target's primary key
    const r = await B.paneCall(t, 'db:table', t.connId, { db: t.db, schema: x.refSchema || t.obj.schema, table: x.refTable });
    if (r.error || !r.info || x.refCols.length) return;
    x.refCols = [...r.info.pk]; const el = t.el.querySelector(`tr[data-i="${i}"] [data-k="refCols"]`); if (el && t.des.sub === 'fks') el.value = x.refCols.join(', ');
    paintBar(t);
  }
  const focusCol = (t, i) => { const el = t.el.querySelector(`.dt-cols tr[data-i="${i}"] [data-k="name"]`); if (el) { el.focus(); el.select(); } };
  function addCol(t) { const w = t.des.want, i = w.columns.length; w.columns.push(blank(t)); t.des.sel = i; draw(t); focusCol(t, i); }
  function moveCol(t, dir) {
    const w = t.des.want, i = t.des.sel, j = i + dir;
    if (ro(t) || j < 0 || j >= w.columns.length || !w.columns[i] || (t.obj.name && fam(t) !== 'my')) return;
    [w.columns[i], w.columns[j]] = [w.columns[j], w.columns[i]]; t.des.sel = j; draw(t); focusCol(t, j);
  }
  function click(t, e) {
    const d = t.des, w = d.want; if (!w) return;
    const s = e.target.closest('[data-sub]'); if (s) { d.sub = s.dataset.sub; draw(t); return; }
    const tr = e.target.closest('tr[data-i]'), i = tr ? +tr.dataset.i : -1;
    const u = e.target.closest('[data-unpick]'); if (u) { (d.sub === 'idx' ? w.indexes : w.fks)[i].cols.splice(+u.dataset.unpick, 1); draw(t); return; }
    const x = e.target.closest('[data-del]');
    if (x) {
      if (d.sub === 'cols') {
        const n = w.columns[i].name; w.columns.splice(i, 1);
        if (!w.columns.some(c => c.name === n)) { w.pk = w.pk.filter(q => q !== n); for (const q of w.indexes) if (!q.special) q.cols = q.cols.filter(z => z !== n); w.indexes = w.indexes.filter(q => q.special || q.cols.length || !q.from); w.fks = w.fks.filter(q => !q.cols.includes(n)); }
        d.sel = Math.min(i, w.columns.length - 1);
      } else (d.sub === 'idx' ? w.indexes : w.fks).splice(i, 1);
      draw(t); return;
    }
    const b = e.target.closest('[data-a]'); if (!b || b.disabled) return;
    const a = b.dataset.a;
    if (a === 'addcol') addCol(t);
    else if (a === 'up' || a === 'down') moveCol(t, a === 'up' ? -1 : 1);
    else if (a === 'addidx') { w.indexes.push({ name: '', unique: false, cols: [] }); draw(t); }
    else if (a === 'addfk') { w.fks.push({ name: '', cols: [], refSchema: fam(t) === 'my' ? '' : t.obj.schema, refTable: '', refCols: [], onDelete: 'NO ACTION', onUpdate: 'NO ACTION' }); draw(t); }
    else if (a === 'rows') B.openPane('data', t.connId, t.db, { schema: t.obj.schema, name: t.obj.name, nk: 'tables' }, t.obj.name);
    else if (a === 'reload') refresh(t);
    else if (a === 'save') save(t);
  }
  async function refresh(t) {
    if (!t.obj.name) return;
    if (dirty(t) && !(await uiConfirm({ title: t.title, message: __('Uygulanmamış değişiklikler geri alınsın mı?'), ok: __('Geri al'), danger: true }))) return;
    t.des.tables = null; load(t);
  }
  async function save(t) {
    if (ro(t) || !dirty(t) || t.saving) return;
    const c = B.conn(t.connId), w = clone(t.des.want); delete w.triggers;
    // an empty last row is only the place to type the next column
    w.columns = w.columns.filter(x => x.name.trim() || x.from);
    t.saving = true;
    try {
      const p = await B.paneCall(t, 'db:design', t.connId, { ...at(t), want: w }, false);
      if (p.error) { uiAlert({ title: __('Tablo hazır değil'), message: p.error }); return; }
      if (!p.statements.length) { toast(__('Uygulanacak değişiklik yok')); return; }
      const sql = p.statements.map(x => x + ';').join(c.type === 'mssql' ? '\nGO\n' : '\n\n');
      const ok = await B.modal({
        title: t.obj.name ? __('Değişiklikleri uygula') : __('Tabloyu oluştur'), icon: 'fa-pen-ruler', wide: true, danger: p.warn.length > 0,
        body: `<p class="db-muted">${esc((c.name || c.host) + ' / ' + t.db)}</p>${p.warn.length ? `<ul class="db-risks">${p.warn.map(x => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}<pre class="dd-sql">${esc(sql)}</pre>${B.isMy(c.type) && p.statements.length > 1 ? `<p class="db-muted">${esc(__('MySQL tablo değişikliklerini geri alamaz: ifadeler sırayla uygulanır, hata olursa öncekiler kalır.'))}</p>` : ''}`,
        buttons: [['sql', __('Script’i sekmede aç')], ['cancel', __('Vazgeç')], ['ok', t.obj.name ? __('Uygula') : __('Oluştur'), p.warn.length ? 'danger' : 'primary']], focus: p.warn.length ? 'cancel' : 'ok',
      });
      if (!ok) return;
      if (ok.value === 'sql') { B.openSql(sql, t.connId, t.db, w.name); return; }
      const r = await B.paneCall(t, 'db:design', t.connId, { ...at(t), want: w }, true);
      if (r.error) {
        await uiAlert({ title: __('Uygulanamadı'), message: r.error, detail: r.done ? __('Önceki {n} ifade uygulandı; tablo yeniden okunuyor.', { n: r.done }) : __('Hiçbir değişiklik uygulanmadı; düzenlemelerin duruyor.'), code: (r.sql || '').slice(0, 2000) });
        if (r.done) { B.objectsChanged(t.connId, t.db); if (t.obj.name) { t.des.want = null; load(t); } }
        return;
      }
      toast(t.obj.name ? __('Tablo güncellendi') : __('Tablo oluşturuldu'), w.name);
      const old = t.obj.name;
      t.obj = { ...t.obj, name: w.name }; t.title = w.name; t.unsaved = false;
      B.objectsChanged(t.connId, t.db); B.tableChanged(t, old); B.saveState();
      t.des.want = null; await load(t); B.renderTabs();
    } finally { t.saving = false; }
  }
  PANES.design = {
    icon: 'fa-pen-ruler', open, dirty, save, refresh, show() {},
    reload: t => { t.des.want = null; load(t); },
    reopen: t => { if (t.sub && t.des.want) { t.des.sub = t.sub; draw(t); } t.sub = null; },
  };
})();
