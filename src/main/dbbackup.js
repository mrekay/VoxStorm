// VoxStorm — database backup and restore (DB mode, and the db_backup / db_restore agent tools).
// Scheduled backups with retention: dbschedule.js, created at the end with this file's dump helpers.
// registerDb (db.js) hands in its password flow (withConn), the driver config builders and a few helpers;
// this file opens its own plain driver connection per job (no metadata-pool timeouts), writes the dump
// (dbdump.js) through a file stream, gzip optional, and restores a .sql / .sql.gz file statement by
// statement (DELIMITER blocks for MySQL, $$ quoting for PostgreSQL, GO batches for MSSQL).
// The file is written as <name>.part and renamed at the end; a cancelled or failed backup leaves nothing.
const path = require('path');
const fs = require('fs');
const zlib = require('zlib');
const { StringDecoder } = require('string_decoder');
const { shell } = require('electron');
const I18N = require('../i18n/i18n.js'); const __ = I18N.t;
const DUMP = require('./dbdump');

const isMy = t => t === 'mysql' || t === 'mariadb';
const cancelErr = () => Object.assign(new Error('cancelled'), { cancelled: true });

/* ---------------- statement splitter (restore) ----------------
   Fed one line at a time; returns the statements completed on that line as { sql, line, count }.
   Knows comments, strings, quoted names, $tag$ quoting (pg), DELIMITER lines (MySQL) and GO (MSSQL). */
class Splitter {
  constructor(type) {
    this.my = isMy(type); this.pg = type === 'pg'; this.ms = type === 'mssql';
    this.delim = this.ms ? null : ';';
    this.cur = ''; this.has = false; this.first = 0; this.line = 0;
    this.str = null; this.bs = false; this.block = 0; this.dollar = null;
  }
  mark() { if (!this.has) { this.has = true; this.first = this.line; } }
  emit(out, count) {
    if (this.has) out.push({ sql: this.cur.trim(), line: this.first, count });
    this.cur = ''; this.has = false;
  }
  feed(line) {
    this.line++;
    const out = [];
    const free = !this.str && !this.block && !this.dollar;
    if (free && this.my) { const m = /^\s*DELIMITER\s+(\S+)\s*$/i.exec(line); if (m) { this.delim = m[1]; return out; } }
    if (free && this.ms) {
      const m = /^\s*GO(?:\s+(\d+))?\s*(?:--.*)?$/i.exec(line);
      if (m) { this.emit(out, Math.max(1, Math.min(1000, parseInt(m[1] || '1', 10) || 1))); return out; }
    }
    if (free && this.pg && !this.has && /^\s*\\/.test(line)) throw Object.assign(new Error('psql meta-command'), { code: 'PSQL_META', line: this.line });
    const n = line.length;
    let i = 0, s = 0;
    while (i < n) {
      const ch = line[i];
      if (this.block) {
        if (ch === '*' && line[i + 1] === '/') { this.block--; i += 2; continue; }
        if (!this.my && ch === '/' && line[i + 1] === '*') { this.block++; i += 2; continue; }
        i++; continue;
      }
      if (this.str) {
        if (this.bs && ch === '\\') { i += 2; continue; }
        if (ch === this.str) { if (line[i + 1] === this.str) { i += 2; continue; } this.str = null; }
        i++; continue;
      }
      if (this.dollar) {
        const k = line.indexOf(this.dollar, i);
        if (k < 0) { i = n; continue; }
        i = k + this.dollar.length; this.dollar = null; continue;
      }
      if (ch === '-' && line[i + 1] === '-' && (!this.my || i + 2 >= n || /\s/.test(line[i + 2]))) break; // comment to the end of the line
      if (this.my && ch === '#') break;
      if (ch === '/' && line[i + 1] === '*') {
        if (this.my && (line[i + 2] === '!' || line[i + 2] === '+')) this.mark(); // /*!40101 … */ runs on MySQL
        this.block = 1; i += 2; continue;
      }
      if (this.delim && line.startsWith(this.delim, i)) {
        this.cur += line.slice(s, i);
        i += this.delim.length; s = i;
        this.emit(out, 1);
        continue;
      }
      if (ch === '\'' || (this.my && ch === '"')) {
        this.mark(); this.str = ch;
        this.bs = this.my || (this.pg && /[eE]/.test(line[i - 1] || '') && !/[A-Za-z0-9_]/.test(line[i - 2] || ''));
        i++; continue;
      }
      if (ch === '"' || (this.my && ch === '`')) { this.mark(); this.str = ch; this.bs = false; i++; continue; }
      if (this.ms && ch === '[') { this.mark(); this.str = ']'; this.bs = false; i++; continue; }
      if (this.pg && ch === '$' && !/[A-Za-z0-9_]/.test(line[i - 1] || '')) {
        const m = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(line.slice(i, i + 80));
        if (m) { this.mark(); this.dollar = m[0]; i += m[0].length; continue; }
      }
      if (!/\s/.test(ch)) this.mark();
      i++;
    }
    this.cur += line.slice(s) + '\n';
    return out;
  }
  end() { const out = []; this.emit(out, 1); return out; }
}

