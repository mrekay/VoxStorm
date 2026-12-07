/* VoxStorm SSH mode: live log viewer (tail -F / journalctl -f) in the SSH tab strip.
   Each log tab opens an SSH session of its own (ssh:connect through ssh.js's logHooks, so passwords and host
   keys are asked the usual way) and runs the follower in the main process (src/main/sshlog.js), which sends
   lines in batches. Lines are kept in memory (last 20 000), shown in a virtual list (only the rows on screen
   are in the DOM; with wrapping the row heights are estimated from the monospace width).
   Filter (text / regex, case), "only matching" or "highlight", minimum level, level and HTTP status colours,
   user highlight rules per host, pause (buffering), follow, wrap, clear, copy, save, reconnect on drop.
   Uses globals from app.js / ui.js: api, esc, toast, __, I18N, S, setMode, uiConfirm, uiPrompt, modKey. */
(() => {
  'use strict';
  const CAP = 20000; // lines kept per tab
  const OVER = 12; // rows rendered above / below the visible ones
  const errText = e => String((e && e.message) || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
  const inv = async (ch, ...a) => { try { return await api.invoke(ch, ...a); } catch (e) { return { error: errText(e) }; } };
  const uid = () => 'g' + Math.random().toString(36).slice(2, 10);
  const H = () => (window.sshMode && window.sshMode.logHooks) || null;
  const reEsc = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const nf = n => Number(n).toLocaleString(I18N.locale());
  const COLORS = ['red', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink', 'gray'];
  const COLOR_NAMES = { red: __('Kırmızı'), orange: __('Turuncu'), yellow: __('Sarı'), green: __('Yeşil'), blue: __('Mavi'), purple: __('Mor'), pink: __('Pembe'), gray: __('Gri') };
  const PRESETS = [
    '/var/log/syslog', '/var/log/messages', '/var/log/auth.log', '/var/log/kern.log',
    '/var/log/nginx/error.log', '/var/log/nginx/access.log',
    '/var/log/apache2/error.log', '/var/log/apache2/access.log', '/var/log/httpd/error_log',
    '/var/log/mysql/error.log', '/var/log/php-fpm.log',
  ];
  const UNITS = ['', 'nginx', 'apache2', 'httpd', 'ssh', 'sshd', 'docker', 'mysql', 'mariadb', 'postgresql', 'php-fpm', 'cron'];

  /* ---------------- levels ---------------- */
  // 4 error, 3 warning, 2 info, 1 debug, 0 unknown
  const LV_E = /\b(?:EMERG(?:ENCY)?|ALERT|FATAL|CRIT(?:ICAL)?|ERROR|ERR|SEVERE|PANIC)\b|\[(?:emerg|alert|crit|error|fatal)\]|\blevel=(?:error|fatal|crit|critical|panic)\b|\b(?:Fatal error|Parse error|Traceback \(most recent call last\))/;
  const LV_W = /\b(?:WARN(?:ING)?)\b|\[warn(?:ing)?\]|\blevel=warn(?:ing)?\b|\bWarning:/;
  const LV_I = /\b(?:INFO|NOTICE)\b|\[(?:info|notice)\]|\blevel=info\b/;
  const LV_D = /\b(?:DEBUG|TRACE|VERBOSE)\b|\[(?:debug|trace)\]|\blevel=(?:debug|trace)\b/;
  const KW = /\b(?:EMERG(?:ENCY)?|ALERT|FATAL|CRIT(?:ICAL)?|ERROR|ERR|SEVERE|PANIC|WARN(?:ING)?|INFO|NOTICE|DEBUG|TRACE)\b|\[(?:emerg|alert|crit|error|fatal|warn|warning|info|notice|debug|trace)\]/g;
  const kwLevel = w => (/^\[?(?:emerg|alert|crit|error|err|fatal|severe|panic)/i.test(w) ? 4 : /^\[?warn/i.test(w) ? 3 : /^\[?(?:info|notice)/i.test(w) ? 2 : 1);
  // nginx / apache combined log: "GET / HTTP/1.1" 404 123
  const STATUS = /" ([1-5]\d\d) (?:\d+|-)/;
  function expandTabs(t) {
    if (t.indexOf('\t') < 0) return t;
    let o = '';
    for (const c of t) o += c === '\t' ? ' '.repeat(8 - (o.length % 8)) : c;
    return o;
  }
  let seqN = 0;
  function mkLine(text, sys) {
    const t = expandTabs(text);
    if (sys) return { t, n: ++seqN, sys: true, lv: 0, m: true };
    let lv = 0, st = 0;
    const sm = STATUS.exec(t);
    if (sm) { st = +sm[1]; if (st >= 500) lv = 4; else if (st >= 400) lv = 3; }
    if (!lv) lv = LV_E.test(t) ? 4 : LV_W.test(t) ? 3 : LV_I.test(t) ? 2 : LV_D.test(t) ? 1 : 0;
    return { t, n: ++seqN, lv, st, m: true };
  }

  /* ---------------- per-host preferences ---------------- */
  const prefsCache = new Map();
  async function prefsOf(hostId) {
    if (!prefsCache.has(hostId)) prefsCache.set(hostId, await inv('sshlog:prefs', hostId));
    const p = prefsCache.get(hostId) || {};
    return { recent: p.recent || [], rules: p.rules || [] };
  }
  async function setPrefs(hostId, patch) {
    const p = Object.assign(await prefsOf(hostId), patch);
    prefsCache.set(hostId, p);
    await inv('sshlog:setPrefs', hostId, p);
  }
  async function remember(hostId, spec) {
    const p = await prefsOf(hostId);
    const key = s => s.kind + ':' + (s.kind === 'journal' ? s.unit : s.path);
    const recent = [{ kind: spec.kind, path: spec.path || '', unit: spec.unit || '', lines: spec.lines, sudo: !!spec.sudo }, ...p.recent.filter(r => key(r) !== key(spec))].slice(0, 15);
    await setPrefs(hostId, { recent });
  }

  /* ---------------- the "Log izle" dialog ---------------- */
  // onPick: what to do with the answer (default: open a new log tab)
  function openPrompt(hostId, preset = {}, onPick = null) {
    const hk = H(); if (!hk) return;
    const h = hk.host(hostId); if (!h) return;
    return prefsOf(hostId).then(p => new Promise(resolve => {
      let kind = preset.kind === 'journal' ? 'journal' : 'file';
      const bg = document.createElement('div');
      bg.className = 'ui-dlg-bg lg-dlg-bg';
      const recent = p.recent;
      bg.innerHTML = `<div class="ui-dlg lg-dlg" role="dialog" aria-modal="true" aria-labelledby="lgDlgT">
        <div class="ui-dlg-h"><i class="fa-solid fa-file-lines"></i><b id="lgDlgT">${esc(__('Log izle — {host}', { host: hk.label(h) }))}</b></div>
        <div class="lg-dlg-m">
          <div class="db-seg lg-kind" role="tablist">
            <button data-k="file"><i class="fa-regular fa-file-lines"></i>${__('Dosya (tail -F)')}</button>
            <button data-k="journal"><i class="fa-solid fa-book"></i>${__('systemd journal (journalctl -f)')}</button>
          </div>
          <label class="lg-f" data-for="file"><span>${__('Dosya yolu')}</span><input data-in="path" spellcheck="false" autocomplete="off" placeholder="/var/log/nginx/error.log"></label>
          <label class="lg-f" data-for="journal"><span>${__('Servis (unit)')}</span><input data-in="unit" spellcheck="false" autocomplete="off" placeholder="${esc(__('boş: bütün journal, ör. nginx'))}"></label>
          <div class="lg-f2">
            <label class="lg-f"><span>${__('Baştan gösterilecek satır')}</span><input data-in="lines" type="number" min="0" max="50000" value="500"></label>
            <label class="lg-chk"><input type="checkbox" data-in="sudo"><span>${__('sudo ile oku')}</span></label>
          </div>
          ${recent.length ? `<div class="lg-sec">${__('Son kullanılanlar')}</div><div class="lg-chips" data-chips="recent">${recent.map((r, i) => `<button data-recent="${i}" title="${esc(r.kind === 'journal' ? 'journalctl -f' + (r.unit ? ' -u ' + r.unit : '') : r.path)}"><i class="fa-solid ${r.kind === 'journal' ? 'fa-book' : 'fa-clock-rotate-left'}"></i>${esc(r.kind === 'journal' ? (r.unit || __('bütün journal')) : r.path)}${r.sudo ? ' <small>sudo</small>' : ''}</button>`).join('')}</div>` : ''}
          <div class="lg-sec">${__('Hazır seçenekler')}</div>
          <div class="lg-chips" data-for="file">${PRESETS.map(x => `<button data-preset="${esc(x)}">${esc(x)}</button>`).join('')}</div>
          <div class="lg-chips" data-for="journal">${UNITS.map(x => `<button data-unit="${esc(x)}">${esc(x || __('bütün journal'))}</button>`).join('')}</div>
        </div>
        <div class="ui-dlg-f"><button class="btn" data-r="0">${__('Vazgeç')}</button><button class="btn primary" data-r="1"><i class="fa-solid fa-play"></i> ${__('İzle')}</button></div>
      </div>`;
      const $i = k => bg.querySelector(`[data-in="${k}"]`);
      const setKind = k => {
        kind = k;
        bg.querySelectorAll('[data-k]').forEach(b => b.classList.toggle('on', b.dataset.k === k));
        bg.querySelectorAll('[data-for]').forEach(x => { x.hidden = x.dataset.for !== k; });
        setTimeout(() => (k === 'file' ? $i('path') : $i('unit')).focus(), 0);
      };
      $i('path').value = preset.path || '';
      $i('unit').value = preset.unit || '';
      if (preset.lines != null) $i('lines').value = preset.lines;
      $i('sudo').checked = !!preset.sudo;
      const prev = document.activeElement;
      const done = v => {
        window.removeEventListener('keydown', onKey, true);
        bg.classList.remove('in'); setTimeout(() => bg.remove(), 120);
        if (prev && prev.isConnected && prev.focus) try { prev.focus(); } catch (_) {}
        resolve(v);
        if (v) { if (onPick) onPick(v); else open({ hostId, ...v }); }
      };
      const submit = () => {
        const spec = { kind, path: $i('path').value.trim(), unit: $i('unit').value.trim(), lines: Math.max(0, Math.min(50000, parseInt($i('lines').value, 10) || 0)), sudo: $i('sudo').checked };
        if (kind === 'file' && !spec.path) { $i('path').classList.add('bad'); $i('path').focus(); return; }
        done(spec);
      };
      const onKey = e => {
        if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); done(null); }
        else if (e.key === 'Enter' && !e.target.closest('button')) { e.preventDefault(); e.stopImmediatePropagation(); submit(); }
      };
      bg.addEventListener('click', e => {
        const b = e.target.closest('button'); if (!b) return;
        if (b.dataset.r) { if (b.dataset.r === '1') submit(); else done(null); return; }
        if (b.dataset.k) { setKind(b.dataset.k); return; }
        if (b.dataset.preset != null) { $i('path').value = b.dataset.preset; $i('path').classList.remove('bad'); $i('path').focus(); return; }
        if (b.dataset.unit != null) { $i('unit').value = b.dataset.unit; $i('unit').focus(); return; }
        if (b.dataset.recent != null) {
          const r = recent[+b.dataset.recent];
          setKind(r.kind); $i('path').value = r.path || ''; $i('unit').value = r.unit || ''; $i('lines').value = r.lines; $i('sudo').checked = !!r.sudo;
          if (e.detail >= 2) submit(); // double click: open at once
        }
      });
      bg.addEventListener('dblclick', e => { if (e.target.closest('[data-preset],[data-unit]')) submit(); });
      window.addEventListener('keydown', onKey, true);
      document.body.appendChild(bg);
      setKind(kind);
      requestAnimationFrame(() => bg.classList.add('in'));
    }));
  }

  /* ---------------- tabs ---------------- */
  const logs = new Map(); // tab id -> L
  const byStream = id => { for (const L of logs.values()) if (L.stream === id) return L; return null; };
  const bySid = sid => [...logs.values()].filter(L => L.sid === sid);
  const baseName = p => String(p || '').replace(/\/+$/, '').split('/').pop() || p;
  const specText = s => (s.kind === 'journal' ? 'journalctl -f' + (s.unit ? ' -u ' + s.unit : '') : s.path);

  async function open(o) {
    const hk = H(); if (!hk) return null;
    await hk.ready();
    const h = hk.host(o.hostId);
    if (!h) { toast(__('Log izlenemedi'), __('Bağlantı bulunamadı.')); return null; }
    const spec = { kind: o.kind === 'journal' ? 'journal' : 'file', path: String(o.path || ''), unit: String(o.unit || ''), lines: o.lines == null ? 500 : Math.max(0, Math.min(50000, +o.lines || 0)), sudo: !!o.sudo };
    const p = await prefsOf(h.id);
    const L = {
      id: uid(), hostId: h.id, spec, lines: [], vis: [], pending: [], offs: null,
      paused: false, follow: true, wrap: false, q: o.filter || '', re: !!o.regex, cs: false, only: !!o.only, minLv: 0,
      rx: null, rxg: null, rxErr: '', rules: p.rules.slice(), rulesRx: [],
      sid: null, stream: null, closing: false, retry: 0, retryT: null, resync: null,
      seen: 0, dropped: 0, rate: [], maxLen: 0, charW: 7, rowH: 18, dirty: true, raf: 0,
    };
    const t = { id: L.id, kind: 'log', hostId: h.id, title: (spec.kind === 'journal' ? (spec.unit || 'journal') : baseName(spec.path)) + ' · ' + hk.label(h), status: 'connecting', view: 'log', log: L };
    t.onClose = () => closeLog(L);
    L.tab = t;
    t.el = document.createElement('div');
    t.el.className = 'ssh-sess lg';
    t.el.dataset.sess = t.id;
    t.el.innerHTML = `
      <div class="ssh-bar lg-bar">
        <span class="ssh-dot busy" data-lg="dot"></span>
        <i class="fa-solid fa-file-lines lg-ico"></i>
        <span class="ssh-addr" data-lg="what" title="${esc(__('Değiştirmek için tıkla'))}"></span>
        <span class="lg-sudo" data-lg="sudo" hidden>sudo</span>
        <span class="ssh-grow"></span>
        <span class="lg-stat" data-lg="stat"></span>
        <button class="ssh-tb" data-la="pause" title="${esc(__('Duraklat / sürdür (boşluk)'))}"><i class="fa-solid fa-pause"></i><span>${__('Duraklat')}</span></button>
        <button class="ssh-tb" data-la="follow" title="${esc(__('Yeni satırlarla birlikte en alta kay (End)'))}"><i class="fa-solid fa-angles-down"></i>${__('Takip')}</button>
        <button class="ssh-tb" data-la="wrap" title="${esc(__('Uzun satırları kaydır'))}"><i class="fa-solid fa-paragraph"></i>${__('Kaydır')}</button>
        <button class="ssh-tb" data-la="rules" title="${esc(__('Kendi vurgu kuralların (bu sunucu için kaydedilir)'))}"><i class="fa-solid fa-highlighter"></i>${__('Vurgular')}</button>
        <button class="ssh-ib" data-la="copy" title="${esc(__('Seçimi kopyala; seçim yoksa görünen satırları kopyala'))}" aria-label="${esc(__('Kopyala'))}"><i class="fa-regular fa-copy"></i></button>
        <button class="ssh-ib" data-la="save" title="${esc(__('Görünen satırları dosyaya kaydet'))}" aria-label="${esc(__('Kaydet'))}"><i class="fa-solid fa-download"></i></button>
        <button class="ssh-ib" data-la="clear" title="${esc(__('Ekranı temizle'))}" aria-label="${esc(__('Temizle'))}"><i class="fa-solid fa-eraser"></i></button>
        <button class="ssh-ib" data-la="restart" title="${esc(__('Yeniden başlat'))}" aria-label="${esc(__('Yeniden başlat'))}"><i class="fa-solid fa-rotate-right"></i></button>
      </div>
      <div class="lg-fbar">
        <div class="lg-find" data-lg="find">
          <i class="fa-solid fa-filter"></i>
          <input data-lg="q" spellcheck="false" autocomplete="off" placeholder="${esc(__('Filtre… (Ctrl+F)'))}" aria-label="${esc(__('Filtre'))}">
          <button data-la="case" title="${esc(__('Büyük / küçük harfe duyarlı'))}">Aa</button>
          <button data-la="re" title="${esc(__('Düzenli ifade (regex)'))}">.*</button>
        </div>
        <div class="db-seg lg-mode">
          <button data-la="mode" data-v="hl" title="${esc(__('Bütün satırlar görünür, eşleşmeler vurgulanır'))}">${__('Vurgula')}</button>
          <button data-la="mode" data-v="only" title="${esc(__('Yalnızca eşleşen satırlar görünür'))}">${__('Yalnız eşleşenler')}</button>
        </div>
        <span class="lg-nav" data-lg="nav">
          <button class="ssh-ib sm" data-la="prev" title="${esc(__('Önceki eşleşme (Shift+F3)'))}" aria-label="${esc(__('Önceki eşleşme'))}"><i class="fa-solid fa-chevron-up"></i></button>
          <button class="ssh-ib sm" data-la="next" title="${esc(__('Sonraki eşleşme (F3)'))}" aria-label="${esc(__('Sonraki eşleşme'))}"><i class="fa-solid fa-chevron-down"></i></button>
        </span>
        <span class="lg-mcount" data-lg="mcount"></span>
        <span class="ssh-grow"></span>
        <select class="lg-lv" data-lg="lv" aria-label="${esc(__('En düşük seviye'))}" title="${esc(__('Seviyeye göre göster'))}">
          <option value="0">${__('Bütün seviyeler')}</option>
          <option value="2">${__('Bilgi ve üstü')}</option>
          <option value="3">${__('Uyarı ve üstü')}</option>
          <option value="4">${__('Yalnız hatalar')}</option>
        </select>
      </div>
      <div class="lg-wrap">
        <div class="lg-scroll" data-lg="scroll" tabindex="0" data-raw>
          <div class="lg-sizer" data-lg="sizer"><div class="lg-rows" data-lg="rows"></div></div>
        </div>
        <div class="lg-empty" data-lg="empty" hidden></div>
        <div class="lg-note" data-lg="note" hidden></div>
        <button class="lg-jump" data-la="bottom" hidden><i class="fa-solid fa-arrow-down"></i><span></span></button>
        <div class="lg-rp" data-lg="rp" hidden></div>
        <div class="db-ctx lg-ctx" data-lg="ctx" hidden role="menu"></div>
      </div>`;
    const q = k => t.el.querySelector(`[data-lg="${k}"]`);
    L.el = t.el; L.sc = q('scroll'); L.sizer = q('sizer'); L.rowsEl = q('rows'); L.q$ = q;
    q('q').value = L.q;
    logs.set(L.id, L);
    hk.add(t);
    measure(L);
    compileFilter(L); compileRules(L);
    renderChrome(L);
    bindTab(L);
    L.ro = new ResizeObserver(() => { const w = L.sc.clientWidth; if (w !== L.lastW) { L.lastW = w; L.dirty = true; } schedule(L); });
    L.ro.observe(L.sc);
    L.tick = setInterval(() => renderStat(L), 1000);
    remember(h.id, spec);
    start(L);
    if (o.by) toast(__('{agent} bir log açtı', { agent: o.by }), specText(spec));
    return L;
  }
  function measure(L) {
    const probe = document.createElement('div');
    probe.className = 'lg-r'; probe.style.cssText = 'position:absolute;visibility:hidden;white-space:pre';
    probe.textContent = 'x'.repeat(100);
    L.rowsEl.appendChild(probe);
    const r = probe.getBoundingClientRect();
    if (r.width) L.charW = r.width / 100;
    if (r.height) L.rowH = r.height;
    probe.remove();
  }

  /* ---------------- connection and stream ---------------- */
  function setStatus(L, st) { L.tab.status = st; const d = L.q$('dot'); if (d) d.className = 'ssh-dot ' + (st === 'ok' ? 'ok' : st === 'connecting' ? 'busy' : 'off'); const hk = H(); if (hk) hk.update(); }
  function note(L, html, kind) {
    const n = L.q$('note');
    if (!html) { n.hidden = true; n.innerHTML = ''; return; }
    n.hidden = false; n.className = 'lg-note' + (kind ? ' ' + kind : ''); n.innerHTML = html;
  }
  function sysLine(L, text) { ingest(L, [text], 0, true); }
  async function start(L) {
    if (L.closing) return;
    clearTimeout(L.retryT); L.retryT = null;
    note(L, '');
    setStatus(L, 'connecting');
    if (!L.sid) {
      const r = await H().connect(L.hostId);
      if (L.closing) { if (r.sid) inv('ssh:disconnect', r.sid); return; }
      if (!r.sid) {
        setStatus(L, 'error');
        if (L.retry > 0) { scheduleReconnect(L, r.error); return; }
        note(L, `<i class="fa-solid fa-triangle-exclamation"></i><span>${esc(__('Bağlanılamadı: {msg}', { msg: r.error || '?' }))}</span><button class="btn" data-la="restart">${__('Yeniden dene')}</button>`, 'bad');
        return;
      }
      L.sid = r.sid;
    }
    await startStream(L, {});
  }
  async function startStream(L, opts) {
    if (L.closing || !L.sid) return;
    if (L.stream) { const old = L.stream; L.stream = null; inv('sshlog:stop', old); }
    const spec = Object.assign({}, L.spec);
    if (L.restarted) { spec.lines = Math.min(spec.lines, 1000); L.resync = lastText(L); }
    const r = await inv('sshlog:start', L.sid, spec, opts);
    if (L.closing) { if (r.id) inv('sshlog:stop', r.id); return; }
    if (r.error) {
      setStatus(L, 'error');
      note(L, `<i class="fa-solid fa-triangle-exclamation"></i><span>${esc(r.error)}</span><button class="btn" data-la="restart">${__('Yeniden dene')}</button>`, 'bad');
      return;
    }
    L.stream = r.id; L.restarted = true;
    if (L.retry > 0) sysLine(L, __('— yeniden bağlandı —'));
    L.retry = 0;
    setStatus(L, 'ok');
    renderChrome(L);
  }
  const lastText = L => { for (let i = L.lines.length - 1; i >= 0; i--) if (!L.lines[i].sys) return L.lines[i].t; return null; };
  function scheduleReconnect(L, why) {
    if (L.closing) return;
    const waits = [2, 4, 8, 15, 30];
    const s = waits[Math.min(L.retry, waits.length - 1)];
    L.retry++;
    setStatus(L, 'connecting');
    note(L, `<i class="fa-solid fa-plug-circle-xmark"></i><span>${esc(__('Bağlantı koptu{why}. {s} sn sonra yeniden bağlanılacak (deneme {n}).', { why: why ? ': ' + String(why).replace(/[.\s]+$/, '') : '', s, n: L.retry }))}</span><button class="btn" data-la="restart">${__('Şimdi bağlan')}</button><button class="btn" data-la="stopRetry">${__('Vazgeç')}</button>`, 'warn');
    clearTimeout(L.retryT);
    L.retryT = setTimeout(() => start(L), s * 1000);
  }
  function restart(L) {
    L.retry = 0;
    if (L.stream) { inv('sshlog:stop', L.stream); L.stream = null; }
    start(L);
  }
  function closeLog(L) {
    L.closing = true;
    clearTimeout(L.retryT); clearInterval(L.tick);
    if (L.ro) L.ro.disconnect();
    if (L.stream) inv('sshlog:stop', L.stream);
    if (L.sid) inv('ssh:disconnect', L.sid);
    L.stream = null; L.sid = null;
    logs.delete(L.id);
  }

  async function onEnd(L, info) {
    L.stream = null;
    if (L.closing) return;
    const reason = info && info.reason;
    if (reason === 'noread') {
      setStatus(L, 'error');
      const ok = await uiConfirm({ title: __('Dosya okunamıyor'), message: __('“{path}” dosyasını okuma iznin yok.', { path: L.spec.path }), detail: __('sudo ile (yönetici olarak) okunsun mu? Parola gerekirse sorulur.'), ok: __('sudo ile oku'), icon: 'fa-user-shield' });
      if (ok && !L.closing) { L.spec.sudo = true; remember(L.hostId, L.spec); renderChrome(L); startStream(L, {}); }
      else note(L, `<i class="fa-solid fa-lock"></i><span>${esc(__('Dosya okunamıyor (izin yok).'))}</span><button class="btn" data-la="sudoOn">${__('sudo ile oku')}</button>`, 'bad');
      return;
    }
    if (reason === 'needpw' || reason === 'badpw') {
      setStatus(L, 'error');
      const pw = await uiPrompt({
        title: __('sudo parolası'), icon: 'fa-user-shield', password: true, maxLength: 512,
        message: __('“{what}” sudo ile okunacak.', { what: specText(L.spec) }),
        detail: __('Parola yalnızca bu komuta iletilir, kaydedilmez.'),
        error: reason === 'badpw' ? __('Parola yanlış. Yeniden dene.') : '',
        ok: __('Oku'), placeholder: __('sudo parolası'),
      });
      if (pw != null && !L.closing) { startStream(L, { password: pw }); return; }
      note(L, `<i class="fa-solid fa-lock"></i><span>${esc(__('sudo parolası girilmedi.'))}</span><button class="btn" data-la="restart">${__('Yeniden dene')}</button>`, 'bad');
      return;
    }
    if (reason === 'nosudo') {
      setStatus(L, 'error');
      note(L, `<i class="fa-solid fa-user-slash"></i><span>${esc(__('Bu kullanıcı sudo kullanamıyor: {msg}', { msg: info.msg || '' }))}</span>`, 'bad');
      return;
    }
    // the session went away (connection dropped): ssh:closed takes it from here
    await new Promise(r => setTimeout(r, 400));
    if (L.closing || !L.sid || L.stream) return;
    setStatus(L, 'closed');
    const msg = (info && info.msg) || '';
    sysLine(L, __('— izleme durdu{code} —', { code: info && info.code != null ? ' (' + __('çıkış kodu {code}', { code: info.code }) + ')' : '' }));
    note(L, `<i class="fa-solid fa-circle-stop"></i><span>${esc(msg ? __('Uzak komut sona erdi: {msg}', { msg }) : __('Uzak komut sona erdi.'))}</span><button class="btn" data-la="restart">${__('Yeniden başlat')}</button>`, 'warn');
  }
  function onClosed(L, reason) {
    L.sid = null; L.stream = null;
    if (L.closing) return;
    sysLine(L, __('— bağlantı koptu —'));
    scheduleReconnect(L, reason || '');
  }

  /* ---------------- lines ---------------- */
  function ingest(L, texts, dropped, sys) {
    if (!sys && L.resync != null) { // after a reconnect: skip the lines we already have
      const i = texts.lastIndexOf(L.resync);
      if (i >= 0) texts = texts.slice(i + 1);
      L.resync = null;
    }
    if (!sys) { L.seen += texts.length + (dropped || 0); L.rate.push([Date.now(), texts.length + (dropped || 0)]); }
    if (dropped) { L.dropped += dropped; }
    const add = texts.map(x => mkLine(x, sys));
    if (L.paused && !sys) {
      for (const l of add) L.pending.push(l);
      if (L.pending.length > CAP) L.pending.splice(0, L.pending.length - CAP);
      renderStat(L);
      return;
    }
    append(L, add);
  }
  function append(L, add) {
    for (const l of add) {
      l.m = matches(L, l);
      L.lines.push(l);
      if (l.t.length > L.maxLen) L.maxLen = l.t.length;
      if (visible(L, l)) L.vis.push(l);
      if (!L.follow && visible(L, l)) L.unseen = (L.unseen || 0) + 1;
      if (L.rx && l.m && !l.sys) L.mcount = (L.mcount || 0) + 1;
    }
    if (L.lines.length > CAP + 1000) {
      const cut = L.lines.length - CAP;
      const gone = L.lines.splice(0, cut);
      const minN = L.lines[0].n;
      if (L.rx) L.mcount -= gone.filter(l => l.m && !l.sys).length;
      let k = 0; while (k < L.vis.length && L.vis[k].n < minN) k++;
      if (k) {
        // keep the view still when not following
        if (!L.follow) L.sc.scrollTop = Math.max(0, L.sc.scrollTop - heightOf(L, 0, k));
        L.vis.splice(0, k);
      }
      if (cut > 0) L.maxLen = L.lines.reduce((m, l) => Math.max(m, l.t.length), 0);
    }
    L.dirty = true;
    schedule(L);
  }
  const visible = (L, l) => l.sys || ((!L.minLv || l.lv >= L.minLv) && (!L.only || !L.rx || l.m));
  const matches = (L, l) => { if (!L.rx || l.sys) return true; L.rx.lastIndex = 0; return L.rx.test(l.t); };
  function compileFilter(L) {
    L.rx = null; L.rxg = null; L.rxErr = '';
    if (L.q) {
      try {
        const src = L.re ? L.q : reEsc(L.q);
        L.rx = new RegExp(src, L.cs ? '' : 'i');
        L.rxg = new RegExp(src, L.cs ? 'g' : 'gi');
      } catch (e) { L.rxErr = e.message; }
    }
  }
  function compileRules(L) {
    L.rulesRx = L.rules.filter(r => r.word.trim()).map(r => ({ rx: new RegExp(reEsc(r.word), 'gi'), cls: 'lg-u-' + r.color }));
  }
  // filter / level / mode changed: recompute everything
  function refilter(L) {
    compileFilter(L);
    let mc = 0;
    for (const l of L.lines) { l.m = matches(L, l); if (L.rx && l.m && !l.sys) mc++; }
    L.mcount = mc;
    L.vis = L.lines.filter(l => visible(L, l));
    L.dirty = true;
    renderChrome(L);
    schedule(L);
  }

  /* ---------------- rendering (virtual list) ---------------- */
  function cols(L) { return Math.max(20, Math.floor((L.sc.clientWidth - 26) / L.charW)); }
  function rowsOf(L, l, c) { return L.wrap ? Math.max(1, Math.ceil(l.t.length / c)) : 1; }
  function buildOffs(L) {
    if (!L.wrap) { L.offs = null; return; }
    const c = cols(L), n = L.vis.length, o = new Float64Array(n + 1);
    for (let i = 0; i < n; i++) o[i + 1] = o[i] + rowsOf(L, L.vis[i], c) * L.rowH;
    L.offs = o;
  }
  const heightOf = (L, a, b) => (L.wrap && L.offs ? L.offs[Math.min(b, L.offs.length - 1)] - L.offs[a] : (b - a) * L.rowH);
  function indexAt(L, y) {
    if (!L.wrap) return Math.floor(y / L.rowH);
    const o = L.offs; let lo = 0, hi = L.vis.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (o[mid + 1] <= y) lo = mid + 1; else hi = mid; }
    return lo;
  }
  function schedule(L) {
    if (L.raf) return;
    L.raf = requestAnimationFrame(() => { L.raf = 0; render(L); });
  }
  function selectionInside(L) {
    const s = window.getSelection();
    return s && !s.isCollapsed && s.anchorNode && L.rowsEl.contains(s.anchorNode);
  }
  function render(L, force) {
    if (!L.el.isConnected || L.el.hidden || !L.sc.clientHeight) return;
    // keep a selection the user is making: no re-render for new lines until it is gone
    if (!force && L.selecting) { L.held = true; renderStat(L); return; }
    if (!force && selectionInside(L) && !L.scrolled) { L.held = true; renderStat(L); return; }
    L.held = false; L.scrolled = false;
    if (L.dirty) { buildOffs(L); L.dirty = false; }
    const n = L.vis.length, vh = L.sc.clientHeight;
    const total = L.wrap ? L.offs[n] : n * L.rowH;
    L.sizer.style.height = total + 'px';
    L.sizer.style.width = L.wrap ? '' : Math.ceil(L.maxLen * L.charW + 24) + 'px';
    let st = L.follow ? Math.max(0, total - vh) : Math.min(L.sc.scrollTop, Math.max(0, total - vh));
    const a = Math.max(0, indexAt(L, st) - OVER);
    const b = Math.min(n, indexAt(L, st + vh) + OVER + 1);
    const top = L.wrap ? L.offs[a] : a * L.rowH;
    L.rowsEl.style.transform = `translateY(${top}px)`;
    let html = '';
    for (let i = a; i < b; i++) html += rowHtml(L, L.vis[i], i);
    L.rowsEl.innerHTML = html;
    L.range = [a, b];
    if (L.follow && Math.abs(L.sc.scrollTop - st) > 1) { L.prog = true; L.sc.scrollTop = st; }
    const e = L.q$('empty');
    if (!n) {
      e.hidden = false;
      e.textContent = L.lines.length ? __('Filtreye uyan satır yok.') : L.tab.status === 'ok' ? __('Yeni satırlar bekleniyor…') : '';
    } else e.hidden = true;
    renderStat(L);
  }
  const LVC = ['', ' l1', ' l2', ' l3', ' l4'];
  function rowHtml(L, l, i) {
    if (l.sys) return `<div class="lg-r sys" data-i="${i}">${esc(l.t)}</div>`;
    const hit = L.rx && !L.only && l.m ? ' hit' : '';
    return `<div class="lg-r${LVC[l.lv]}${hit}${L.cur === l.n ? ' cur' : ''}" data-i="${i}">${paint(L, l) || '&#8203;'}</div>`;
  }
  // colour runs of a line: level words, HTTP status, user rules, filter matches (strongest last)
  function paint(L, l) {
    const t = l.t; if (!t) return '';
    const marks = [];
    const scan = (rx, cls, max = 200) => {
      rx.lastIndex = 0; let m, k = 0;
      while ((m = rx.exec(t)) && k++ < max) {
        if (!m[0].length) { rx.lastIndex++; continue; }
        marks.push([m.index, m.index + m[0].length, typeof cls === 'function' ? cls(m[0]) : cls]);
      }
    };
    scan(KW, w => 'lg-k' + kwLevel(w), 20);
    if (l.st) { const i = t.indexOf('" ' + l.st + ' '); if (i >= 0) marks.push([i + 2, i + 5, 'lg-s' + String(l.st)[0]]); }
    for (const r of L.rulesRx) scan(r.rx, r.cls);
    if (L.rxg) scan(L.rxg, 'lg-m');
    if (!marks.length) return esc(t);
    if (t.length > 20000) return esc(t);
    const cls = new Array(t.length);
    for (const [s, e, c] of marks) for (let i = s; i < e; i++) cls[i] = c;
    let out = '', i = 0;
    while (i < t.length) {
      const c = cls[i]; let j = i + 1;
      while (j < t.length && cls[j] === c) j++;
      const seg = esc(t.slice(i, j));
      out += c ? `<span class="${c}">${seg}</span>` : seg;
      i = j;
    }
    return out;
  }
  function renderStat(L) {
    const now = Date.now();
    L.rate = L.rate.filter(r => now - r[0] < 5000);
    const per = L.rate.reduce((a, r) => a + r[1], 0) / 5;
    const parts = [__('{n} satır', { n: nf(L.lines.length) })];
    if (L.vis.length !== L.lines.length) parts.push(__('{n} görünür', { n: nf(L.vis.length) }));
    parts.push(__('{n}/sn', { n: per >= 10 ? nf(Math.round(per)) : per.toFixed(1).replace('.', I18N.locale().startsWith('tr') ? ',' : '.') }));
    if (L.dropped) parts.push(__('{n} eski satır atıldı', { n: nf(L.dropped) }));
    const st = L.q$('stat');
    st.textContent = parts.join(' · ');
    st.title = __('Toplam alınan: {n} satır. En çok {cap} satır tutulur; daha eskiler atılır.', { n: nf(L.seen), cap: nf(CAP) });
    const pb = L.el.querySelector('[data-la=pause]');
    pb.classList.toggle('on', L.paused);
    pb.querySelector('i').className = 'fa-solid ' + (L.paused ? 'fa-play' : 'fa-pause');
    pb.querySelector('span').textContent = L.paused ? __('Sürdür ({n} bekliyor)', { n: nf(L.pending.length) }) : __('Duraklat');
    const jb = L.el.querySelector('[data-la=bottom]');
    jb.hidden = L.follow;
    jb.querySelector('span').textContent = L.unseen ? __('Sona git ({n} yeni)', { n: nf(L.unseen) }) : __('Sona git');
    const mc = L.q$('mcount');
    mc.textContent = L.rxErr ? __('Geçersiz ifade') : L.rx ? __('{n} eşleşme', { n: nf(L.mcount || 0) }) : '';
    mc.classList.toggle('bad', !!L.rxErr);
  }
  function renderChrome(L) {
    const hk = H(), h = hk && hk.host(L.hostId);
    const w = L.q$('what');
    w.textContent = (h ? hk.label(h) + ' · ' : '') + specText(L.spec);
    L.q$('sudo').hidden = !L.spec.sudo;
    L.el.querySelector('[data-la=follow]').classList.toggle('on', L.follow);
    L.el.querySelector('[data-la=wrap]').classList.toggle('on', L.wrap);
    L.el.querySelector('[data-la=case]').classList.toggle('on', L.cs);
    L.el.querySelector('[data-la=re]').classList.toggle('on', L.re);
    L.el.querySelectorAll('[data-la=mode]').forEach(b => b.classList.toggle('on', (b.dataset.v === 'only') === L.only));
    L.q$('find').classList.toggle('bad', !!L.rxErr);
    L.q$('nav').hidden = !L.rx || L.only;
    L.q$('lv').value = String(L.minLv);
    L.sc.classList.toggle('wrap', L.wrap);
    renderStat(L);
  }

  /* ---------------- actions ---------------- */
  function setFollow(L, on) {
    L.follow = on;
    if (on) { L.unseen = 0; L.cur = null; schedule(L); }
    renderChrome(L);
  }
  function togglePause(L) {
    L.paused = !L.paused;
    if (!L.paused && L.pending.length) { const p = L.pending; L.pending = []; append(L, p); }
    renderStat(L);
  }
  function clear(L) {
    L.lines = []; L.vis = []; L.pending = []; L.mcount = 0; L.maxLen = 0; L.dropped = 0; L.unseen = 0; L.cur = null;
    L.dirty = true; L.follow = true;
    renderChrome(L); schedule(L);
  }
  const visibleText = L => L.vis.map(l => l.t).join('\n');
  function copy(L) {
    const sel = window.getSelection();
    const s = sel && !sel.isCollapsed && L.rowsEl.contains(sel.anchorNode) ? sel.toString() : visibleText(L);
    navigator.clipboard.writeText(s).catch(() => {});
    toast(__('Kopyalandı'), __('{n} satır', { n: nf(s ? s.split('\n').length : 0) }));
  }
  async function save(L) {
    if (!L.vis.length) { toast(__('Kaydedilecek satır yok'), ''); return; }
    const name = (L.spec.kind === 'journal' ? 'journal-' + (L.spec.unit || 'all') : baseName(L.spec.path).replace(/\.log$/i, '')) + '-' + new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
    const r = await inv('sshlog:save', visibleText(L) + '\n', name);
    if (r.path) toast(__('Kaydedildi'), r.path);
    else if (r.error) toast(__('Kaydedilemedi'), r.error);
  }
  // next / previous matching line (highlight mode)
  function jump(L, dir) {
    if (!L.rx || !L.vis.length) return;
    const from = L.cur != null ? L.vis.findIndex(l => l.n === L.cur) : (dir > 0 ? (L.range ? L.range[0] + OVER : -1) : (L.range ? L.range[1] - OVER : L.vis.length));
    for (let i = from + dir; i >= 0 && i < L.vis.length; i += dir) {
      const l = L.vis[i];
      if (!l.sys && l.m) {
        L.cur = l.n; L.follow = false;
        if (L.dirty) { buildOffs(L); L.dirty = false; }
        const y = L.wrap ? L.offs[i] : i * L.rowH;
        L.sc.scrollTop = Math.max(0, y - L.sc.clientHeight / 3);
        renderChrome(L); render(L, true);
        return;
      }
    }
    toast(dir > 0 ? __('Sonrasında eşleşme yok') : __('Öncesinde eşleşme yok'), '');
  }
  async function changeTarget(L) {
    const v = await new Promise(res => openPrompt(L.hostId, L.spec, res).then(x => { if (!x) res(null); }));
    if (!v || L.closing) return;
    L.spec = v; L.restarted = false; L.resync = null;
    const hk = H(), h = hk.host(L.hostId);
    L.tab.title = (v.kind === 'journal' ? (v.unit || 'journal') : baseName(v.path)) + ' · ' + (h ? hk.label(h) : '');
    clear(L);
    remember(L.hostId, v);
    hk.update();
    restart(L);
  }

  /* ---------------- highlight rules panel ---------------- */
  function rulesPanel(L) {
    const rp = L.q$('rp');
    if (!rp.hidden) { rp.hidden = true; return; }
    const draw = () => {
      rp.innerHTML = `<div class="lg-rp-h"><b>${__('Vurgu kuralları')}</b><small>${__('Bu sunucunun bütün log sekmelerinde geçerli')}</small></div>
        <div class="lg-rp-l">${L.rules.map((r, i) => `<div class="lg-rp-r" data-ri="${i}">
          <span class="lg-sw">${COLORS.map(c => `<button class="lg-dot lg-u-${c}${r.color === c ? ' on' : ''}" data-rc="${c}" title="${esc(COLOR_NAMES[c])}" aria-label="${esc(COLOR_NAMES[c])}"></button>`).join('')}</span>
          <input data-rw value="${esc(r.word)}" spellcheck="false" placeholder="${esc(__('kelime ya da ifade'))}">
          <button class="ssh-ib sm" data-rdel title="${esc(__('Kaldır'))}" aria-label="${esc(__('Kaldır'))}"><i class="fa-solid fa-xmark"></i></button></div>`).join('') || `<div class="lg-rp-e">${__('Henüz kural yok. Örneğin “timeout” kırmızı, “user_id=42” mavi.')}</div>`}</div>
        <div class="lg-rp-f"><button class="btn" data-radd><i class="fa-solid fa-plus"></i> ${__('Kural ekle')}</button><span class="ssh-grow"></span><button class="btn" data-rclose>${__('Kapat')}</button></div>`;
    };
    const commit = () => {
      compileRules(L); schedule(L); L.dirty = true;
      for (const o of logs.values()) if (o !== L && o.hostId === L.hostId) { o.rules = L.rules.slice(); compileRules(o); schedule(o); }
      setPrefs(L.hostId, { rules: L.rules.filter(r => r.word.trim()) });
    };
    rp.onclick = e => {
      const row = e.target.closest('[data-ri]'), i = row ? +row.dataset.ri : -1;
      if (e.target.closest('[data-radd]')) { L.rules.push({ word: '', color: COLORS[L.rules.length % COLORS.length] }); draw(); const ins = rp.querySelectorAll('[data-rw]'); if (ins.length) ins[ins.length - 1].focus(); return; }
      if (e.target.closest('[data-rclose]')) { rp.hidden = true; return; }
      const c = e.target.closest('[data-rc]'); if (c && i >= 0) { L.rules[i].color = c.dataset.rc; draw(); commit(); return; }
      if (e.target.closest('[data-rdel]') && i >= 0) { L.rules.splice(i, 1); draw(); commit(); }
    };
    rp.oninput = e => { const row = e.target.closest('[data-ri]'); if (row && e.target.matches('[data-rw]')) { L.rules[+row.dataset.ri].word = e.target.value.slice(0, 200); commit(); } };
    rp.onkeydown = e => { if (e.key === 'Escape') { e.stopPropagation(); rp.hidden = true; } };
    draw();
    rp.hidden = false;
  }
  function addRule(L, word) {
    word = String(word || '').trim().slice(0, 200); if (!word) return;
    if (!L.rules.some(r => r.word === word)) L.rules.push({ word, color: COLORS[L.rules.length % COLORS.length] });
    compileRules(L); schedule(L);
    for (const o of logs.values()) if (o !== L && o.hostId === L.hostId) { o.rules = L.rules.slice(); compileRules(o); schedule(o); }
    setPrefs(L.hostId, { rules: L.rules });
  }

  /* ---------------- context menu ---------------- */
  function ctx(L, x, y, items) {
    const m = L.q$('ctx');
    m.innerHTML = items.map(it => it === '-' ? '<div class="db-sep"></div>' : `<button data-ctx="${it[0]}"${it[3] ? ' disabled' : ''}><i class="fa-solid ${it[2] || ''}"></i><span>${esc(it[1])}</span>${it[4] ? `<kbd>${esc(it[4])}</kbd>` : ''}</button>`).join('');
    m.hidden = false;
    const w = m.offsetWidth, h = m.offsetHeight;
    m.style.left = Math.min(x, innerWidth - w - 6) + 'px';
    m.style.top = Math.min(y, innerHeight - h - 6) + 'px';
    return new Promise(res => {
      const close = v => { m.hidden = true; document.removeEventListener('mousedown', out, true); window.removeEventListener('keydown', key, true); res(v); };
      const out = e => { if (!m.contains(e.target)) close(null); };
      const key = e => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(null); } };
      m.onclick = e => { const b = e.target.closest('[data-ctx]'); if (b && !b.disabled) close(b.dataset.ctx); };
      document.addEventListener('mousedown', out, true);
      window.addEventListener('keydown', key, true);
    });
  }
  async function rowMenu(L, e) {
    const sel = window.getSelection();
    const selText = sel && !sel.isCollapsed && L.rowsEl.contains(sel.anchorNode) ? sel.toString() : '';
    const row = e.target.closest('.lg-r'), line = row ? L.vis[+row.dataset.i] : null;
    const word = selText && !selText.includes('\n') ? selText.trim().slice(0, 200) : '';
    const v = await ctx(L, e.clientX, e.clientY, [
      ['copySel', __('Seçimi kopyala'), 'fa-copy', !selText, 'Ctrl+C'],
      ['copyLine', __('Satırı kopyala'), 'fa-grip-lines', !line],
      ['copyAll', __('Görünen bütün satırları kopyala'), 'fa-clipboard'],
      '-',
      ['filter', word ? __('“{w}” ile filtrele', { w: word.length > 30 ? word.slice(0, 30) + '…' : word }) : __('Seçimle filtrele'), 'fa-filter', !word],
      ['rule', __('Seçimi vurgula (kural ekle)'), 'fa-highlighter', !word],
      '-',
      ['save', __('Görünen satırları kaydet…'), 'fa-download'],
      ['clear', __('Ekranı temizle'), 'fa-eraser'],
    ]);
    if (v === 'copySel') { navigator.clipboard.writeText(selText).catch(() => {}); }
    else if (v === 'copyLine' && line) { navigator.clipboard.writeText(line.t).catch(() => {}); toast(__('Satır kopyalandı'), ''); }
    else if (v === 'copyAll') { navigator.clipboard.writeText(visibleText(L)).catch(() => {}); toast(__('Kopyalandı'), __('{n} satır', { n: nf(L.vis.length) })); }
    else if (v === 'filter' && word) { L.q = word; L.re = false; L.q$('q').value = word; refilter(L); }
    else if (v === 'rule' && word) addRule(L, word);
    else if (v === 'save') save(L);
    else if (v === 'clear') clear(L);
  }

  /* ---------------- events ---------------- */
  function bindTab(L) {
    const el = L.el;
    let qT = null;
    L.q$('q').addEventListener('input', e => { clearTimeout(qT); qT = setTimeout(() => { L.q = e.target.value; L.cur = null; refilter(L); }, 120); });
    L.q$('q').addEventListener('keydown', e => {
      if (e.key === 'Enter') { e.preventDefault(); clearTimeout(qT); if (L.q !== e.target.value) { L.q = e.target.value; refilter(L); } else if (!L.only) jump(L, e.shiftKey ? -1 : 1); }
      else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); if (e.target.value) { e.target.value = ''; L.q = ''; refilter(L); } else L.sc.focus(); }
    });
    L.q$('lv').addEventListener('change', e => { L.minLv = +e.target.value; refilter(L); });
    el.addEventListener('click', e => {
      const b = e.target.closest('[data-la]');
      if (!b) { if (e.target.closest('[data-lg=what]')) changeTarget(L); return; }
      const k = b.dataset.la;
      if (k === 'pause') togglePause(L);
      else if (k === 'follow' || k === 'bottom') setFollow(L, k === 'bottom' ? true : !L.follow);
      else if (k === 'wrap') { L.wrap = !L.wrap; L.dirty = true; renderChrome(L); schedule(L); }
      else if (k === 'clear') clear(L);
      else if (k === 'copy') copy(L);
      else if (k === 'save') save(L);
      else if (k === 'rules') rulesPanel(L);
      else if (k === 'restart') restart(L);
      else if (k === 'stopRetry') { clearTimeout(L.retryT); L.retry = 0; setStatus(L, 'closed'); note(L, `<i class="fa-solid fa-plug-circle-xmark"></i><span>${esc(__('Bağlantı kapalı.'))}</span><button class="btn" data-la="restart">${__('Yeniden bağlan')}</button>`, 'warn'); }
      else if (k === 'sudoOn') { L.spec.sudo = true; remember(L.hostId, L.spec); renderChrome(L); note(L, ''); startStream(L, {}); }
      else if (k === 'case') { L.cs = !L.cs; refilter(L); }
      else if (k === 're') { L.re = !L.re; refilter(L); }
      else if (k === 'mode') { L.only = b.dataset.v === 'only'; refilter(L); }
      else if (k === 'next' || k === 'prev') jump(L, k === 'next' ? 1 : -1);
    });
    L.sc.addEventListener('scroll', () => {
      if (L.prog) { L.prog = false; return; }
      const atEnd = L.sc.scrollTop + L.sc.clientHeight >= L.sc.scrollHeight - L.rowH * 1.5;
      if (L.follow && !atEnd) setFollow(L, false);
      else if (!L.follow && atEnd && !L.cur) setFollow(L, true);
      L.scrolled = true;
      schedule(L);
    }, { passive: true });
    L.sc.addEventListener('wheel', e => { if (e.deltaY < 0 && L.follow) setFollow(L, false); }, { passive: true });
    L.rowsEl.addEventListener('mousedown', e => { if (e.button === 0) L.selecting = true; });
    window.addEventListener('mouseup', () => { if (L.selecting) { L.selecting = false; if (L.held && !selectionInside(L)) schedule(L); } });
    document.addEventListener('selectionchange', () => { if (L.held && !L.selecting && !selectionInside(L)) schedule(L); });
    L.sc.addEventListener('contextmenu', e => { e.preventDefault(); e.stopPropagation(); rowMenu(L, e); });
    el.addEventListener('keydown', e => {
      if (e.target.closest('input,select,textarea') && !(modKey(e) && e.code === 'KeyF')) return;
      if (modKey(e) && !e.altKey && e.code === 'KeyF') { e.preventDefault(); e.stopPropagation(); L.q$('q').focus(); L.q$('q').select(); }
      else if (e.key === 'F3') { e.preventDefault(); jump(L, e.shiftKey ? -1 : 1); }
      else if (e.key === 'End' && !modKey(e)) { e.preventDefault(); setFollow(L, true); }
      else if (e.key === 'Home' && !modKey(e)) { e.preventDefault(); setFollow(L, false); L.sc.scrollTop = 0; }
      else if (e.key === ' ' && e.target === L.sc) { e.preventDefault(); togglePause(L); }
      else if (modKey(e) && e.code === 'KeyA' && e.target === L.sc) { e.preventDefault(); const r = document.createRange(); r.selectNodeContents(L.rowsEl); const s = window.getSelection(); s.removeAllRanges(); s.addRange(r); }
    });
  }

  /* ---------------- main-process events ---------------- */
  api.on('sshlog:data', (id, lines, dropped) => { const L = byStream(id); if (L) ingest(L, lines, dropped); });
  api.on('sshlog:end', (id, info) => { const L = byStream(id); if (L) onEnd(L, info); });
  api.on('ssh:closed', (sid, reason) => { for (const L of bySid(sid)) onClosed(L, reason); });
  // re-render the tab that becomes visible (hidden tabs skip rendering)
  new MutationObserver(list => {
    for (const m of list) { const L = logs.get(m.target.dataset && m.target.dataset.sess); if (L && !m.target.hidden) { L.dirty = true; schedule(L); } }
  }).observe(document.getElementById('sshView') || document.body, { subtree: true, attributes: true, attributeFilter: ['hidden'] });

  try {
    SHORTCUTS.push(
      { group: 'SSH', keys: 'Ctrl+F', label: __('Log izleyicisi: filtre kutusu') },
      { group: 'SSH', keys: 'F3 / Shift+F3', label: __('Log izleyicisi: sonraki / önceki eşleşme') },
      { group: 'SSH', keys: __('Boşluk'), label: __('Log izleyicisi: duraklat / sürdür') },
      { group: 'SSH', keys: 'End', label: __('Log izleyicisi: sona git ve takip et') },
    );
  } catch (_) {}

  function showSsh() {
    const elsewhere = (typeof ONLY !== 'undefined' && ONLY && ONLY !== 'ssh') || (typeof ONLY !== 'undefined' && !ONLY && typeof DETACHED !== 'undefined' && DETACHED.has('ssh'));
    if (elsewhere) return false;
    if (S.mode !== 'ssh') setMode('ssh');
    return true;
  }

  window.sshLog = {
    // opens a log tab: { hostId, kind: 'file'|'journal', path, unit, lines, sudo, filter, regex, only }
    async open(o) {
      if (!showSsh()) { toast(__('SSH modu ayrı pencerede'), __('Log izleyicisini o pencereden aç.')); return null; }
      return open(o);
    },
    openPrompt(hostId, preset) { if (!showSsh()) return null; return openPrompt(hostId, preset); },
    // ssh_log_open (agentsshlog.js)
    async agentOpen(a) {
      if (!showSsh()) return { error: __('SSH modu bu pencerede değil.') };
      const L = await open(a);
      return L ? { ok: true } : { error: __('Log izleyicisi açılamadı.') };
    },
  };
})();
