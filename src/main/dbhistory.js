// VoxStorm — DB mode query history and saved queries (main process). Loaded by db.js.
// History: every query run from the DB editor and by an agent (db_query, run_saved_query), newest
// first, at most MAX entries (the oldest go). Saved queries: name, folder, SQL, an optional bound
// connection / database. Both are plain JSON files in the app's data folder; no passwords or
// connection addresses are ever stored here (a connection is kept by id and name only).
// Also: `:name` parameters of saved queries, substituted as escaped literals for each driver.
const path = require('path');
const fs = require('fs');
const I18N = require('../i18n/i18n.js'); const __ = I18N.t;

const MAX = 2000; // history entries kept
const MAX_SQL = 20000; // characters of SQL kept per history entry
const MAX_SAVED_SQL = 500000;
const isMy = t => t === 'mysql' || t === 'mariadb';

/* ---------------- :name parameters ----------------
   Placeholders outside string literals, quoted identifiers and comments; `::` (PostgreSQL casts)
   and `:=` are not parameters. Returns the parts so substitution never touches anything else. */
function scan(sql, type) {
  const s = String(sql || '');
  const out = []; // { from, to, name }
  let i = 0;
  const n = s.length;
  while (i < n) {
    const ch = s[i], nx = s[i + 1];
    if (ch === '-' && nx === '-') { const e = s.indexOf('\n', i); i = e < 0 ? n : e + 1; continue; }
    if (ch === '#' && isMy(type)) { const e = s.indexOf('\n', i); i = e < 0 ? n : e + 1; continue; }
    if (ch === '/' && nx === '*') { const e = s.indexOf('*/', i + 2); i = e < 0 ? n : e + 2; continue; }
    if (ch === "'" || ch === '"' || ch === '`' || (ch === '[' && type === 'mssql')) {
      const close = ch === '[' ? ']' : ch;
      const bs = ch !== '[' && isMy(type) && ch !== '`'; // MySQL strings take backslash escapes
      i++;
      while (i < n) {
        if (bs && s[i] === '\\') { i += 2; continue; }
        if (s[i] === close) { if (s[i + 1] === close) { i += 2; continue; } i++; break; }
        i++;
      }
      continue;
    }
    if (ch === '$' && type === 'pg') { // dollar quoting: $$ … $$ or $tag$ … $tag$
      const m = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(s.slice(i, i + 70));
      if (m) { const e = s.indexOf(m[0], i + m[0].length); i = e < 0 ? n : e + m[0].length; continue; }
    }
    if (ch === ':') {
      if (nx === ':' ) { i += 2; continue; }
      if (s[i - 1] === ':') { i++; continue; }
      const m = /^:([A-Za-z_][A-Za-z0-9_]*)/.exec(s.slice(i, i + 130));
      if (m && !/[A-Za-z0-9_]/.test(s[i - 1] || '')) { out.push({ from: i, to: i + m[0].length, name: m[1] }); i += m[0].length; continue; }
    }
    i++;
  }
  return out;
}
const paramNames = (sql, type) => [...new Set(scan(sql, type).map(p => p.name))];

