/* VoxStorm API mode — the HTTP client's window part (src/main/httpclient.js sends and stores).
   Left: collections and history. Right: request tabs; above the request (query, authorization, headers,
   body, settings), below the response. window.httpMode = { show, hide, agentOpen }.
   Uses globals from app.js / ui.js: S, api, esc, toast, setMode, cleanErr, SHORTCUTS, uiConfirm, uiPrompt. */
(() => {
  'use strict';
  const view = document.getElementById('httpView');
  if (!view) return;
  const q = (s, r = view) => r.querySelector(s), qa = (s, r = view) => [...r.querySelectorAll(s)];
  const inv = (ch, ...a) => api.invoke(ch, ...a);
  const X = { built: false, items: [], envs: [], active: '', history: [], methods: [], tabs: [], cur: '', side: 'col', find: '', closed: {}, ui: { side: 270, split: 46 }, rev: -1 };
  const uid = () => Math.random().toString(36).slice(2, 10);
  const blank = () => ({ method: 'GET', url: '', params: [], headers: [], auth: { type: 'none', user: '', pass: '', token: '', key: '', value: '', in: 'header' }, body: { type: 'none', text: '', ctype: '', form: [], parts: [], file: '' }, opts: { redirect: true, insecure: false, cookies: true, timeout: 60 } });
  const clone = o => JSON.parse(JSON.stringify(o));
  const item = id => X.items.find(i => i.id === id);
  const cur = () => X.tabs.find(t => t.id === X.cur);
  const env = () => X.envs.find(e => e.id === X.active);
  // what counts as a change: empty rows do not
  const sig = r => { const rows = l => l.filter(x => x.k || x.v || x.file).map(x => [x.k, x.v, x.on !== false, x.file || '']); return JSON.stringify([r.method, r.url.trim(), rows(r.params), rows(r.headers), Object.keys(r.auth).sort().map(k => r.auth[k]), r.body.type, r.body.text, r.body.ctype, rows(r.body.form), rows(r.body.parts), r.body.file, r.opts.redirect, r.opts.insecure, r.opts.cookies, +r.opts.timeout]); };
  const dirty = t => { const it = t.itemId && item(t.itemId); return it ? sig(t.req) !== sig(it.req) : !!t.req.url.trim() && !t.sent; };
  const size = n => (n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(1) + ' KB' : (n / 1048576).toFixed(1) + ' MB');
  const dur = ms => (ms < 1000 ? ms + ' ms' : (ms / 1000).toFixed(2) + ' s');
  const mcls = m => 'hm-' + (['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(m) ? m.toLowerCase() : 'etc');
  const mshort = m => ({ DELETE: 'DEL', OPTIONS: 'OPT', PATCH: 'PAT' }[m] || m.slice(0, 4));
  const scls = s => (!s || s >= 500 ? 'bad' : s >= 400 ? 'warn' : s >= 300 ? 'mid' : 'ok');
  const tabName = t => (t.itemId && item(t.itemId) ? item(t.itemId).name : t.name) || t.req.url.replace(/^https?:\/\//, '').replace(/\?.*$/, '') || __('Yeni istek');
  const copy = (s, what) => navigator.clipboard.writeText(s).then(() => toast(__('Kopyalandı'), what || ''));

  /* ---------------- state ---------------- */
  let saveT = 0;
  function saveState(now) {
    clearTimeout(saveT);
    const go = async () => {
      if (!X.built) return;
      X.rev = await inv('http:setState', { tabs: X.tabs.map(t => ({ id: t.id, itemId: t.itemId, name: t.name, req: t.req, sub: t.sub, sent: !!t.sent })), cur: X.cur, side: X.side, closed: X.closed, ui: X.ui });
    };
    if (now) go(); else saveT = setTimeout(go, 500);
  }
  function take(d) { X.items = d.items; X.envs = d.envs; X.active = d.active; }
  async function loadAll() {
    const d = await inv('http:load'), st = d.state || {};
    take(d); X.history = d.history; X.methods = d.methods; X.rev = d.rev;
    X.tabs = (st.tabs || []).map(t => ({ ...t, sub: t.sub || 'params' }));
    X.cur = st.cur || ''; X.side = st.side === 'hist' ? 'hist' : 'col'; X.closed = st.closed || {}; Object.assign(X.ui, st.ui || {});
    if (!X.tabs.length) X.tabs.push({ id: uid(), itemId: '', name: '', req: blank(), sub: 'params' });
    if (!cur()) X.cur = X.tabs[0].id;
  }

  /* ---------------- frame ---------------- */
  let bodyCm = null, resCm = null;
  const VAR_OVERLAY = { token(s) { if (s.match(/^\{\{[^{}]*\}\}/)) return 'http-var'; while (s.next() != null && !s.match('{{', false)); return null; } };
  const ib = (act, icon, tip) => `<button class="ha-ib" data-h="${act}" title="${esc(tip)}"><i class="fa-solid ${icon}"></i></button>`;
  function build() {
    X.built = true;
    view.innerHTML = `
      <aside class="ha-side" id="haSide">
        <div class="ha-seg"><button data-h="side" data-v="col"><i class="fa-solid fa-folder-tree"></i>${__('Koleksiyonlar')}</button><button data-h="side" data-v="hist"><i class="fa-solid fa-clock-rotate-left"></i>${__('Geçmiş')}</button></div>
        <div class="ha-find"><i class="fa-solid fa-magnifying-glass"></i><input id="haFind" placeholder="${esc(__('Ara…'))}" spellcheck="false">${ib('newCol', 'fa-folder-plus', __('Yeni koleksiyon'))}${ib('importMenu', 'fa-file-import', __('İçe aktar (Postman, cURL)'))}${ib('clearHist', 'fa-trash-can', __('Geçmişi temizle'))}</div>
        <div class="ha-list" id="haList"></div>
      </aside>
      <div class="ha-vs" id="haVs"></div>
      <div class="ha-main">
        <div class="ha-top"><div class="ha-tabs" id="haTabs" role="tablist"></div>${ib('new', 'fa-plus', __('Yeni istek (Ctrl+Alt+N)'))}<span class="ha-grow"></span>
          <select id="haEnv" title="${esc(__('Ortam: {{değişken}}ler buradan doldurulur'))}"></select>${ib('envs', 'fa-sliders', __('Ortamlar ve değişkenler'))}</div>
        <form class="ha-url" id="haUrlRow"><select id="haMethod" aria-label="${esc(__('Yöntem'))}"></select><input id="haUrl" data-var spellcheck="false" autocomplete="off" placeholder="${esc(__('https://… ya da {{base_url}}/yol; cURL komutu da yapıştırabilirsin'))}">
          <button class="btn primary" id="haSend"></button><button type="button" class="btn" data-h="save" title="${esc(__('Kaydet (Ctrl+S)'))}"><i class="fa-solid fa-floppy-disk"></i> ${__('Kaydet')}</button>${ib('more', 'fa-ellipsis', __('Diğer'))}</form>
        <div class="ha-req" id="haReq"><div class="ha-subs" id="haSubs"></div><div class="ha-pane" id="haPane"></div><div class="ha-cm" id="haBody" hidden></div></div>
        <div class="ha-hs" id="haHs"></div>
        <div class="ha-res" id="haRes"><div class="ha-subs" id="haResBar"></div><div class="ha-pane" id="haResPane"></div><div class="ha-cm" id="haResBody" hidden></div></div>
      </div>
      <div class="db-ctx" id="haCtx" hidden></div><div class="db-ctx ha-vars" id="haVars" hidden></div><div class="db-modal" id="haModal" hidden></div>`;
    const o = { theme: 'claudelot', lineNumbers: true, matchBrackets: true, autoCloseBrackets: true, lineWrapping: true, tabSize: 2, indentUnit: 2, foldGutter: true, gutters: ['CodeMirror-linenumbers', 'CodeMirror-foldgutter'] };
    bodyCm = CodeMirror(q('#haBody'), o); bodyCm.addOverlay(VAR_OVERLAY);
    resCm = CodeMirror(q('#haResBody'), { ...o, readOnly: true });
    bodyCm.on('change', (_c, e) => { const t = cur(); if (!t || e.origin === 'setValue') return; t.req.body.text = bodyCm.getValue(); touched(); });
    q('#haMethod').innerHTML = X.methods.map(m => `<option>${m}</option>`).join('');
    wire(); applyUi();
  }
  function applyUi() { q('#haSide').style.width = X.ui.side + 'px'; q('#haReq').style.flexBasis = X.ui.split + '%'; }

  /* ---------------- left ---------------- */
  function renderSide() {
    qa('.ha-seg button').forEach(b => b.classList.toggle('on', b.dataset.v === X.side));
    q('[data-h=newCol]').hidden = q('[data-h=importMenu]').hidden = X.side !== 'col'; q('[data-h=clearHist]').hidden = X.side !== 'hist' || !X.history.length;
    const f = X.find.trim().toLocaleLowerCase('tr'), hit = s => String(s).toLocaleLowerCase('tr').includes(f), on = (cur() || {}).itemId;
    let h = '';
    if (X.side === 'hist') {
      let day = '';
      for (const e of X.history) {
        if (f && !hit(e.url + ' ' + e.name)) continue;
        const d = new Date(e.at), k = d.toLocaleDateString(); if (k !== day) { day = k; h += `<div class="ha-day">${esc(k === new Date().toLocaleDateString() ? __('Bugün') : k)}</div>`; }
        h += `<div class="ha-it" data-hist="${e.id}" title="${esc(e.url)}"><b class="ha-m ${mcls(e.method)}">${esc(mshort(e.method))}</b><span class="ha-n">${esc(e.name || e.url.replace(/^https?:\/\//, ''))}</span>${e.by ? `<span class="ha-by">${esc(e.by)}</span>` : ''}<span class="ha-st ${scls(e.status)}">${e.status || '!'}</span><small>${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</small></div>`;
      }
      if (!h) h = `<div class="ha-empty"><i class="fa-solid fa-clock-rotate-left"></i>${f ? __('Eşleşen yok.') : __('Gönderdiğin istekler burada görünür.')}</div>`;
    } else {
      const shows = i => !f || (i.type === 'folder' ? hit(i.name) || X.items.some(c => c.parent === i.id && shows(c)) : hit(i.name + ' ' + i.req.url));
      const walk = (pid, lvl, all) => X.items.filter(i => i.parent === pid).sort((a, b) => (a.type === b.type ? 0 : a.type === 'folder' ? -1 : 1)).map(i => {
        if (!all && !shows(i)) return '';
        const pad = `style="padding-left:${8 + lvl * 14}px"`;
        if (i.type === 'req') return `<div class="ha-it${i.id === on ? ' on' : ''}" data-it="${i.id}" draggable="true" tabindex="-1" ${pad} title="${esc(i.req.url)}"><b class="ha-m ${mcls(i.req.method)}">${esc(mshort(i.req.method))}</b><span class="ha-n">${esc(i.name)}</span>${i.by ? `<span class="ha-by" title="${esc(__('{agent} kaydetti', { agent: i.by }))}"><i class="fa-solid fa-robot"></i></span>` : ''}<button class="ha-ib sm" data-menu="${i.id}" aria-label="${esc(__('Menü'))}"><i class="fa-solid fa-ellipsis"></i></button></div>`;
        const open = f || !X.closed[i.id], n = X.items.filter(c => c.parent === i.id).length;
        return `<div class="ha-it dir" data-it="${i.id}" draggable="true" tabindex="-1" ${pad}><i class="fa-solid fa-chevron-${open ? 'down' : 'right'} ha-car"></i><i class="fa-solid ${lvl ? 'fa-folder' : 'fa-box-archive'} ha-dir"></i><span class="ha-n">${esc(i.name)}</span><small>${n || ''}</small><button class="ha-ib sm" data-menu="${i.id}" aria-label="${esc(__('Menü'))}"><i class="fa-solid fa-ellipsis"></i></button></div>` + (open ? walk(i.id, lvl + 1, all || (f && hit(i.name))) : '');
      }).join('');
      h = walk('', 0, false) || `<div class="ha-empty"><i class="fa-solid fa-box-archive"></i>${f ? __('Eşleşen yok.') : `${__('Henüz koleksiyon yok. İsteğini Kaydet ile sakla ya da Postman’dan getir.')}<button class="btn" data-h="importPm"><i class="fa-solid fa-file-import"></i> ${__('Postman’dan içe aktar')}</button>`}</div>`;
    }
    const l = q('#haList'), top = l.scrollTop; l.innerHTML = h; l.scrollTop = top;
  }

  /* ---------------- tabs, request ---------------- */
  function renderTabs() {
    q('#haTabs').innerHTML = X.tabs.map(t => `<div class="ha-tab${t.id === X.cur ? ' on' : ''}" data-tab="${t.id}" role="tab" aria-selected="${t.id === X.cur}" title="${esc(t.req.method + ' ' + t.req.url)}"><b class="ha-m ${mcls(t.req.method)}">${esc(mshort(t.req.method))}</b><span class="ha-n">${esc(tabName(t))}</span>${t.busy ? '<i class="fa-solid fa-circle-notch fa-spin"></i>' : dirty(t) ? '<i class="fa-solid fa-circle ha-dot"></i>' : ''}<button class="ha-ib sm" data-close="${t.id}" aria-label="${esc(__('Kapat'))}"><i class="fa-solid fa-xmark"></i></button></div>`).join('');
    const on = q('.ha-tab.on'); if (on) on.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
  function renderEnv() {
    q('#haEnv').innerHTML = `<option value="">${esc(__('Ortam yok'))}</option>` + X.envs.map(e => `<option value="${e.id}"${e.id === X.active ? ' selected' : ''}>${esc(e.name)}</option>`).join('');
  }
  const touched = () => { renderTabs(); renderSubs(); saveState(); };
  const SUBS = [['params', __('Parametreler')], ['auth', __('Yetki')], ['headers', __('Başlıklar')], ['body', __('Gövde')], ['opts', __('Ayarlar')]];
  function renderSubs() {
    const t = cur(), r = t.req, n = { params: r.params.filter(x => x.on !== false && x.k).length, headers: r.headers.filter(x => x.on !== false && x.k).length, auth: r.auth.type !== 'none' ? '•' : 0, body: r.body.type !== 'none' ? '•' : 0 };
    q('#haSubs').innerHTML = SUBS.map(([k, l]) => `<button data-h="sub" data-v="${k}" class="${t.sub === k ? 'on' : ''}">${esc(l)}${n[k] ? ` <span>${n[k]}</span>` : ''}</button>`).join('') + (t.sub === 'body' && r.body.type === 'json' ? `<span class="ha-grow"></span><button data-h="beautify"><i class="fa-solid fa-wand-magic-sparkles"></i> ${__('Düzenle')}</button>` : '');
  }
  function renderUrl() {
    const t = cur(), m = q('#haMethod');
    if (![...m.options].some(o => o.value === t.req.method)) m.add(new Option(t.req.method));
    m.value = t.req.method; m.className = mcls(t.req.method);
    const u = q('#haUrl'); if (u.value !== t.req.url) u.value = t.req.url;
    const s = q('#haSend'); s.classList.toggle('stop', !!t.busy); s.innerHTML = t.busy ? `<i class="fa-solid fa-stop"></i> ${__('Durdur')}` : `<i class="fa-solid fa-paper-plane"></i> ${__('Gönder')}`;
  }
  const kvRow = (x, o) => `<div class="ha-kv${x ? '' : ' new'}"><input type="checkbox"${!x || x.on !== false ? ' checked' : ''} aria-label="${esc(__('Kullan'))}"><input data-k data-var spellcheck="false" placeholder="${esc(o.key || __('Ad'))}"${o.list ? ' list="haHeads"' : ''} value="${esc(x ? x.k : '')}">${x && x.file != null ? `<button type="button" class="ha-file" data-pick><i class="fa-solid fa-file"></i> <span>${esc(x.file ? x.file.split(/[\\/]/).pop() : __('Dosya seç…'))}</span></button>` : `<input data-v data-var spellcheck="false" placeholder="${esc(__('Değer'))}" value="${esc(x ? x.v : '')}">`}${o.file ? `<button type="button" class="ha-ib sm" data-kind title="${esc(__('Metin / dosya'))}"><i class="fa-solid ${x && x.file != null ? 'fa-font' : 'fa-paperclip'}"></i></button>` : ''}<button type="button" class="ha-ib sm" data-del aria-label="${esc(__('Sil'))}"><i class="fa-solid fa-xmark"></i></button></div>`;
  // rows are edited in place in `list`; the empty last row becomes a real one when typed in
  function kv(el, list, o, changed) {
    const draw = () => { el.innerHTML = list.map(x => kvRow(x, o)).join('') + kvRow(null, o); };
    const at = n => [...el.children].indexOf(n.closest('.ha-kv'));
    draw();
    el.oninput = e => {
      const i = at(e.target), row = e.target.closest('.ha-kv');
      if (i >= list.length) { if (e.target.type === 'checkbox') return; list.push({ k: '', v: '', on: true }); row.classList.remove('new'); el.insertAdjacentHTML('beforeend', kvRow(null, o)); }
      const x = list[i];
      if (e.target.type === 'checkbox') x.on = e.target.checked; else if (e.target.dataset.k != null) x.k = e.target.value; else x.v = e.target.value;
      changed();
    };
    el.onclick = async e => {
      const b = e.target.closest('button'); if (!b) return; const i = at(b), x = list[i];
      if (b.dataset.del != null) { if (!x) return; list.splice(i, 1); draw(); changed(); }
      else if (b.dataset.kind != null) { if (!x) list.push({ k: '', v: '', on: true, file: '' }); else if (x.file != null) delete x.file; else x.file = ''; draw(); changed(); }
      else if (b.dataset.pick != null) { const f = await inv('http:pickFile'); if (f) { x.file = f; if (el.isConnected) draw(); changed(); } }
    };
  }
  /* the address is what is sent; the query table mirrors it and also keeps the switched-off rows */
  const dq = s => { try { return decodeURIComponent(s.replace(/\+/g, ' ')); } catch (_) { return s; } };
  const eq = (s, key) => s.split(/(\{\{[^{}]*\}\})/).map((p, i) => (i % 2 ? p : p.replace(key ? /[%&#+=\s]/g : /[%&#+\s]/g, c => encodeURIComponent(c)))).join('');
  function urlToParams(r) {
    const [, qs] = /^[^?#]*\??([^#]*)/.exec(r.url), found = qs.split('&').filter(Boolean).map(p => { const i = p.indexOf('='); return { k: dq(i < 0 ? p : p.slice(0, i)), v: i < 0 ? '' : dq(p.slice(i + 1)), on: true }; });
    r.params.forEach((x, i) => { if (x.on === false) found.splice(Math.min(i, found.length), 0, x); });
    r.params = found;
  }
  function paramsToUrl(r) {
    const [, base, , hash] = /^([^?#]*)(\?[^#]*)?(#.*)?$/.exec(r.url) || [0, r.url, '', ''];
    const qs = r.params.filter(x => x.on !== false && (x.k || x.v)).map(x => eq(x.k, true) + (x.v ? '=' + eq(x.v) : '')).join('&');
    r.url = base + (qs ? '?' + qs : '') + (hash || '');
  }
  const field = (l, html, cls = '') => `<label class="db-f ${cls}"><span>${esc(l)}</span>${html}</label>`;
  const inp = (k, v, o = {}) => `<input data-a="${k}" data-var spellcheck="false" autocomplete="off"${o.secret ? ` type="password"` : ''}${o.ph ? ` placeholder="${esc(o.ph)}"` : ''} value="${esc(v)}">`;
  const secretInp = (k, v) => `<div class="ha-sec">${inp(k, v, { secret: !/^\{\{/.test(v) })}<button type="button" class="ha-ib sm" data-h="eye" title="${esc(__('Göster / gizle'))}"><i class="fa-solid fa-eye"></i></button></div>`;
  const BODY = [['none', __('Yok')], ['json', 'JSON'], ['text', __('Metin')], ['form', 'x-www-form-urlencoded'], ['multipart', 'form-data'], ['file', __('Dosya')]];
  function renderPane() {
    const t = cur(), r = t.req, el = q('#haPane'), cm = q('#haBody');
    renderSubs(); el.oninput = el.onclick = el.onchange = null; el.innerHTML = '';
    const code = t.sub === 'body' && (r.body.type === 'json' || r.body.type === 'text');
    cm.hidden = !code; el.classList.toggle('short', code);
    if (t.sub === 'params' || t.sub === 'headers') {
      el.innerHTML = '<div class="ha-kvs"></div>' + (t.sub === 'headers' ? '<datalist id="haHeads">' + ['Accept', 'Accept-Language', 'Authorization', 'Cache-Control', 'Content-Type', 'Cookie', 'If-None-Match', 'Origin', 'Referer', 'User-Agent', 'X-Api-Key', 'X-Requested-With'].map(h => `<option>${h}</option>`).join('') + '</datalist>' : '');
      if (t.sub === 'params') kv(el.firstChild, r.params, {}, () => { paramsToUrl(r); renderUrl(); touched(); }); else kv(el.firstChild, r.headers, { list: true }, touched);
    } else if (t.sub === 'auth') {
      const a = r.auth;
      el.innerHTML = `<div class="ha-form">${field(__('Tür'), `<select data-a="type">${[['none', __('Yok')], ['bearer', 'Bearer'], ['basic', 'Basic'], ['apikey', __('API anahtarı')]].map(([v, l]) => `<option value="${v}"${a.type === v ? ' selected' : ''}>${esc(l)}</option>`).join('')}</select>`)}
        ${a.type === 'bearer' ? field(__('Belirteç'), secretInp('token', a.token)) : a.type === 'basic' ? field(__('Kullanıcı adı'), inp('user', a.user)) + field(__('Parola'), secretInp('pass', a.pass)) : a.type === 'apikey' ? field(__('Ad'), inp('key', a.key, { ph: 'X-Api-Key' })) + field(__('Değer'), secretInp('value', a.value)) + field(__('Yeri'), `<select data-a="in"><option value="header">${esc(__('Başlık'))}</option><option value="query"${a.in === 'query' ? ' selected' : ''}>${esc(__('Sorgu parametresi'))}</option></select>`) : ''}
        ${a.type === 'none' ? '' : `<p class="db-note"><i class="fa-solid fa-lock"></i><span>${__('Bu bilgiler bilgisayarında şifreli saklanır ve Claude’a gösterilmez. Birkaç istekte kullanacaksan gizli bir ortam değişkeni yap: {{token}}')}</span></p>`}</div>`;
      el.oninput = e => { const k = e.target.dataset.a; if (!k) return; a[k] = e.target.value; if (k === 'type') renderPane(); touched(); };
    } else if (t.sub === 'body') {
      const b = r.body;
      el.innerHTML = `<div class="ha-radios">${BODY.map(([v, l]) => `<label><input type="radio" name="haBt" value="${v}"${b.type === v ? ' checked' : ''}> ${esc(l)}</label>`).join('')}${b.type === 'text' ? `<input data-ct spellcheck="false" placeholder="text/plain" title="Content-Type" value="${esc(b.ctype)}">` : ''}</div>`
        + (b.type === 'form' || b.type === 'multipart' ? '<div class="ha-kvs"></div>' : b.type === 'file' ? `<button type="button" class="ha-file big" data-pf><i class="fa-solid fa-file"></i> <span>${esc(b.file || __('Dosya seç…'))}</span></button>` : b.type === 'none' ? `<div class="ha-empty">${__('Bu istek gövdesiz gönderilir.')}</div>` : '');
      q('.ha-radios', el).onchange = e => { if (e.target.name !== 'haBt') return; b.type = e.target.value; if (b.type !== 'none' && r.method === 'GET') { r.method = 'POST'; renderUrl(); } renderPane(); touched(); };
      q('.ha-radios', el).oninput = e => { if (e.target.dataset.ct != null) { b.ctype = e.target.value; touched(); } };
      if (b.type === 'form') kv(q('.ha-kvs', el), b.form, {}, touched);
      if (b.type === 'multipart') kv(q('.ha-kvs', el), b.parts, { file: true }, touched);
      const pf = q('[data-pf]', el); if (pf) pf.onclick = async () => { const f = await inv('http:pickFile'); if (f) { b.file = f; if (cur() === t) renderPane(); touched(); } };
      if (code) {
        if (!t.doc) t.doc = CodeMirror.Doc(b.text, null);
        if (bodyCm.getDoc() !== t.doc) bodyCm.swapDoc(t.doc);
        bodyCm.setOption('mode', b.type === 'json' ? { name: 'javascript', json: true } : /xml|html/.test(b.ctype) ? 'xml' : null);
        requestAnimationFrame(() => bodyCm.refresh());
      }
    } else {
      const o = r.opts, chk = (k, l, d) => `<label class="ha-chk"><input type="checkbox" data-o="${k}"${o[k] ? ' checked' : ''}><span><b>${esc(l)}</b><small>${esc(d)}</small></span></label>`;
      el.innerHTML = `<div class="ha-form">${chk('redirect', __('Yönlendirmeleri izle'), __('301, 302, 307… yanıtlarında yeni adrese gider.'))}${chk('cookies', __('Çerezleri kullan'), __('Sunucunun verdiği çerezler VoxStorm açık kaldıkça sonraki isteklere eklenir.'))}${chk('insecure', __('TLS sertifikasını doğrulama'), __('Yalnızca kendi imzaladığın sertifikalı geliştirme sunucuları için.'))}
        ${field(__('Zaman aşımı (sn)'), `<input type="number" min="1" max="900" data-o="timeout" value="${esc(o.timeout)}">`)}<div><button type="button" class="btn" data-h="clearCookies"><i class="fa-solid fa-cookie-bite"></i> ${__('Tüm çerezleri sil')}</button></div></div>`;
      el.oninput = e => { const k = e.target.dataset.o; if (!k) return; o[k] = e.target.type === 'checkbox' ? e.target.checked : Number(e.target.value) || 60; touched(); };
    }
  }

  /* ---------------- response ---------------- */
  // indents JSON without parsing it: big numbers, key order and {{variables}} stay as they are
  function pretty(s) {
    let out = '', ind = 0, i = 0; const nl = () => '\n' + '  '.repeat(ind);
    while (i < s.length) {
      const c = s[i];
      if (c === '"') { let j = i + 1; while (j < s.length && s[j] !== '"') j += s[j] === '\\' ? 2 : 1; out += s.slice(i, j + 1); i = j + 1; continue; }
      if (c === '{' && s[i + 1] === '{') { const j = s.indexOf('}}', i); if (j > 0 && !/["\n]/.test(s.slice(i, j))) { out += s.slice(i, j + 2); i = j + 2; continue; } }
      if (c === '{' || c === '[') { const m = /^\s*[}\]]/.exec(s.slice(i + 1, i + 200)); if (m) { out += c + m[0].trim(); i += 1 + m[0].length; continue; } ind++; out += c + nl(); }
      else if (c === '}' || c === ']') { ind = Math.max(0, ind - 1); out += nl() + c; }
      else if (c === ',') out += c + nl(); else if (c === ':') out += ': '; else if (!/\s/.test(c)) out += c;
      i++;
    }
    return out;
  }
  const isJson = r => /json/i.test(r.type) || /^\s*[[{]/.test(r.text.slice(0, 200)) && (() => { try { JSON.parse(r.text); return true; } catch (_) { return false; } })();
  function renderRes() {
    const t = cur(), r = t.res, bar = q('#haResBar'), el = q('#haResPane'), cm = q('#haResBody');
    cm.hidden = true; el.innerHTML = ''; el.hidden = false; renderUrl();
    if (t.busy) { bar.innerHTML = `<b class="ha-rt">${__('Yanıt')}</b>`; el.innerHTML = `<div class="ha-empty"><i class="fa-solid fa-circle-notch fa-spin"></i>${__('Gönderiliyor…')}</div>`; return; }
    if (!r) { bar.innerHTML = `<b class="ha-rt">${__('Yanıt')}</b>`; el.innerHTML = `<div class="ha-empty"><i class="fa-solid fa-paper-plane"></i>${__('Gönder’e bas ya da Ctrl+Enter; yanıt burada görünür.')}</div>`; return; }
    if (r.error) { bar.innerHTML = `<b class="ha-rt">${__('Yanıt')}</b>`; el.innerHTML = `<div class="ha-err"><i class="fa-solid fa-${r.cancelled ? 'ban' : 'triangle-exclamation'}"></i><span>${esc(r.error)}</span></div>`; return; }
    const json = r.text != null && isJson(r), html = r.text != null && /html/i.test(r.type);
    const tabs = [...(json ? [['pretty', __('Düzenli')]] : []), ...(html ? [['view', __('Önizleme')]] : []), ...(r.image ? [['image', __('Resim')]] : []), ['raw', __('Ham')], ['heads', `${__('Başlıklar')} <span>${r.headers.length}</span>`], ['sent', __('Giden')]];
    if (!tabs.some(x => x[0] === t.rsub)) t.rsub = tabs[0][0] === 'view' ? 'raw' : tabs[0][0];
    bar.innerHTML = tabs.map(([k, l]) => `<button data-h="rsub" data-v="${k}" class="${t.rsub === k ? 'on' : ''}">${l}</button>`).join('')
      + `<span class="ha-grow"></span>${t.rsub === 'pretty' || t.rsub === 'raw' ? `<input id="haResFind" placeholder="${esc(__('Yanıtta ara'))}" spellcheck="false">` : ''}<span class="ha-st ${scls(r.status)}">${r.status} ${esc(r.statusText || '')}</span><span class="ha-meta" title="${esc(__('İlk bayt: {t}', { t: dur(r.ttfb) }))}">${dur(r.ms)}</span><span class="ha-meta" title="${esc(__('Ağdan gelen: {n}', { n: size(r.wire) }))}">${size(r.size)}</span>${ib('copyRes', 'fa-copy', __('Yanıtı kopyala'))}${ib('saveRes', 'fa-download', __('Yanıtı dosyaya kaydet'))}`;
    if (t.rsub === 'heads' || t.rsub === 'sent') {
      const rows = l => `<table class="ha-ht">${l.map(([k, v]) => `<tr><th>${esc(k)}</th><td>${esc(v)}</td></tr>`).join('')}</table>`;
      el.innerHTML = t.rsub === 'heads' ? rows(r.headers) : `${r.hops.map(h => `<p class="ha-hop"><span class="ha-st mid">${h.status}</span> → ${esc(h.url)}</p>`).join('')}<p class="ha-hop"><b class="ha-m ${mcls(r.sent.method)}">${esc(r.sent.method)}</b> ${esc(r.url)}</p>${rows(r.sent.headers)}`;
    } else if (t.rsub === 'image') el.innerHTML = `<div class="ha-img"><img alt="" src="${r.image}"></div>`;
    else if (t.rsub === 'view') { const f = document.createElement('iframe'); f.className = 'ha-frame'; f.setAttribute('sandbox', ''); f.srcdoc = r.text; el.appendChild(f); }
    else if (r.text == null || !r.text) el.innerHTML = `<div class="ha-empty">${r.size ? `<i class="fa-solid fa-file"></i>${esc(__('İkili yanıt ({type}, {size}). Sağ üstten dosyaya kaydedebilirsin.', { type: r.type || '?', size: size(r.size) }))}` : __('Yanıt gövdesi boş.')}</div>`;
    else {
      el.hidden = !(r.cut || r.textCut); if (!el.hidden) { el.innerHTML = `<p class="db-note warn"><i class="fa-solid fa-scissors"></i><span>${__('Yanıt çok büyük; yalnızca başı gösteriliyor. Dosyaya kaydedersen daha fazlasını alırsın.')}</span></p>`; el.classList.add('short'); }
      cm.hidden = false;
      const text = t.rsub === 'pretty' ? (t.pretty = t.pretty || pretty(r.text)) : r.text;
      const long = text.length > 5e5 && text.split('\n', 50).some(l => l.length > 20000);
      resCm.setOption('mode', long ? null : json ? { name: 'javascript', json: true } : html ? 'htmlmixed' : /xml/i.test(r.type) ? 'xml' : /css/i.test(r.type) ? 'css' : /javascript/i.test(r.type) ? 'javascript' : null);
      resCm.setValue(text); requestAnimationFrame(() => resCm.refresh());
    }
    el.classList.toggle('short', !cm.hidden);
  }
  function findRes(v, back) {
    if (!v) return;
    const c = resCm.getSearchCursor(v, resCm.getCursor(back ? 'from' : 'to'), { caseFold: true });
    if (!c.find(back)) { const d = resCm.getSearchCursor(v, back ? CodeMirror.Pos(resCm.lastLine()) : CodeMirror.Pos(0, 0), { caseFold: true }); if (!d.find(back)) { q('#haResFind').classList.add('none'); return; } resCm.setSelection(d.from(), d.to()); resCm.scrollIntoView({ from: d.from(), to: d.to() }, 60); return; }
    resCm.setSelection(c.from(), c.to()); resCm.scrollIntoView({ from: c.from(), to: c.to() }, 60);
  }
  const renderTab = () => { renderTabs(); renderUrl(); renderPane(); renderRes(); };
  const renderAllHttp = () => { renderSide(); renderEnv(); renderTab(); };

  /* ---------------- actions ---------------- */
  function openTab(o) { const t = { id: uid(), itemId: '', name: '', sub: 'params', ...o, req: Object.assign(blank(), clone(o.req || {})) }; if (!o.sub) t.sub = t.req.body.type !== 'none' ? 'body' : 'params'; urlToParams(t.req); const c = cur(); if (c && !c.itemId && !c.req.url && !c.busy && !c.res && !c.req.headers.length && c.req.body.type === 'none') X.tabs.splice(X.tabs.indexOf(c), 1, t); else X.tabs.push(t); X.cur = t.id; renderSide(); renderTab(); saveState(); return t; }
  function go(id) { X.cur = id; hideVars(); renderSide(); renderTab(); saveState(); }
  function openItem(id) { const t = X.tabs.find(x => x.itemId === id); if (t) return go(t.id); openTab({ itemId: id, req: item(id).req }); }
  async function closeTab(id) {
    const t = X.tabs.find(x => x.id === id); if (!t) return;
    if (dirty(t) && !(await uiConfirm({ title: __('Kaydedilmemiş değişiklik'), message: __('“{name}” kaydedilmeden kapatılsın mı?', { name: tabName(t) }), ok: __('Kaydetmeden kapat'), danger: true }))) return;
    if (t.busy) inv('http:cancel', t.busy);
    const i = X.tabs.indexOf(t); if (i < 0) return; X.tabs.splice(i, 1);
    if (!X.tabs.length) X.tabs.push({ id: uid(), itemId: '', name: '', req: blank(), sub: 'params' });
    if (X.cur === id) go((X.tabs[i] || X.tabs[i - 1] || X.tabs[0]).id); else { renderTabs(); saveState(); }
  }
  async function sendReq() {
    const t = cur();
    if (t.busy) { inv('http:cancel', t.busy); return; }
    if (!t.req.url.trim()) { q('#haUrl').focus(); return; }
    t.busy = uid(); t.pretty = null; renderTabs(); renderRes();
    let r; try { r = await inv('http:send', t.req, { sendId: t.busy, name: t.itemId && item(t.itemId) ? item(t.itemId).name : '', itemId: t.itemId }); } catch (e) { r = { error: cleanErr(e) }; }
    t.busy = ''; t.res = r; t.sent = true; renderTabs(); if (cur() === t) renderRes(); saveState();
  }
  const folders = () => { const out = [], walk = (p, pre) => X.items.filter(i => i.type === 'folder' && i.parent === p).forEach(i => { out.push([i.id, pre + i.name]); walk(i.id, pre + i.name + ' / '); }); walk('', ''); return out; };
  async function save(as) {
    const t = cur(), it = t.itemId && item(t.itemId);
    if (it && !as) { await inv('http:saveItem', { id: it.id, req: t.req }); renderTabs(); toast(__('İstek kaydedildi'), it.name); return; }
    const fs = folders(), r = await modal({
      title: __('İsteği kaydet'), icon: 'fa-floppy-disk', ok: __('Kaydet'),
      body: `${field(__('Ad'), `<input name="name" value="${esc(tabName(t))}">`)}${field(__('Koleksiyon / klasör'), `<select name="parent">${fs.map(([id, n]) => `<option value="${id}"${it && it.parent === id || X.lastParent === id ? ' selected' : ''}>${esc(n)}</option>`).join('')}<option value="+"${fs.length ? '' : ' selected'}>${esc(__('+ Yeni koleksiyon'))}</option></select>`)}<div data-newcol${fs.length ? ' hidden' : ''}>${field(__('Yeni koleksiyonun adı'), `<input name="col" value="${esc(__('Koleksiyonum'))}">`)}</div>`,
      open: f => { f.elements.parent.onchange = () => { q('[data-newcol]', f).hidden = f.elements.parent.value !== '+'; }; },
    });
    if (!r) return;
    const parent = r.parent === '+' ? (await inv('http:saveItem', { type: 'folder', name: r.col, parent: '' })).id : r.parent;
    const n = await inv('http:saveItem', { type: 'req', name: r.name, parent, req: t.req });
    X.lastParent = parent; t.itemId = n.id; X.side = 'col'; for (let p = parent; p && item(p); p = item(p).parent) delete X.closed[p];
    renderSide(); renderTabs(); saveState();
  }
  async function pasteCurl(text) {
    const r = await inv('http:parseCurl', text);
    if (r.error) { toast(__('cURL okunamadı'), r.error); return; }
    openTab({ req: r.req }); toast(__('cURL komutu isteğe çevrildi'), r.req.method + ' ' + r.req.url.slice(0, 120));
  }
  async function importPm() {
    const r = await inv('http:import'); if (!r) return;
    if (r.error) toast(__('İçe aktarılamadı'), r.error); else toast(__('İçe aktarıldı'), __('{n} istek, {m} ortam', { n: r.reqs, m: r.envs }));
  }
  async function importMenu(x, y) {
    const v = await menu(x, y, [['pm', __('Postman koleksiyonu ya da ortamı…'), 'fa-file-import'], ['curl', __('cURL komutu yapıştır…'), 'fa-terminal']]);
    if (v === 'pm') importPm();
    if (v === 'curl') { const r = await modal({ title: __('cURL komutu yapıştır'), icon: 'fa-terminal', wide: true, ok: __('Aç'), body: `<textarea class="db-val" name="curl" spellcheck="false" placeholder="curl https://…"></textarea>` }); if (r && r.curl.trim()) pasteCurl(r.curl); }
  }
  async function itemMenu(id, x, y) {
    const it = item(id); if (!it) return; const dir = it.type === 'folder';
    const v = await menu(x, y, [...(dir ? [['req', __('Yeni istek'), 'fa-plus'], ['dir', __('Yeni klasör'), 'fa-folder-plus'], '-'] : [['open', __('Aç'), 'fa-arrow-up-right-from-square'], ['curl', __('cURL olarak kopyala'), 'fa-terminal'], '-']), ['name', __('Yeniden adlandır'), 'fa-pen'], ['dup', __('Çoğalt'), 'fa-clone'], ...(dir ? [['exp', __('Postman biçiminde dışa aktar…'), 'fa-file-export']] : []), '-', ['del', __('Sil'), 'fa-trash-can']]);
    if (v === 'open') openItem(id);
    if (v === 'curl') copyCurl(it.req);
    if (v === 'dup') inv('http:duplicate', id);
    if (v === 'req') { const n = await inv('http:saveItem', { type: 'req', name: __('Yeni istek'), parent: id, req: blank() }); delete X.closed[id]; if (!item(n.id)) X.items.push(n); openItem(n.id); }
    if (v === 'dir') { const n = await uiPrompt({ title: __('Yeni klasör'), message: __('Klasörün adı'), ok: __('Oluştur') }); if (n && n.trim()) { delete X.closed[id]; inv('http:saveItem', { type: 'folder', name: n, parent: id }); } }
    if (v === 'name') { const n = await uiPrompt({ title: __('Yeniden adlandır'), message: it.name, input: it.name, ok: __('Kaydet') }); if (n && n.trim()) inv('http:saveItem', { id, name: n }); }
    if (v === 'exp') { const r = await inv('http:export', id); if (r && r.error) toast(__('Dışa aktarılamadı'), r.error); else if (r && r.path) toast(__('Koleksiyon kaydedildi'), r.path); }
    if (v === 'del') { const n = X.items.filter(c => c.parent === id).length; if (await uiConfirm({ title: __('Silinsin mi?'), message: dir && n ? __('“{name}” ve içindekiler silinecek.', { name: it.name }) : __('“{name}” silinecek.', { name: it.name }), ok: __('Sil'), danger: true })) inv('http:deleteItem', id); }
  }
  async function copyCurl(req) { const r = await inv('http:toCurl', req, true); copy(r.text, __('Değişkenler ve parolalar açık yazılı; paylaşırken dikkat et.')); }

  /* ---------------- menu, dialogs ---------------- */
  function menu(x, y, items) {
    const m = q('#haCtx'); if (m._res) m._res(null);
    m.innerHTML = items.map(i => (i === '-' ? '<div class="db-sep"></div>' : `<button data-ctx="${i[0]}"><i class="fa-solid ${i[2]}"></i><span>${esc(i[1])}</span></button>`)).join('');
    m.hidden = false; m.style.left = Math.min(x, innerWidth - m.offsetWidth - 6) + 'px'; m.style.top = Math.min(y, innerHeight - m.offsetHeight - 6) + 'px';
    return new Promise(res => { m._res = v => { m._res = null; m.hidden = true; res(v); }; });
  }
  let modalEnd = null;
  function modal({ title, icon, body, ok, wide, open, cls }) {
    if (modalEnd) modalEnd(null);
    const el = q('#haModal');
    el.innerHTML = `<form class="db-dlg${wide ? ' wide' : ''} ${cls || ''}" role="dialog" aria-modal="true" aria-label="${esc(title)}" novalidate><div class="db-dh"><i class="fa-solid ${icon}"></i><b>${esc(title)}</b><button type="button" class="db-ib" data-x aria-label="${esc(__('Kapat'))}"><i class="fa-solid fa-xmark"></i></button></div><div class="db-db">${body}</div><div class="db-df"><button type="button" class="btn" data-x>${__('Vazgeç')}</button><button class="btn primary">${esc(ok)}</button></div></form>`;
    el.hidden = false; const f = q('form', el);
    return new Promise(res => {
      modalEnd = v => { modalEnd = null; el.hidden = true; el.innerHTML = ''; res(v); };
      f.onsubmit = e => { e.preventDefault(); modalEnd(Object.fromEntries(new FormData(f))); };
      f.addEventListener('click', e => { if (e.target.closest('[data-x]')) modalEnd(null); });
      f.addEventListener('keydown', e => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); modalEnd(null); } });
      if (open) open(f);
      const i = q('input:not([type=checkbox]),textarea', f); if (i) { i.focus(); if (i.select) i.select(); }
    });
  }
  // environments: names left, variables of the chosen one right; saved together
  async function envDialog() {
    const L = clone(X.envs), gone = []; let sel = L.find(e => e.id === X.active) || L[0];
    if (!sel) { sel = { id: '', name: __('Geliştirme'), vars: [] }; L.push(sel); }
    const row = v => `<div class="ha-kv ev${v ? '' : ' new'}"><input type="checkbox"${!v || v.on !== false ? ' checked' : ''} aria-label="${esc(__('Kullan'))}"><input data-k spellcheck="false" placeholder="base_url" value="${esc(v ? v.k : '')}"><input data-v spellcheck="false" autocomplete="off" type="${v && v.secret ? 'password' : 'text'}" placeholder="${esc(v && v.secret && v.has ? __('•••••• (kayıtlı; değiştirmek için yaz)') : __('Değer'))}" value="${esc(v ? v.v : '')}"><button type="button" class="ha-ib sm${v && v.secret ? ' lit' : ''}" data-lock title="${esc(__('Gizli: şifreli saklanır, ekranda ve Claude’a gösterilmez'))}"><i class="fa-solid ${v && v.secret ? 'fa-lock' : 'fa-lock-open'}"></i></button><button type="button" class="ha-ib sm" data-del aria-label="${esc(__('Sil'))}"><i class="fa-solid fa-xmark"></i></button></div>`;
    const r = await modal({
      title: __('Ortamlar ve değişkenler'), icon: 'fa-sliders', wide: true, cls: 'ha-envdlg', ok: __('Kaydet'),
      body: `<div class="ha-envs"><div class="ha-el"></div><div class="ha-ev"></div></div><p class="db-note"><i class="fa-solid fa-circle-info"></i><span>${__('Adreste, başlıklarda ve gövdede {{değişken}} yazınca değeri gelir. Hazır olanlar: {{$uuid}}, {{$timestamp}}, {{$isoTimestamp}}, {{$randomInt}}')}</span></p>`,
      open: f => {
        const a = q('.ha-el', f), b = q('.ha-ev', f);
        const draw = () => {
          a.innerHTML = L.map((e, i) => `<button type="button" data-e="${i}" class="${e === sel ? 'on' : ''}">${esc(e.name)}</button>`).join('') + `<button type="button" data-add><i class="fa-solid fa-plus"></i> ${__('Yeni ortam')}</button>`;
          b.innerHTML = sel ? `<div class="ha-en"><input data-name aria-label="${esc(__('Ortamın adı'))}" value="${esc(sel.name)}"><button type="button" class="ha-ib" data-rm title="${esc(__('Ortamı sil'))}"><i class="fa-solid fa-trash-can"></i></button></div><div class="ha-kvs">${sel.vars.map(row).join('')}${row(null)}</div>` : '';
        };
        draw();
        a.onclick = e => { const t = e.target.closest('button'); if (!t) return; if (t.dataset.add != null) { sel = { id: '', name: __('Yeni ortam'), vars: [] }; L.push(sel); } else sel = L[+t.dataset.e]; draw(); if (t.dataset.add != null) q('[data-name]', b).select(); };
        const at = n => [...q('.ha-kvs', b).children].indexOf(n.closest('.ha-kv'));
        b.oninput = e => {
          if (e.target.dataset.name != null) { sel.name = e.target.value; q('.on', a).textContent = sel.name; return; }
          const i = at(e.target); if (i >= sel.vars.length) { if (e.target.type === 'checkbox') return; sel.vars.push({ k: '', v: '', on: true }); e.target.closest('.ha-kv').classList.remove('new'); q('.ha-kvs', b).insertAdjacentHTML('beforeend', row(null)); }
          const v = sel.vars[i]; if (e.target.type === 'checkbox') v.on = e.target.checked; else v[e.target.dataset.k != null ? 'k' : 'v'] = e.target.value;
        };
        b.onclick = e => {
          const t = e.target.closest('button'); if (!t) return;
          if (t.dataset.rm != null) { if (sel.id) gone.push(sel.id); L.splice(L.indexOf(sel), 1); sel = L[0]; draw(); return; }
          const i = at(t), v = sel.vars[i];
          // a stored secret cannot be uncovered: opening the lock empties it
          if (t.dataset.lock != null) { if (!v) sel.vars.push({ k: '', v: '', on: true, secret: true }); else { v.secret = !v.secret; if (!v.secret) v.has = false; } }
          else if (v) sel.vars.splice(i, 1);
          draw();
        };
      },
    });
    if (!r) return;
    for (const id of gone) await inv('http:deleteEnv', id);
    for (const e of L) take(await inv('http:saveEnv', e));
    renderEnv();
  }

  /* ---------------- {{ suggestions ---------------- */
  let varsFor = null;
  const hideVars = () => { varsFor = null; const v = q('#haVars'); if (v) v.hidden = true; };
  function suggest(el) {
    const m = el.selectionStart == null ? null : /\{\{\s*([^{}]*)$/.exec(el.value.slice(0, el.selectionStart)), box = q('#haVars');
    const names = m ? [...(env() ? env().vars.filter(v => v.on !== false).map(v => [v.k, v.secret ? '••••' : v.v]) : []), ['$uuid', ''], ['$timestamp', ''], ['$isoTimestamp', ''], ['$randomInt', '']].filter(([k]) => k.toLowerCase().includes(m[1].toLowerCase())).slice(0, 9) : [];
    if (!names.length) { hideVars(); return; }
    varsFor = el; box.innerHTML = names.map(([k, v], i) => `<button type="button" data-var-pick="${esc(k)}" class="${i ? '' : 'on'}"><i class="fa-solid fa-code"></i><span>${esc(k)}</span><kbd>${esc(String(v).slice(0, 40))}</kbd></button>`).join('');
    const r = el.getBoundingClientRect(); box.hidden = false; box.style.left = Math.min(r.left + 10, innerWidth - box.offsetWidth - 6) + 'px'; box.style.top = r.bottom + 4 + 'px';
  }
  function pickVar(name) {
    const el = varsFor; hideVars(); if (!el) return;
    const i = el.selectionStart, a = el.value.slice(0, i).replace(/\{\{\s*[^{}]*$/, '{{' + name + '}}'), rest = el.value.slice(i).replace(/^[^{}\s/]*\}\}/, '');
    el.value = a + rest; el.focus(); el.setSelectionRange(a.length, a.length); el.dispatchEvent(new Event('input', { bubbles: true }));
  }

  /* ---------------- events ---------------- */
  function wire() {
    const A = {
      side: b => { X.side = b.dataset.v; renderSide(); saveState(); }, new: () => { openTab({ req: blank() }); q('#haUrl').focus(); }, save: () => save(), envs: envDialog, importPm,
      sub: b => { cur().sub = b.dataset.v; renderPane(); saveState(); }, rsub: b => { cur().rsub = b.dataset.v; renderRes(); },
      beautify: () => { const t = pretty(bodyCm.getValue()); bodyCm.replaceRange(t, CodeMirror.Pos(0, 0), CodeMirror.Pos(bodyCm.lastLine())); },
      eye: b => { const i = b.parentNode.querySelector('input'); i.type = i.type === 'password' ? 'text' : 'password'; },
      newCol: async () => { const n = await uiPrompt({ title: __('Yeni koleksiyon'), message: __('Koleksiyonun adı'), ok: __('Oluştur') }); if (n && n.trim()) inv('http:saveItem', { type: 'folder', name: n, parent: '' }); },
      importMenu: b => { const r = b.getBoundingClientRect(); importMenu(r.left, r.bottom + 4); },
      clearHist: async () => { if (await uiConfirm({ title: __('Geçmişi temizle'), message: __('Tüm istek geçmişi silinecek.'), ok: __('Temizle'), danger: true })) { await inv('http:clearHistory'); X.history = []; renderSide(); } },
      clearCookies: async () => { const n = await inv('http:clearCookies'); toast(__('Çerezler silindi'), __('{n} çerez', { n })); },
      copyRes: () => { const t = cur(); if (t.res && t.res.text != null) copy(t.rsub === 'pretty' ? t.pretty : t.res.text); },
      saveRes: async () => { const r = await inv('http:saveBody', cur().res.id); if (r.error) toast(__('Kaydedilemedi'), r.error); else if (r.path) toast(__('Yanıt kaydedildi'), r.path); },
      more: async b => {
        const r = b.getBoundingClientRect(), v = await menu(r.right - 220, r.bottom + 4, [['curl', __('cURL olarak kopyala'), 'fa-terminal'], ['as', __('Farklı kaydet…'), 'fa-floppy-disk'], ['dup', __('Sekmeyi çoğalt'), 'fa-clone']]);
        if (v === 'curl') copyCurl(cur().req); if (v === 'as') save(true); if (v === 'dup') openTab({ req: cur().req, name: tabName(cur()), sub: cur().sub });
      },
    };
    view.addEventListener('click', e => {
      const b = e.target.closest('[data-h]'); if (b && A[b.dataset.h]) { e.stopPropagation(); A[b.dataset.h](b); return; }
      const v = e.target.closest('[data-var-pick]'); if (v) { pickVar(v.dataset.varPick); return; }
      const c = e.target.closest('[data-ctx]'); if (c) { q('#haCtx')._res(c.dataset.ctx); return; }
      const x = e.target.closest('[data-close]'); if (x) { closeTab(x.dataset.close); return; }
      const t = e.target.closest('[data-tab]'); if (t) { go(t.dataset.tab); return; }
      const mn = e.target.closest('[data-menu]'); if (mn) { const r = mn.getBoundingClientRect(); itemMenu(mn.dataset.menu, r.left, r.bottom + 2); return; }
      const h = e.target.closest('[data-hist]'); if (h) { const y = X.history.find(z => z.id === h.dataset.hist); if (y) openTab({ req: y.req, name: y.name, sent: true }); return; }
      const i = e.target.closest('[data-it]'); if (i) { const y = item(i.dataset.it); if (!y) return; if (y.type === 'folder') { if (X.closed[y.id]) delete X.closed[y.id]; else X.closed[y.id] = 1; renderSide(); saveState(); } else openItem(y.id); }
    });
    view.addEventListener('contextmenu', e => { const i = e.target.closest('[data-it]'); if (i) { e.preventDefault(); itemMenu(i.dataset.it, e.clientX, e.clientY); } });
    view.addEventListener('auxclick', e => { const t = e.button === 1 && e.target.closest('[data-tab]'); if (t) { e.preventDefault(); closeTab(t.dataset.tab); } });
    document.addEventListener('mousedown', e => { const m = q('#haCtx'); if (!m.hidden && !m.contains(e.target) && m._res) m._res(null); if (!q('#haVars').contains(e.target)) hideVars(); else e.preventDefault(); });
    q('#haFind').oninput = e => { X.find = e.target.value; renderSide(); };
    q('#haEnv').onchange = e => { X.active = e.target.value; inv('http:setActive', X.active); };
    q('#haMethod').onchange = e => { cur().req.method = e.target.value; renderUrl(); touched(); };
    const u = q('#haUrl');
    u.addEventListener('input', () => { const t = cur(); t.req.url = u.value; urlToParams(t.req); if (t.sub === 'params') renderPane(); touched(); });
    u.addEventListener('paste', e => { const s = e.clipboardData.getData('text'); if (/^\s*curl(\.exe)?\s/i.test(s)) { e.preventDefault(); pasteCurl(s); } });
    q('#haUrlRow').onsubmit = e => { e.preventDefault(); sendReq(); };
    view.addEventListener('input', e => { if (e.target.dataset && e.target.dataset.var != null) suggest(e.target); });
    view.addEventListener('keydown', e => {
      if (e.target.id === 'haResFind') { if (e.key === 'Enter') { e.preventDefault(); findRes(e.target.value, e.shiftKey); } else e.target.classList.remove('none'); return; }
      if (!varsFor) return; const l = qa('#haVars button'), i = l.findIndex(b => b.classList.contains('on'));
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); l[i].classList.remove('on'); l[(i + (e.key === 'ArrowDown' ? 1 : l.length - 1)) % l.length].classList.add('on'); }
      else if ((e.key === 'Enter' || e.key === 'Tab') && !e.ctrlKey) { e.preventDefault(); e.stopPropagation(); pickVar(l[i].dataset.varPick); }
      else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); hideVars(); }
    }, true);
    window.addEventListener('keydown', e => {
      if (S.mode !== 'http' || document.querySelector('.ui-dlg') || !q('#haModal').hidden) return;
      const c = e.ctrlKey || e.metaKey, k = e.key.toLowerCase();
      const f = c && !e.altKey && !e.shiftKey && k === 'enter' ? sendReq : c && !e.altKey && !e.shiftKey && k === 's' ? () => save() : c && e.altKey && e.code === 'KeyN' ? A.new : c && !e.altKey && !e.shiftKey && k === 'w' ? () => closeTab(X.cur) : null;
      if (f) { e.preventDefault(); e.stopImmediatePropagation(); f(); }
    }, true);
    // a request dropped on a folder goes into it, on another request in front of it
    let drag = '';
    const l = q('#haList'), clear = () => qa('.drop', l).forEach(x => x.classList.remove('drop'));
    l.addEventListener('dragstart', e => { const i = e.target.closest('[data-it]'); if (i) { drag = i.dataset.it; e.dataTransfer.effectAllowed = 'move'; } });
    l.addEventListener('dragover', e => { if (!drag) return; e.preventDefault(); clear(); const i = e.target.closest('[data-it]'); if (i && i.dataset.it !== drag) i.classList.add('drop'); });
    l.addEventListener('drop', e => { if (!drag) return; e.preventDefault(); clear(); const i = e.target.closest('[data-it]'), t = i && item(i.dataset.it), d = item(drag); drag = ''; if (!d || t === d) return; if (!t) { if (d.type === 'folder') inv('http:moveItem', d.id, '', ''); } else if (t.type === 'folder') inv('http:moveItem', d.id, t.id, ''); else inv('http:moveItem', d.id, t.parent, t.id); });
    l.addEventListener('dragend', () => { drag = ''; clear(); });
    const drags = (el, fn) => el.addEventListener('pointerdown', e => { e.preventDefault(); el.setPointerCapture(e.pointerId); const mv = ev => { fn(ev); applyUi(); }; el.addEventListener('pointermove', mv); el.addEventListener('pointerup', () => { el.removeEventListener('pointermove', mv); bodyCm.refresh(); resCm.refresh(); saveState(); }, { once: true }); });
    drags(q('#haVs'), e => { X.ui.side = Math.max(180, Math.min(520, e.clientX - view.getBoundingClientRect().left)); });
    drags(q('#haHs'), e => { const r = q('.ha-main').getBoundingClientRect(); X.ui.split = Math.max(15, Math.min(80, ((e.clientY - q('#haReq').getBoundingClientRect().top) / r.height) * 100)); });
  }
  api.on('http:changed', d => {
    if (!X.built) return;
    // a tab without own changes follows what was saved elsewhere (an agent, the other window)
    const clean = X.tabs.filter(t => t.itemId && item(t.itemId) && !dirty(t)); take(d);
    for (const t of X.tabs) if (t.itemId && !item(t.itemId)) { t.itemId = ''; t.sent = false; }
    let redraw = false;
    for (const t of clean) { const it = item(t.itemId); if (it && sig(it.req) !== sig(t.req)) { t.req = clone(it.req); t.doc = null; if (t.id === X.cur) redraw = true; } }
    renderSide(); renderEnv(); if (redraw) renderTab(); else renderTabs();
  });
  api.on('http:sent', e => { if (!X.built) return; X.history.unshift(e); if (X.history.length > 200) X.history.length = 200; if (X.side === 'hist') renderSide(); });
  window.addEventListener('beforeunload', () => { if (X.built) saveState(true); });

  SHORTCUTS.push(
    { group: 'API', keys: 'Ctrl+Enter', label: __('İsteği gönder / durdur') },
    { group: 'API', keys: 'Ctrl+S', label: __('İsteği koleksiyona kaydet') },
    { group: 'API', keys: 'Ctrl+Alt+N', label: __('Yeni istek') },
    { group: 'API', keys: 'Ctrl+W', label: __('İstek sekmesini kapat') },
  );
  window.httpMode = {
    async show() {
      if (!X.built) { await loadAll(); build(); renderAllHttp(); q('#haUrl').focus(); return; }
      // it was open in a window of its own meanwhile
      const d = await inv('http:load'); if (d.rev !== X.rev) { await loadAll(); applyUi(); renderAllHttp(); } else { take(d); renderSide(); renderEnv(); }
      requestAnimationFrame(() => { bodyCm.refresh(); resCm.refresh(); });
    },
    hide() { if (!X.built) return; hideVars(); const m = q('#haCtx'); if (m._res) m._res(null); saveState(true); },
    // a request an agent sent, with its response
    async agentOpen({ req, res, name, itemId }) {
      if (S.mode !== 'http') setMode('http');
      if (!X.built) { for (let i = 0; i < 50 && !X.built; i++) await new Promise(r => setTimeout(r, 60)); if (!X.built) return false; }
      const t = openTab({ req, name, sent: true }); if (itemId && !X.tabs.some(x => x !== t && x.itemId === itemId)) t.itemId = itemId; t.res = res; renderTabs(); renderRes(); return true;
    },
    _pretty: pretty,
  };
})();