module.exports = function dbBackup({ handle, withConn, connById, passwordOf, friendly, scrub, dialog, getWin, app, DATA, drivers, configs }) {
  const STATE = path.join(DATA, 'db-backup.json');
  let state = {};
  try { state = JSON.parse(fs.readFileSync(STATE, 'utf8')) || {}; } catch (_) {}
  const saveState = () => { try { fs.writeFileSync(STATE, JSON.stringify(state, null, 1), 'utf8'); } catch (_) {} };
  const defaultFolder = () => {
    if (state.folder && fs.existsSync(state.folder)) return state.folder;
    let docs = ''; try { docs = app.getPath('documents'); } catch (_) { docs = app.getPath('home'); }
    return path.join(docs, 'VoxStorm Backups');
  };
  const pad = n => String(n).padStart(2, '0');
  function defaultName(db, gz) {
    const d = new Date();
    const base = String(db || 'database').replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 60) || 'database';
    return `${base}_${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}.sql${gz ? '.gz' : ''}`;
  }
  const jobs = new Map(); // job id -> { cancel }
  const early = new Set(); // cancelled before the job had connected
  const register = (job, cancel) => { jobs.set(job, { cancel }); if (early.delete(job)) cancel(); };
  const made = new Set(); // backups written in this run (may be shown in the folder)
  const pickedSave = new Set(), pickedOpen = new Set(); // paths the user chose in a file dialog

  /* ---------------- a plain driver connection ---------------- */
  async function rawConn(c, pw, db) {
    const L = drivers();
    if (c.type === 'mssql') {
      const cfg = configs.mssql(c, pw, db, 'session');
      cfg.pool = { max: 1, min: 0, idleTimeoutMillis: 3600e3 }; // one connection: SET IDENTITY_INSERT and friends stay
      const pool = new L.mssql.ConnectionPool(cfg);
      pool.on('error', () => {});
      await pool.connect();
      return {
        q: async text => (await pool.request().query(text)).recordset || [],
        exec: text => pool.request().batch(text),
        stream: (text, onRow) => new Promise((resolve, reject) => {
          let done = false;
          const fin = e => { if (done) return; done = true; if (e) reject(e); else resolve(); };
          const req = pool.request(); req.stream = true; req.arrayRowMode = true;
          const stop = e => { try { req.cancel(); } catch (_) {} fin(e); };
          req.on('row', row => {
            if (done) return;
            let p; try { p = onRow(row); } catch (e) { stop(e); return; }
            if (p) { req.pause(); p.then(() => { if (!done) req.resume(); }, stop); }
          });
          req.on('error', e => fin(e));
          req.on('done', () => fin());
          req.query(text);
        }),
        version: async () => { const r = await pool.request().query("SELECT CONVERT(nvarchar(200), SERVERPROPERTY('ProductVersion')) AS v, CONVERT(nvarchar(200), SERVERPROPERTY('Edition')) AS e"); return `SQL Server ${r.recordset[0].v} (${r.recordset[0].e})`; },
        kill: () => { pool.close().catch(() => {}); },
        close: () => pool.close().catch(() => {}),
      };
    }
    if (c.type === 'pg') {
      // every value as the server's text: exact numbers, dates, json, arrays, bytea (hex)
      const client = new L.pg.Client({ ...configs.pg(c, pw, db, 'session'), types: { getTypeParser: () => v => v } });
      client.on('error', () => {});
      await client.connect();
      return {
        q: async (text, params) => (await client.query(text, params || [])).rows,
        exec: text => client.query(text),
        cursor: async (text, onRow, w) => {
          await client.query('DECLARE vs_backup NO SCROLL CURSOR FOR ' + text);
          try {
            for (;;) {
              if (w.stopped()) throw cancelErr();
              const r = await client.query({ text: 'FETCH FORWARD 1000 FROM vs_backup', rowMode: 'array' });
              const kinds = r.fields.map(f => (f.dataTypeID === 16 ? 'bool' : DUMP.PG_NUM.has(String(f.dataTypeID)) ? 'num' : ''));
              for (const row of r.rows) { const p = onRow(row, kinds); if (p) await p; }
              if (r.rows.length < 1000) break;
            }
          } finally { await client.query('CLOSE vs_backup').catch(() => {}); }
        },
        version: async () => 'PostgreSQL ' + (await client.query('SHOW server_version')).rows[0].server_version,
        kill: () => { client.end().catch(() => {}); },
        close: () => client.end().catch(() => {}),
      };
    }
    const conn = L.mysql.createConnection({
      ...configs.my(c, pw, db, 'session'), multipleStatements: false, jsonStrings: true,
      typeCast: (f, next) => (f.type === 'GEOMETRY' ? f.buffer() : next()), // the stored bytes, not parsed points
    });
    conn.on('error', () => {});
    await new Promise((res, rej) => conn.connect(e => (e ? rej(e) : res())));
    const q = (text, params) => new Promise((res, rej) => (params ? conn.query(text, params, (e, rows) => (e ? rej(e) : res(rows))) : conn.query({ sql: text }, (e, rows) => (e ? rej(e) : res(rows)))));
    return {
      q, exec: text => q(text),
      stream: (text, onRow) => new Promise((resolve, reject) => {
        let done = false;
        const fin = e => { if (done) return; done = true; if (e) reject(e); else resolve(); };
        const stop = e => { try { conn.destroy(); } catch (_) {} fin(e); };
        const query = conn.query({ sql: text, rowsAsArray: true });
        query.on('result', row => {
          if (done) return;
          let p; try { p = onRow(row); } catch (e) { stop(e); return; }
          if (p) { conn.pause(); p.then(() => { if (!done) conn.resume(); }, stop); }
        });
        query.on('error', e => fin(e));
        query.on('end', () => fin());
      }),
      version: async () => { const r = await q('SELECT VERSION() AS v'); return (/mariadb/i.test(r[0].v) ? 'MariaDB ' : 'MySQL ') + r[0].v; },
      kill: () => { try { conn.destroy(); } catch (_) {} },
      close: () => new Promise(r => conn.end(() => r())),
    };
  }

  // tables with an estimate of their rows (for the checklist and the progress bar)
  async function listTables(cn, type) {
    let rows;
    if (type === 'mssql') rows = await cn.q('SELECT s.name AS s, t.name AS n, (SELECT SUM(p.rows) FROM sys.partitions p WHERE p.object_id = t.object_id AND p.index_id IN (0, 1)) AS r FROM sys.tables t JOIN sys.schemas s ON s.schema_id = t.schema_id WHERE t.is_ms_shipped = 0 ORDER BY s.name, t.name');
    else if (type === 'pg') {
      rows = await cn.q(`SELECT n.nspname AS s, c.relname AS n, GREATEST(c.reltuples, 0)::bigint::text AS r FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind IN ('r', 'p') AND n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'
          AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
        ORDER BY n.nspname = 'public' DESC, n.nspname, c.relname`);
    } else rows = await cn.q("SELECT '' AS s, TABLE_NAME AS n, TABLE_ROWS AS r FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE IN ('BASE TABLE', 'SYSTEM VERSIONED') ORDER BY TABLE_NAME");
    return rows.map(r => ({ schema: r.s || '', name: r.n, rows: Math.max(0, Number(r.r) || 0) }));
  }

  /* ---------------- file writer: backpressure, cancel, progress ---------------- */
  function makeWriter(file, gz, tick) {
    const fileOut = fs.createWriteStream(file);
    const head = gz ? zlib.createGzip({ level: 6 }) : fileOut;
    if (gz) head.pipe(fileOut);
    let err = null, stopped = false;
    const waiters = new Set();
    const wake = () => { for (const f of [...waiters]) f(); };
    const onErr = e => { if (!err) err = e; wake(); };
    fileOut.on('error', onErr);
    if (gz) head.on('error', onErr);
    const check = () => { if (err) throw err; if (stopped) throw cancelErr(); };
    const drain = () => new Promise(res => {
      const f = () => { head.removeListener('drain', f); waiters.delete(f); res(); };
      waiters.add(f); head.on('drain', f);
    }).then(check);
    const w = {
      bytes: 0, rows: 0, phaseName: 'schema', tableName: '', ti: 0, tn: 0,
      out(s) {
        if (err || stopped) return Promise.reject(err || cancelErr());
        w.bytes += Buffer.byteLength(s);
        tick(w);
        return head.write(s) ? null : drain();
      },
      put(s) { return w.out(s) || Promise.resolve(); },
      wait(p) { return p || Promise.resolve(); },
      row() { w.rows++; },
      table(name, i, n) { w.tableName = name; w.ti = i; w.tn = n; tick(w, true); },
      phase(p) { w.phaseName = p; tick(w, true); },
      stop() { stopped = true; wake(); },
      stopped: () => stopped,
      end: () => new Promise((res, rej) => {
        if (err) { rej(err); return; }
        fileOut.once('finish', res); fileOut.once('error', rej);
        head.end();
      }),
      abort: () => new Promise(res => {
        stopped = true;
        if (fileOut.closed || fileOut.destroyed) { res(); return; }
        fileOut.once('close', res);
        try { if (gz) head.destroy(); } catch (_) {}
        try { fileOut.destroy(); } catch (_) {}
        setTimeout(res, 2000);
      }),
    };
    return w;
  }

  function progressSender(job, kind, extra) {
    let last = 0;
    return (data, force) => {
      const now = Date.now();
      if (!force && now - last < 250) return;
      last = now;
      const win = getWin();
      if (win && !win.isDestroyed()) win.webContents.send('db:backupProgress', { job, kind, ...extra, ...data });
    };
  }

  /* ---------------- backup ---------------- */
  // o: { db, tables: [{ schema, name }], data, objects, drop, gz, batch, file }
  async function runBackup(c, pw, o, job, extra = {}) {
    const file = path.resolve(o.file);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const part = file + '.part';
    const send = progressSender(job, 'backup', { file: path.basename(file), conn: c.name || '', db: o.db, ...extra });
    const t0 = Date.now();
    const cn = await rawConn(c, pw, o.db);
    const estRows = (o.tables || []).reduce((a, t) => a + (Number(t.rows) || 0), 0);
    const w = makeWriter(part, !!o.gz, (x, force) => send({ phase: x.phaseName, table: x.tableName, i: x.ti, n: x.tn, rows: x.rows, bytes: x.bytes, estRows }, force));
    register(job, () => { w.stop(); cn.kill(); });
    send({ phase: 'start', rows: 0, bytes: 0, estRows }, true);
    try {
      if (c.type === 'pg') {
        for (const s of ["SET datestyle = 'ISO, YMD'", "SET intervalstyle = 'postgres'", 'SET extra_float_digits = 3', "SET bytea_output = 'hex'", "SET TimeZone = 'UTC'", 'SET search_path = pg_catalog']) await cn.q(s).catch(() => {});
        await cn.q('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      } else if (isMy(c.type)) {
        for (const s of ["SET SESSION time_zone = '+00:00'", 'SET SESSION net_write_timeout = 600', 'SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ']) await cn.q(s).catch(() => {});
        await cn.q('START TRANSACTION /*!40100 WITH CONSISTENT SNAPSHOT */').catch(() => {});
      }
      const server = await cn.version().catch(() => '');
      await DUMP.dump(c.type, cn, {
        db: o.db, server, tables: o.tables || [], data: o.data !== false, objects: o.objects !== false, drop: o.drop !== false,
        batch: Math.max(1, Math.min(5000, parseInt(o.batch, 10) || 500)),
      }, w);
      await w.end();
      fs.renameSync(part, file);
    } catch (e) {
      const cancelled = w.stopped();
      await w.abort();
      try { fs.unlinkSync(part); } catch (_) {}
      jobs.delete(job);
      cn.close();
      send({ phase: cancelled ? 'cancelled' : 'error' }, true);
      if (cancelled) return { cancelled: true };
      throw e;
    }
    jobs.delete(job);
    cn.close();
    const size = fs.statSync(file).size;
    made.add(file);
    send({ phase: 'done', rows: w.rows, bytes: w.bytes, size, path: file, tables: (o.tables || []).length }, true);
    return { ok: true, file, size, tables: (o.tables || []).length, rows: w.rows, ms: Date.now() - t0 };
  }

  /* ---------------- restore ---------------- */
  const clipSql = s => { s = String(s || '').replace(/^(\s*--[^\n]*\n)+/, '').trim(); return s.length > 1500 ? s.slice(0, 1500) + ' …' : s; };
  function isGzip(file) {
    try { const fd = fs.openSync(file, 'r'); const b = Buffer.alloc(2); fs.readSync(fd, b, 0, 2, 0); fs.closeSync(fd); return b[0] === 0x1f && b[1] === 0x8b; } catch (_) { return false; }
  }
  // o: { db, file }
  async function runRestore(c, pw, o, job, extra = {}) {
    if (c.readOnly) throw new Error(__('Bu bağlantı salt okunur; yedekten geri yükleme yapılamaz.'));
    const file = path.resolve(o.file);
    const size = fs.statSync(file).size;
    const send = progressSender(job, 'restore', { file: path.basename(file), conn: c.name || '', db: o.db, ...extra });
    const t0 = Date.now();
    const cn = await rawConn(c, pw, o.db);
    let stopped = false, n = 0;
    register(job, () => { stopped = true; cn.kill(); });
    const rs = fs.createReadStream(file);
    const src = isGzip(file) ? rs.pipe(zlib.createGunzip()) : rs;
    const sp = new Splitter(c.type);
    const dec = new StringDecoder('utf8');
    const tick = force => send({ phase: 'run', statements: n, bytes: rs.bytesRead, size }, force);
    const run = async st => {
      if (isMy(c.type) || c.type === 'pg') {
        // pg_dump / mysqldump plain files with COPY … FROM stdin data cannot be run statement by statement
        if (c.type === 'pg' && /^COPY\b[\s\S]*\bFROM\s+stdin/i.test(clipSql(st.sql))) throw Object.assign(new Error('copy'), { code: 'PSQL_COPY', line: st.line });
      }
      for (let k = 0; k < st.count; k++) {
        if (stopped) throw cancelErr();
        try { await cn.exec(st.sql); } catch (e) { if (stopped) throw cancelErr(); throw Object.assign(e, { stmt: st }); }
      }
      n++; tick();
    };
    send({ phase: 'start', statements: 0, bytes: 0, size }, true);
    try {
      let rest = '', first = true;
      for await (const chunk of src) {
        let text = rest + dec.write(chunk);
        if (first) { text = text.replace(/^﻿/, ''); first = false; }
        const lines = text.split('\n');
        rest = lines.pop();
        for (const l of lines) for (const st of sp.feed(l.replace(/\r$/, ''))) await run(st);
      }
      rest += dec.end();
      if (rest) for (const st of sp.feed(rest.replace(/\r$/, ''))) await run(st);
      for (const st of sp.end()) await run(st);
    } catch (e) {
      rs.destroy();
      jobs.delete(job);
      cn.close();
      if (stopped || e.cancelled) { send({ phase: 'cancelled', statements: n }, true); return { cancelled: true, statements: n }; }
      send({ phase: 'error', statements: n }, true);
      if (e.code === 'PSQL_META') return { error: __('Bu dosya psql komutları içeriyor (satır {line}); yalnızca düz SQL dosyaları geri yüklenebilir.', { line: e.line }), statements: n };
      if (e.code === 'PSQL_COPY') return { error: __('Bu dosya COPY … FROM stdin biçiminde veri içeriyor (pg_dump); bu biçim desteklenmiyor. pg_dump’ı --inserts ile kullan ya da VoxStorm yedeği al.'), line: e.line, statements: n };
      if (e.stmt) {
        const msg = [e.message, e.detail && __('Ayrıntı: {text}', { text: e.detail }), e.hint && __('İpucu: {text}', { text: e.hint })].filter(Boolean).join('\n');
        return { error: scrub(msg || String(e), pw), statement: clipSql(e.stmt.sql), line: e.stmt.line, index: n + 1, statements: n };
      }
      throw e; // reading the file failed, or the connection: withConn makes it a message
    }
    jobs.delete(job);
    cn.close();
    send({ phase: 'done', statements: n, bytes: size, size }, true);
    return { ok: true, statements: n, ms: Date.now() - t0 };
  }

  /* ---------------- IPC (DB mode window) ---------------- */
  const winOf = () => { const w = getWin(); return w && !w.isDestroyed() ? w : null; };
  handle('db:backupInfo', (id, db, pw) => withConn(id, pw, async (c, p) => {
    if (!db && !c.database) throw new Error(__('Bir veritabanı seç.'));
    const cn = await rawConn(c, p, db || c.database);
    try { return { type: c.type, db: db || c.database, readOnly: !!c.readOnly, tables: await listTables(cn, c.type), folder: defaultFolder(), name: defaultName(db || c.database, !!state.gz), gz: !!state.gz, batch: state.batch || 500 }; } finally { cn.close(); }
  }));
  handle('db:backupPick', async (name, gz) => {
    const w = winOf();
    const base = String(name || defaultName('', gz)).replace(/[\\/:*?"<>|]+/g, '_');
    const opts = {
      title: __('Yedeği kaydet'), defaultPath: path.join(defaultFolder(), base),
      filters: gz ? [{ name: __('Sıkıştırılmış SQL (.sql.gz)'), extensions: ['gz'] }, { name: __('Tüm dosyalar'), extensions: ['*'] }] : [{ name: 'SQL', extensions: ['sql'] }, { name: __('Tüm dosyalar'), extensions: ['*'] }],
    };
    const r = await (w ? dialog.showSaveDialog(w, opts) : dialog.showSaveDialog(opts));
    if (r.canceled || !r.filePath) return { canceled: true };
    let file = r.filePath;
    if (gz && !/\.gz$/i.test(file)) file += /\.sql$/i.test(file) ? '.gz' : '.sql.gz';
    if (!gz && !/\.sql$/i.test(file) && !path.extname(file)) file += '.sql';
    pickedSave.add(file);
    return { file };
  });
  handle('db:backupRun', (job, id, o, pw) => {
    o = o || {};
    if (!pickedSave.has(o.file)) return { error: __('Önce yedek dosyasının yerini seç.') };
    return withConn(id, pw, async (c, p) => {
      state.folder = path.dirname(o.file); state.gz = !!o.gz; state.batch = parseInt(o.batch, 10) || 500; saveState();
      const tables = Array.isArray(o.tables) ? o.tables.map(t => ({ schema: String(t.schema || ''), name: String(t.name || ''), rows: Number(t.rows) || 0 })) : [];
      if (!tables.length) throw new Error(__('Yedeklenecek tablo seçilmedi.'));
      return runBackup(c, p, { ...o, tables }, String(job));
    });
  });
  handle('db:backupCancel', job => {
    const j = jobs.get(String(job));
    if (j) j.cancel();
    else { early.add(String(job)); if (early.size > 50) early.delete(early.values().next().value); }
    return { ok: true };
  });
  handle('db:backupReveal', file => { if (!made.has(file) || !fs.existsSync(file)) return { error: __('Dosya bulunamadı.') }; shell.showItemInFolder(file); return { ok: true }; });
  handle('db:restorePick', async () => {
    const w = winOf();
    const opts = { title: __('Geri yüklenecek yedeği seç'), defaultPath: defaultFolder(), properties: ['openFile'], filters: [{ name: __('SQL yedeği (.sql, .sql.gz)'), extensions: ['sql', 'gz'] }, { name: __('Tüm dosyalar'), extensions: ['*'] }] };
    const r = await (w ? dialog.showOpenDialog(w, opts) : dialog.showOpenDialog(opts));
    if (r.canceled || !r.filePaths || !r.filePaths[0]) return { canceled: true };
    const file = r.filePaths[0];
    pickedOpen.add(file);
    let head = '';
    try {
      // the first lines say what the file is (a VoxStorm dump names its engine and database)
      const raw = fs.readFileSync(file).subarray(0, 256 * 1024);
      head = (isGzip(file) ? zlib.gunzipSync(raw, { finishFlush: zlib.constants.Z_SYNC_FLUSH }) : raw).toString('utf8').split('\n').slice(0, 8).filter(l => /^--/.test(l)).join('\n');
    } catch (_) {}
    return { file, name: path.basename(file), size: fs.statSync(file).size, head };
  });
  handle('db:restoreRun', (job, id, db, file, pw) => {
    if (!pickedOpen.has(file)) return { error: __('Önce geri yüklenecek dosyayı seç.') };
    return withConn(id, pw, (c, p) => runRestore(c, p, { db: db || c.database, file }, String(job)));
  });

  /* ---------------- agents (agentdbbackup.js) ---------------- */
  // the password never leaves this process; "ask every time" connections must have been opened once in DB mode
  function agentConn(id) {
    const c = connById(id);
    if (!c) throw new Error(__('Bağlantı bulunamadı.'));
    if (c.aiAccess === 'deny') throw new Error(__('Bu bağlantı ajanlara kapalı.'));
    const pw = passwordOf(c);
    if (pw === null) throw new Error(c.name ? __('“{name}” için parola kayıtlı değil. Kullanıcının VoxStorm’un DB modunda bu bağlantıya bir kez bağlanması gerekiyor; sonra bu çalışma boyunca kullanılabilir.', { name: c.name }) : __('Bu bağlantı için parola kayıtlı değil. Kullanıcının VoxStorm’un DB modunda bu bağlantıya bir kez bağlanması gerekiyor; sonra bu çalışma boyunca kullanılabilir.'));
    return { c, pw };
  }
  // agents never see the server's address either (driver messages may name it)
  const hide = (msg, c) => { msg = String(msg || ''); return c.host && c.host.length > 2 ? msg.split(c.host).join(c.name || '…') : msg; };
  const agentError = (e, c, pw) => { if (e && e.cancelled) return e; return new Error(hide(scrub(friendly(e, c), pw), c)); };
  let agentSeq = 0;
  const agent = {
    // a: { database, tables, structure_only, gzip, output_path, include_objects, drop }, by: agent name
    async backup(id, a, by) {
      const { c, pw } = agentConn(id);
      const db = String(a.database || c.database || '').trim();
      if (!db) throw new Error(__('Veritabanı belirtilmedi (database).'));
      let cn;
      try { cn = await rawConn(c, pw, db); } catch (e) { throw agentError(e, c, pw); }
      let all;
      try { all = await listTables(cn, c.type); } catch (e) { throw agentError(e, c, pw); } finally { cn.close(); }
      let tables = all;
      if (Array.isArray(a.tables) && a.tables.length) {
        const def = c.type === 'pg' ? 'public' : c.type === 'mssql' ? 'dbo' : '';
        const missing = [];
        tables = [];
        for (const ref of a.tables.map(x => String(x).trim()).filter(Boolean)) {
          const lower = ref.toLowerCase();
          const hit = all.find(t => (t.schema ? t.schema + '.' + t.name : t.name).toLowerCase() === lower)
            || all.find(t => t.name.toLowerCase() === lower && (!t.schema || t.schema === def))
            || all.find(t => t.name.toLowerCase() === lower);
          if (hit) { if (!tables.includes(hit)) tables.push(hit); } else missing.push(ref);
        }
        if (missing.length) throw new Error(__('Bu tablolar bulunamadı: {list}', { list: missing.join(', ') }));
      }
      if (!tables.length) throw new Error(__('Bu veritabanında yedeklenecek tablo yok.'));
      let gz = a.gzip !== false;
      let file = String(a.output_path || '').trim();
      if (file) {
        if (!path.isAbsolute(file)) throw new Error(__('output_path tam yol olmalı.'));
        if (/[\\/]$/.test(file) || (fs.existsSync(file) && fs.statSync(file).isDirectory())) file = path.join(file, defaultName(db, gz));
        else if (/\.gz$/i.test(file)) gz = true;
        else if (/\.sql$/i.test(file)) gz = false;
      } else file = path.join(defaultFolder(), defaultName(db, gz));
      const job = 'ai' + (++agentSeq);
      try {
        const r = await runBackup(c, pw, { db, tables, data: !a.structure_only, objects: a.include_objects !== false, drop: a.drop !== false, gz, batch: 500, file }, job, { by });
        if (r.cancelled) throw new Error(__('Yedekleme kullanıcı tarafından durduruldu.'));
        return r;
      } catch (e) { throw agentError(e, c, pw); }
    },
    // the caller (agentdbbackup.js) has asked the user already
    async restore(id, a, by) {
      const { c, pw } = agentConn(id);
      const db = String(a.database || c.database || '').trim();
      if (!db) throw new Error(__('Veritabanı belirtilmedi (database).'));
      const file = String(a.file || '').trim();
      if (!path.isAbsolute(file) || !fs.existsSync(file)) throw new Error(__('Yedek dosyası bulunamadı: {path}', { path: file }));
      let r;
      try { r = await runRestore(c, pw, { db, file }, 'ai' + (++agentSeq), { by }); } catch (e) { throw agentError(e, c, pw); }
      if (r.error) r.error = hide(r.error, c);
      return r;
    },
    target(id, db) { const c = connById(id); return c ? { name: c.name, readOnly: !!c.readOnly, db: String(db || c.database || '') } : null; },
  };
  /* ---------------- scheduled backups (dbschedule.js): same connection, tables and dump code ---------------- */
  const SCHED = require('./dbschedule')({ handle, connById, passwordOf, friendly, scrub, dialog, getWin, shell, DATA, rawConn, listTables, runBackup, defaultFolder });
  agent.schedule = SCHED.agent; // db.js hands `agent` to agentlink.js as getDb().backup
  return { agent, Splitter };
};
module.exports.Splitter = Splitter;
