/* IDE: git blame (annotate) column and the file history window (PhpStorm-like).
   - Annotate: a gutter on the left of the editor shows, per block of lines, the commit, author and date
     (git blame --porcelain on the editor's text, so unsaved edits line up). Hover: the full commit;
     click: what that commit changed in this file. Turned off when another file is shown.
   - File history: the commits that touched a file (git log --follow), searchable; each shows its change,
     the file as it was (read-only) or that version against the file now.
   Main process side: src/main/gitblame.js (ipc gitblame:*). Loaded after app.js and agentapi.js. */
(() => {
  'use strict';
  const GUT = 'gb-blame';
  const B = { on: false, fp: null, doc: null, data: null, tok: 0, timer: null, busy: false, again: false, hooked: false };
  const H = { el: null, fp: null, pid: null, commits: [], more: false, sel: null, view: 'diff', q: '', tok: 0, dtok: 0, cm: null, extra: null };

  const locale = () => (window.I18N ? I18N.locale() : undefined);
  const fullDate = ms => new Date(ms).toLocaleString(locale(), { dateStyle: 'long', timeStyle: 'short' });
  const shortDate = ms => (Date.now() - ms < 7 * 864e5 ? rel(ms) : new Date(ms).toLocaleDateString(locale(), { day: 'numeric', month: 'short', year: '2-digit' }));
  const isClaude = c => /co-authored-by:\s*claude\b|generated with \[?claude code/i.test(c.body || '') || /^claude\b/i.test(c.author || '');
  const fileOf = fp => IDE.files[fp];
  const projOfFile = fp => termFileProject(fp);

  /* ---------------- annotate ---------------- */
  function bufferText(fp) {
    const f = fileOf(fp); if (!f || !f.doc) return null;
    let t = f.doc.getValue();
    if (f.eol === '\r\n') t = t.replace(/\n/g, '\r\n');
    return (f.bom ? '﻿' : '') + t;
  }
  function ensureGutter() {
    const cm = IDE.cm, g = cm.getOption('gutters') || [];
    if (!g.includes(GUT)) cm.setOption('gutters', [GUT, ...g]);
  }
  function dropGutter() {
    const cm = IDE.cm, g = cm.getOption('gutters') || [];
    if (g.includes(GUT)) cm.setOption('gutters', g.filter(x => x !== GUT));
  }
  function off(silent) {
    clearTimeout(B.timer);
    if (B.doc) { try { B.doc.clearGutter(GUT); } catch (_) {} }
    const was = B.on;
    Object.assign(B, { on: false, fp: null, doc: null, data: null, busy: false, again: false });
    B.tok++;
    if (IDE.cm) { dropGutter(); IDE.cm.getWrapperElement().classList.remove('gb-on'); }
    if (was && !silent) renderEdChrome();
  }
  async function on(fp) {
    const f = fileOf(fp);
    if (!f || !f.doc) { toast(__('Önce bir metin dosyası aç')); return false; }
    if (B.on) off(true);
    Object.assign(B, { on: true, fp, doc: f.doc, data: null });
    ensureGutter();
    IDE.cm.getWrapperElement().classList.add('gb-on');
    renderEdChrome();
    return load(true);
  }
  function toggle(fp) {
    fp = fp || (IDE.project && ist().file);
    if (!fp) return;
    if (B.on && B.fp === fp) off(); else on(fp);
  }
  function schedule(ms) {
    if (!B.on) return;
    clearTimeout(B.timer);
    B.timer = setTimeout(() => load(false), ms);
  }
  async function load(first) {
    if (!B.on) return false;
    if (B.busy) { B.again = true; return true; }
    const fp = B.fp, doc = B.doc, sent = bufferText(fp), tok = ++B.tok;
    B.busy = true;
    let r;
    try { r = await api.invoke('gitblame:blame', fp, sent); } catch (e) { r = { error: cleanErr(e) }; }
    B.busy = false;
    if (tok !== B.tok || !B.on || B.doc !== doc) return false;
    if (B.again) { B.again = false; schedule(50); }
    if (r.error) { toast(__('Git blame alınamadı'), r.error); off(); return false; }
    if (!r.repo) { toast(__('Git blame alınamadı'), __('Bu dosya bir git deposunda değil.')); off(); return false; }
    if (r.untracked) { toast(__('Git blame alınamadı'), __('Bu dosya git’te takip edilmiyor ya da henüz commit edilmedi.')); off(); return false; }
    if (bufferText(fp) !== sent) { schedule(300); return true; } // edited while git was working
    B.data = r;
    paint(r);
    if (first) toast(__('Git blame açık'), __('{n} commit · üzerine gel: ayrıntı, tıkla: değişiklik', { n: Object.values(r.commits).filter(c => !c.uncommitted).length }));
    return true;
  }
  function tipOf(c) {
    if (c.uncommitted) return __('Henüz commit edilmedi') + '\n' + __('Bu satırlar son commit’ten sonra değişti (kaydedilmemiş değişiklikler de dahil).');
    const body = String(c.body || c.summary || '').split('\n').slice(0, 14).join('\n');
    return `${c.short} · ${c.author}${c.email ? ` <${c.email}>` : ''}\n${fullDate(c.at)}${c.path && B.data && c.path !== B.data.rel ? '\n' + __('O zamanki yolu: {path}', { path: c.path }) : ''}\n\n${body}\n\n${__('Tıkla: bu commit’in bu dosyadaki değişikliği')}`;
  }
  function paint(r) {
    const cm = IDE.cm, doc = B.doc, last = doc.lineCount();
    cm.getWrapperElement().style.setProperty('--gb-lh', cm.defaultTextHeight() + 'px');
    const tips = {};
    cm.operation(() => {
      doc.clearGutter(GUT);
      r.groups.forEach((g, i) => {
        const c = r.commits[g.h]; if (!c) return;
        const age = c.uncommitted ? 0 : Date.now() - c.at;
        const cls = 'gb-m ' + (i % 2 ? 'gb-odd' : 'gb-even') + (c.uncommitted ? ' gb-wip' : age < 7 * 864e5 ? ' gb-r2' : age < 30 * 864e5 ? ' gb-r1' : '');
        const tip = tips[g.h] || (tips[g.h] = tipOf(c));
        for (let k = 0; k < g.n; k++) {
          const ln = g.s - 1 + k; if (ln >= last) break;
          const el = document.createElement('div');
          el.className = cls + (k ? '' : ' gb-first');
          el.dataset.gbh = g.h;
          el.title = tip;
          if (!k) {
            el.innerHTML = c.uncommitted
              ? `<span class="gb-wipt">${esc(__('Henüz commit edilmedi'))}</span>`
              : `<span class="gb-h">${esc(c.hash.slice(0, 7))}</span><span class="gb-a">${isClaude(c) ? '<i class="fa-solid fa-robot"></i>' : ''}${esc(firstName(c.author))}</span><span class="gb-d">${esc(shortDate(c.at))}</span>`;
          }
          doc.setGutterMarker(ln, GUT, el);
        }
      });
    });
  }
  function commitAtLine(line) {
    const r = B.data; if (!r) return null;
    const info = IDE.cm.lineInfo(line), m = info && info.gutterMarkers && info.gutterMarkers[GUT];
    return m && r.commits[m.dataset.gbh] ? r.commits[m.dataset.gbh] : null;
  }
  function openCommit(c) {
    if (!c || !B.fp) return;
    if (c.uncommitted) { if (window.agentApi) agentApi.showDiff({ path: B.fp }); return; }
    openHistory(B.fp, { hash: c.hash, short: c.short, author: c.author, email: c.email, at: c.at, subject: c.summary, body: (c.body || '').split('\n').slice(1).join('\n').trim(), path: c.path, from: c.prevPath && c.prevPath !== c.path ? c.prevPath : '' });
  }

  /* ---------------- hooks into the editor (once IDE.cm exists) ---------------- */
  function hook() {
    if (B.hooked || typeof IDE === 'undefined' || !IDE.cm) return; // IDE: app.js's top-level const (not on window)
    B.hooked = true;
    const cm = IDE.cm;
    cm.on('swapDoc', (_cm, old) => { if (B.on && (old === B.doc || cm.getDoc() !== B.doc)) off(); });
    cm.on('optionChange', (_cm, opt) => { if (opt === 'gutters' && B.on) ensureGutter(); });
    cm.on('changes', () => { if (B.on && cm.getDoc() === B.doc) schedule(1200); });
    cm.on('refresh', () => { if (B.on) cm.getWrapperElement().style.setProperty('--gb-lh', cm.defaultTextHeight() + 'px'); });
    cm.on('gutterClick', (_cm, line, gutter, e) => { if (gutter === GUT && e.button === 0) openCommit(commitAtLine(line)); });
    cm.on('gutterContextMenu', (_cm, line, gutter, e) => { e.preventDefault(); editorMenu(e, gutter === GUT ? commitAtLine(line) : null); });
    cm.on('contextmenu', (_cm, e) => { e.preventDefault(); editorMenu(e, null); });
    // a commit, checkout or pull in a terminal: the column follows
    api.on('ide:fs-changed', ev => { if (B.on && ev && ev.git) schedule(400); });
    $('#ideMenu').addEventListener('click', e => {
      const b = e.target.closest('[data-gbm]'); if (!b) return;
      closeIdeMenu();
      editorMenuAction(b.dataset.gbm);
    });
  }

  /* the editor's own right-click menu: clipboard + git */
  let menuCtx = null;
  function editorMenu(e, commit) {
    const fp = IDE.project && ist().file, f = fp && fileOf(fp);
    if (!f || !f.doc) return;
    IDE.menu = null; // not one of app.js's menus
    menuCtx = { fp, commit };
    const cm = IDE.cm, sel = cm.somethingSelected(), repo = !!(IDE.git && IDE.git.repo);
    const it = (act, icon, label, key, dis) => `<button data-gbm="${act}" role="menuitem"${dis ? ' disabled' : ''}><span class="mi"><i class="mic ${icon}"></i>${esc(label)}</span>${key ? `<code>${esc(key)}</code>` : ''}</button>`;
    const sep = '<div class="sep"></div>';
    let html = it('cut', 'fa-solid fa-scissors', __('Kes'), 'Ctrl+X', !sel) + it('copy', 'fa-regular fa-copy', __('Kopyala'), 'Ctrl+C', !sel) + it('paste', 'fa-regular fa-paste', __('Yapıştır'), 'Ctrl+V')
      + it('all', 'fa-solid fa-object-group', __('Tümünü seç'), 'Ctrl+A');
    if (repo) {
      const onNow = B.on && B.fp === fp;
      html += sep + it('blame', 'fa-solid fa-user-pen', onNow ? __('Git blame’i kapat') : __('Git ile işaretle (blame)'))
        + it('hist', 'fa-solid fa-clock-rotate-left', __('Dosya geçmişi'));
      if (commit) {
        html += sep + `<div class="lbl">${esc(commit.uncommitted ? __('Henüz commit edilmedi') : `${commit.hash.slice(0, 7)} · ${firstName(commit.author)}`)}</div>`
          + it('commit', 'fa-solid fa-code-commit', commit.uncommitted ? __('Değişiklikleri göster') : __('Bu commit’in değişikliği'))
          + (commit.uncommitted ? '' : it('hash', 'fa-solid fa-hashtag', __('Hash’i kopyala')));
      }
    }
    const m = $('#ideMenu');
    m.innerHTML = html;
    m.hidden = false;
    const w = $('#win').getBoundingClientRect();
    m.style.left = Math.max(8, Math.min(e.clientX - w.left, w.width - m.offsetWidth - 8)) + 'px';
    m.style.top = Math.max(44, Math.min(e.clientY - w.top, w.height - m.offsetHeight - 8)) + 'px';
    m.tabIndex = -1; m.focus();
  }
  function editorMenuAction(act) {
    const c = menuCtx; menuCtx = null;
    if (!c) return;
    const cm = IDE.cm;
    if (act === 'cut' || act === 'copy' || act === 'paste') edClip(act);
    else if (act === 'all') { cm.execCommand('selectAll'); cm.focus(); }
    else if (act === 'blame') toggle(c.fp);
    else if (act === 'hist') openHistory(c.fp);
    else if (act === 'commit') openCommit(c.commit);
    else if (act === 'hash' && c.commit) copyText(c.commit.hash, __('Hash kopyalandı'));
  }

  /* ---------------- crumb button and the tree / tab menus (app.js calls these) ---------------- */
  function crumbHtml(key, cur) {
    hook();
    if (!cur || !cur.doc || !(IDE.git && IDE.git.repo)) return '';
    const onNow = B.on && B.fp === key;
    return `<button class="btn ht-btn gb-cbtn${onNow ? ' on' : ''}" data-gbcrumb="blame" aria-pressed="${onNow}" title="${esc(onNow ? __('Git blame’i kapat') : __('Git ile işaretle (blame): her satırı kimin, ne zaman değiştirdiği'))}"><i class="fa-solid fa-user-pen"></i> ${esc(__('Blame'))}</button>`
      + `<button class="btn ht-btn gb-cbtn2" data-gbcrumb="hist" title="${esc(__('Dosya geçmişi'))}" aria-label="${esc(__('Dosya geçmişi'))}"><i class="fa-solid fa-clock-rotate-left"></i></button>`;
  }
  function menuHtml(it, sep, ctx) {
    if (!(IDE.git && IDE.git.repo)) return '';
    const fp = ctx.path;
    if (!fp || (ctx.kind === 'tree' && ctx.dir)) return '';
    const f = fileOf(fp), text = ideCanOpen(fp) && !isImage(fp);
    return sep + (text ? it('gbblame', 'fa-solid fa-user-pen', B.on && B.fp === fp && (!f || f.doc) ? __('Git blame’i kapat') : __('Git ile işaretle (blame)')) : '')
      + it('gbhist', 'fa-solid fa-clock-rotate-left', __('Dosya geçmişi'));
  }
  async function menuAction(act, fp) {
    if (act === 'gbhist') return openHistory(fp);
    if (act === 'gbblame') {
      if (B.on && B.fp === fp) { off(); return; }
      await openFile(fp);
      if (ist().file === fp) on(fp);
    }
  }
  document.addEventListener('click', e => {
    const b = e.target.closest && e.target.closest('[data-gbcrumb]'); if (!b) return;
    const fp = IDE.project && ist().file; if (!fp) return;
    if (b.dataset.gbcrumb === 'blame') toggle(fp); else openHistory(fp);
  });

  /* ---------------- file history window ---------------- */
  function histEl() {
    if (H.el) return H.el;
    const el = document.createElement('div');
    el.className = 'settings-bg gbh-bg';
    el.hidden = true;
    el.innerHTML = `<div class="settings gitwin gbh" role="dialog" aria-modal="true" aria-labelledby="gbhTitle">
      <div class="set-h"><span id="gbhTitle" class="gw-title"></span><span class="gw-acts"><button class="ghost" data-gbh="reload" title="${esc(__('Yenile'))}"><i class="fa-solid fa-arrows-rotate"></i> ${esc(__('Yenile'))}</button><button class="ghost" data-gbh="close">${esc(__('Kapat'))} <i class="fa-solid fa-xmark"></i></button></span></div>
      <div class="gw-main gbh-main"><div class="gbh-side"><div class="gbh-qw"><i class="fa-solid fa-magnifying-glass"></i><input class="gbh-q" type="search" spellcheck="false" placeholder="${esc(__('Ara: özet, yazar ya da hash'))}" aria-label="${esc(__('Commitlerde ara'))}"></div><div class="gw-list gbh-list" role="listbox"></div></div><div class="gw-detail gbh-detail"></div></div>
    </div>`;
    ($('#gitWin') ? $('#gitWin').parentElement : document.body).appendChild(el);
    el.addEventListener('mousedown', e => { if (e.target === el) closeHistory(); });
    el.addEventListener('click', onHistClick);
    el.querySelector('.gbh-q').addEventListener('input', e => { H.q = e.target.value; renderList(); });
    el.querySelector('.gbh-q').addEventListener('keydown', e => {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); stepSel(e.key === 'ArrowDown' ? 1 : -1); }
    });
    el.querySelector('.gbh-list').addEventListener('keydown', e => {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); stepSel(e.key === 'ArrowDown' ? 1 : -1, true); }
    });
    window.addEventListener('keydown', e => {
      if (el.hidden || e.key !== 'Escape' || document.querySelector('.ui-dlg-bg')) return;
      e.preventDefault(); e.stopPropagation(); closeHistory();
    }, true);
    H.el = el;
    return el;
  }
  const visible = () => {
    const q = H.q.trim().toLocaleLowerCase(locale());
    if (!q) return H.commits;
    return H.commits.filter(c => [c.subject, c.body, c.author, c.email, c.hash].some(x => String(x || '').toLocaleLowerCase(locale()).includes(q)));
  };
  function stepSel(d, focusList) {
    const list = visible(); if (!list.length) return;
    const i = H.sel ? list.findIndex(c => c.hash === H.sel.hash) : -1;
    const n = list[Math.max(0, Math.min(list.length - 1, i < 0 ? 0 : i + d))];
    if (n) { select(n); if (focusList) { const b = H.el.querySelector(`[data-gbc="${n.hash}"]`); if (b) b.focus(); } }
  }
  async function openHistory(fp, pick) {
    hook();
    const p = projOfFile(fp);
    if (!p) { toast(__('Dosya geçmişi'), __('Dosya VoxStorm’daki projelerin hiçbirinde değil.')); return; }
    const el = histEl();
    const same = H.fp === fp && H.commits.length;
    Object.assign(H, { fp, pid: p.id, sel: pick || (same ? H.sel : null), view: 'diff', extra: pick || null });
    if (!same) { H.commits = []; H.more = false; H.q = ''; el.querySelector('.gbh-q').value = ''; }
    el.querySelector('#gbhTitle').innerHTML = `<i class="fa-solid fa-clock-rotate-left"></i>${esc(__('Dosya geçmişi'))} <small title="${esc(fp)}">${esc(relOfProject(p, fp))}</small>`;
    el.hidden = false;
    if (same) renderList(true);
    renderDetail();
    if (!same) await loadHistory(false);
    if (H.fp !== fp || el.hidden) return;
    if (!H.sel && H.commits.length) select(H.commits[0]);
    else if (H.sel) { const hit = H.commits.find(c => c.hash === H.sel.hash); if (hit) H.sel = hit; renderList(true); renderDetail(); }
    if (!pick) el.querySelector('.gbh-q').focus();
  }
  const relOfProject = (p, fp) => (normPath(fp).startsWith(normPath(p.path).replace(/[\\/]+$/, '') + SEP) ? fp.slice(p.path.replace(/[\\/]+$/, '').length + 1) : fp);
  function closeHistory() {
    if (!H.el || H.el.hidden) return;
    H.el.hidden = true; H.cm = null;
    H.el.querySelector('.gbh-detail').innerHTML = '';
    H.tok++; H.dtok++;
    if (S.mode === 'ide' && IDE.cm && !IDE.cm.getWrapperElement().hidden) IDE.cm.focus();
  }
  async function loadHistory(more) {
    const fp = H.fp, tok = ++H.tok;
    if (!more) H.el.querySelector('.gbh-list').innerHTML = `<div class="gw-empty"><i class="fa-solid fa-circle-notch fa-spin"></i>${esc(__('Yükleniyor…'))}</div>`;
    let r;
    try { r = await api.invoke('gitblame:history', fp, more ? H.commits.length : 0, 200); } catch (e) { r = { error: cleanErr(e) }; }
    if (tok !== H.tok) return;
    if (r.error) { H.el.querySelector('.gbh-list').innerHTML = `<div class="gw-empty"><i class="fa-solid fa-triangle-exclamation"></i>${esc(r.error)}</div>`; return; }
    if (!r.repo) { H.commits = []; H.more = false; H.el.querySelector('.gbh-list').innerHTML = `<div class="gw-empty"><i class="fa-brands fa-git-alt"></i>${esc(__('Bu dosya bir git deposunda değil.'))}</div>`; return; }
    H.commits = more ? H.commits.concat(r.commits) : r.commits;
    H.more = r.more;
    renderList();
  }
  function renderList(scroll) {
    const box = H.el.querySelector('.gbh-list');
    const list = visible();
    if (!H.commits.length && !H.more) { box.innerHTML = `<div class="gw-empty"><i class="fa-solid fa-code-commit"></i>${esc(__('Bu dosyaya dokunan commit yok.'))}</div>`; return; }
    const st = { A: __('eklendi'), D: __('silindi'), R: __('yeniden adlandırıldı'), C: __('kopyalandı') };
    box.innerHTML = (list.length ? list.map(c => `<button class="gw-c ${H.sel && H.sel.hash === c.hash ? 'on' : ''}" data-gbc="${c.hash}" role="option" aria-selected="${!!(H.sel && H.sel.hash === c.hash)}" title="${esc(c.subject)}">${avatarHTML(c)}<span class="gc-tx"><b>${esc(c.subject)}</b><span>${esc(whoText(c))} · ${esc(shortDate(c.at))} · <code>${esc(c.short)}</code></span></span>${st[c.status] ? `<span class="gchip${c.status === 'D' ? ' bad' : c.status === 'A' ? ' ok' : ''}" title="${esc(c.from ? c.from + ' → ' + c.path : c.path)}">${esc(st[c.status])}</span>` : '<span></span>'}</button>`).join('')
      : `<div class="gw-empty"><i class="fa-solid fa-magnifying-glass"></i>${esc(__('“{q}” ile eşleşen commit yok.', { q: H.q }))}</div>`)
      + (H.more && !H.q.trim() ? `<button class="btn gw-more" data-gbh="more">${esc(__('Daha eski commitler'))}</button>` : '');
    if (scroll) { const on = box.querySelector('.gw-c.on'); if (on) on.scrollIntoView({ block: 'nearest' }); }
  }
  function select(c) {
    H.sel = c; H.view = 'diff';
    renderList(true);
    renderDetail();
  }
  async function renderDetail() {
    const box = H.el.querySelector('.gbh-detail'), c = H.sel;
    H.cm = null;
    if (!c) { box.innerHTML = `<div class="gw-empty"><i class="fa-regular fa-hand-pointer"></i>${esc(__('Soldan bir commit seç.'))}</div>`; return; }
    const claude = c.claude != null ? c.claude : isClaude(c);
    const views = [['diff', 'fa-solid fa-code-compare', __('Bu commit’teki değişiklik')], ['file', 'fa-regular fa-file-code', __('Bu sürümü aç')], ['cmp', 'fa-solid fa-right-left', __('Mevcut ile karşılaştır')]];
    box.innerHTML = `<div class="gw-ch"><h3>${esc(c.subject || '')}</h3>${c.body ? `<pre>${esc(c.body)}</pre>` : ''}
      <div class="gw-meta"><span class="who">${avatarHTML(Object.assign({ claude }, c))}${esc(c.author || '')}</span><span>${esc(fullDate(c.at))}</span><code title="${esc(__('Tam hash: {hash}', { hash: c.hash }))}">${esc(c.short || c.hash.slice(0, 8))}</code>
      ${c.from ? `<span class="gchip" title="${esc(c.from + ' → ' + c.path)}">${esc(__('yeniden adlandırıldı'))}</span>` : ''}${c.path ? `<span class="gbh-path" title="${esc(__('Bu commit’teki yolu'))}">${esc(c.path)}</span>` : ''}</div>
      <div class="gbh-acts"><span class="seg gbh-seg">${views.map(([k, ic, l]) => `<button class="${H.view === k ? 'on' : ''}" data-gbv="${k}" aria-pressed="${H.view === k}"><i class="${ic}"></i> ${esc(l)}</button>`).join('')}</span>
      <span class="gbh-sp"></span><button class="btn" data-gbh="hash" title="${esc(c.hash)}"><i class="fa-regular fa-copy"></i> ${esc(__('Hash’i kopyala'))}</button><button class="btn" data-gbh="commit" title="${esc(__('Commit’in tüm dosyalarını git penceresinde göster'))}"><i class="fa-brands fa-git-alt"></i> ${esc(__('Commit’in tamamı'))}</button></div></div>
      <div class="gbh-body"><div class="gw-empty"><i class="fa-solid fa-circle-notch fa-spin"></i>${esc(__('Yükleniyor…'))}</div></div>`;
    const body = box.querySelector('.gbh-body'), tok = ++H.dtok, fp = H.fp, view = H.view;
    try {
      if (view === 'diff') {
        const r = await api.invoke('gitblame:diff', fp, c.hash, c.path, c.from);
        if (tok !== H.dtok) return;
        body.innerHTML = r.patch.text.trim() ? diffHTML(r.patch) : `<div class="diff-note">${esc(__('Bu commit dosyanın içeriğini değiştirmedi.'))}</div>`;
      } else if (view === 'cmp') {
        const r = await api.invoke('gitblame:compare', fp, c.hash, c.path);
        if (tok !== H.dtok) return;
        const note = (isDirty(fp) ? `<div class="diff-note"><i class="fa-solid fa-circle-info"></i> ${esc(__('Editördeki kaydedilmemiş değişiklikler karşılaştırmaya dahil değil (diskteki dosya ile karşılaştırılıyor).'))}</div>` : '')
          + `<div class="diff-note">${esc(__('{hash} sürümü (−) ile diskteki dosya (+)', { hash: c.short || c.hash.slice(0, 8) }))}</div>`;
        body.innerHTML = note + (r.patch.text.trim() ? diffHTML(r.patch) : `<div class="diff-note">${esc(__('Bu sürüm ile diskteki dosya aynı.'))}</div>`);
      } else {
        const r = await api.invoke('gitblame:fileAt', fp, c.hash, c.path);
        if (tok !== H.dtok) return;
        if (r.binary || r.big) { body.innerHTML = `<div class="diff-note">${esc(r.binary ? __('İkili (binary) dosya.') : __('Dosya çok büyük, gösterilmedi.'))}</div>`; return; }
        body.innerHTML = `<div class="gbh-ro"><i class="fa-solid fa-lock"></i>${esc(__('Salt okunur: {path} · {hash}', { path: r.path || c.path || '', hash: c.short || c.hash.slice(0, 8) }))}</div><div class="gbh-cm"></div>`;
        H.cm = CodeMirror(body.querySelector('.gbh-cm'), {
          value: r.text, mode: MODES[extOf(r.path || fp)] || null, readOnly: true, lineNumbers: true, theme: 'claudelot',
          lineWrapping: !!IDE.ui.wrap, tabSize: 2, styleActiveLine: true,
        });
        requestAnimationFrame(() => { if (H.cm) H.cm.refresh(); });
      }
    } catch (e) { if (tok === H.dtok) body.innerHTML = `<div class="gw-empty"><i class="fa-solid fa-triangle-exclamation"></i>${esc(cleanErr(e))}</div>`; }
  }
  function onHistClick(e) {
    const el = e.target.closest('[data-gbc],[data-gbv],[data-gbh],[data-dffold]'); if (!el) return;
    const d = el.dataset;
    if (d.gbc) { const c = H.commits.find(x => x.hash === d.gbc); if (c) select(c); return; }
    if (d.gbv) { if (H.view !== d.gbv) { H.view = d.gbv; renderDetail(); } return; }
    if (d.dffold !== undefined) { el.parentElement.classList.toggle('fold'); return; }
    if (d.gbh === 'close') closeHistory();
    else if (d.gbh === 'reload') { H.commits = []; loadHistory(false).then(() => { if (H.sel) { const hit = H.commits.find(c => c.hash === H.sel.hash); if (hit) H.sel = hit; } renderList(true); renderDetail(); }); }
    else if (d.gbh === 'more') loadHistory(true);
    else if (d.gbh === 'hash' && H.sel) copyText(H.sel.hash, __('Hash kopyalandı'));
    else if (d.gbh === 'commit' && H.sel) {
      const p = proj(H.pid); if (!p) return;
      const hash = H.sel.hash;
      closeHistory();
      GIT.pid = p.id; GW.view = 'history';
      openGitWin('history', hash);
    }
  }

  /* ---------------- for agents (show_blame) ---------------- */
  async function showBlame({ path: fp, line, by = 'Claude' }) {
    const p = projOfFile(fp);
    if (!p) return { error: __('Dosya VoxStorm’daki projelerin hiçbirinde değil; IDE yalnızca proje dosyalarını açar.') };
    if (!ideCanOpen(fp) || isImage(fp)) return { error: __('Bu dosya metin değil; git blame gösterilemez.') };
    if (S.mode !== 'ide') setMode('ide');
    if (IDE.project !== p.id) switchIdeProject(p.id);
    await openFile(fp, line ? { line } : null);
    if (ist().file !== fp || !fileOf(fp) || !fileOf(fp).doc) return { error: __('Dosya açılamadı.') };
    revealInTree(fp, by);
    if (!(B.on && B.fp === fp)) { const ok = await on(fp); if (!ok || !B.on) return { error: __('Git blame alınamadı: dosya bir git deposunda değil ya da git’te takip edilmiyor.') }; }
    return { ok: true, project: p.name };
  }
  if (window.agentApi) window.agentApi.showBlame = showBlame;

  window.GitBlame = { crumbHtml, menuHtml, menuAction, toggle, on, off, openHistory, closeHistory, showBlame, isOn: fp => B.on && (!fp || B.fp === fp) };
})();