// one value as a literal of the driver's SQL
function literal(v, type) {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'boolean') return type === 'pg' ? (v ? 'TRUE' : 'FALSE') : (v ? '1' : '0');
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new Error(__('Geçersiz sayı parametresi.'));
    return String(v);
  }
  if (typeof v === 'object') throw new Error(__('Parametre değerleri metin, sayı, true/false ya da null olmalı.'));
  const s = String(v);
  if (s.includes('\0')) throw new Error(__('Parametre değeri NUL karakteri içeremez.'));
  if (type === 'mssql') return "N'" + s.replace(/'/g, "''") + "'";
  if (type === 'pg') return /\\/.test(s) ? "E'" + s.replace(/\\/g, '\\\\').replace(/'/g, "''") + "'" : "'" + s.replace(/'/g, "''") + "'";
  return "'" + s.replace(/\\/g, '\\\\').replace(/'/g, "''") + "'"; // MySQL / MariaDB (backslash escapes on by default)
}
// the SQL with every :name replaced; a missing value is an error (nothing is run)
function substitute(sql, params, type) {
  const ps = scan(sql, type);
  if (!ps.length) return String(sql);
  const vals = params && typeof params === 'object' ? params : {};
  const has = k => Object.prototype.hasOwnProperty.call(vals, k);
  const missing = [...new Set(ps.filter(p => !has(p.name)).map(p => p.name))];
  if (missing.length) throw new Error(__('Şu parametrelerin değeri verilmedi: {list}', { list: missing.map(x => ':' + x).join(', ') }));
  let out = '', at = 0;
  for (const p of ps) { out += sql.slice(at, p.from) + literal(vals[p.name], type); at = p.to; }
  return out + sql.slice(at);
}

module.exports = function setupDbHistory({ DATA, handle, newId, connById, label, getWin }) {
  const FILES = { history: path.join(DATA, 'db-history.json'), saved: path.join(DATA, 'db-saved.json') };
  const readJson = (f, def) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (_) { return def; } };
  const data = { history: readJson(FILES.history, []), saved: readJson(FILES.saved, []) };
  if (!Array.isArray(data.history)) data.history = [];
  if (!Array.isArray(data.saved)) data.saved = [];
  const timers = {};
  function writeNow(k) {
    clearTimeout(timers[k]); timers[k] = null;
    try {
      const tmp = FILES[k] + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(data[k]), 'utf8');
      fs.renameSync(tmp, FILES[k]);
    } catch (_) {}
  }
  const write = (k, now) => { if (now) writeNow(k); else if (!timers[k]) timers[k] = setTimeout(() => writeNow(k), 700); };
  function flush() { for (const k of Object.keys(timers)) if (timers[k]) writeNow(k); }
  // the window refreshes its lists (an agent ran or saved a query)
  function changed(what, extra) {
    try { const w = getWin(); if (w && !w.isDestroyed()) w.webContents.send('db:queriesChanged', Object.assign({ what }, extra || {})); } catch (_) {}
  }
  const connName = c => (c ? c.name || label(c) : '');
  const short = s => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > 300 ? s.slice(0, 300) + '…' : s; };

  /* ---------------- history ---------------- */
  // e: { connId, db, sql, ms, ok, cancelled, error, rows, affected, summary, source }
  function add(e) {
    const c = connById(e.connId);
    // query_history shows errors to agents: never the server's address
    const redact = s => { s = short(s); for (const x of [c && c.host, c && c.user]) if (x && String(x).length > 2) s = s.split(String(x)).join('•••'); return s; };
    const it = {
      id: newId(), at: Date.now(), connId: e.connId || '', connName: connName(c) || e.connName || '', db: e.db || '',
      sql: String(e.sql || '').slice(0, MAX_SQL), ms: e.ms | 0, ok: !!e.ok,
      rows: e.rows == null ? undefined : e.rows, affected: e.affected || undefined,
      error: e.error ? redact(e.error) : undefined, cancelled: e.cancelled || undefined,
      summary: e.summary || '', source: e.source || undefined,
    };
    data.history.unshift(it);
    if (data.history.length > MAX) data.history.length = MAX;
    write('history');
    if (e.source) changed('history');
    return it;
  }
  // from the result of a run (db.js ctx)
  function fromCtx(ctx) {
    const rows = ctx.results.reduce((a, r) => a + (r.total || 0), 0);
    const err = ctx.failed ? ((ctx.messages || []).find(m => m.type === 'error') || {}).text || __('Hata') : '';
    return { rows: ctx.results.length ? rows : undefined, affected: ctx.affectedTotal || 0, ok: !ctx.failed && !ctx.cancelled, cancelled: !!ctx.cancelled, error: err };
  }
  function query(f = {}) {
    const text = String(f.text || '').toLocaleLowerCase('tr');
    const lim = Math.max(1, Math.min(MAX, Number(f.limit) || 50));
    const out = [];
    for (const h of data.history) {
      if (f.connIds && !f.connIds.has(h.connId)) continue;
      if (f.connId && h.connId !== f.connId) continue;
      if (f.db && String(h.db || '').toLowerCase() !== String(f.db).toLowerCase()) continue;
      if (text && !(h.sql + ' ' + (h.db || '')).toLocaleLowerCase('tr').includes(text)) continue;
      out.push(h);
      if (out.length >= lim) break;
    }
    return out;
  }

  /* ---------------- saved queries ---------------- */
  const cleanFolder = f => String(f || '').replace(/\s*\/\s*/g, '/').replace(/^\/+|\/+$/g, '').trim().slice(0, 120);
  // q: { id?, name, folder?, sql, connId?, db?, by? }; byName: overwrite the query with the same name (and folder)
  function save(q, o = {}) {
    q = q || {};
    const name = String(q.name || '').trim().slice(0, 120) || __('Adsız sorgu');
    const sqlText = String(q.sql || '').slice(0, MAX_SAVED_SQL);
    let it = q.id ? data.saved.find(x => x.id === q.id) : null;
    if (!it && o.byName) {
      const low = name.toLocaleLowerCase('tr'), f = cleanFolder(q.folder);
      it = data.saved.find(x => x.name.toLocaleLowerCase('tr') === low && (x.folder || '') === f)
        || (q.folder == null ? data.saved.find(x => x.name.toLocaleLowerCase('tr') === low) : null);
    }
    // a field left out (undefined) keeps what the query had
    const keep = (k, v) => (v !== undefined ? v || '' : it ? it[k] || '' : '');
    const now = Date.now(), existed = !!it;
    const fields = { name, folder: cleanFolder(keep('folder', q.folder)), sql: sqlText, connId: keep('connId', q.connId), db: keep('db', q.db), at: now };
    if (q.by) fields.by = String(q.by).slice(0, 40); // saved by an agent: marked in the list
    if (it) Object.assign(it, fields);
    else { it = { id: newId(), ...fields, created: now }; data.saved.unshift(it); }
    write('saved', true);
    return { item: it, updated: existed };
  }
  function findSaved(ref) {
    const r = String(ref || '').trim(), low = r.toLocaleLowerCase('tr');
    return data.saved.find(x => x.id === r)
      || data.saved.find(x => x.name.toLocaleLowerCase('tr') === low)
      || data.saved.find(x => ((x.folder ? x.folder + '/' : '') + x.name).toLocaleLowerCase('tr') === low);
  }

  /* ---------------- IPC ---------------- */
  handle('db:history', () => ({ items: data.history }));
  handle('db:historyClear', () => { data.history = []; write('history', true); return { ok: true }; });
  handle('db:historyDelete', ids => {
    const set = new Set(Array.isArray(ids) ? ids : [ids]);
    data.history = data.history.filter(h => !set.has(h.id));
    write('history', true);
    return { ok: true };
  });
  handle('db:saved', () => ({ items: data.saved }));
  handle('db:savedSave', q => save(q, { user: true }));
  handle('db:savedDelete', id => { data.saved = data.saved.filter(x => x.id !== id); write('saved', true); return { ok: true }; });
  handle('db:savedDuplicate', id => {
    const q = data.saved.find(x => x.id === id);
    if (!q) throw new Error(__('Kayıtlı sorgu bulunamadı.'));
    const now = Date.now();
    const copy = { ...q, id: newId(), name: __('{name} (kopya)', { name: q.name }).slice(0, 120), at: now, created: now };
    delete copy.by;
    data.saved.splice(data.saved.indexOf(q) + 1, 0, copy);
    write('saved', true);
    return { item: copy };
  });
  // a folder renamed (or moved under another): every query in it and in its subfolders follows
  handle('db:savedFolder', (from, to) => {
    const a = cleanFolder(from), b = cleanFolder(to);
    if (!a) return { ok: false };
    let n = 0;
    for (const q of data.saved) {
      const f = q.folder || '';
      if (f === a || f.startsWith(a + '/')) { q.folder = cleanFolder(b + f.slice(a.length)); n++; }
    }
    if (n) write('saved', true);
    return { ok: true, count: n };
  });
  handle('db:savedParams', (sqlText, type) => ({ names: paramNames(sqlText, type) }));

  return { add, fromCtx, query, save, findSaved, saved: () => data.saved, flush, changed, paramNames, substitute, MAX, typeOf: id => (connById(id) || {}).type || '' };
};
module.exports.scan = scan;
module.exports.substitute = substitute;
module.exports.literal = literal;
module.exports.paramNames = paramNames;
