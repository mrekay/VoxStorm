// VoxStorm — HTTP client: cURL commands and Postman files (collection v2.0 / v2.1, environments)
// to and from VoxStorm's own request shape (see clean() in httpclient.js).
const I18N = require('../i18n/i18n.js'); const __ = I18N.t;

/* ---------------- cURL ---------------- */
// words of a shell command: bash quotes, $'…', line continuations with \ ^ or `
function tokens(s) {
  s = String(s).replace(/[\\^`]\r?\n/g, ' ');
  // "Copy as cURL (cmd)" escapes with ^
  if (/\^"/.test(s)) s = s.replace(/\^(.)/g, '$1');
  const out = []; let cur = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (/\s/.test(c)) { if (cur != null) { out.push(cur); cur = null; } continue; }
    if (cur == null) cur = '';
    if (c === '$' && s[i + 1] === "'") {
      i += 2;
      for (; i < s.length && s[i] !== "'"; i++) {
        if (s[i] !== '\\') { cur += s[i]; continue; }
        const n = s[++i], h = /^(?:x([0-9a-fA-F]{1,2})|u([0-9a-fA-F]{4}))/.exec(s.slice(i));
        if (h) { cur += String.fromCharCode(parseInt(h[1] || h[2], 16)); i += h[0].length - 1; } else cur += { n: '\n', r: '\r', t: '\t' }[n] || n;
      }
    } else if (c === "'") { for (i++; i < s.length && s[i] !== "'"; i++) cur += s[i]; }
    else if (c === '"') { for (i++; i < s.length && s[i] !== '"'; i++) { if (s[i] === '\\' && /["\\$`]/.test(s[i + 1] || '')) i++; cur += s[i]; } }
    else if (c === '\\' && i + 1 < s.length) cur += s[++i];
    else cur += c;
  }
  if (cur != null) out.push(cur);
  return out;
}
function parseCurl(s) {
  const t = tokens(String(s).trim());
  if (!/^curl(\.exe)?$/i.test(t[0] || '')) throw new Error(__('Bu bir cURL komutu değil.'));
  const r = { method: '', url: '', headers: [], params: [], auth: { type: 'none' }, body: { type: 'none' }, opts: {} };
  const data = [], parts = []; let get = false, head = false;
  const WITH = new Set(['-X', '--request', '-H', '--header', '-d', '--data', '--data-raw', '--data-binary', '--data-ascii', '--data-urlencode', '--json', '-F', '--form', '--form-string', '-u', '--user', '-b', '--cookie', '-A', '--user-agent', '-e', '--referer', '--url', '-m', '--max-time', '-o', '--output', '--connect-timeout', '-x', '--proxy', '-c', '--cookie-jar', '--cacert', '--cert', '--key', '-w', '--write-out', '--retry', '-T', '--upload-file']);
  const hdr = (k, v) => r.headers.push({ k, v, on: true });
  for (let i = 1; i < t.length; i++) {
    let a = t[i], v;
    if (/^--[\w-]+=/.test(a)) { const j = a.indexOf('='); v = a.slice(j + 1); a = a.slice(0, j); }
    else if (/^-[A-Za-z]./.test(a) && !a.startsWith('--')) { // -XPOST, or flags together: -sSL
      if (WITH.has(a.slice(0, 2))) { v = a.slice(2); a = a.slice(0, 2); }
      else { const rest = a.slice(2); t.splice(i + 1, 0, '-' + rest); a = a.slice(0, 2); }
    }
    if (WITH.has(a) && v == null) v = t[++i] || '';
    switch (a) {
      case '-X': case '--request': r.method = v.toUpperCase(); break;
      case '--url': r.url = v; break;
      case '-H': case '--header': { const j = v.indexOf(':'); if (j > 0) hdr(v.slice(0, j).trim(), v.slice(j + 1).trim()); break; }
      case '-d': case '--data': case '--data-raw': case '--data-binary': case '--data-ascii': data.push(v); break;
      case '--data-urlencode': { const j = v.indexOf('='); data.push(j < 0 ? encodeURIComponent(v) : v.slice(0, j + 1) + encodeURIComponent(v.slice(j + 1))); break; }
      case '--json': data.push(v); if (!r.headers.some(h => /^content-type$/i.test(h.k))) hdr('Content-Type', 'application/json'); break;
      case '-F': case '--form': case '--form-string': { const j = v.indexOf('='), k = v.slice(0, j), x = v.slice(j + 1); parts.push(a !== '--form-string' && x.startsWith('@') ? { k, v: '', file: x.slice(1).replace(/;.*$/, ''), on: true } : { k, v: x, on: true }); break; }
      case '-u': case '--user': { const j = v.indexOf(':'); r.auth = { type: 'basic', user: j < 0 ? v : v.slice(0, j), pass: j < 0 ? '' : v.slice(j + 1) }; break; }
      case '-b': case '--cookie': hdr('Cookie', v); break;
      case '-A': case '--user-agent': hdr('User-Agent', v); break;
      case '-e': case '--referer': hdr('Referer', v); break;
      case '-m': case '--max-time': r.opts.timeout = Number(v); break;
      case '-k': case '--insecure': r.opts.insecure = true; break;
      case '-G': case '--get': get = true; break;
      case '-I': case '--head': head = true; break;
      default: if (!a.startsWith('-') && !r.url) r.url = a;
    }
  }
  if (!r.url) throw new Error(__('cURL komutunda adres yok.'));
  const type = (r.headers.find(h => /^content-type$/i.test(h.k)) || {}).v || '';
  if (get && data.length) { r.url += (r.url.includes('?') ? '&' : '?') + data.join('&'); }
  else if (parts.length) r.body = { type: 'multipart', parts };
  else if (data.length) {
    const s2 = data.join('&');
    let json = /json/i.test(type); if (!type) { try { json = typeof JSON.parse(s2) === 'object'; } catch (_) {} }
    if (json) { r.body = { type: 'json', text: s2 }; if (/^application\/json$/i.test(type)) r.headers = r.headers.filter(h => !/^content-type$/i.test(h.k)); }
    else if (!type || /x-www-form-urlencoded/i.test(type)) { r.body = { type: 'form', form: formRows(s2) }; r.headers = r.headers.filter(h => !/^content-type$/i.test(h.k)); }
    else r.body = { type: 'text', text: s2, ctype: type };
  }
  const b = r.headers.findIndex(h => /^authorization$/i.test(h.k) && /^bearer\s+/i.test(h.v));
  if (b >= 0) { r.auth = { type: 'bearer', token: r.headers[b].v.replace(/^bearer\s+/i, '') }; r.headers.splice(b, 1); }
  r.method = r.method || (head ? 'HEAD' : (data.length || parts.length) && !get ? 'POST' : 'GET');
  return r;
}
const un = s => { try { return decodeURIComponent(s.replace(/\+/g, ' ')); } catch (_) { return s; } };
const formRows = s => s.split('&').filter(Boolean).map(x => { const i = x.indexOf('='); return { k: un(i < 0 ? x : x.slice(0, i)), v: i < 0 ? '' : un(x.slice(i + 1)), on: true }; });
const q = s => "'" + String(s).replace(/'/g, "'\\''") + "'";
function toCurl(r, get = s => s) {
  const out = ['curl' + (r.method === 'GET' && r.body.type === 'none' ? '' : r.method === 'HEAD' ? ' -I' : ' -X ' + r.method) + (r.opts.redirect ? ' -L' : '') + (r.opts.insecure ? ' -k' : '')];
  let url = get(r.url); const a = r.auth;
  if (a.type === 'apikey' && a.in === 'query' && a.key) url += (url.includes('?') ? '&' : '?') + get(a.key) + '=' + encodeURIComponent(get(a.value));
  out[0] += ' ' + q(url);
  for (const h of r.headers) if (h.on && h.k) out.push('-H ' + q(get(h.k) + ': ' + get(h.v)));
  if (a.type === 'bearer') out.push('-H ' + q('Authorization: Bearer ' + get(a.token)));
  if (a.type === 'basic') out.push('-u ' + q(get(a.user) + ':' + get(a.pass)));
  if (a.type === 'apikey' && a.in === 'header' && a.key) out.push('-H ' + q(get(a.key) + ': ' + get(a.value)));
  const b = r.body, typed = r.headers.some(h => h.on && /^content-type$/i.test(h.k));
  const ct = t => { if (!typed) out.push('-H ' + q('Content-Type: ' + t)); };
  if (b.type === 'json') { ct('application/json'); out.push('--data-raw ' + q(get(b.text))); }
  else if (b.type === 'text') { ct(get(b.ctype) || 'text/plain'); out.push('--data-raw ' + q(get(b.text))); }
  else if (b.type === 'form') for (const x of b.form.filter(y => y.on && y.k)) out.push('--data-urlencode ' + q(get(x.k) + '=' + get(x.v)));
  else if (b.type === 'multipart') for (const x of b.parts.filter(y => y.on && y.k)) out.push('-F ' + q(get(x.k) + '=' + (x.file ? '@' + x.file : get(x.v))));
  else if (b.type === 'file') { ct(get(b.ctype) || 'application/octet-stream'); out.push('--data-binary ' + q('@' + b.file)); }
  return out.join(' \\\n  ');
}

/* ---------------- Postman ---------------- */
const pv = (l, k) => { if (!l) return ''; if (Array.isArray(l)) { const x = l.find(y => y.key === k); return x && x.value != null ? String(x.value) : ''; } return l[k] != null ? String(l[k]) : ''; };
const pRows = l => (Array.isArray(l) ? l : []).map(x => ({ k: String(x.key || ''), v: x.value == null ? '' : String(x.value), on: !x.disabled }));
function pAuth(a, inherited) {
  if (!a) return inherited || { type: 'none' };
  if (a.type === 'bearer') return { type: 'bearer', token: pv(a.bearer, 'token') };
  if (a.type === 'basic') return { type: 'basic', user: pv(a.basic, 'username'), pass: pv(a.basic, 'password') };
  if (a.type === 'apikey') return { type: 'apikey', key: pv(a.apikey, 'key'), value: pv(a.apikey, 'value'), in: pv(a.apikey, 'in') === 'query' ? 'query' : 'header' };
  return { type: 'none' };
}
// -> { name, items: [{ name, items } | { name, req }], env: { name, vars } }
function fromPostman(j) {
  if (j && Array.isArray(j.values) && !j.item) return { env: { name: j.name, vars: j.values.map(v => ({ k: v.key, v: v.value == null ? '' : String(v.value), secret: v.type === 'secret', on: v.enabled !== false })) } };
  if (!j || !j.info || !Array.isArray(j.item)) throw new Error(__('Postman koleksiyonu (v2) ya da ortam dosyası değil.'));
  const body = b => {
    if (!b || !b.mode) return { type: 'none' };
    if (b.mode === 'raw') { const l = b.options && b.options.raw && b.options.raw.language; let json = l === 'json'; if (!l) { try { json = typeof JSON.parse(b.raw) === 'object'; } catch (_) {} } return json ? { type: 'json', text: b.raw } : { type: 'text', text: b.raw, ctype: { xml: 'application/xml', html: 'text/html', javascript: 'application/javascript' }[l] || 'text/plain' }; }
    if (b.mode === 'urlencoded') return { type: 'form', form: pRows(b.urlencoded) };
    if (b.mode === 'formdata') return { type: 'multipart', parts: (b.formdata || []).map(x => ({ k: x.key, v: x.type === 'file' ? '' : x.value, on: !x.disabled, ...(x.type === 'file' ? { file: String([].concat(x.src || '')[0] || '') } : {}) })) };
    if (b.mode === 'graphql') { const g = b.graphql || {}; let v = {}; try { v = JSON.parse(g.variables || '{}'); } catch (_) {} return { type: 'json', text: JSON.stringify({ query: g.query, variables: v }, null, 2) }; }
    if (b.mode === 'file') return { type: 'file', file: String((b.file && b.file.src) || '') };
    return { type: 'none' };
  };
  const walk = (l, auth) => l.map(x => {
    const a = pAuth(x.auth || (x.request && x.request.auth), auth);
    if (Array.isArray(x.item)) return { name: x.name, items: walk(x.item, a) };
    const r = typeof x.request === 'string' ? { url: x.request, method: 'GET' } : x.request || {};
    const url = typeof r.url === 'string' ? r.url : (r.url && r.url.raw) || '';
    const params = r.url && Array.isArray(r.url.query) ? pRows(r.url.query) : [];
    // :id in the path -> its value
    const vars = (r.url && r.url.variable) || [];
    const full = vars.reduce((s, v) => (v.key && v.value ? s.replace(new RegExp('/:' + v.key.replace(/[^\w]/g, '\\$&') + '(?=/|\\?|$)'), '/' + v.value) : s), url);
    return { name: x.name, req: { method: r.method, url: full, params, headers: pRows(r.header), auth: a, body: body(r.body) } };
  });
  const vars = Array.isArray(j.variable) ? j.variable.filter(v => v.key) : [];
  return { name: j.info.name, items: walk(j.item, pAuth(j.auth)), env: vars.length ? { name: j.info.name, vars: vars.map(v => ({ k: v.key, v: v.value == null ? '' : String(v.value), secret: v.type === 'secret', on: !v.disabled })) } : null };
}
function toPostman(name, items) {
  const rows = l => l.map(x => ({ key: x.k, value: x.v, ...(x.on ? {} : { disabled: true }) }));
  const kv = o => Object.entries(o).map(([key, value]) => ({ key, value, type: 'string' }));
  const auth = a => (a.type === 'bearer' ? { type: 'bearer', bearer: kv({ token: a.token }) } : a.type === 'basic' ? { type: 'basic', basic: kv({ username: a.user, password: a.pass }) } : a.type === 'apikey' ? { type: 'apikey', apikey: kv({ key: a.key, value: a.value, in: a.in }) } : { type: 'noauth' });
  const body = b => (b.type === 'json' ? { mode: 'raw', raw: b.text, options: { raw: { language: 'json' } } } : b.type === 'text' ? { mode: 'raw', raw: b.text } : b.type === 'form' ? { mode: 'urlencoded', urlencoded: rows(b.form) }
    : b.type === 'multipart' ? { mode: 'formdata', formdata: b.parts.map(x => ({ key: x.k, ...(x.file ? { type: 'file', src: x.file } : { type: 'text', value: x.v }), ...(x.on ? {} : { disabled: true }) })) } : b.type === 'file' ? { mode: 'file', file: { src: b.file } } : undefined);
  const walk = l => l.map(x => (x.items ? { name: x.name, item: walk(x.items) } : { name: x.name, request: { method: x.req.method, header: rows(x.req.headers), auth: auth(x.req.auth), body: body(x.req.body), url: { raw: x.req.url, ...(x.req.params.length ? { query: rows(x.req.params) } : {}) } } }));
  return { info: { name, schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' }, item: walk(items) };
}
module.exports = { parseCurl, toCurl, fromPostman, toPostman };
