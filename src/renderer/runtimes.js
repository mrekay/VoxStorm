/* VoxStorm — built-in PHP / Python in the window (main side: src/main/runtimes.js).
   · Settings → Çalışma ortamları: installed versions, default, install another, uninstall, PATH toggle
   · IDE: a .php file runs in PHP's built-in server (php -S 127.0.0.1:<port> -t <its folder>) in a visible
     terminal tab and shows in the HTML preview pane (renderHtml takes the URL from Runtimes.urlFor);
     a .py file runs with python in a terminal tab. Servers are terminal tabs: closing the tab stops it,
     and the main process kills every terminal on quit.
   Loaded after app.js: uses its globals (S, IDE, openTerminal, closeTab, renderSettings, setTab…). */
(() => {
  'use strict';
  const NAMES = { php: 'PHP', python: 'Python' };
  const ICON = { php: 'fa-brands fa-php', python: 'fa-brands fa-python' };
  const RT = { state: null, online: {}, onlineErr: {}, jobs: new Map(), pick: {}, loadedAt: 0, mine: new Set() };
  const servers = new Map(); // 'php|<folder>' | 'py|<file>' -> { tabId, port, folder, lang }
  const urls = new Map();    // file -> its URL on a running server (the IDE preview shows that)
  const isPhp = fp => /\.php$/i.test(fp || ''), isPy = fp => /\.py$/i.test(fp || '');
  const fail = error => ({ error });
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const onTab = () => !$('#settings').hidden && setTab === 'ortam';
  const mb = n => (typeof n === 'number' ? (n / 1048576).toFixed(1) + ' MB' : String(n || ''));

  /* ---------------- settings page ---------------- */
  async function load(force) {
    RT.loadedAt = Date.now();
    const st = await api.invoke('runtimes:state').catch(e => ({ error: cleanErr(e) }));
    if (!st.error) { RT.state = st; for (const j of st.jobs || []) RT.jobs.set(j.key, j); }
    if (onTab()) renderSettings();
    for (const lang of Object.keys(NAMES)) {
      if (!force && RT.online[lang]) continue;
      if (RT.state && !RT.state.langs[lang].support.ok) continue;
      const r = await api.invoke('runtimes:online', lang, !!force).catch(e => ({ versions: [], error: cleanErr(e) }));
      RT.online[lang] = r.versions || []; RT.onlineErr[lang] = r.error || '';
    }
    if (onTab()) renderSettings();
  }
  function jobHtml(j) {
    const pct = j.total ? Math.min(100, Math.round(j.got / j.total * 100)) : 0;
    const what = { download: j.total ? __('İndiriliyor… {done} / {total}', { done: mb(j.got), total: mb(j.total) }) : __('İndiriliyor… {done}', { done: mb(j.got) }), extract: __('Açılıyor…'), verify: __('Deneniyor…'), vcdownload: __('Visual C++ çalışma zamanı indiriliyor…'), vcinstall: __('Visual C++ kuruluyor (Windows yönetici izni soracak)…') }[j.phase] || '';
    return `<div class="rt-job" data-rtjob="${esc(j.key)}"><span>${esc(NAMES[j.lang])} ${esc(j.version)} · ${esc(what)}</span>`
      + `<div class="rt-bar"><i style="width:${j.phase === 'download' ? pct : 100}%" class="${j.phase === 'download' ? '' : 'busy'}"></i></div>`
      + `<button class="btn" data-rtcancel="${esc(j.key)}">${__('İptal')}</button></div>`;
  }
  function langHtml(lang) {
    const L = RT.state.langs[lang];
    const rows = L.installed.map(x => `<div class="pl-row${x.default ? ' on' : ''}">
        <div class="pl-ic"><i class="${ICON[lang]}"></i></div>
        <div class="pl-main">
          <div class="pl-top"><b>${esc(NAMES[lang])} ${esc(x.version)}</b>${x.default ? `<span class="pl-v">${__('varsayılan')}</span>` : ''}</div>
          ${x.info ? `<div class="pl-d">${esc(x.info)}</div>` : ''}
          <div class="pl-d"><code>${esc(x.exe)}</code></div>
          <div class="pl-acts">
            ${x.default ? '' : `<button class="btn" data-rtdefault="${lang}" data-rtv="${esc(x.version)}"><i class="fa-solid fa-star"></i> ${__('Varsayılan yap')}</button>`}
            <button class="btn" data-rtdir="${lang}" data-rtv="${esc(x.version)}"><i class="fa-regular fa-folder-open"></i> ${__('Klasörü aç')}</button>
            <button class="btn" data-rtremove="${lang}" data-rtv="${esc(x.version)}"><i class="fa-regular fa-trash-can"></i> ${__('Kaldır')}</button>
          </div>
        </div></div>`).join('');
    const jobs = [...RT.jobs.values()].filter(j => j.lang === lang).map(jobHtml).join('');
    let add = '';
    if (!L.support.ok) add = `<p class="set-note">${esc(L.support.reason)}</p>`;
    else {
      const list = RT.online[lang], have = new Set(L.installed.map(x => x.version));
      const opts = !list ? `<option>${__('Sürümler yükleniyor…')}</option>`
        : list.filter(v => !have.has(v.version)).map(v => `<option value="${esc(v.version)}" ${RT.pick[lang] === v.version ? 'selected' : ''}>${esc(NAMES[lang])} ${esc(v.version)}${v.size ? ' · ' + esc(mb(v.size)) : ''}</option>`).join('');
      add = `<div class="pl-bar rt-add"><select data-rtpick="${lang}" ${list && opts ? '' : 'disabled'}>${opts || `<option>${__('Kurulacak başka sürüm yok')}</option>`}</select>`
        + `<button class="btn primary" data-rtinstall="${lang}" ${list && opts ? '' : 'disabled'}><i class="fa-solid fa-download"></i> ${L.installed.length ? __('Başka sürüm kur') : __('Kur')}</button>`
        + `<button class="btn" data-rtrefresh="${lang}" title="${esc(__('Sürüm listesini yenile'))}" aria-label="${esc(__('Sürüm listesini yenile'))}"><i class="fa-solid fa-arrows-rotate"></i></button></div>`
        + (RT.onlineErr[lang] ? `<p class="set-warn">${esc(RT.onlineErr[lang])}</p>` : '')
        + `<p class="set-note">${__('Kaynak: {source}', { source: esc(L.support.source) })}</p>`;
    }
    return `<h4><i class="${ICON[lang]}"></i> ${esc(NAMES[lang])}</h4>${rows || `<p class="set-note">${__('Kurulu sürüm yok.')}</p>`}${jobs}${add}`;
  }
  function settingsHtml() {
    if (Date.now() - RT.loadedAt > 3000) load();
    const head = `<h4>${__('Çalışma ortamları')}</h4><p class="set-note">${__('Bilgisayarında PHP ya da Python yoksa VoxStorm taşınabilir sürümlerini kendi veri klasörüne indirir. Sistemde hiçbir şey değişmez; yalnızca VoxStorm’dan açılan terminaller ve Claude / Codex oturumları bunları kullanır.')}</p>`;
    if (!RT.state) return head + `<p class="set-note">${__('Yükleniyor…')}</p>`;
    return head
      + `<div class="set-row"><span>${__('Claude/Codex oturumlarının PATH’ine ekle')}<small>${__('Varsayılan sürümler, VoxStorm’dan açılan terminallerin ve oturumların PATH’inin başına eklenir; php, python ve pip doğrudan çalışır. Değişiklik yeni açılan terminallerde geçerli olur.')}</small></span>${sw('data-rtpath', RT.state.path, __('PATH’e ekle'))}</div>`
      + langHtml('php') + langHtml('python')
      + `<div class="pl-bar"><button class="btn" data-rtdir=""><i class="fa-regular fa-folder-open"></i> ${__('Çalışma ortamları klasörü')}</button></div>`;
  }
  async function install(lang, version) {
    const key = lang + '@' + version;
    RT.mine.add(key);
    const r = await api.invoke('runtimes:install', lang, version).catch(e => ({ error: cleanErr(e) }));
    RT.mine.delete(key);
    if (r.error) { if (r.error !== __('İptal edildi.')) uiAlert({ title: __('{name} kurulamadı', { name: NAMES[lang] }), message: r.error }); }
    else if (!r.already) toast(__('{name} {version} kuruldu', { name: NAMES[lang], version: r.version }), r.info || '');
    await load();
    return r;
  }
  api.on('runtimes:progress', j => {
    if (j.done) {
      RT.jobs.delete(j.key);
      // installs Claude asked for (install_runtime): the user hears how it went here
      if (!RT.mine.has(j.key)) { if (j.error) toast(__('{name} kurulamadı', { name: NAMES[j.lang] }), j.error); else toast(__('{name} {version} kuruldu', { name: NAMES[j.lang], version: j.version })); }
      if (onTab()) load();
      return;
    }
    const known = RT.jobs.has(j.key);
    RT.jobs.set(j.key, j);
    const el = document.querySelector(`[data-rtjob="${CSS.escape(j.key)}"]`);
    if (el && known) el.outerHTML = jobHtml(j);
    else if (onTab()) renderSettings();
  });
  api.on('runtimes:changed', () => { if (onTab()) load(); });

  /* ---------------- serving / running from the IDE and for Claude ---------------- */
  // a path typed into the terminal tab: cmd.exe on Windows (its quoting is the simplest), sh-like elsewhere
  const q = p => (IS_WIN ? `"${p}"` : `'${String(p).replace(/'/g, `'\\''`)}'`);
  const alive = s => { const t = s && tabById(s.tabId); return !!t && !t.exited; };
  async function need(lang, by) {
    const r = await api.invoke('runtimes:resolve', lang).catch(() => null);
    if (r && r.exe) return r;
    // Claude gets an answer it can act on; the user is offered the download
    if (by) return fail(__('{name} bulunamadı. install_runtime ile kurulabilir (kullanıcıya sorulur).', { name: NAMES[lang] }));
    const ok = await uiConfirm({ title: __('{name} bulunamadı', { name: NAMES[lang] }), icon: 'fa-download', message: __('Bu bilgisayarda {name} yok. VoxStorm taşınabilir bir {name} indirip kursun mu?', { name: NAMES[lang] }), detail: __('VoxStorm’un veri klasörüne kurulur; sistemde başka bir şey değişmez. Ayarlar → Çalışma ortamları’ndan yönetebilirsin.'), ok: __('İndir ve kur') });
    if (!ok) return fail(__('İptal edildi.'));
    toast(__('{name} indiriliyor…', { name: NAMES[lang] }), __('İlerlemeyi Ayarlar → Çalışma ortamları’nda görebilirsin.'));
    const res = await install(lang, '');
    if (res.error) return res;
    return (await api.invoke('runtimes:resolve', lang).catch(() => null)) || fail(__('{name} bulunamadı', { name: NAMES[lang] }));
  }
  async function termRun(projectId, title, cmd) {
    const t = await openTerminal({ kind: 'shell', shell: IS_WIN ? 'cmd' : undefined, projectId, title: shorten(title, 48) });
    if (!t || t.exited) return null;
    t.renamed = true;
    await sleep(600); // the shell draws its prompt first
    api.send('pty:write', t.id, cmd + '\r');
    renderAll();
    return t;
  }
  async function showPreview(fp) {
    const p = termFileProject(fp); if (!p) return;
    if (S.mode !== 'ide') setMode('ide');
    if (IDE.project !== p.id) switchIdeProject(p.id);
    IDE.htmlView.add(fp);
    await openFile(fp);
    renderHtml(fp, true);
  }
  function stopKey(key) {
    const s = servers.get(key); if (!s) return false;
    servers.delete(key);
    for (const [f, u] of [...urls]) if (u.startsWith(`http://127.0.0.1:${s.port}/`)) urls.delete(f);
    if (alive(s)) closeTab(s.tabId);
    if (S.mode === 'ide' && ist().file) showFile();
    return true;
  }
  // fp: a file (or a folder with dir: true). open: 'ide' | 'browser' | 'none'. by: the agent's name when Claude asks
  async function serve(fp, { dir = false, open = 'ide', args = '', stop = false, by = '' } = {}) {
    const p = termFileProject(dir ? fp.replace(/[\\/]+$/, '') + SEP + 'x' : fp);
    if (!p) return fail(__('Dosya VoxStorm’daki projelerin hiçbirinde değil.'));
    // a Python script: runs in its folder in a terminal tab (again: the previous run of it stops first)
    if (!dir && isPy(fp)) {
      const key = 'py|' + normPath(fp);
      if (stop) return { stopped: stopKey(key) };
      const py = await need('python', by); if (py.error) return py;
      stopKey(key);
      const cmd = IS_WIN ? `cd /d ${q(dirOf(fp))} && ${q(py.exe)} ${q(fp)}` : `cd ${q(dirOf(fp))} && ${q(py.exe)} ${q(fp)}`;
      const t = await termRun(p.id, `Python · ${baseName(fp)}`, cmd + (args ? ' ' + args : ''));
      if (!t) return fail(__('Terminal açılamadı.'));
      servers.set(key, { tabId: t.id, port: 0, lang: 'python' });
      return { ok: true, tab: t };
    }
    const folder = dir ? fp.replace(/[\\/]+$/, '') : dirOf(fp);
    // PHP's server for .php (and for static pages if PHP is there); else Python's http.server
    let lang = 'php', exe = null;
    if (!isPhp(fp)) {
      const r = await api.invoke('runtimes:resolve', 'php').catch(() => null);
      if (r && r.exe) exe = r;
      else { const y = await api.invoke('runtimes:resolve', 'python').catch(() => null); if (y && y.exe) { lang = 'python'; exe = y; } }
    }
    const key = 'srv|' + normPath(folder);
    if (stop) return { stopped: stopKey(key) };
    let s = servers.get(key), reused = alive(s);
    if (!reused) {
      if (!exe) { exe = await need(lang, by); if (exe.error) return exe; }
      const port = await api.invoke('runtimes:freePort');
      const cmd = lang === 'php' ? `${q(exe.exe)} -S 127.0.0.1:${port} -t ${q(folder)}`
        : `${q(exe.exe)} -m http.server ${port} --bind 127.0.0.1 --directory ${q(folder)}`;
      const t = await termRun(p.id, `${NAMES[lang]} · ${baseName(folder) || folder} :${port}`, cmd);
      if (!t) return fail(__('Terminal açılamadı.'));
      s = { tabId: t.id, port, folder, lang };
      servers.set(key, s);
      if (!(await api.invoke('runtimes:waitPort', port, 10000))) return fail(__('Sunucu {port} portunda başlamadı; terminaldeki çıktıya bak (“{title}”).', { port, title: t.title }));
    }
    const url = `http://127.0.0.1:${s.port}/` + (dir ? '' : encodeURIComponent(baseName(fp)));
    if (!dir) urls.set(fp, url);
    if (open === 'browser' || (open === 'ide' && dir)) api.invoke('shell:openLink', url);
    else if (open === 'ide') await showPreview(fp);
    return { ok: true, url, reused, tab: tabById(s.tabId) };
  }
  // the URL the IDE preview shows for a file, while its server runs
  function urlFor(fp) {
    const u = urls.get(fp); if (!u) return '';
    const s = [...servers.values()].find(x => x.port && u.startsWith(`http://127.0.0.1:${x.port}/`));
    if (alive(s)) return u;
    urls.delete(fp);
    return '';
  }
  const run = (fp, open) => serve(fp, { open }).then(r => { if (r && r.error && r.error !== __('İptal edildi.')) toast(__('Çalıştırılamadı'), r.error); });

  // the editor's path bar (app.js renderEdChrome): Code / Run for .php, Run for .py
  function crumbHtml(key, cur) {
    if (!cur || !cur.doc) return '';
    if (isPy(key)) return `<button class="btn ht-btn" data-rtrun="1" title="${esc(__('Python ile çalıştır'))}" aria-label="${esc(__('Python ile çalıştır'))}"><i class="fa-solid fa-play"></i></button>`;
    if (!isPhp(key)) return '';
    const on = IDE.htmlView.has(key) && !!urlFor(key);
    return `<span class="seg md-seg"><button class="${on ? '' : 'on'}" data-htmode="src" title="${esc(__('PHP kaynağını düzenle'))}"><i class="fa-solid fa-code"></i> ${__('Kod')}</button><button class="${on ? 'on' : ''}" data-rtview="1" title="${esc(__('PHP’nin yerleşik sunucusunda çalıştır ve IDE’de önizle'))}"><i class="fa-solid fa-play"></i> ${__('Çalıştır / Önizle')}</button></span>`
      + (on ? `<button class="btn ht-btn" data-htmode="reload" title="${esc(__('Önizlemeyi yenile'))}" aria-label="${esc(__('Önizlemeyi yenile'))}"><i class="fa-solid fa-rotate-right"></i></button>`
        + `<button class="btn ht-btn" data-rtstop="1" title="${esc(__('Sunucuyu durdur'))}" aria-label="${esc(__('Sunucuyu durdur'))}"><i class="fa-solid fa-stop"></i></button>` : '')
      + `<button class="btn ht-btn" data-rtbrowser="1" title="${esc(__('Tarayıcıda aç'))}" aria-label="${esc(__('Tarayıcıda aç'))}"><i class="fa-solid fa-arrow-up-right-from-square"></i></button>`;
  }
  // the file tree / editor tab menu (app.js openIdeMenu)
  function menuHtml(it, sep, ctx) {
    const fp = ctx.path;
    if (!fp || ctx.dir) return '';
    if (isPhp(fp)) return sep + it('rtview', 'fa-solid fa-play', __('Çalıştır / Önizle')) + it('rtbrowser', 'fa-solid fa-arrow-up-right-from-square', __('Tarayıcıda çalıştır'));
    if (isPy(fp)) return sep + it('rtrun', 'fa-solid fa-play', __('Python ile çalıştır'));
    return '';
  }
  function menuAction(act, fp) { run(fp, act === 'rtbrowser' ? 'browser' : 'ide'); }

  document.addEventListener('change', e => { const s = e.target.closest && e.target.closest('[data-rtpick]'); if (s) RT.pick[s.dataset.rtpick] = s.value; });
  document.addEventListener('click', async e => {
    const b = e.target.closest('[data-rtview],[data-rtstop],[data-rtbrowser],[data-rtrun],[data-rtinstall],[data-rtdefault],[data-rtremove],[data-rtdir],[data-rtcancel],[data-rtpath],[data-rtrefresh]');
    if (!b || b.disabled) return;
    const d = b.dataset, fp = typeof ist === 'function' ? ist().file : null;
    // what runs is the file on disk: unsaved edits are saved first
    if ((d.rtview != null || d.rtbrowser != null || d.rtrun != null) && fp) { if (isDirty(fp)) await saveFile(); run(fp, d.rtbrowser != null ? 'browser' : 'ide'); }
    else if (d.rtstop != null && fp) { stopKey('srv|' + normPath(dirOf(fp))); IDE.htmlView.delete(fp); showFile(); }
    else if (d.rtpath != null) { await api.invoke('runtimes:setPath', !RT.state.path); await load(); }
    else if (d.rtrefresh) { RT.online[d.rtrefresh] = null; renderSettings(); load(true); }
    else if (d.rtcancel) api.invoke('runtimes:cancel', d.rtcancel);
    else if (d.rtinstall) {
      const lang = d.rtinstall, sel = document.querySelector(`[data-rtpick="${lang}"]`), v = (sel && sel.value) || RT.pick[lang];
      if (v) install(lang, v);
    }
    else if (d.rtdefault) { const r = await api.invoke('runtimes:setDefault', d.rtdefault, d.rtv); if (r && r.error) toast(__('Varsayılan yapılamadı'), r.error); await load(); }
    else if (d.rtremove) {
      if (!(await uiConfirm({ title: __('Kaldırılsın mı?'), message: `${NAMES[d.rtremove]} ${d.rtv}`, detail: __('Bu sürümün klasörü ve içine pip ile kurulan paketler silinir.'), ok: __('Kaldır'), danger: true }))) return;
      const r = await api.invoke('runtimes:remove', d.rtremove, d.rtv);
      if (r && r.error) uiAlert({ title: __('Kaldırılamadı'), message: r.error });
      await load();
    }
    else if (d.rtdir != null) { const r = await api.invoke('runtimes:openDir', d.rtdir || '', d.rtv || ''); if (r && r.error) toast(__('Açılamadı'), r.error); }
  });

  window.Runtimes = { settingsHtml, crumbHtml, menuHtml, menuAction, serve, urlFor, load };
})();
