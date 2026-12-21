/* VoxStorm DB mode: the relation diagram of a database or schema (window.dbPanes.er). Tables are boxes
   that can be dragged, foreign keys are lines; related tables are placed next to each other. */
/* global dbApi */
(() => {
  'use strict';
  const B = window.dbApi;
  const PANES = window.dbPanes || (window.dbPanes = {});
  const W = 210, HEAD = 28, ROW = 19, MAXC = 14, GAPX = 90, GAPY = 36;
  const NS = 'http://www.w3.org/2000/svg';

  function open(t) {
    t.er = { z: 1, all: false, pos: {}, q: '' };
    t.el.innerHTML = `
      <div class="db-ptools">
        <button class="db-tb" data-a="refresh" title="${esc(__('Yenile (F5)'))}" aria-label="${esc(__('Yenile'))}"><i class="fa-solid fa-rotate-right"></i></button>
        <button class="db-tb" data-a="out" title="${esc(__('Uzaklaş'))}" aria-label="${esc(__('Uzaklaş'))}"><i class="fa-solid fa-magnifying-glass-minus"></i></button>
        <button class="db-tb" data-a="in" title="${esc(__('Yakınlaş'))}" aria-label="${esc(__('Yakınlaş'))}"><i class="fa-solid fa-magnifying-glass-plus"></i></button>
        <button class="db-tb" data-a="fit">${esc(__('Sığdır'))}</button>
        <button class="db-tb" data-a="lay" title="${esc(__('Kutuları yeniden yerleştir'))}"><i class="fa-solid fa-wand-magic-sparkles"></i>${esc(__('Düzenle'))}</button>
        <label class="db-chk"><input type="checkbox"> ${esc(__('İlişkisiz tabloları da göster'))}</label>
        <input class="er-q" placeholder="${esc(__('Tablo ara…'))}" spellcheck="false">
        <span class="db-grow"></span><span class="db-muted er-n"></span>
      </div><div class="er-box" tabindex="0"><div class="er-in"><svg></svg></div></div>`;
    const box = t.el.querySelector('.er-box');
    t.el.querySelector('.db-chk input').addEventListener('change', e => { t.er.all = e.target.checked; draw(t, true); });
    t.el.querySelector('.er-q').addEventListener('input', e => { t.er.q = e.target.value.trim().toLowerCase(); find(t); });
    t.el.addEventListener('click', e => { const b = e.target.closest('[data-a]'); if (!b) return; const a = b.dataset.a; if (a === 'refresh') load(t); else if (a === 'in' || a === 'out') zoom(t, t.er.z * (a === 'in' ? 1.2 : 1 / 1.2)); else if (a === 'fit') fit(t); else { t.er.pos = {}; draw(t, true); } });
    box.addEventListener('wheel', e => { if (!e.ctrlKey) return; e.preventDefault(); const r = box.getBoundingClientRect(); zoom(t, t.er.z * (e.deltaY < 0 ? 1.1 : 1 / 1.1), e.clientX - r.left, e.clientY - r.top); }, { passive: false });
    box.addEventListener('dblclick', e => { const n = e.target.closest('[data-tb]'); if (n) B.openPane('data', t.connId, t.db, { schema: t.obj.schema, name: n.dataset.tb, nk: 'tables' }, n.dataset.tb); });
    box.addEventListener('contextmenu', async e => {
      const n = e.target.closest('[data-tb]'); if (!n) return; e.preventDefault();
      const a = await B.menu(e.clientX, e.clientY, [['data', __('Verileri aç'), 'fa-table-cells'], ['design', __('Tasarla…'), 'fa-pen-ruler']]);
      if (a) B.openPane(a, t.connId, t.db, { schema: t.obj.schema, name: n.dataset.tb, nk: a === 'data' ? 'tables' : undefined }, n.dataset.tb);
    });
    box.addEventListener('mouseover', e => mark(t, (e.target.closest('[data-tb]') || { dataset: {} }).dataset.tb));
    box.addEventListener('pointerdown', e => {
      if (e.button !== 0) return;
      const n = e.target.closest('[data-tb]'), x0 = e.clientX, y0 = e.clientY;
      if (!n && (e.offsetX > box.clientWidth || e.offsetY > box.clientHeight)) return;
      const p = n && t.er.pos[n.dataset.tb], sx = n ? p.x : box.scrollLeft, sy = n ? p.y : box.scrollTop;
      const mv = ev => {
        if (n) { p.x = Math.max(0, sx + (ev.clientX - x0) / t.er.z); p.y = Math.max(0, sy + (ev.clientY - y0) / t.er.z); n.style.left = p.x + 'px'; n.style.top = p.y + 'px'; lines(t); } else { box.scrollLeft = sx - (ev.clientX - x0); box.scrollTop = sy - (ev.clientY - y0); }
      };
      const up = () => { document.removeEventListener('pointermove', mv); document.removeEventListener('pointerup', up); box.classList.remove('drag'); if (n) size(t); };
      box.classList.add('drag'); document.addEventListener('pointermove', mv); document.addEventListener('pointerup', up);
    });
    load(t);
  }
  async function load(t) {
    const r = await B.paneCall(t, 'db:relations', t.connId, { db: t.db, schema: t.obj.schema });
    if (r.error) { t.el.querySelector('.er-in').innerHTML = `<svg></svg><div class="db-msgs"><div class="db-msg error"><span>${esc(r.error)}</span></div></div>`; return; }
    const first = !t.er.data; t.er.data = r;
    const linked = new Set(r.fks.flatMap(f => [f.table, f.refTable]));
    t.er.linked = linked;
    if (first && !linked.size) { t.er.all = true; t.el.querySelector('.db-chk input').checked = true; }
    draw(t, first);
  }
  const shown = t => t.er.data.tables.filter(x => t.er.all || t.er.linked.has(x.name));
  const hOf = x => HEAD + Math.min(x.cols.length, MAXC) * ROW + (x.cols.length > MAXC ? ROW : 0) + 6;

  /* each connected group in columns: referenced tables to the left of the ones that point at them */
  function layout(t) {
    const list = shown(t), by = new Map(list.map(x => [x.name, x])), next = new Map(list.map(x => [x.name, new Set()]));
    for (const f of t.er.data.fks) if (f.table !== f.refTable && by.has(f.table) && by.has(f.refTable)) { next.get(f.table).add(f.refTable); next.get(f.refTable).add(f.table); }
    const seen = new Set(), pos = {}; let top = 20;
    const groups = [];
    for (const x of [...list].sort((a, b) => next.get(b.name).size - next.get(a.name).size)) {
      if (seen.has(x.name)) continue;
      const g = [], q = [x.name]; seen.add(x.name);
      while (q.length) { const n = q.shift(); g.push(n); for (const m of next.get(n)) if (!seen.has(m)) { seen.add(m); q.push(m); } }
      groups.push(g);
    }
    const single = groups.filter(g => g.length === 1).map(g => g[0]);
    for (const g of groups.filter(g => g.length > 1)) {
      const lvl = new Map(g.map(n => [n, 0])), mine = new Set(g);
      const fk = t.er.data.fks.filter(f => mine.has(f.table) && mine.has(f.refTable) && f.table !== f.refTable);
      for (let k = 0; k < 6; k++) for (const f of fk) if (lvl.get(f.table) <= lvl.get(f.refTable) && lvl.get(f.refTable) < 6) lvl.set(f.table, lvl.get(f.refTable) + 1);
      const colsAt = []; for (const n of g) (colsAt[lvl.get(n)] = colsAt[lvl.get(n)] || []).push(n);
      let x = 20, bottom = top;
      for (const c of colsAt.filter(Boolean)) {
        // near the tables they point at
        c.sort((a, b) => avg(a) - avg(b));
        let y = top, inCol = 0;
        for (const n of c) { if (inCol && y - top > 1500) { x += W + 40; y = top; inCol = 0; } pos[n] = { x, y }; y += hOf(by.get(n)) + GAPY; inCol++; bottom = Math.max(bottom, y); }
        x += W + GAPX;
      }
      top = bottom + 30;
      function avg(n) { const p = [...next.get(n)].map(m => pos[m]).filter(Boolean); return p.length ? p.reduce((a, b) => a + b.y, 0) / p.length : 1e6; }
    }
    let x = 20, tall = 0;
    for (const n of single) { if (x > 1300) { x = 20; top += tall + GAPY; tall = 0; } pos[n] = { x, y: top }; tall = Math.max(tall, hOf(by.get(n))); x += W + 40; }
    for (const x of list) t.er.pos[x.name] = t.er.pos[x.name] || pos[x.name];
  }
  function draw(t, toFit) {
    if (!t.er.data) return;
    if (toFit) t.er.pos = {};
    layout(t);
    const list = shown(t), box = t.el.querySelector('.er-in');
    const fkCols = new Set(t.er.data.fks.flatMap(f => f.cols.map(c => f.table + '\0' + c)));
    box.innerHTML = '<svg></svg>' + list.map(x => { const p = t.er.pos[x.name]; return `<div class="er-t" data-tb="${esc(x.name)}" style="left:${p.x}px;top:${p.y}px"><b title="${esc(x.name)}"><i class="fa-solid fa-table"></i>${esc(x.name)}</b>${x.cols.slice(0, MAXC).map(c => `<div title="${esc(c.name + ' ' + c.type)}"><i class="fa-solid ${c.pk ? 'fa-key' : fkCols.has(x.name + '\0' + c.name) ? 'fa-link' : ''}"></i><span>${esc(c.name)}</span><small>${esc(c.type)}</small></div>`).join('')}${x.cols.length > MAXC ? `<div class="more">+${x.cols.length - MAXC}</div>` : ''}</div>`; }).join('') + (list.length ? '' : `<div class="db-none">${esc(__('Tablo yok.'))}</div>`);
    t.el.querySelector('.er-n').textContent = __('{n} tablo, {k} ilişki', { n: list.length, k: t.er.data.fks.length });
    lines(t); size(t); find(t);
    if (toFit) requestAnimationFrame(() => fit(t));
  }
  function size(t) {
    let w = 0, h = 0; for (const x of shown(t)) { const p = t.er.pos[x.name]; w = Math.max(w, p.x + W); h = Math.max(h, p.y + hOf(x)); }
    t.er.w = w + 40; t.er.h = h + 40;
    const el = t.el.querySelector('.er-in'); el.style.width = t.er.w + 'px'; el.style.height = t.er.h + 'px'; el.style.zoom = t.er.z;
  }
  function lines(t) {
    const svg = t.el.querySelector('.er-in svg'); if (!svg) return;
    const by = new Map(shown(t).map(x => [x.name, x])); svg.replaceChildren();
    const y = (n, c) => { const i = by.get(n).cols.findIndex(k => k.name === c); return t.er.pos[n].y + HEAD + (Math.min(i < 0 ? 0 : i, MAXC) + 0.5) * ROW; };
    for (const f of t.er.data.fks) {
      if (!by.has(f.table) || !by.has(f.refTable)) continue;
      const a = t.er.pos[f.table], b = t.er.pos[f.refTable], ya = y(f.table, f.cols[0]), yb = y(f.refTable, f.refCols[0]);
      const right = b.x >= a.x + W, left = a.x >= b.x + W;
      const xa = right ? a.x + W : left ? a.x : a.x + W, xb = right ? b.x : b.x + W, da = left ? -1 : 1, db = right ? -1 : 1, k = Math.max(30, Math.abs(xb - xa) / 2);
      const p = document.createElementNS(NS, 'path');
      p.setAttribute('d', `M${xa},${ya} C${xa + da * k},${ya} ${xb + db * k},${yb} ${xb + db * 7},${yb}`); p.dataset.a = f.table; p.dataset.b = f.refTable;
      const d = document.createElementNS(NS, 'path'); d.setAttribute('d', `M${xb + db * 8},${yb - 4} L${xb},${yb} L${xb + db * 8},${yb + 4}`); d.setAttribute('class', 'h'); d.dataset.a = f.table; d.dataset.b = f.refTable;
      const tt = document.createElementNS(NS, 'title'); tt.textContent = `${f.name}: ${f.table}(${f.cols.join(', ')}) → ${f.refTable}(${f.refCols.join(', ')})`; p.appendChild(tt);
      svg.append(p, d);
    }
  }
  function mark(t, name) {
    if (t.er.over === name) return; t.er.over = name;
    t.el.querySelectorAll('.er-in svg path').forEach(p => p.classList.toggle('on', !!name && (p.dataset.a === name || p.dataset.b === name)));
  }
  function find(t) {
    let hit = null;
    t.el.querySelectorAll('.er-t').forEach(x => { const on = !!t.er.q && x.dataset.tb.toLowerCase().includes(t.er.q); x.classList.toggle('hit', on); if (on && !hit) hit = x; });
    if (hit) { const b = t.el.querySelector('.er-box'), p = t.er.pos[hit.dataset.tb]; b.scrollTo({ left: p.x * t.er.z - b.clientWidth / 2 + 100, top: p.y * t.er.z - 60 }); }
  }
  function zoom(t, z, cx, cy) {
    const b = t.el.querySelector('.er-box'), old = t.er.z; z = Math.max(0.2, Math.min(2, z));
    if (cx == null) { cx = b.clientWidth / 2; cy = b.clientHeight / 2; }
    const x = (b.scrollLeft + cx) / old, y = (b.scrollTop + cy) / old;
    t.er.z = z; t.el.querySelector('.er-in').style.zoom = z; b.scrollLeft = x * z - cx; b.scrollTop = y * z - cy;
  }
  function fit(t) { const b = t.el.querySelector('.er-box'); if (!t.er.w || !b.clientWidth) return; zoom(t, Math.max(0.35, Math.min(1, b.clientWidth / t.er.w, b.clientHeight / t.er.h))); b.scrollTo(0, 0); }
  PANES.er = { icon: 'fa-diagram-project', open, show() {}, refresh: load, reload: load };
})();
