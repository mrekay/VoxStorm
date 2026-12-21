/* VoxStorm — light editor: a file opened with "VoxStorm ile aç", without a project (src/main/openwith.js).
   Tabs, editing with completion (complete.js), find / replace, save in the file's own encoding and line
   ending. Uses filetypes.js (MODES, fileIcon, langName…), ui.js (dialogs), themes.js. */
/* global api, CodeMirror, Themes, EdComplete, MODES, extOf, baseName, dirOf, langName, fileIcon, cmKeys, keysLabel, uiChoose, uiConfirm, uiAlert */
(() => {
  'use strict';
  const $ = s => document.querySelector(s);
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const errText = e => String((e && e.message) || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
  const inv = async (ch, ...a) => { try { return await api.invoke(ch, ...a); } catch (e) { return { error: errText(e) }; } };
  const ENC = { utf8: 'UTF-8', utf8bom: 'UTF-8 BOM', utf16le: 'UTF-16 LE', utf16be: 'UTF-16 BE', 1254: 'Windows-1254' };
  const same = (a, b) => a.toLowerCase() === b.toLowerCase();
  let files = [], cur = null, cm = null, marks = null, wrap = false;
  const dirty = f => !f.doc.isClean(f.gen);

  /* ---------------- layout ---------------- */
  function build() {
    $('#app').innerHTML = `
      <header class="le-top">
        <i class="fa-solid fa-feather le-ic" title="${esc(__('Hafif düzenleyici: proje açmadan'))}"></i>
        <div class="ide le-tabs" id="leTabs" role="tablist"></div>
        <div class="win-ctl">
          <button class="tb-btn" data-win="min" aria-label="${esc(__('Küçült'))}"><svg width="12" height="12" viewBox="0 0 12 12"><path d="M1 6h10" stroke="currentColor" stroke-width="1.2"/></svg></button>
          <button class="tb-btn" data-win="max" aria-label="${esc(__('Ekranı kapla'))}"><svg width="12" height="12" viewBox="0 0 12 12" fill="none"><rect x="1.5" y="1.5" width="9" height="9" stroke="currentColor" stroke-width="1.2"/></svg></button>
          <button class="tb-btn close" data-win="close" aria-label="${esc(__('Kapat'))}"><svg width="12" height="12" viewBox="0 0 12 12"><path d="M1.5 1.5l9 9M10.5 1.5l-9 9" stroke="currentColor" stroke-width="1.2"/></svg></button>
        </div>
      </header>
      <div class="le-bar">
        <span class="le-path" id="lePath"></span><span class="le-grow"></span>
        <button class="ghost" data-a="save" title="${esc(keysLabel('Ctrl+S'))}"><i class="fa-solid fa-floppy-disk"></i> ${__('Kaydet')}</button>
        <button class="ghost" data-a="find" title="${esc(keysLabel('Ctrl+F'))}"><i class="fa-solid fa-magnifying-glass"></i> ${__('Bul')}</button>
        <button class="ghost" data-a="wrap" id="leWrap"><i class="fa-solid fa-paragraph"></i> ${__('Kaydır')}</button>
        <button class="ghost" data-a="project" id="leProj"></button>
      </div>
      <div class="le-find" id="leFind" hidden>
        <input id="leQ" placeholder="${esc(__('Bul'))}" spellcheck="false" aria-label="${esc(__('Bul'))}"><span class="le-n" id="leN"></span>
        <button class="ghost" data-a="prev" title="Shift+Enter" aria-label="${esc(__('Önceki eşleşme'))}"><i class="fa-solid fa-chevron-up"></i></button>
        <button class="ghost" data-a="next" title="Enter" aria-label="${esc(__('Sonraki eşleşme'))}"><i class="fa-solid fa-chevron-down"></i></button>
        <input id="leR" placeholder="${esc(__('Değiştir'))}" spellcheck="false" aria-label="${esc(__('Değiştir'))}">
        <button class="ghost" data-a="rep1">${__('Değiştir')}</button><button class="ghost" data-a="repAll">${__('Tümünü değiştir')}</button>
        <span class="le-grow"></span><button class="ghost" data-a="findClose" aria-label="${esc(__('Kapat'))}"><i class="fa-solid fa-xmark"></i></button>
      </div>
      <div class="code le-code" id="leCode"></div>
      <footer class="le-st"><span id="lePos"></span><span class="le-grow"></span><span id="leEol"></span><span id="leEnc"></span><span id="leLang"></span></footer>`;
    cm = CodeMirror($('#leCode'), {
      theme: 'claudelot', lineNumbers: true, matchBrackets: true, autoCloseBrackets: true, autoCloseTags: true, continueComments: true, styleActiveLine: true,
      indentUnit: 4, tabSize: 4, value: '',
      extraKeys: cmKeys({
        'Ctrl-S': save, 'Ctrl-F': () => find(true), 'Ctrl-H': () => find(true), 'Ctrl-W': () => close(cur), F3: () => step(1), 'Shift-F3': () => step(-1),
        'Ctrl-/': 'toggleComment', 'Ctrl-7': 'toggleComment', 'Ctrl-D': 'selectNextOccurrence', 'Shift-Alt-Down': 'duplicateLine', 'Alt-Up': 'swapLineUp', 'Alt-Down': 'swapLineDown', 'Shift-Ctrl-K': 'deleteLine',
        Tab: c => { if (!EdComplete.tab(c)) { if (c.somethingSelected()) c.indentSelection('add'); else c.execCommand('insertSoftTab'); } },
        'Shift-Tab': c => { if (!EdComplete.tabBack(c)) c.indentSelection('subtract'); },
      }),
    });
    EdComplete.attach(cm, { file: () => (cur ? cur.path : ''), docs: () => files.map(f => f.doc) });
    cm.on('changes', () => { renderTabs(); report(); });
    cm.on('cursorActivity', status);
  }
  function renderTabs() {
    $('#leTabs').innerHTML = files.map((f, i) => `<div class="etab${f === cur ? ' on' : ''}${dirty(f) ? ' is-dirty' : ''}" title="${esc(f.path)}"><button role="tab" aria-selected="${f === cur}" data-t="${i}">${fileIcon(f.path)}<span class="et-n">${esc(baseName(f.path))}</span></button>`
      + `<button class="tab-x" data-x="${i}" aria-label="${esc(__('{name} dosyasını kapat', { name: baseName(f.path) }))}"><i class="fa-solid fa-xmark"></i><span class="et-dot" aria-hidden="true"></span></button></div>`).join('');
  }
  function status() {
    if (!cur) return;
    const p = cm.getCursor(), n = cm.getSelection().length;
    $('#lePos').textContent = __('Sat {line}, Süt {col}', { line: p.line + 1, col: p.ch + 1 }) + (n ? ' · ' + __('{n} seçili', { n }) : '');
    $('#leEol').textContent = cur.eol === '\r\n' ? 'CRLF' : 'LF';
    $('#leEnc').textContent = ENC[cur.enc];
    $('#leLang').textContent = langName(cur.path);
  }
  const report = () => api.send('light:dirty', files.filter(dirty).length);
  function show(f) {
    cur = f;
    cm.swapDoc(f.doc);
    document.title = baseName(f.path) + ' · VoxStorm';
    $('#lePath').textContent = f.path; $('#lePath').title = f.path;
    $('#leProj').innerHTML = `<i class="fa-solid fa-folder-open"></i> ${f.project ? esc(__('“{name}” projesinde aç', { name: f.project })) : __('Klasörü proje olarak aç')}`;
    renderTabs(); status(); search(); cm.refresh(); cm.focus();
  }

  /* ---------------- files ---------------- */
  async function open(list) {
    for (const p of list) {
      const old = files.find(f => same(f.path, p));
      if (old) { show(old); continue; }
      const r = await inv('light:read', p);
      if (r.error) { await uiAlert({ title: __('Dosya açılamadı'), message: baseName(p), detail: r.error }); continue; }
      const eol = /\r\n/.test(r.text) ? '\r\n' : '\n';
      const doc = CodeMirror.Doc(r.text, MODES[extOf(p)] || null);
      const f = { path: p, doc, gen: doc.changeGeneration(true), eol, enc: r.enc, mtime: r.mtime, project: r.project };
      files.push(f); show(f);
    }
    if (!files.length) api.send('win:close');
  }
  async function save() { return cur ? saveFile(cur) : false; }
  async function saveFile(f) {
    const now = await inv('light:mtime', f.path);
    if (typeof now === 'number' && now && now !== f.mtime && !(await uiConfirm({ title: __('Dosya dışarıda değişmiş'), message: __('{name} başka bir program tarafından değiştirildi. Üzerine yazılsın mı?', { name: baseName(f.path) }), ok: __('Üzerine yaz'), danger: true }))) return false;
    const gen = f.doc.changeGeneration(true), text = f.doc.getValue(f.eol);
    let r = await inv('light:write', f.path, text, f.enc);
    if (r.badEnc) {
      if (!(await uiConfirm({ title: __('Kodlama değişsin mi?'), message: __('Dosyada {enc} ile yazılamayan karakterler var.', { enc: ENC[f.enc] }), ok: __('UTF-8 olarak kaydet') }))) return false;
      f.enc = 'utf8'; r = await inv('light:write', f.path, text, f.enc);
    }
    if (r.error) { await uiAlert({ title: __('Kaydedilemedi'), message: baseName(f.path), detail: r.error }); return false; }
    f.gen = gen; f.mtime = r.mtime;
    renderTabs(); status(); report();
    return true;
  }
  // true: go on (saved, or the changes are given up)
  async function mayDrop(f) {
    if (!dirty(f)) return true;
    show(f);
    const a = await uiChoose({ title: __('Kaydedilmemiş değişiklik'), message: __('{name} kaydedilsin mi?', { name: baseName(f.path) }), icon: 'fa-floppy-disk', radio: true, ok: __('Devam'), choices: [{ value: 'save', label: __('Kaydet'), checked: true }, { value: 'drop', label: __('Kaydetmeden kapat') }] });
    return a && a[0] === 'save' ? saveFile(f) : !!a && a[0] === 'drop';
  }
  async function close(f) {
    if (!f || !(await mayDrop(f))) return;
    const i = files.indexOf(f); if (i < 0) return;
    files.splice(i, 1); report();
    if (!files.length) { api.send('win:close'); return; }
    if (f === cur) show(files[Math.min(i, files.length - 1)]); else renderTabs();
  }
  window.lightMayClose = async () => { for (const f of files.filter(dirty)) if (!(await mayDrop(f))) return false; return true; };
  // changed by another program: reload when there is nothing unsaved here
  async function checkDisk() {
    for (const f of files) {
      const m = await inv('light:mtime', f.path);
      if (typeof m !== 'number' || !m || m === f.mtime || dirty(f)) continue;
      const r = await inv('light:read', f.path); if (r.error || dirty(f)) continue;
      const at = f.doc.getCursor();
      f.doc.setValue(r.text); f.doc.setCursor(at);
      f.gen = f.doc.changeGeneration(true); f.mtime = r.mtime; f.enc = r.enc;
      renderTabs(); report(); if (f === cur) status();
    }
  }

  /* ---------------- find / replace ---------------- */
  const query = () => $('#leQ').value;
  const cursorFor = (q, pos) => cm.getSearchCursor(q, pos, { caseFold: q === q.toLowerCase() });
  function find(on) {
    $('#leFind').hidden = !on;
    if (on) { const s = cm.getSelection(); if (s && !s.includes('\n')) $('#leQ').value = s; $('#leQ').focus(); $('#leQ').select(); } else cm.focus();
    search();
  }
  function search() {
    if (marks) { marks.clear(); marks = null; }
    const q = $('#leFind').hidden ? '' : query();
    let n = 0;
    if (q) { const c = cursorFor(q, { line: 0, ch: 0 }); while (n < 10000 && c.findNext()) n++; marks = cm.showMatchesOnScrollbar(q, q === q.toLowerCase()); }
    $('#leN').textContent = q ? __('{n} eşleşme', { n }) : '';
  }
  function step(d) {
    const q = query(); if (!q) { find(true); return false; }
    let c = cursorFor(q, cm.getCursor(d > 0 ? 'to' : 'from'));
    if (!(d > 0 ? c.findNext() : c.findPrevious())) {
      c = cursorFor(q, d > 0 ? { line: 0, ch: 0 } : { line: cm.lastLine() });
      if (!(d > 0 ? c.findNext() : c.findPrevious())) return false;
    }
    cm.setSelection(c.from(), c.to()); cm.scrollIntoView({ from: c.from(), to: c.to() }, 80);
    return true;
  }
  function replace(all) {
    const q = query(), r = $('#leR').value; if (!q) return;
    if (all) { cm.operation(() => { const c = cursorFor(q, { line: 0, ch: 0 }); while (c.findNext()) c.replace(r); }); search(); return; }
    const s = cm.getSelection();
    if (s && (s === q || (q === q.toLowerCase() && s.toLowerCase() === q))) cm.replaceSelection(r);
    step(1); search();
  }

  /* ---------------- events ---------------- */
  const ACT = {
    save, find: () => find($('#leFind').hidden), findClose: () => find(false), next: () => step(1), prev: () => step(-1), rep1: () => replace(false), repAll: () => replace(true),
    wrap() { wrap = !wrap; cm.setOption('lineWrapping', wrap); $('#leWrap').classList.toggle('on', wrap); },
    async project() { const f = cur; if (!f || !(await mayDrop(f))) return; const r = await inv('light:toProject', f.path); if (r && r.error) uiAlert({ message: r.error }); else { f.gen = f.doc.changeGeneration(true); close(f); } },
  };
  function bind() {
    document.addEventListener('click', e => {
      const w = e.target.closest('[data-win]'); if (w) { api.send('win:' + w.dataset.win); return; }
      const x = e.target.closest('[data-x]'); if (x) { close(files[+x.dataset.x]); return; }
      const t = e.target.closest('[data-t]'); if (t) { show(files[+t.dataset.t]); return; }
      const a = e.target.closest('[data-a]'); if (a) ACT[a.dataset.a]();
    });
    $('#leTabs').addEventListener('auxclick', e => { const t = e.target.closest('.etab'); if (t && e.button === 1) close(files[[...t.parentNode.children].indexOf(t)]); });
    $('#leQ').addEventListener('input', search);
    $('#leFind').addEventListener('keydown', e => {
      if (e.key === 'Escape') { e.preventDefault(); find(false); }
      else if (e.key === 'Enter' && e.target.id === 'leQ') { e.preventDefault(); step(e.shiftKey ? -1 : 1); }
      else if (e.key === 'Enter' && e.target.id === 'leR') { e.preventDefault(); replace(false); }
    });
    document.addEventListener('keydown', e => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Tab' && files.length > 1) { e.preventDefault(); show(files[(files.indexOf(cur) + (e.shiftKey ? -1 : 1) + files.length) % files.length]); }
    }, true);
    window.addEventListener('focus', checkDisk);
  }
  async function init() {
    try {
      const st = ((await api.invoke('config:get')).config || {}).settings || {};
      const own = String(st.skin || '').startsWith('custom:') && (st.customThemes || []).find(t => 'custom:' + t.id === st.skin);
      if (own && window.Themes) Themes.show(own);
      else if (st.skin && st.skin !== 'violet' && !String(st.skin).startsWith('custom:')) document.documentElement.dataset.skin = st.skin;
    } catch (_) {}
    build(); bind();
    let chain = open(await inv('light:ready'));
    api.on('light:open', l => { chain = chain.then(() => open(l)); });
  }
  init();
})();
