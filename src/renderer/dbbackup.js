/* VoxStorm DB mode: backup and restore dialogs, and the progress panel (main side: src/main/dbbackup.js).
   Loaded by db.js; uses window.dbApi (modal, askPassword, conn, live, connect) and app.js globals (esc, toast).
   The panel also shows backups / restores a Claude or Codex session started with db_backup / db_restore. */
/* global api */
(() => {
  'use strict';
  const B = window.dbApi;
  const loc = () => I18N.locale();
  const fmtN = n => Number(n || 0).toLocaleString(loc());
  function fmtSize(n) {
    n = Number(n) || 0;
    const u = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
    return n.toLocaleString(loc(), { maximumFractionDigits: i ? 1 : 0 }) + ' ' + u[i];
  }
  const fmtTime = ms => (ms < 60000 ? __('{n} sn', { n: (ms / 1000).toLocaleString(loc(), { maximumFractionDigits: 1 }) }) : __('{m} dk {s} sn', { m: Math.floor(ms / 60000), s: Math.round((ms % 60000) / 1000) }));
  const errText = e => String((e && e.message) || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
  const inv = async (ch, ...a) => { try { return await api.invoke(ch, ...a); } catch (e) { return { error: errText(e) }; } };
  const newJob = () => 'bk' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

  // an invoke that may need the connection's password: asked like the explorer does
  async function withPw(c, fn) {
    let pw;
    for (let k = 0; k < 4; k++) {
      const r = await fn(pw);
      if (!r || !r.needPassword) return r;
      pw = await B.askPassword(c, r.loginFailed ? r.error : '');
      if (pw == null) return { canceled: true };
    }
    return { error: __('Bağlanılamadı') };
  }
  // databases of a connection (connects first when needed); null = could not connect
  async function dbsOf(c) {
    let l = B.live(c.id);
    if (!l || l.status !== 'ok') { if (!(await B.connect(c.id))) return null; l = B.live(c.id); }
    return (l && l.dbs) || [];
  }
  const pickDb = (c, dbs) => (c.database && dbs.some(d => d.name === c.database) ? c.database : ((dbs.find(d => !d.system) || dbs[0] || {}).name || ''));
  const dbSelect = (dbs, cur) => `<label class="db-f"><span>${esc(__('Veritabanı'))}</span><select name="db">${dbs.map(d => `<option value="${esc(d.name)}"${d.name === cur ? ' selected' : ''}>${esc(d.name)}</option>`).join('')}</select></label>`;

  /* ---------------- backup dialog ---------------- */
  async function backup(connId, db) {
    const c = B.conn(connId); if (!c) return;
    let dbs = null;
    if (!db) {
      dbs = await dbsOf(c);
      if (!dbs) return;
      if (!dbs.length) { toast(__('Yedek alınamadı'), __('Bu bağlantıda veritabanı bulunamadı.')); return; }
      db = pickDb(c, dbs);
    }
    let info = await withPw(c, pw => inv('db:backupInfo', c.id, db, pw));
    if (!info || info.canceled) return;
    if (info.error) { toast(__('Yedek alınamadı'), info.error); return; }
    const showSchema = info.type !== 'mysql' && info.type !== 'mariadb';
    const rowsHtml = () => info.tables.map((t, i) => `<label class="db-ck db-bk-row"><input type="checkbox" data-tbl="${i}" checked><span>${esc(showSchema && t.schema ? t.schema + '.' + t.name : t.name)}</span>${t.rows ? `<small>~${esc(fmtN(t.rows))}</small>` : ''}</label>`).join('') || `<p class="db-muted">${esc(__('Bu veritabanında tablo yok.'))}</p>`;
    const body = `
      <p class="db-muted">${__('Bağlantı: <b>{name}</b>', { name: esc(c.name || c.host) })}${dbs ? '' : ' · ' + __('Veritabanı: <b>{db}</b>', { db: esc(db) })}</p>
      ${dbs ? dbSelect(dbs, db) : ''}
      <div class="db-f"><span>${esc(__('İçerik'))}</span>
        <label class="db-ck"><input type="radio" name="what" value="data" checked><span>${esc(__('Yapı ve veriler'))}</span></label>
        <label class="db-ck"><input type="radio" name="what" value="schema"><span>${esc(__('Yalnızca yapı (veri yok)'))}</span></label>
        <label class="db-ck"><input type="checkbox" name="objects" checked><span>${esc(__('Görünümler, yordamlar, fonksiyonlar ve tetikleyiciler'))}</span></label>
        <label class="db-ck"><input type="checkbox" name="drop" checked><span>${esc(__('Geri yüklerken mevcut nesneleri önce sil (DROP … IF EXISTS)'))}</span></label>
      </div>
      <div class="db-f"><span class="db-bk-th">${esc(__('Tablolar'))} <small class="db-muted" data-bk="count"></small><span class="db-grow"></span><button type="button" class="db-link" data-bk="all">${esc(__('Tümü'))}</button><button type="button" class="db-link" data-bk="none">${esc(__('Hiçbiri'))}</button></span>
        <input class="db-bk-filter" data-bk="filter" placeholder="${esc(__('Tablo ara…'))}" spellcheck="false" autocomplete="off">
        <div class="db-bk-list" data-bk="list">${rowsHtml()}</div>
      </div>
      <div class="db-grid2">
        <div class="db-f wide"><span>${esc(__('Biçim'))}</span>
          <label class="db-ck"><input type="radio" name="fmt" value="sql"${info.gz ? '' : ' checked'}><span>${esc(__('Düz SQL (.sql)'))}</span></label>
          <label class="db-ck"><input type="radio" name="fmt" value="gz"${info.gz ? ' checked' : ''}><span>${esc(__('gzip ile sıkıştırılmış (.sql.gz)'))}</span></label>
        </div>
        <label class="db-f"><span>${esc(__('INSERT başına satır'))}</span><input name="batch" type="number" min="1" max="5000" value="${esc(info.batch || 500)}"></label>
      </div>
      <p class="db-note"><i class="fa-solid fa-circle-info"></i> ${esc(__('Dosyanın yeri bir sonraki adımda seçilir. Klasör: {folder}', { folder: info.folder }))}</p>`;
    let file = '', tables = [], sched = null;
    const count = form => {
      const all = form.querySelectorAll('[data-tbl]').length, on = form.querySelectorAll('[data-tbl]:checked').length;
      form.querySelector('[data-bk="count"]').textContent = __('{n} / {total} seçili', { n: on, total: all });
    };
    const r = await B.modal({
      title: __('Yedek al'), icon: 'fa-download', wide: true, body,
      buttons: [['sched', __('Bunu zamanla…')], ['cancel', __('Vazgeç')], ['ok', __('Yedekle…'), 'primary']],
      onOpen: form => {
        count(form);
        form.addEventListener('click', e => {
          const b = e.target.closest('[data-bk="all"],[data-bk="none"]'); if (!b) return;
          e.preventDefault();
          form.querySelectorAll('.db-bk-row').forEach(row => { if (!row.hidden) row.querySelector('input').checked = b.dataset.bk === 'all'; });
          count(form);
        });
        form.addEventListener('change', async e => {
          if (e.target.matches('[data-tbl]')) { count(form); return; }
          if (e.target.name !== 'db') return;
          const list = form.querySelector('[data-bk="list"]');
          list.innerHTML = `<p class="db-muted"><i class="fa-solid fa-spinner fa-spin"></i> ${esc(__('Tablolar okunuyor…'))}</p>`;
          const x = await withPw(c, pw => inv('db:backupInfo', c.id, e.target.value, pw));
          if (!x || x.canceled || x.error) { list.innerHTML = `<p class="db-errbox">${esc((x && x.error) || __('Yüklenemedi'))}</p>`; info = { ...info, tables: [] }; count(form); return; }
          info = x; db = e.target.value;
          list.innerHTML = rowsHtml();
          form.querySelector('[data-bk="filter"]').value = '';
          count(form);
        });
        const fl = form.querySelector('[data-bk="filter"]');
        fl.addEventListener('keydown', e => { if (e.key === 'Enter') e.preventDefault(); });
        fl.addEventListener('input', () => {
          const q = fl.value.trim().toLocaleLowerCase('tr');
          form.querySelectorAll('.db-bk-row').forEach(row => { row.hidden = !!q && !row.textContent.toLocaleLowerCase('tr').includes(q); });
        });
      },
      onAction: async (act, f, form) => {
        if (act === 'sched') { sched = { connId: c.id, db: dbs ? f.db || db : db, data: f.what !== 'schema', objects: !!f.objects, drop: !!f.drop, gz: f.fmt === 'gz', batch: f.batch }; return false; }
        if (act !== 'ok') return false;
        tables = [...form.querySelectorAll('[data-tbl]:checked')].map(x => info.tables[+x.dataset.tbl]).filter(Boolean);
        if (!tables.length) { const el = form.querySelector('[data-bk="count"]'); el.classList.add('db-bk-need'); el.textContent = __('En az bir tablo seç'); return true; }
        const gz = f.fmt === 'gz';
        const name = String(info.name || 'backup.sql').replace(/\.sql(\.gz)?$/i, '') + (gz ? '.sql.gz' : '.sql');
        const p = await inv('db:backupPick', name, gz);
        if (!p || p.canceled) return true;
        if (p.error) { toast(__('Yedek alınamadı'), p.error); return true; }
        file = p.file;
        return false;
      },
    });
    if (r && r.value === 'sched' && sched) { (await schedUi()).edit(null, sched); return; } // dbschedule.js
    if (!r || r.value !== 'ok' || !file) return;
    const f = r.form;
    const job = newJob();
    const panel = openPanel(job, 'backup', __('Yedekleniyor: {db}', { db }), true);
    const res = await withPw(c, pw => inv('db:backupRun', job, c.id, {
      db, tables, data: f.what !== 'schema', objects: !!f.objects, drop: !!f.drop, gz: f.fmt === 'gz',
      batch: Math.max(1, Math.min(5000, parseInt(f.batch, 10) || 500)), file,
    }, pw));
    panel.finish(res);
  }

  /* ---------------- restore ---------------- */
  // resolves true when something ran (the explorer then reloads that database)
  async function restore(connId, db) {
    const c = B.conn(connId); if (!c) return false;
    if (c.readOnly) { toast(__('Salt okunur bağlantı'), __('Bu bağlantı salt okunur; yedekten geri yükleme yapılamaz.')); return false; }
    let dbs = null;
    if (!db) {
      dbs = await dbsOf(c);
      if (!dbs) return false;
      if (!dbs.length) { toast(__('Geri yüklenemedi'), __('Bu bağlantıda veritabanı bulunamadı.')); return false; }
      db = pickDb(c, dbs);
    }
    const f = await inv('db:restorePick');
    if (!f || f.canceled) return false;
    if (f.error) { toast(__('Geri yüklenemedi'), f.error); return false; }
    const r = await B.modal({
      title: __('Yedekten geri yükle'), icon: 'fa-triangle-exclamation', danger: true, wide: true,
      body: `<p>${__('<b>{file}</b> ({size}) dosyasındaki SQL ifadeleri sırayla çalıştırılacak.', { file: esc(f.name), size: esc(fmtSize(f.size)) })}</p>
        <p>${__('Hedef bağlantı: <b>{name}</b>', { name: esc(c.name || c.host) })}${dbs ? '' : ' · ' + __('Veritabanı: <b>{db}</b>', { db: esc(db) })}</p>
        ${dbs ? dbSelect(dbs, db) : ''}
        ${f.head ? `<pre class="db-bk-head">${esc(f.head)}</pre>` : ''}
        <p class="db-errbox">${esc(__('Mevcut tablolar silinip yeniden oluşturulabilir ve veriler değişir. Bu işlem geri alınamaz; önce hedefin yedeğini almak iyi olur. İlk hatada durulur, o ana kadar çalışanlar geri alınmaz.'))}</p>
        <label class="db-ck db-ck-red"><input type="checkbox" name="sure"><span>${esc(__('Hedef veritabanının değişeceğini anladım'))}</span></label>`,
      buttons: [['cancel', __('Vazgeç')], ['ok', __('Geri yükle'), 'danger']], focus: 'cancel',
      onAction: (act, v, form) => {
        if (act === 'ok' && !v.sure) { form.querySelector('[name=sure]').closest('label').classList.add('db-bk-need'); return true; }
        return false;
      },
    });
    if (!r || r.value !== 'ok') return false;
    const target = dbs ? r.form.db : db;
    const job = newJob();
    const panel = openPanel(job, 'restore', __('Geri yükleniyor: {db}', { db: target }), true);
    const res = await withPw(c, pw => inv('db:restoreRun', job, c.id, target, f.file, pw));
    panel.finish(res);
    return !!(res && (res.ok || res.statements));
  }

  /* ---------------- progress panel ---------------- */
  const panels = new Map(); // job -> panel
  function hostEl() {
    let el = document.getElementById('dbBkHost');
    if (!el) { el = document.createElement('div'); el.id = 'dbBkHost'; el.className = 'db-bkhost'; (document.getElementById('win') || document.body).appendChild(el); }
    return el;
  }
  function openPanel(job, kind, title, ui) {
    if (panels.has(job)) return panels.get(job);
    const el = document.createElement('div');
    el.className = 'db-bkp';
    el.setAttribute('role', 'status');
    el.innerHTML = `<div class="db-bkp-h"><i class="fa-solid ${kind === 'restore' ? 'fa-upload' : 'fa-download'}"></i><b></b><button type="button" class="db-bkp-x" data-bkx title="${esc(__('Kapat'))}" aria-label="${esc(__('Kapat'))}" hidden><i class="fa-solid fa-xmark"></i></button></div>
      <div class="db-bkp-bar"><i></i></div><div class="db-bkp-t"></div><div class="db-bkp-e" hidden></div>
      <div class="db-bkp-a"><button type="button" class="btn" data-bkc>${esc(__('İptal'))}</button></div>`;
    el.querySelector('b').textContent = title;
    hostEl().prepend(el);
    const t0 = Date.now();
    const bar = el.querySelector('.db-bkp-bar i'), text = el.querySelector('.db-bkp-t'), errEl = el.querySelector('.db-bkp-e'), acts = el.querySelector('.db-bkp-a');
    let ended = false;
    const close = () => { el.remove(); panels.delete(job); };
    el.querySelector('[data-bkx]').onclick = close;
    el.querySelector('[data-bkc]').onclick = e => { e.target.disabled = true; e.target.textContent = __('Durduruluyor…'); inv('db:backupCancel', job); };
    const setBar = x => { bar.style.width = Math.max(2, Math.min(100, x * 100)) + '%'; el.classList.toggle('indet', !(x >= 0)); };
    const p = {
      ui,
      update(d) {
        if (ended) return;
        if (kind === 'backup') {
          const est = d.estRows || 0;
          setBar(d.phase === 'data' && est ? Math.min(0.97, (d.rows || 0) / est) : d.n ? (d.i || 0) / d.n : NaN);
          const where = d.phase === 'objects' ? __('Görünümler, yordamlar, anahtarlar…') : d.table ? __('Tablo {i}/{n}: {name}', { i: (d.i || 0) + 1, n: d.n || 0, name: d.table }) : __('Hazırlanıyor…');
          text.textContent = `${where} · ${__('{n} satır', { n: fmtN(d.rows) })} · ${fmtSize(d.bytes)}`;
        } else {
          setBar(d.size ? (d.bytes || 0) / d.size : NaN);
          text.textContent = __('{n} ifade çalıştı · {read} / {size}', { n: fmtN(d.statements), read: fmtSize(d.bytes), size: fmtSize(d.size) });
        }
      },
      finish(res) {
        if (ended) return;
        ended = true;
        el.querySelector('[data-bkx]').hidden = false;
        acts.innerHTML = '';
        const ms = Date.now() - t0;
        if (!res || res.canceled) { close(); return; }
        if (res.cancelled) {
          el.classList.add('cancel'); setBar(0);
          text.textContent = kind === 'backup' ? __('İptal edildi; yarım dosya silindi.') : __('Durduruldu ({n} ifade çalışmıştı).', { n: fmtN(res.statements) });
          setTimeout(close, 6000);
          return;
        }
        if (res.error) {
          el.classList.add('bad'); setBar(1);
          text.textContent = kind === 'backup' ? __('Yedek alınamadı.') : (res.index ? __('{i}. ifadede durdu (satır {line}); önceki {n} ifade çalıştı.', { i: fmtN(res.index), line: fmtN(res.line), n: fmtN(res.statements) }) : __('Geri yükleme durdu.'));
          errEl.hidden = false;
          errEl.innerHTML = `<div>${esc(res.error)}</div>${res.statement ? `<pre>${esc(res.statement)}</pre>` : ''}`;
          toast(kind === 'backup' ? __('Yedek alınamadı') : __('Geri yükleme durdu'), res.error);
          return;
        }
        el.classList.add('ok'); setBar(1);
        if (kind === 'backup') {
          text.textContent = __('Yedek alındı: {size} · {n} tablo · {rows} satır · {time}', { size: fmtSize(res.size), n: fmtN(res.tables), rows: fmtN(res.rows), time: fmtTime(res.ms || ms) });
          const b = document.createElement('button');
          b.type = 'button'; b.className = 'btn'; b.innerHTML = `<i class="fa-regular fa-folder-open"></i> ${esc(__('Klasörde göster'))}`;
          b.onclick = async () => { const x = await inv('db:backupReveal', res.file); if (x && x.error) toast(__('Gösterilemedi'), x.error); };
          acts.appendChild(b);
          errEl.hidden = false; errEl.className = 'db-bkp-f'; errEl.textContent = res.file;
          toast(__('Yedek alındı'), `${fmtSize(res.size)} · ${res.file}`);
        } else {
          text.textContent = __('Geri yükleme tamamlandı: {n} ifade · {time}', { n: fmtN(res.statements), time: fmtTime(res.ms || ms) });
          toast(__('Geri yükleme tamamlandı'), __('{n} ifade çalıştı', { n: fmtN(res.statements) }));
          setTimeout(close, 15000);
        }
      },
    };
    setBar(NaN);
    text.textContent = __('Hazırlanıyor…');
    panels.set(job, p);
    return p;
  }
  // progress from the main process; jobs a Claude / Codex session started get a panel of their own
  api.on('db:backupProgress', d => {
    if (!d || !d.job) return;
    let p = panels.get(d.job);
    if (!p) {
      if (['done', 'error', 'cancelled'].includes(d.phase)) return;
      if (d.quiet) return; // a scheduled backup started by the timer: its result arrives as a notification (dbschedule.js)
      const t = d.sched ? __('Zamanlanmış yedek: {db}', { db: d.db }) : d.by
        ? (d.kind === 'restore' ? __('{agent} geri yüklüyor: {db}', { agent: d.by, db: d.db }) : __('{agent} yedek alıyor: {db}', { agent: d.by, db: d.db }))
        : (d.kind === 'restore' ? __('Geri yükleniyor: {db}', { db: d.db }) : __('Yedekleniyor: {db}', { db: d.db }));
      p = openPanel(d.job, d.kind, t, false);
    }
    if (p.ui || !['done', 'error', 'cancelled'].includes(d.phase)) { if (!['done', 'error', 'cancelled'].includes(d.phase)) p.update(d); return; }
    // an agent's job: the details went to the agent
    if (d.phase === 'done') p.finish(d.kind === 'backup' ? { ok: true, size: d.size, rows: d.rows, tables: d.tables || 0, file: d.path || '' } : { ok: true, statements: d.statements });
    else if (d.phase === 'cancelled') p.finish({ cancelled: true, statements: d.statements });
    else p.finish({ error: d.sched ? __('Hata; ayrıntı zamanlanmış yedeğin günlüğünde.') : __('Hata; ayrıntı ajana iletildi.') });
  });

  // scheduled backups (dbschedule.js): loaded now so a timer run's notification has a listener
  let schedP = null;
  function schedUi() {
    if (!schedP) {
      schedP = new Promise((resolve, reject) => {
        if (window.dbSchedule) { resolve(window.dbSchedule); return; }
        const s = document.createElement('script'); s.src = 'dbschedule.js';
        s.onload = () => resolve(window.dbSchedule);
        s.onerror = () => { schedP = null; reject(new Error('dbschedule.js')); };
        document.head.appendChild(s);
      });
    }
    return schedP;
  }
  schedUi().catch(() => {});
  const schedules = async (connId, db) => (await schedUi()).manager(connId, db);

  window.dbBackup = { backup, restore, schedules, withPw, dbsOf, fmtSize };
})();
