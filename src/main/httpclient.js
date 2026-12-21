// VoxStorm — HTTP client (API mode), main-process side; the window part is src/renderer/httpclient.js.
// Collections (folders and requests), environments with {{variables}}, sending, cookies of this run,
// history, cURL and Postman import / export. Requests are sent from here (no CORS, own TLS choice).
// Secret variables and the passwords / tokens of a request's authorization are encrypted on disk; a
// secret variable's value is never sent back to the window, and never reaches an agent (agenthttp.js).
const path = require('path');
const fs = require('fs');
const http = require('http');
const https = require('https');
const zlib = require('zlib');
const crypto = require('crypto');
const { safeStorage } = require('electron');
const { parseCurl, toCurl, fromPostman, toPostman } = require('./httpformats');
const I18N = require('../i18n/i18n.js'); const __ = I18N.t;

const MAX_BODY = 50 * 1024 * 1024; // of a response
const MAX_TEXT = 5 * 1024 * 1024; // shown in the window
const KEEP = 200; // history entries
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];
const AUTH_SECRETS = ['pass', 'token', 'value'];

module.exports = function httpClient({ ipcMain, dialog, getWin, send, DATA }) {
  const FILE = path.join(DATA, 'http.json'), HIST = path.join(DATA, 'http-history.json');
  const newId = () => crypto.randomUUID().slice(0, 12);
  const canEncrypt = () => require('./platform').canEncrypt(safeStorage);
  const enc = s => (s && canEncrypt() ? 'enc:' + safeStorage.encryptString(String(s)).toString('base64') : s);
  const dec = s => { if (typeof s !== 'string' || !s.startsWith('enc:')) return s || ''; try { return safeStorage.decryptString(Buffer.from(s.slice(4), 'base64')); } catch (_) { return ''; } };

  /* ---------------- storage ---------------- */
  // in memory everything is plain; the secrets are encrypted when written
  const mapAuth = (r, f) => { if (!r || !r.auth) return r; const a = { ...r.auth }; for (const k of AUTH_SECRETS) if (a[k]) a[k] = /^\{\{[^{}]+\}\}$/.test(a[k]) ? a[k] : f(a[k]); return { ...r, auth: a }; };
  const mapAll = (d, f) => ({
    ...d,
    items: d.items.map(i => (i.req ? { ...i, req: mapAuth(i.req, f) } : i)),
    envs: d.envs.map(e => ({ ...e, vars: e.vars.map(v => (v.secret ? { ...v, v: f(v.v) } : v)) })),
    state: d.state && Array.isArray(d.state.tabs) ? { ...d.state, tabs: d.state.tabs.map(t => ({ ...t, req: mapAuth(t.req, f) })) } : d.state,
  });
  const load = (f, def) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (_) { return def; } };
  const raw = load(FILE, {});
  // items: [{ id, parent: folder id | '', type: 'folder' | 'req', name, req, by }]; a top-level folder is a collection
  let D = mapAll({ items: Array.isArray(raw.items) ? raw.items : [], envs: Array.isArray(raw.envs) ? raw.envs : [], active: raw.active || '', state: raw.state || null }, dec);
  let H = (Array.isArray(load(HIST, [])) ? load(HIST, []) : []).map(h => ({ ...h, req: mapAuth(h.req, dec) }));
  const timers = {}; let rev = 0; // rev: the window that saved the tabs last knows it
  function writeNow(k) {
    clearTimeout(timers[k]); timers[k] = null;
    const [f, v] = k === 'data' ? [FILE, mapAll(D, enc)] : [HIST, H.map(h => ({ ...h, req: mapAuth(h.req, enc) }))];
    try { fs.writeFileSync(f + '.tmp', JSON.stringify(v), 'utf8'); fs.renameSync(f + '.tmp', f); } catch (_) {}
  }
  const write = k => { if (!timers[k]) timers[k] = setTimeout(() => writeNow(k), 400); };
  const publicEnvs = () => D.envs.map(e => ({ ...e, vars: e.vars.map(v => (v.secret ? { ...v, v: '', has: !!v.v } : v)) }));
  const snapshot = () => ({ items: D.items, envs: publicEnvs(), active: D.active });
  const changed = () => { write('data'); send('http:changed', snapshot()); };

  /* ---------------- a request, cleaned ---------------- */
  const S = (v, n = 1e6) => (v == null ? '' : String(v).slice(0, n));
  const rows = l => (Array.isArray(l) ? l.slice(0, 500).filter(x => x && (x.k || x.v || x.file)).map(x => ({ k: S(x.k, 2000), v: S(x.v), on: x.on !== false, ...(x.file != null ? { file: S(x.file, 4096) } : {}) })) : []);
  function clean(r) {
    r = r || {};
    const a = r.auth || {}, b = r.body || {}, o = r.opts || {};
    return {
      method: /^[A-Z]{1,20}$/.test(S(r.method).toUpperCase()) ? S(r.method).toUpperCase() : 'GET', url: S(r.url, 100000).trim(), params: rows(r.params), headers: rows(r.headers),
      auth: { type: ['none', 'bearer', 'basic', 'apikey'].includes(a.type) ? a.type : 'none', user: S(a.user, 5000), pass: S(a.pass, 5000), token: S(a.token, 50000), key: S(a.key, 500), value: S(a.value, 50000), in: a.in === 'query' ? 'query' : 'header' },
      body: { type: ['none', 'json', 'text', 'form', 'multipart', 'file'].includes(b.type) ? b.type : 'none', text: S(b.text, 2e7), ctype: S(b.ctype, 200), form: rows(b.form), parts: rows(b.parts), file: S(b.file, 4096) },
      opts: { redirect: o.redirect !== false, insecure: !!o.insecure, cookies: o.cookies !== false, timeout: Math.max(1, Math.min(900, Number(o.timeout) || 60)) },
    };
  }

  /* ---------------- variables ---------------- */
  const envOf = id => D.envs.find(e => e.id === id) || null;
  const VAR = /\{\{\s*([^{}]+?)\s*\}\}/g;
  const DYN = { $uuid: () => crypto.randomUUID(), $guid: () => crypto.randomUUID(), $timestamp: () => String(Math.floor(Date.now() / 1000)), $isoTimestamp: () => new Date().toISOString(), $randomInt: () => String(crypto.randomInt(1000)) };
  function resolver(envId) {
    const e = envOf(envId), map = new Map((e ? e.vars : []).filter(v => v.on !== false && v.k).map(v => [v.k, v]));
    const missing = new Set(), secrets = new Set();
    const get = (s, depth = 0) => String(s || '').replace(VAR, (m, n) => {
      if (DYN[n]) return DYN[n]();
      const v = map.get(n); if (!v) { missing.add(n); return m; }
      if (v.secret && v.v) secrets.add(v.v);
      return depth < 5 ? get(v.v, depth + 1) : v.v;
    });
    return { get, missing, secrets };
  }

  /* ---------------- cookies of this run ---------------- */
  const jar = []; // { name, value, domain, hostOnly, path, secure, exp }
  function setCookie(line, u) {
    const [nv, ...attrs] = line.split(';').map(x => x.trim()), i = nv.indexOf('='); if (i < 1) return;
    const c = { name: nv.slice(0, i), value: nv.slice(i + 1), domain: u.hostname, hostOnly: true, path: u.pathname.replace(/\/[^/]*$/, '') || '/', secure: false, exp: 0 };
    for (const a of attrs) {
      const [k, ...r] = a.split('='), v = r.join('='), n = k.toLowerCase();
      if (n === 'domain' && v) { const d = v.replace(/^\./, '').toLowerCase(); if (u.hostname !== d && !u.hostname.endsWith('.' + d)) return; c.domain = d; c.hostOnly = false; }
      else if (n === 'path' && v.startsWith('/')) c.path = v;
      else if (n === 'secure') c.secure = true;
      else if (n === 'max-age') c.exp = Date.now() + Number(v) * 1000 || 1;
      else if (n === 'expires' && !c.exp) c.exp = Date.parse(v) || 0;
    }
    const old = jar.findIndex(x => x.name === c.name && x.domain === c.domain && x.path === c.path);
    if (old >= 0) jar.splice(old, 1);
    if (!c.exp || c.exp > Date.now()) jar.push(c);
  }
  const cookiesFor = u => jar.filter(c => (!c.exp || c.exp > Date.now()) && (u.hostname === c.domain || (!c.hostOnly && u.hostname.endsWith('.' + c.domain))) && (u.pathname === c.path || u.pathname.startsWith(c.path.endsWith('/') ? c.path : c.path + '/')) && (!c.secure || u.protocol === 'https:'));

  /* ---------------- sending ---------------- */
  const running = new Map(); // send id -> cancel()
  const bodies = new Map(); // response id -> { buf, type, name } for "save to file" (the last ones)
  function buildBody(b, get) {
    if (b.type === 'none') return { buf: null, type: '' };
    if (b.type === 'json') return { buf: Buffer.from(get(b.text), 'utf8'), type: 'application/json' };
    if (b.type === 'text') return { buf: Buffer.from(get(b.text), 'utf8'), type: get(b.ctype) || 'text/plain' };
    if (b.type === 'form') return { buf: Buffer.from(b.form.filter(x => x.on && x.k).map(x => encodeURIComponent(get(x.k)) + '=' + encodeURIComponent(get(x.v))).join('&')), type: 'application/x-www-form-urlencoded' };
    const read = f => { try { const st = fs.statSync(f); if (st.size > 200 * 1024 * 1024) throw new Error('size'); return fs.readFileSync(f); } catch (e) { throw new Error(e.message === 'size' ? __('Dosya çok büyük (200 MB üstü).') : __('Dosya okunamadı: {path}', { path: f })); } };
    if (b.type === 'file') { if (!b.file) throw new Error(__('Gönderilecek dosyayı seç.')); return { buf: read(b.file), type: get(b.ctype) || 'application/octet-stream' }; }
    const bd = '----VoxStorm' + crypto.randomBytes(12).toString('hex'), out = [], q = s => String(s).replace(/"/g, '%22').replace(/[\r\n]+/g, ' ');
    for (const p of b.parts.filter(x => x.on && x.k)) {
      out.push(Buffer.from(`--${bd}\r\nContent-Disposition: form-data; name="${q(get(p.k))}"` + (p.file ? `; filename="${q(path.basename(p.file))}"\r\nContent-Type: application/octet-stream` : '') + '\r\n\r\n'));
      out.push(p.file ? read(p.file) : Buffer.from(get(p.v)), Buffer.from('\r\n'));
    }
    out.push(Buffer.from(`--${bd}--\r\n`));
    return { buf: Buffer.concat(out), type: 'multipart/form-data; boundary=' + bd };
  }
  // the resolved request: { url: URL, method, headers: [[k, v]], buf, secrets, authName }
  function prepare(r, envId) {
    const V = resolver(envId), get = V.get;
    let s = get(r.url).trim();
    if (!s) throw new Error(__('Adres boş.'));
    if (!/^[a-z][a-z\d+.-]*:\/\//i.test(s)) s = (/^(localhost|127\.|\[::1\]|10\.|192\.168\.)/i.test(s) ? 'http://' : 'https://') + s;
    const body = buildBody(r.body, get);
    const headers = r.headers.filter(h => h.on && h.k.trim()).map(h => [get(h.k).trim(), get(h.v)]);
    const has = n => headers.some(h => h[0].toLowerCase() === n);
    const a = r.auth; let authName = '';
    if (a.type === 'bearer' && a.token) { authName = 'authorization'; if (!has(authName)) headers.push(['Authorization', 'Bearer ' + get(a.token)]); }
    else if (a.type === 'basic') { authName = 'authorization'; if (!has(authName)) headers.push(['Authorization', 'Basic ' + Buffer.from(get(a.user) + ':' + get(a.pass)).toString('base64')]); }
    else if (a.type === 'apikey' && a.key && a.in === 'header') { authName = get(a.key).toLowerCase(); if (!has(authName)) headers.push([get(a.key), get(a.value)]); }
    if (V.missing.size) throw new Error(__('Tanımsız değişken: {list}. Bir ortam seç ya da değişkeni ekle.', { list: [...V.missing].join(', ') }));
    let u; try { u = new URL(s); } catch (_) { throw new Error(__('Adres geçersiz: {url}', { url: s })); }
    if (!/^https?:$/.test(u.protocol)) throw new Error(__('Yalnızca http ve https adresleri desteklenir.'));
    if (a.type === 'apikey' && a.key && a.in === 'query') u.searchParams.set(get(a.key), get(a.value));
    if (V.missing.size) throw new Error(__('Tanımsız değişken: {list}. Bir ortam seç ya da değişkeni ekle.', { list: [...V.missing].join(', ') }));
    for (const h of headers) { try { http.validateHeaderName(h[0]); http.validateHeaderValue(h[0], h[1]); } catch (_) { throw new Error(__('Geçersiz başlık: {name}', { name: h[0] })); } }
    if (body.buf && !has('content-type')) headers.push(['Content-Type', body.type]);
    if (!has('accept')) headers.push(['Accept', '*/*']);
    if (!has('accept-encoding')) headers.push(['Accept-Encoding', 'gzip, deflate, br']);
    if (!has('user-agent')) headers.push(['User-Agent', 'VoxStorm']);
    for (const k of AUTH_SECRETS) if (a.type !== 'none' && a[k]) V.secrets.add(get(a[k]));
    return { url: u, method: r.method, headers, buf: body.buf, secrets: V.secrets, authName };
  }
  function once(p, opts, onCancel) {
    return new Promise((resolve, reject) => {
      const lib = p.url.protocol === 'https:' ? https : http;
      const headers = {};
      for (const [k, v] of p.headers) { const old = Object.keys(headers).find(x => x.toLowerCase() === k.toLowerCase()); if (old) headers[old] = [].concat(headers[old], v); else headers[k] = v; }
      if (opts.cookies) { const c = cookiesFor(p.url).map(x => x.name + '=' + x.value); const k = Object.keys(headers).find(x => x.toLowerCase() === 'cookie'); if (c.length) headers[k || 'Cookie'] = [...(k ? [headers[k]].flat() : []), ...c].join('; '); }
      if (p.buf) headers['Content-Length'] = p.buf.length; else if (/^(POST|PUT|PATCH)$/.test(p.method)) headers['Content-Length'] = 0;
      const t0 = Date.now(); let ttfb = 0;
      const auth = p.url.username ? decodeURIComponent(p.url.username) + ':' + decodeURIComponent(p.url.password) : undefined;
      const req = lib.request(p.url, { method: p.method, headers, auth, rejectUnauthorized: !opts.insecure, agent: false }, res => {
        ttfb = Date.now() - t0;
        if (opts.cookies) for (const l of res.headers['set-cookie'] || []) setCookie(l, p.url);
        const e = String(res.headers['content-encoding'] || '').toLowerCase();
        let wire = 0, n = 0, cut = false; const out = [];
        res.on('data', d => { wire += d.length; });
        const z = p.method === 'HEAD' || res.statusCode === 204 || res.statusCode === 304 ? null : /gzip/.test(e) ? zlib.createGunzip() : /br/.test(e) ? zlib.createBrotliDecompress() : /deflate/.test(e) ? zlib.createInflate() : null;
        const st = z ? res.pipe(z) : res;
        const fin = () => resolve({ status: res.statusCode, statusText: res.statusMessage, http: res.httpVersion, raw: res.rawHeaders, headers: res.headers, buf: Buffer.concat(out), cut, wire, ttfb, ms: Date.now() - t0 });
        st.on('data', d => { if (cut) return; n += d.length; if (n > MAX_BODY) { cut = true; fin(); req.destroy(); return; } out.push(d); });
        st.on('end', fin);
        st.on('error', err => { if (!cut) reject(err); });
        res.on('error', err => { if (!cut) reject(err); });
        res.on('aborted', () => { if (!cut) reject(new Error(__('Bağlantı yanıt tamamlanmadan kesildi.'))); });
      });
      const timer = setTimeout(() => req.destroy(new Error(__('Zaman aşımı ({n} sn).', { n: opts.timeout }))), opts.timeout * 1000);
      onCancel(() => req.destroy(new Error(__('İptal edildi.'))));
      req.on('close', () => clearTimeout(timer));
      req.on('error', reject);
      req.end(p.buf || undefined);
    });
  }
  const niceError = e => {
    const c = e && e.code, m = String((e && e.message) || e);
    if (c === 'ECONNREFUSED') return __('Bağlantı reddedildi: sunucu bu portta dinlemiyor.');
    if (c === 'ENOTFOUND' || c === 'EAI_AGAIN') return __('Sunucu adı çözülemedi: {host}', { host: e.hostname || '' });
    if (c === 'ECONNRESET') return __('Bağlantı sunucu tarafından kesildi.');
    if (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY|ERR_TLS/.test(String(c))) return __('TLS sertifikası doğrulanamadı ({code}). Kendi sunucunsa isteğin Ayarlar sekmesinden doğrulamayı kapatabilirsin.', { code: c });
    return m || String(c);
  };
  const textOf = (buf, type) => {
    const cs = (/charset=["']?([\w-]+)/i.exec(type) || [])[1];
    try { return new TextDecoder(cs || 'utf-8').decode(buf); } catch (_) { return buf.toString('utf8'); }
  };
  const isText = (type, buf) => /^text\/|json|xml|javascript|ecmascript|urlencoded|graphql|yaml|csv/i.test(type) || (!/^(image|audio|video|font)\/|octet-stream|zip|pdf/i.test(type) && !buf.subarray(0, 4000).includes(0));
  /* -> { id, status, statusText, http, headers: [[k, v]], text | image, size, wire, ms, ttfb, hops, url } or { error }.
     Never throws. `by`: the agent that sent it. */
  async function run(req, { envId = D.active, sendId = newId(), by = '', name = '', itemId = '' } = {}) {
    const r = clean(req), at = Date.now();
    const entry = { id: newId(), at, by, name, itemId, env: envId, req: r, method: r.method, url: r.url, status: 0, ms: 0, size: 0, error: '' };
    let cancelled = false, stop = null, out, secrets = new Set();
    running.set(sendId, () => { cancelled = true; if (stop) stop(); });
    try {
      let p = prepare(r, envId); secrets = p.secrets;
      const hops = []; let res;
      for (;;) {
        res = await once(p, r.opts, f => { stop = f; if (cancelled) f(); });
        const loc = res.headers.location;
        if (!r.opts.redirect || !loc || ![301, 302, 303, 307, 308].includes(res.status)) break;
        if (hops.length >= 10) throw new Error(__('Çok fazla yönlendirme.'));
        const u = new URL(loc, p.url); if (!/^https?:$/.test(u.protocol)) break;
        hops.push({ status: res.status, url: u.href, ms: res.ms });
        const drop = res.status === 303 || ((res.status === 301 || res.status === 302) && p.method === 'POST');
        let headers = p.headers;
        if (u.origin !== p.url.origin) headers = headers.filter(h => !/^(authorization|cookie|host)$/i.test(h[0]) && h[0].toLowerCase() !== p.authName); // credentials stay with the first server
        if (drop) headers = headers.filter(h => !/^content-/i.test(h[0]));
        p = { ...p, url: u, headers, method: drop && p.method !== 'HEAD' ? 'GET' : p.method, buf: drop ? null : p.buf };
      }
      const headers = []; for (let i = 0; i < res.raw.length; i += 2) headers.push([res.raw[i], res.raw[i + 1]]);
      const type = String(res.headers['content-type'] || '');
      const text = isText(type, res.buf) ? textOf(res.buf, type) : null;
      const fn = (/filename\*?=(?:UTF-8'')?"?([^";]+)/i.exec(String(res.headers['content-disposition'] || '')) || [])[1] || path.posix.basename(p.url.pathname) || 'response';
      bodies.set(entry.id, { buf: res.buf, name: fn.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 120), type });
      while (bodies.size > 20) bodies.delete(bodies.keys().next().value);
      Object.assign(entry, { status: res.status, ms: res.ms + hops.reduce((a, h) => a + h.ms, 0), size: res.buf.length });
      out = {
        id: entry.id, status: res.status, statusText: res.statusText, http: res.http, headers, type, size: res.buf.length, wire: res.wire, ms: entry.ms, ttfb: res.ttfb, hops, url: p.url.href, cut: res.cut,
        sent: { method: p.method, headers: p.headers }, text: text == null ? null : text.slice(0, MAX_TEXT), textCut: text != null && text.length > MAX_TEXT,
        image: text == null && /^image\/(png|jpe?g|gif|webp|bmp|x-icon|avif)/i.test(type) && res.buf.length < 8e6 ? `data:${type.split(';')[0]};base64,${res.buf.toString('base64')}` : null,
      };
    } catch (e) { entry.error = niceError(e); entry.ms = Date.now() - at; out = { id: entry.id, error: entry.error, cancelled, ms: entry.ms }; }
    finally { running.delete(sendId); }
    H.unshift(entry); if (H.length > KEEP) H.length = KEEP;
    write('hist'); send('http:sent', { ...entry });
    Object.defineProperty(out, 'secrets', { value: secrets, enumerable: false });
    return out;
  }

  /* ---------------- items ---------------- */
  const item = id => D.items.find(i => i.id === id);
  function saveItem(x) {
    let it = x.id && item(x.id);
    if (!it) { it = { id: x.id || newId(), type: x.type === 'folder' ? 'folder' : 'req', parent: '' }; D.items.push(it); }
    if (x.name != null) it.name = S(x.name, 200).trim() || (it.type === 'folder' ? __('Yeni klasör') : __('Yeni istek'));
    if (x.parent != null && x.parent !== it.id) { const p = item(x.parent); it.parent = p && p.type === 'folder' ? p.id : ''; }
    if (it.type === 'req' && (x.req || !it.req)) it.req = clean(x.req);
    if (x.by != null) it.by = S(x.by, 40);
    changed();
    return it;
  }
  const under = id => { const out = [id]; for (let i = 0; i < out.length; i++) D.items.forEach(x => { if (x.parent === out[i]) out.push(x.id); }); return out; };
  // "Koleksiyon/Alt klasör" -> its id, made when missing
  function folderAt(p) {
    let parent = '';
    for (const n of String(p || '').split('/').map(s => s.trim()).filter(Boolean)) {
      const f = D.items.find(i => i.type === 'folder' && i.parent === parent && i.name.toLocaleLowerCase('tr') === n.toLocaleLowerCase('tr'));
      parent = f ? f.id : saveItem({ type: 'folder', name: n, parent }).id;
    }
    return parent;
  }
  const pathOf = id => { const p = []; for (let i = item(id), n = 0; i && n < 50; i = item(i.parent), n++) p.unshift(i.name); return p.join('/'); };
  function saveEnv(e) {
    let env = e.id && envOf(e.id);
    const old = new Map((env ? env.vars : []).map(v => [v.id, v]));
    if (!env) { env = { id: newId(), vars: [] }; D.envs.push(env); if (!D.active) D.active = env.id; }
    if (e.name != null) env.name = S(e.name, 100).trim() || __('Yeni ortam');
    if (Array.isArray(e.vars)) env.vars = e.vars.filter(v => v && S(v.k).trim()).slice(0, 500).map(v => { const o = old.get(v.id); return { id: v.id || newId(), k: S(v.k, 200).trim(), v: v.secret && !v.v && v.has && o ? o.v : S(v.v, 100000), secret: !!v.secret, on: v.on !== false }; });
    changed();
    return env;
  }

  /* ---------------- window ---------------- */
  const on = (ch, f) => ipcMain.handle(ch, (_e, ...a) => f(...a));
  on('http:load', () => ({ ...snapshot(), state: D.state, history: H, rev, canEncrypt: canEncrypt(), methods: METHODS }));
  on('http:setState', st => { D.state = st && typeof st === 'object' ? { ...st, tabs: (Array.isArray(st.tabs) ? st.tabs : []).slice(0, 60).map(t => ({ ...t, req: clean(t.req) })) } : null; write('data'); return ++rev; });
  on('http:send', (req, o) => run(req, { envId: D.active, sendId: o && o.sendId, name: S(o && o.name, 200), itemId: S(o && o.itemId, 40) }));
  on('http:cancel', id => { const f = running.get(id); if (f) f(); return !!f; });
  on('http:saveItem', x => saveItem(x || {}));
  on('http:deleteItem', id => { const gone = new Set(under(id)); D.items = D.items.filter(i => !gone.has(i.id)); changed(); return true; });
  // before: the item it is put in front of ('' = the end of the folder)
  on('http:moveItem', (id, parent, before) => {
    const it = item(id); if (!it || under(id).includes(parent)) return false;
    it.parent = parent && item(parent) ? parent : '';
    D.items.splice(D.items.indexOf(it), 1);
    const i = before ? D.items.findIndex(x => x.id === before) : -1;
    D.items.splice(i < 0 ? D.items.length : i, 0, it);
    changed(); return true;
  });
  on('http:duplicate', id => {
    const copy = (src, parent, top) => { const c = { ...JSON.parse(JSON.stringify(src)), id: newId(), parent, name: top ? __('{name} (kopya)', { name: src.name }) : src.name }; D.items.splice(D.items.indexOf(src) + 1, 0, c); if (src.type === 'folder') D.items.filter(i => i.parent === src.id && i.id !== c.id).forEach(k => copy(k, c.id)); return c; };
    const it = item(id); if (!it) return null; const c = copy(it, it.parent, true); changed(); return c;
  });
  on('http:saveEnv', e => { saveEnv(e || {}); return snapshot(); });
  on('http:deleteEnv', id => { D.envs = D.envs.filter(e => e.id !== id); if (D.active === id) D.active = D.envs[0] ? D.envs[0].id : ''; changed(); return snapshot(); });
  on('http:setActive', id => { D.active = envOf(id) ? id : ''; changed(); return true; });
  on('http:clearHistory', () => { H = []; write('hist'); return true; });
  on('http:clearCookies', () => { const n = jar.length; jar.length = 0; return n; });
  on('http:pickFile', async () => { const r = await dialog.showOpenDialog(getWin(), { title: __('Dosya seç'), properties: ['openFile'] }); return r.canceled ? null : r.filePaths[0]; });
  on('http:saveBody', async id => {
    const b = bodies.get(id); if (!b) return { error: __('Yanıt artık bellekte değil; isteği yeniden gönder.') };
    const r = await dialog.showSaveDialog(getWin(), { title: __('Yanıtı kaydet'), defaultPath: b.name });
    if (r.canceled || !r.filePath) return {};
    try { fs.writeFileSync(r.filePath, b.buf); return { path: r.filePath }; } catch (e) { return { error: e.message }; }
  });
  on('http:parseCurl', s => { try { return { req: clean(parseCurl(s)) }; } catch (e) { return { error: e.message }; } });
  // resolve: with the variables filled in (the user copies it to run elsewhere)
  on('http:toCurl', (req, resolve) => {
    const r = clean(req); if (!resolve) return { text: toCurl(r) };
    const V = resolver(D.active); return { text: toCurl(r, V.get) };
  });
  on('http:import', async () => {
    const f = await dialog.showOpenDialog(getWin(), { title: __('Postman koleksiyonu ya da ortamı seç'), properties: ['openFile', 'multiSelections'], filters: [{ name: 'JSON', extensions: ['json'] }] });
    if (f.canceled) return null;
    let reqs = 0, envs = 0;
    for (const p of f.filePaths) { try { const r = importPostman(JSON.parse(fs.readFileSync(p, 'utf8'))); reqs += r.reqs; envs += r.envs; } catch (e) { return { error: path.basename(p) + ': ' + e.message }; } }
    return { reqs, envs };
  });
  function importPostman(j) {
    const r = fromPostman(j); let reqs = 0, envs = 0;
    if (r.env) { saveEnv(r.env); envs++; }
    const add = (l, parent) => { for (const x of l) { const it = { id: newId(), parent, type: x.items ? 'folder' : 'req', name: S(x.name, 200) || __('Adsız') }; if (x.items) { D.items.push(it); add(x.items, it.id); } else { it.req = clean(x.req); D.items.push(it); reqs++; } } };
    if (r.items) add([{ name: r.name, items: r.items }], '');
    changed();
    return { reqs, envs };
  }
  on('http:export', async id => {
    const it = item(id); if (!it || it.type !== 'folder') return null;
    const f = await dialog.showSaveDialog(getWin(), { title: __('Koleksiyonu dışa aktar'), defaultPath: it.name.replace(/[<>:"/\\|?*]/g, '_') + '.postman_collection.json' });
    if (f.canceled || !f.filePath) return {};
    const tree = pid => D.items.filter(i => i.parent === pid).map(i => (i.type === 'folder' ? { name: i.name, items: tree(i.id) } : { name: i.name, req: i.req }));
    try { fs.writeFileSync(f.filePath, JSON.stringify(toPostman(it.name, tree(id)), null, 2)); return { path: f.filePath }; } catch (e) { return { error: e.message }; }
  });

  return {
    run, clean, prepare, saveItem, saveEnv, folderAt, pathOf, importPostman, items: () => D.items, item, envs: () => D.envs, activeEnv: () => D.active,
    shutdown() { for (const f of running.values()) f(); writeNow('data'); writeNow('hist'); },
  };
};
