/* VoxStorm DB mode: scheduled (automatic) backups — the manager, the create / edit form, the run log, and the
   notifications of runs the timer started (main side: src/main/dbschedule.js; the dump is dbbackup.js's).
   Loaded by dbbackup.js; uses window.dbApi (modal, conn, conns, live), window.dbBackup (withPw, dbsOf, fmtSize)
   and app.js globals (esc, toast, notify). */
/* global api */
(() => {
  'use strict';
  const B = window.dbApi, K = window.dbBackup;
  const css = document.createElement('link'); css.rel = 'stylesheet'; css.href = 'dbschedule.css'; document.head.appendChild(css);
  const loc = () => I18N.locale();
  const errText = e => String((e && e.message) || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
  const inv = async (ch, ...a) => { try { return await api.invoke(ch, ...a); } catch (e) { return { error: errText(e) }; } };
  const fmtSize = n => (K && K.fmtSize ? K.fmtSize(n) : Math.round((Number(n) || 0) / 1024) + ' KB');
  const when = t => (t ? new Date(t).toLocaleString(loc(), { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—');
  const pad = n => String(n).padStart(2, '0');
  const hm = t => { const m = /^(\d{1,2}):(\d{2})$/.exec(String(t || '')); return m ? `${pad(+m[1])}:${m[2]}` : '03:00'; };
  const DAYS = () => [[1, __('Pzt')], [2, __('Sal')], [3, __('Çar')], [4, __('Per')], [5, __('Cum')], [6, __('Cmt')], [0, __('Paz')]];
  const dbsText = s => (s.allDbs ? __('tüm veritabanları') : (s.dbs || []).join(', '));
  const titleOf = s => s.name || `${s.connName || __('(silinmiş bağlantı)')} · ${dbsText(s)}`;
  const WHY = { timer: () => __('zamanında'), missed: () => __('kaçırılan çalıştırma'), manual: () => __('elle') };

  /* ---------------- manager ---------------- */
  function statusPill(s) {
    if (s.running) return `<span class="db-sch-pill run"><i class="fa-solid fa-spinner fa-spin"></i> ${esc(__('Çalışıyor'))}</span>`;
    if (s.queued) return `<span class="db-sch-pill run">${esc(__('Sırada'))}</span>`;
    if (!s.enabled) return `<span class="db-sch-pill off">${esc(__('Kapalı'))}</span>`;
    if (s.connMissing || s.pw === 'missing') return `<span class="db-sch-pill warn">${esc(__('Çalışamaz'))}</span>`;
    return `<span class="db-sch-pill on">${esc(__('Etkin'))}</span>`;
  }
  function lastText(l) {
    if (!l) return esc(__('Henüz çalışmadı'));
    const st = l.ok ? `<i class="fa-solid fa-circle-check db-sch-ok"></i> ${esc(fmtSize(l.size))}${l.files > 1 ? ' · ' + esc(__('{n} veritabanı', { n: l.files })) : ''}`
      : l.cancelled ? `<i class="fa-solid fa-circle-stop"></i> ${esc(__('durduruldu'))}`
        : l.skipped ? `<i class="fa-solid fa-triangle-exclamation db-sch-warn"></i> ${esc(__('atlandı'))}`
          : `<i class="fa-solid fa-circle-xmark db-sch-bad"></i> ${esc(__('başarısız'))}`;
    return `${esc(when(l.at))} · ${st}`;
  }
  function rowHtml(s) {
    const warn = s.connMissing ? __('Bağlantı silinmiş; bu zamanlama çalışamaz.')
      : s.pw === 'missing' ? __('Parola kayıtlı değil (her bağlanışta soruluyor): gözetimsiz çalışamaz, atlanır. Parolayı bağlantı ayarlarında kaydet ya da VoxStorm açıkken bu bağlantıya bağlan.')
        : s.pw === 'session' ? __('Parola kaydedilmiyor: yalnızca bu oturumda bağlandığın için çalışabilir; VoxStorm yeniden açılınca atlanır.') : '';
    const ib = (act, icon, tip, dis) => `<button type="button" class="db-ib" data-mb="${act}:${esc(s.id)}" title="${esc(tip)}" aria-label="${esc(tip)}"${dis ? ' disabled' : ''}><i class="fa-solid ${icon}"></i></button>`;
    return `<div class="db-sch-row${s.enabled ? '' : ' off'}" data-sid="${esc(s.id)}">
      <div class="db-sch-main">
        <div class="db-sch-t"><b>${esc(titleOf(s))}</b>${statusPill(s)}</div>
        <div class="db-sch-s">${s.name ? esc(`${s.connName || __('(silinmiş bağlantı)')} · ${dbsText(s)}`) + ' · ' : ''}${esc(s.freqText || '')}</div>
        <div class="db-sch-s">${esc(__('Son:'))} ${lastText(s.last)} · ${esc(__('Sonraki:'))} ${s.enabled && s.next ? esc(when(s.next)) : '—'}</div>
        ${warn ? `<div class="db-sch-w"><i class="fa-solid fa-key"></i> ${esc(warn)}</div>` : ''}
        ${s.last && !s.last.ok && s.last.error ? `<div class="db-sch-e">${esc(String(s.last.error).split('\n')[0])}</div>` : ''}
      </div>
      <div class="db-sch-acts">
        ${ib('run', 'fa-play', __('Şimdi çalıştır'), s.running || s.queued || s.connMissing)}
        ${ib('edit', 'fa-pen', __('Düzenle'))}
        ${ib('tog', s.enabled ? 'fa-toggle-on' : 'fa-toggle-off', s.enabled ? __('Devre dışı bırak') : __('Etkinleştir'))}
        ${ib('dir', 'fa-folder-open', __('Klasörü aç'))}
        ${ib('log', 'fa-list-ul', __('Günlüğü göster'))}
        ${ib('del', 'fa-trash', __('Sil'))}
      </div>
    </div>`;
  }
  function listHtml(L, connId) {
    const items = (L.items || []).slice().sort((a, b) => (b.connId === connId) - (a.connId === connId));
    if (!items.length) return `<p class="db-muted db-sch-empty">${esc(__('Henüz zamanlanmış yedek yok. “Yeni zamanlama…” ile ekle.'))}</p>`;
    return items.map(rowHtml).join('');
  }
  async function manager(connId, db) {
    for (;;) {
      const L = await inv('db:schedList');
      if (!L || L.error) { toast(__('Zamanlanmış yedekler'), (L && L.error) || __('Yüklenemedi')); return; }
      let off = null;
      const refresh = async form => {
        const x = await inv('db:schedList');
        const el = form.isConnected && form.querySelector('[data-sch="list"]');
        if (el && x && !x.error) { L.items = x.items; el.innerHTML = listHtml(x, connId); }
      };
      const r = await B.modal({
        title: __('Zamanlanmış yedekler'), icon: 'fa-calendar-days', wide: true,
        body: `<p class="db-muted">${esc(__('Zamanlanmış yedekler VoxStorm açıkken çalışır; bilgisayar kapalıyken kaçırılan bir çalışma açılışta bir kez yapılır. Aynı anda tek yedek alınır.'))}</p>
          <div class="db-sch-list" data-sch="list">${listHtml(L, connId)}</div>`,
        buttons: [['new', __('Yeni zamanlama…')], ['cancel', __('Kapat')]],
        onOpen: form => {
          form.classList.add('db-sch-dlg');
          off = api.on('db:schedChanged', () => refresh(form));
        },
        onAction: async (act, f, form) => {
          const [a, id] = String(act).split(':');
          const s = (L.items || []).find(x => x.id === id);
          if (a === 'run' && s) {
            const x = await inv('db:schedRun', id);
            if (x.error) toast(__('Çalıştırılamadı'), x.error);
            else toast(__('Zamanlanmış yedek başladı'), x.queued ? __('Başka bir yedek bitince sırası gelecek.') : titleOf(s));
            await refresh(form); return true;
          }
          if (a === 'tog' && s) { const x = await inv('db:schedToggle', id, !s.enabled); if (x.error) toast(__('Değiştirilemedi'), x.error); await refresh(form); return true; }
          if (a === 'dir' && s) { const x = await inv('db:schedOpenFolder', id); if (x.error) toast(__('Klasör açılamadı'), x.error); return true; }
          if (a === 'del' && s) {
            const ok = await uiConfirm({ title: __('Zamanlamayı sil'), danger: true, icon: 'fa-trash', message: __('“{name}” zamanlanmış yedeği silinsin mi?', { name: titleOf(s) }), detail: __('Daha önce alınmış yedek dosyaları silinmez.'), ok: __('Sil'), focusCancel: true });
            if (ok) { const x = await inv('db:schedDelete', id); if (x.error) toast(__('Silinemedi'), x.error); }
            await refresh(form); return true;
          }
          return false; // new, edit, log, ok: close and continue below
        },
      });
      if (off) off();
      if (!r) return;
      const [a, id] = String(r.value).split(':');
      if (a === 'new') await edit(null, { connId, db });
      else if (a === 'edit') await edit(id);
      else if (a === 'log') await showLog(id, (L.items || []).find(x => x.id === id));
      else return;
    }
  }

  /* ---------------- create / edit ---------------- */
  // id: an existing schedule; preset: { connId, db, data, objects, drop, gz, batch } (the manual backup dialog's choices)
  async function edit(id, preset) {
    const L = await inv('db:schedList');
    if (!L || L.error) { toast(__('Zamanlanmış yedekler'), (L && L.error) || __('Yüklenemedi')); return false; }
    const old = id ? (L.items || []).find(x => x.id === id) : null;
    if (id && !old) { toast(__('Zamanlama bulunamadı'), ''); return false; }
    if (!B.conns().length) await B.load();
    const p = preset || {};
    let v = old ? { ...old } : {
      connId: p.connId || (B.conns()[0] || {}).id || '', dbs: p.db ? [p.db] : [], allDbs: false,
      data: p.data !== false, objects: p.objects !== false, drop: p.drop !== false, gz: p.gz !== false, batch: p.batch || 500,
      freq: { kind: 'daily', time: '03:00', days: [1, 2, 3, 4, 5], every: 6 }, folder: '', keep: 7, maxDays: 0, enabled: true, name: '',
    };
    if (!old && !p.db) { const c0 = B.conn(v.connId); if (c0 && c0.database) v.dbs = [c0.database]; }
    for (;;) {
      const c = B.conn(v.connId);
      // the databases of the connection: listed when it is (or can be) connected; otherwise typed
      let dbs = null;
      if (c) { const l = B.live(c.id); dbs = l && l.status === 'ok' ? l.dbs || [] : await K.dbsOf(c); }
      const res = await form(v, c, dbs, L.folder, old);
      if (!res) return false;
      if (res.reconn) { v = res.v; continue; } // the connection changed: list its databases, then show the form again
      toast(old ? __('Zamanlama güncellendi') : __('Zamanlama kaydedildi'), `${res.item.freqText}${res.item.next ? ' · ' + __('sonraki: {when}', { when: when(res.item.next) }) : ''}`);
      return true;
    }
  }
  function form(v, c, dbs, defFolder, old) {
    const chk = x => (x ? ' checked' : '');
    const sel = (a, b) => (a === b ? ' selected' : '');
    const f0 = v.freq || {};
    const names = new Set([...(dbs || []).map(d => d.name), ...(v.dbs || [])]);
    const sysDb = new Set((dbs || []).filter(d => d.system).map(d => d.name));
    const dbList = [...names].filter(n => !sysDb.has(n) || (v.dbs || []).includes(n));
    const pwNote = !c ? '' : c.askPassword ? `<p class="db-note warn full"><i class="fa-solid fa-key"></i> ${esc(__('Bu bağlantının parolası kaydedilmiyor (her bağlanışta soruluyor). Zamanlanmış yedek gözetimsiz çalışamaz: VoxStorm’u açtıktan sonra bu bağlantıya bağlanmadıysan atlanır ve bildirim gelir. Düzenli yedek için parolayı bağlantı ayarlarında kaydet.'))}</p>` : '';
    const body = `
      <div class="db-grid2">
        <label class="db-f full"><span>${esc(__('Ad (isteğe bağlı)'))}</span><input name="name" value="${esc(v.name || '')}" maxlength="80" placeholder="${esc(__('Örn. Gece yedeği'))}"></label>
        <label class="db-f full"><span>${esc(__('Bağlantı'))}</span><select name="conn">${B.conns().map(x => `<option value="${esc(x.id)}"${sel(x.id, v.connId)}>${esc(x.name || x.host)}</option>`).join('')}${c ? '' : `<option value="" selected>${esc(__('(silinmiş bağlantı)'))}</option>`}</select></label>
        ${pwNote}
        <div class="db-f full"><span>${esc(__('Veritabanları'))}</span>
          <label class="db-ck"><input type="radio" name="scope" value="all"${chk(v.allDbs)}><span>${esc(__('Bağlantıdaki tüm veritabanları (sistem veritabanları hariç; sonradan eklenenler de)'))}</span></label>
          <label class="db-ck"><input type="radio" name="scope" value="some"${chk(!v.allDbs)}><span>${esc(__('Seçilen veritabanları'))}</span></label>
          <div class="db-bk-list db-sch-dbs" data-sch="dbs">${dbList.map(n => `<label class="db-ck db-bk-row"><input type="checkbox" data-dbn="${esc(n)}"${chk((v.dbs || []).includes(n))}><span>${esc(n)}</span></label>`).join('') || `<p class="db-muted">${esc(__('Veritabanı listesi alınamadı; adları aşağıya yaz.'))}</p>`}</div>
          ${dbs ? '' : `<input name="dbsTyped" placeholder="${esc(__('Veritabanı adları, virgülle ayrılmış'))}" spellcheck="false">`}
        </div>
        <div class="db-f full"><span>${esc(__('İçerik'))}</span>
          <label class="db-ck"><input type="radio" name="what" value="data"${chk(v.data !== false)}><span>${esc(__('Yapı ve veriler'))}</span></label>
          <label class="db-ck"><input type="radio" name="what" value="schema"${chk(v.data === false)}><span>${esc(__('Yalnızca yapı (veri yok)'))}</span></label>
          <label class="db-ck"><input type="checkbox" name="objects"${chk(v.objects !== false)}><span>${esc(__('Görünümler, yordamlar, fonksiyonlar ve tetikleyiciler'))}</span></label>
          <label class="db-ck"><input type="checkbox" name="drop"${chk(v.drop !== false)}><span>${esc(__('Geri yüklerken mevcut nesneleri önce sil (DROP … IF EXISTS)'))}</span></label>
        </div>
        <div class="db-f wide"><span>${esc(__('Biçim'))}</span>
          <label class="db-ck"><input type="radio" name="fmt" value="sql"${chk(v.gz === false)}><span>${esc(__('Düz SQL (.sql)'))}</span></label>
          <label class="db-ck"><input type="radio" name="fmt" value="gz"${chk(v.gz !== false)}><span>${esc(__('gzip ile sıkıştırılmış (.sql.gz)'))}</span></label>
        </div>
        <label class="db-f"><span>${esc(__('INSERT başına satır'))}</span><input name="batch" type="number" min="1" max="5000" value="${esc(v.batch || 500)}"></label>
        <label class="db-f"><span>${esc(__('Sıklık'))}</span><select name="kind"><option value="daily"${sel(f0.kind || 'daily', 'daily')}>${esc(__('Her gün'))}</option><option value="weekly"${sel(f0.kind, 'weekly')}>${esc(__('Haftanın belirli günleri'))}</option><option value="hours"${sel(f0.kind, 'hours')}>${esc(__('Birkaç saatte bir'))}</option></select></label>
        <label class="db-f"><span class="db-sch-tl">${esc(__('Saat'))}</span><span class="db-sch-tl2">${esc(__('Başlangıç saati'))}</span><input name="time" type="time" value="${esc(hm(f0.time))}"></label>
        <label class="db-f db-sch-h"><span>${esc(__('Kaç saatte bir'))}</span><input name="every" type="number" min="1" max="168" value="${esc(f0.every || 6)}"></label>
        <div class="db-f full db-sch-w7"><span>${esc(__('Günler'))}</span><div class="db-sch-days">${DAYS().map(([d, l]) => `<label class="db-ck"><input type="checkbox" name="d${d}"${chk((f0.days || []).includes(d))}><span>${esc(l)}</span></label>`).join('')}</div></div>
        <div class="db-f full"><span>${esc(__('Hedef klasör'))}</span>
          <div class="db-sch-folder"><input name="folder" value="${esc(v.folder || defFolder || '')}" spellcheck="false"><button type="button" class="btn" data-mb="pick">${esc(__('Seç…'))}</button></div>
          <small class="db-muted">${esc(__('Her bağlantı ve veritabanı için alt klasör açılır: {path}', { path: ['…', (old && old.sub) || (c && (c.name || c.host)) || '…', __('veritabanı')].join(window.SEP || '\\') }))}</small>
        </div>
        <label class="db-f"><span>${esc(__('Son kaç yedek saklansın'))}</span><input name="keep" type="number" min="0" max="10000" value="${esc(v.keep != null ? v.keep : 7)}"></label>
        <label class="db-f wide"><span>${esc(__('Şu kadar günden eskileri sil'))}</span><input name="maxDays" type="number" min="0" max="3650" value="${esc(v.maxDays || 0)}"></label>
        <p class="db-note full"><i class="fa-solid fa-circle-info"></i> ${esc(__('0 = sınır yok. Saklama kuralı yalnızca bu zamanlamanın kendi klasöründe kendi oluşturduğu dosyaları siler (adı …_s{id}.sql ile biter); elle alınan yedeklere ve başka dosyalara dokunmaz. En yeni yedek hiç silinmez.', { id: old ? old.id : '…' }))}</p>
        <label class="db-ck full"><input type="checkbox" name="enabled"${chk(v.enabled !== false)}><span>${esc(__('Etkin'))}</span></label>
        <p class="db-errbox full" data-sch="err" hidden></p>
        <button type="button" data-mb="reconn" hidden></button>
      </div>`;
    const collect = (f, form) => {
      const typed = String(f.dbsTyped || '').split(',').map(x => x.trim()).filter(Boolean);
      return {
        id: old ? old.id : undefined, name: f.name, connId: f.conn, allDbs: f.scope === 'all',
        dbs: [...new Set([...[...form.querySelectorAll('[data-dbn]:checked')].map(x => x.dataset.dbn), ...typed])],
        data: f.what !== 'schema', objects: !!f.objects, drop: !!f.drop, gz: f.fmt === 'gz', batch: Math.max(1, Math.min(5000, parseInt(f.batch, 10) || 500)),
        freq: { kind: f.kind, time: f.time || '03:00', days: [0, 1, 2, 3, 4, 5, 6].filter(d => f['d' + d]), every: Math.max(1, Math.min(168, parseInt(f.every, 10) || 6)) },
        folder: String(f.folder || '').trim(), keep: Math.max(0, parseInt(f.keep, 10) || 0), maxDays: Math.max(0, parseInt(f.maxDays, 10) || 0), enabled: !!f.enabled,
      };
    };
    let out = null;
    const sync = form => {
      const k = form.querySelector('[name=kind]').value;
      form.classList.toggle('k-weekly', k === 'weekly');
      form.classList.toggle('k-hours', k === 'hours');
      form.querySelector('[data-sch="dbs"]').classList.toggle('dis', form.querySelector('[name=scope]:checked').value === 'all');
    };
    return B.modal({
      title: old ? __('Zamanlanmış yedeği düzenle') : __('Yeni zamanlanmış yedek'), icon: 'fa-calendar-plus', wide: true, body,
      buttons: [['cancel', __('Vazgeç')], ['ok', __('Kaydet'), 'primary']],
      onOpen: form => {
        form.classList.add('db-sch-form');
        sync(form);
        form.addEventListener('change', e => {
          if (e.target.name === 'conn') { form.querySelector('[data-mb="reconn"]').click(); return; }
          if (e.target.matches('[data-dbn]') && e.target.checked) form.querySelector('[name=scope][value=some]').checked = true;
          sync(form);
        });
      },
      onAction: async (act, f, form) => {
        const err = form.querySelector('[data-sch="err"]');
        const fail = m => { err.hidden = false; err.textContent = m; err.scrollIntoView({ block: 'nearest' }); return true; };
        if (act === 'reconn') { out = { reconn: true, v: { ...collect(f, form), dbs: [], allDbs: f.scope === 'all' } }; return false; }
        if (act === 'pick') {
          const x = await inv('db:schedPickFolder', f.folder);
          if (x && x.folder) form.querySelector('[name=folder]').value = x.folder;
          return true;
        }
        if (act !== 'ok') return false;
        const s = collect(f, form);
        if (!s.connId) return fail(__('Bir bağlantı seç.'));
        if (!s.allDbs && !s.dbs.length) return fail(__('Yedeklenecek veritabanını seç.'));
        if (s.freq.kind === 'weekly' && !s.freq.days.length) return fail(__('Haftalık zamanlama için en az bir gün seç.'));
        const x = await inv('db:schedSave', s);
        if (!x || x.error) return fail((x && x.error) || __('Kaydedilemedi'));
        out = { item: x.item };
        return false;
      },
    }).then(r => (r ? out : null));
  }

  /* ---------------- log ---------------- */
  async function showLog(id, s) {
    const x = await inv('db:schedLog', id);
    if (!x || x.error) { toast(__('Günlük okunamadı'), (x && x.error) || ''); return; }
    const items = x.items || [];
    const row = e => {
      const st = e.ok ? `<i class="fa-solid fa-circle-check db-sch-ok"></i> ${esc(__('Başarılı'))}` : e.cancelled ? `<i class="fa-solid fa-circle-stop"></i> ${esc(__('Durduruldu'))}` : e.skipped ? `<i class="fa-solid fa-triangle-exclamation db-sch-warn"></i> ${esc(__('Atlandı'))}` : `<i class="fa-solid fa-circle-xmark db-sch-bad"></i> ${esc(__('Başarısız'))}`;
      const why = WHY[e.why] ? WHY[e.why]() : e.by ? e.by : e.why === 'agent' ? __('ajan') : '';
      const files = (e.files || []).map(f => `<div class="db-sch-lf">${esc(f.db)} · ${esc(fmtSize(f.size))} · <span>${esc(f.file)}</span></div>`).join('');
      const errs = (e.errors && e.errors.length ? e.errors.map(z => `${z.db}: ${z.error}`) : e.error && !e.ok ? [e.error] : []).map(m => `<div class="db-sch-e">${esc(m)}</div>`).join('');
      return `<div class="db-sch-log"><div class="db-sch-t"><b>${esc(when(e.at))}</b><span class="db-muted">${esc(why)}${e.ms ? ' · ' + esc(__('{n} sn', { n: Math.round(e.ms / 100) / 10 })) : ''}</span><span class="db-grow"></span>${st}</div>${files}${e.deleted ? `<div class="db-muted">${esc(__('{n} eski yedek silindi (saklama kuralı)', { n: e.deleted }))}</div>` : ''}${errs}</div>`;
    };
    await B.modal({
      title: __('Günlük: {name}', { name: s ? titleOf(s) : id }), icon: 'fa-list-ul', wide: true,
      body: items.length ? `<div class="db-sch-list">${items.map(row).join('')}</div><p class="db-muted">${esc(__('Son {n} çalışma tutulur.', { n: 50 }))}</p>` : `<p class="db-muted">${esc(__('Bu zamanlama henüz çalışmadı.'))}</p>`,
      buttons: [['back', __('Geri'), 'primary']],
      onOpen: form => form.classList.add('db-sch-dlg'),
    });
  }

  /* ---------------- results of timer runs ---------------- */
  // success quietly (into the bell, no sound), failure loudly (sound, desktop notification, a toast)
  api.on('db:schedEvent', ev => {
    if (!ev) return;
    const n = typeof notify === 'function' ? notify : null;
    if (ev.level === 'ok' || ev.level === 'info') { if (n) n('system', ev.title, ev.body); else toast(ev.title, ev.body); return; }
    if (n) n('decision', ev.title, ev.body);
    toast(ev.title, ev.body);
  });

  window.dbSchedule = { manager, edit };
})();
