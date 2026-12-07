// VoxStorm — database dump writers for backups (dbbackup.js runs them). Pure JS, no mysqldump / pg_dump.
// Each dumper reads through a plain driver connection (cn, made in dbbackup.js) and writes SQL text to a
// writer (w) that knows about backpressure, cancel and progress. Rows are streamed: MySQL / MariaDB and
// MSSQL with the driver's row events (paused while the file catches up), PostgreSQL with a server-side
// cursor (DECLARE … FETCH) inside a read-only REPEATABLE READ transaction.
// Value literals: see myLit / pgLit / msLit below (tested in isolation; exported).

const NUM = /^[-+]?(\d+(\.\d*)?|\.\d+)([eE][-+]?\d+)?$/;
const MY_ESC = { '\0': '\\0', '\b': '\\b', '\t': '\\t', '\n': '\\n', '\r': '\\r', '\x1a': '\\Z', '\'': '\\\'', '"': '\\"', '\\': '\\\\' };
const isBin = v => Buffer.isBuffer(v) || v instanceof Uint8Array;
const toBuf = v => (Buffer.isBuffer(v) ? v : Buffer.from(v.buffer, v.byteOffset, v.byteLength));
const pad = (n, w = 2) => String(n).padStart(w, '0');
const isoUtc = d => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}.${pad(d.getUTCMilliseconds(), 3)}`;

/* ---------------- literals ---------------- */
// MySQL / MariaDB (the dump sets SQL_MODE without NO_BACKSLASH_ESCAPES, so backslash escapes are safe)
function myLit(v, num) {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'NULL';
  if (typeof v === 'bigint') return String(v);
  if (typeof v === 'boolean') return v ? '1' : '0';
  if (isBin(v)) { const b = toBuf(v); return b.length ? '0x' + b.toString('hex').toUpperCase() : '\'\''; }
  if (v instanceof Date) return isNaN(v) ? 'NULL' : '\'' + isoUtc(v) + '\'';
  const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
  if (num && NUM.test(s)) return s;
  return '\'' + s.replace(/[\0\b\t\n\r\x1a'"\\]/g, ch => MY_ESC[ch]) + '\'';
}
// PostgreSQL: every value arrives as the server's text (no type parsing). kind: 'bool' | 'num' | ''
// The dump sets standard_conforming_strings = on, so a backslash inside '…' is an ordinary character.
function pgLit(v, kind) {
  if (v === null || v === undefined) return 'NULL';
  if (kind === 'bool' || typeof v === 'boolean') {
    if (v === true || v === 't') return 'true';
    if (v === false || v === 'f') return 'false';
  }
  if (isBin(v)) return '\'\\x' + toBuf(v).toString('hex') + '\'';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : '\'' + String(v) + '\'';
  const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
  if (kind === 'num' && NUM.test(s)) return s;
  return '\'' + s.replace(/'/g, '\'\'') + '\'';
}
// MSSQL. kind: 'num' | 'bin' | '' (dates and decimals are converted to text in the SELECT, see msSel)
function msLit(v, kind) {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'boolean') return v ? '1' : '0';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'NULL';
  if (typeof v === 'bigint') return String(v);
  if (isBin(v)) return '0x' + toBuf(v).toString('hex').toUpperCase();
  if (v instanceof Date) return isNaN(v) ? 'NULL' : '\'' + isoUtc(v).replace(' ', 'T') + '\'';
  const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
  if (kind === 'num' && NUM.test(s)) return s;
  return 'N\'' + s.replace(/'/g, '\'\'') + '\'';
}
const qm = s => '`' + String(s).replace(/`/g, '``') + '`';
const qp = s => '"' + String(s).replace(/"/g, '""') + '"';
const qb = s => '[' + String(s).replace(/]/g, ']]') + ']';
const nstr = s => 'N\'' + String(s).replace(/'/g, '\'\'') + '\'';
const sstr = s => '\'' + String(s).replace(/'/g, '\'\'') + '\'';
// CREATE DEFINER=`root`@`%` PROCEDURE … -> CREATE PROCEDURE … (the restoring user becomes the definer)
const stripDefiner = s => String(s || '').replace(/\s+DEFINER\s*=\s*(`[^`]*`|'[^']*'|"[^"]*"|[^\s@]+)@(`[^`]*`|'[^']*'|"[^"]*"|[^\s*]+)/i, '');

// dependency order; deps(x) gives the keys x needs first; cycles keep their original order
function topo(items, key, deps) {
  const by = new Map(items.map(x => [key(x), x]));
  const state = new Map(), out = [];
  const visit = x => {
    const k = key(x);
    if (state.has(k)) return;
    state.set(k, 1);
    for (const d of deps(x) || []) { const y = by.get(d); if (y && d !== k) visit(y); }
    out.push(x);
  };
  items.forEach(visit);
  return out;
}

// collects VALUES tuples into multi-row INSERTs; add() / flush() return null or a promise (wait for the file)
function inserter(w, head, maxRows, tail = '') {
  let parts = [], size = 0;
  const MAX_BYTES = 1 << 20; // keeps each statement well under max_allowed_packet
  const flush = () => {
    if (!parts.length) return null;
    const s = head + parts.join(',\n') + ';\n' + tail;
    parts = []; size = 0;
    return w.out(s);
  };
  return {
    add(tuple) {
      parts.push(tuple); size += tuple.length; w.row();
      return parts.length >= maxRows || size >= MAX_BYTES ? flush() : null;
    },
    flush,
  };
}
const stamp = () => new Date().toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
const commentSafe = s => String(s).replace(/[\r\n]+/g, ' ');

/* ================= MySQL / MariaDB ================= */
async function dumpMy(cn, o, w) {
  const tables = o.tables.map(t => t.name);
  const sel = new Set(tables);
  await w.put(`-- VoxStorm SQL dump (MySQL / MariaDB)\n-- Server: ${commentSafe(o.server)}\n-- Database: ${commentSafe(o.db)}\n-- Created: ${stamp()}\n`
    + `-- Contents: ${o.data ? 'structure and data' : 'structure only'}; ${tables.length} table(s)${o.objects ? '; views, routines, triggers' : ''}\n`
    + '-- Restore: VoxStorm "Yedekten geri yükle", or: mysql -u USER -p DBNAME < file.sql\n'
    + '-- Not included: events, users and grants. DEFINER clauses are removed (the restoring user becomes the definer).\n\n'
    + '/*!40101 SET @OLD_CHARACTER_SET_CLIENT=@@CHARACTER_SET_CLIENT */;\n/*!40101 SET NAMES utf8mb4 */;\n'
    + '/*!40103 SET @OLD_TIME_ZONE=@@TIME_ZONE */;\n/*!40103 SET TIME_ZONE=\'+00:00\' */;\n'
    + '/*!40014 SET @OLD_UNIQUE_CHECKS=@@UNIQUE_CHECKS, UNIQUE_CHECKS=0 */;\n'
    + '/*!40014 SET @OLD_FOREIGN_KEY_CHECKS=@@FOREIGN_KEY_CHECKS, FOREIGN_KEY_CHECKS=0 */;\n'
    + '/*!40101 SET @OLD_SQL_MODE=@@SQL_MODE, SQL_MODE=\'NO_AUTO_VALUE_ON_ZERO\' */;\n'
    + '/*!40111 SET @OLD_SQL_NOTES=@@SQL_NOTES, SQL_NOTES=0 */;\n\n');
  const cols = await cn.q('SELECT TABLE_NAME AS t, COLUMN_NAME AS c, DATA_TYPE AS dt, EXTRA AS x FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() ORDER BY TABLE_NAME, ORDINAL_POSITION');
  const colsOf = new Map();
  for (const r of cols) { if (!colsOf.has(r.t)) colsOf.set(r.t, []); colsOf.get(r.t).push(r); }
  const NUMT = /^(tinyint|smallint|mediumint|int|integer|bigint|decimal|numeric|float|double|real|year)$/i;
  for (let i = 0; i < tables.length; i++) {
    const t = tables[i];
    w.table(t, i, tables.length);
    const r = await cn.q('SHOW CREATE TABLE ' + qm(t));
    const create = r[0] && (r[0]['Create Table'] || r[0]['Create View']);
    if (!create) continue;
    await w.put(`--\n-- Table ${commentSafe(qm(t))}\n--\n\n${o.drop ? `DROP TABLE IF EXISTS ${qm(t)};\n` : ''}${create};\n\n`);
    if (!o.data) continue;
    const list = (colsOf.get(t) || []).filter(c => !/\b(VIRTUAL|STORED|PERSISTENT)\b/i.test(c.x || ''));
    if (!list.length) continue;
    const num = list.map(c => NUMT.test(c.dt || ''));
    await w.put(`/*!40000 ALTER TABLE ${qm(t)} DISABLE KEYS */;\n`);
    const ins = inserter(w, `INSERT INTO ${qm(t)} (${list.map(c => qm(c.c)).join(', ')}) VALUES\n`, o.batch);
    await cn.stream(`SELECT ${list.map(c => qm(c.c)).join(', ')} FROM ${qm(t)}`, row => ins.add('(' + row.map((v, j) => myLit(v, num[j])).join(',') + ')'), w);
    await w.wait(ins.flush());
    await w.put(`/*!40000 ALTER TABLE ${qm(t)} ENABLE KEYS */;\n\n`);
  }
  if (o.objects) {
    w.phase('objects');
    // views: one that uses another comes after it
    const views = (await cn.q('SELECT TABLE_NAME AS n FROM information_schema.VIEWS WHERE TABLE_SCHEMA = DATABASE() ORDER BY TABLE_NAME')).map(x => ({ n: x.n, def: '' }));
    for (const v of views) {
      try { const r = await cn.q('SHOW CREATE VIEW ' + qm(v.n)); v.def = stripDefiner(r[0] && r[0]['Create View']); } catch (e) { v.err = e.message; }
    }
    for (const v of topo(views, x => x.n, x => views.filter(y => y !== x && x.def.includes(qm(y.n))).map(y => y.n))) {
      if (!v.def) { await w.put(`-- View ${commentSafe(qm(v.n))} skipped: ${commentSafe(v.err || 'no definition')}\n\n`); continue; }
      await w.put(`--\n-- View ${commentSafe(qm(v.n))}\n--\n\n${o.drop ? `DROP TABLE IF EXISTS ${qm(v.n)};\nDROP VIEW IF EXISTS ${qm(v.n)};\n` : ''}${v.def};\n\n`);
    }
    const routines = await cn.q('SELECT ROUTINE_NAME AS n, ROUTINE_TYPE AS k FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = DATABASE() ORDER BY ROUTINE_TYPE, ROUTINE_NAME');
    for (const rt of routines) {
      const kw = /PROC/i.test(rt.k) ? 'PROCEDURE' : 'FUNCTION';
      let def = '';
      try { const r = await cn.q(`SHOW CREATE ${kw} ${qm(rt.n)}`); def = r[0] && r[0][kw === 'PROCEDURE' ? 'Create Procedure' : 'Create Function']; } catch (_) {}
      if (!def) { await w.put(`-- ${kw} ${commentSafe(qm(rt.n))} skipped: no definition (missing privilege?)\n\n`); continue; }
      await w.put(`--\n-- ${kw === 'PROCEDURE' ? 'Procedure' : 'Function'} ${commentSafe(qm(rt.n))}\n--\n\n${o.drop ? `DROP ${kw} IF EXISTS ${qm(rt.n)};\n` : ''}DELIMITER ;;\n${stripDefiner(def)} ;;\nDELIMITER ;\n\n`);
    }
    const trg = await cn.q('SELECT TRIGGER_NAME AS n, EVENT_OBJECT_TABLE AS t FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE() ORDER BY EVENT_OBJECT_TABLE, ACTION_ORDER');
    for (const tr of trg.filter(x => sel.has(x.t))) {
      let def = '';
      try { const r = await cn.q('SHOW CREATE TRIGGER ' + qm(tr.n)); def = r[0] && r[0]['SQL Original Statement']; } catch (_) {}
      if (!def) { await w.put(`-- Trigger ${commentSafe(qm(tr.n))} skipped: no definition\n\n`); continue; }
      await w.put(`--\n-- Trigger ${commentSafe(qm(tr.n))} on ${commentSafe(qm(tr.t))}\n--\n\n${o.drop ? `DROP TRIGGER IF EXISTS ${qm(tr.n)};\n` : ''}DELIMITER ;;\n${stripDefiner(def)} ;;\nDELIMITER ;\n\n`);
    }
  }
  await w.put('/*!40101 SET SQL_MODE=@OLD_SQL_MODE */;\n/*!40014 SET FOREIGN_KEY_CHECKS=@OLD_FOREIGN_KEY_CHECKS */;\n/*!40014 SET UNIQUE_CHECKS=@OLD_UNIQUE_CHECKS */;\n'
    + '/*!40103 SET TIME_ZONE=@OLD_TIME_ZONE */;\n/*!40101 SET CHARACTER_SET_CLIENT=@OLD_CHARACTER_SET_CLIENT */;\n/*!40111 SET SQL_NOTES=@OLD_SQL_NOTES */;\n\n-- Dump completed\n');
}

/* ================= PostgreSQL ================= */
const PG_NUM = new Set(['20', '21', '23', '26', '700', '701', '1700']);
const NOT_EXT = (cls, col) => `NOT EXISTS (SELECT 1 FROM pg_depend dx WHERE dx.classid = '${cls}'::regclass AND dx.objid = ${col} AND dx.deptype = 'e')`;
const tf = v => v === true || v === 't';
async function dumpPg(cn, o, w) {
  const ver = parseInt((await cn.q('SHOW server_version_num'))[0].server_version_num, 10) || 0;
  const schemas = [...new Set(o.tables.map(t => t.schema).concat(o.schemas || []))];
  const fq = (s, n) => qp(s) + '.' + qp(n);
  await w.put(`-- VoxStorm SQL dump (PostgreSQL)\n-- Server: ${commentSafe(o.server)}\n-- Database: ${commentSafe(o.db)}; schemas: ${commentSafe(schemas.join(', '))}\n-- Created: ${stamp()}\n`
    + `-- Contents: ${o.data ? 'structure and data' : 'structure only'}; ${o.tables.length} table(s)${o.objects ? '; views, functions, triggers' : ''}\n`
    + '-- Restore: VoxStorm "Yedekten geri yükle", or: psql -d DBNAME -f file.sql\n'
    + '-- Best effort, rebuilt from the catalog: tables, columns, defaults, identity / generated columns, constraints,\n'
    + '-- sequences, enum and domain types, indexes, views, materialized views, functions, procedures, triggers.\n'
    + '-- Not included: owners, grants, comments, policies, rules, publications, composite / range types, aggregates,\n'
    + '-- view options (security_barrier, check option). Tables that use INHERITS are restored as independent tables.\n\n'
    + 'SET statement_timeout = 0;\nSET lock_timeout = 0;\nSET client_encoding = \'UTF8\';\nSET standard_conforming_strings = on;\n'
    + 'SET check_function_bodies = false;\nSET client_min_messages = warning;\n'
    + 'SELECT pg_catalog.set_config(\'search_path\', \'\', false);\n\n'); // every name below is schema-qualified
  // schemas, then extensions (an extension may live in its own schema)
  const ext = o.objects ? await cn.q('SELECT e.extname AS n, s.nspname AS s FROM pg_extension e JOIN pg_namespace s ON s.oid = e.extnamespace WHERE e.extname <> \'plpgsql\' ORDER BY 1') : [];
  for (const s of [...new Set(schemas.concat(ext.map(e => e.s)))]) if (s !== 'public') await w.put(`CREATE SCHEMA IF NOT EXISTS ${qp(s)};\n`);
  for (const e of ext) await w.put(`CREATE EXTENSION IF NOT EXISTS ${qp(e.n)} WITH SCHEMA ${qp(e.s)};\n`);
  await w.put('\n');

  const all = await cn.q(`SELECT c.oid::text AS oid, n.nspname AS s, c.relname AS n, c.relkind AS k, c.relpersistence AS pers,
      ${ver >= 100000 ? 'c.relispartition' : 'false'} AS part,
      ${ver >= 100000 ? 'CASE WHEN c.relispartition THEN pg_get_expr(c.relpartbound, c.oid) END' : 'NULL'} AS bound,
      ${ver >= 100000 ? 'CASE WHEN c.relkind = \'p\' THEN pg_get_partkeydef(c.oid) END' : 'NULL'} AS pkey,
      (SELECT i.inhparent::text FROM pg_inherits i WHERE i.inhrelid = c.oid LIMIT 1) AS parent
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('r', 'p') AND n.nspname = ANY($1) AND ${NOT_EXT('pg_class', 'c.oid')}
    ORDER BY n.nspname, c.relname`, [schemas]);
  const want = new Set(o.tables.map(t => t.schema + '.' + t.name));
  const tables = topo(all.filter(t => want.has(t.s + '.' + t.n)), t => t.oid, t => (t.parent ? [t.parent] : []));
  const byOid = new Map(tables.map(t => [t.oid, t])); // only the tables in this backup
  const oids = tables.map(t => t.oid);
  const selOid = new Set(oids);

  // types: enums and domains of these schemas
  const enums = o.objects ? await cn.q(`SELECT n.nspname AS s, t.typname AS n, (SELECT json_agg(e.enumlabel ORDER BY e.enumsortorder) FROM pg_enum e WHERE e.enumtypid = t.oid)::text AS labels
    FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typtype = 'e' AND n.nspname = ANY($1) AND ${NOT_EXT('pg_type', 't.oid')} ORDER BY 1, 2`, [schemas]) : [];
  const domains = o.objects ? await cn.q(`SELECT n.nspname AS s, t.typname AS n, format_type(t.typbasetype, t.typtypmod) AS base, t.typnotnull AS nn, t.typdefault AS def,
      (SELECT json_agg(pg_get_constraintdef(c.oid) ORDER BY c.conname) FROM pg_constraint c WHERE c.contypid = t.oid)::text AS checks
    FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typtype = 'd' AND n.nspname = ANY($1) AND ${NOT_EXT('pg_type', 't.oid')} ORDER BY 1, 2`, [schemas]) : [];
  // sequences (identity sequences are made by their column; only their value is restored)
  let seqs = [];
  try {
    seqs = await cn.q(`SELECT c.oid::text AS oid, n.nspname AS s, c.relname AS n, d.deptype AS dt, d.refobjid::text AS tbl, a.attname AS col,
        ${ver >= 100000 ? '(SELECT json_build_object(\'t\', format_type(q.seqtypid, NULL), \'inc\', q.seqincrement::text, \'min\', q.seqmin::text, \'max\', q.seqmax::text, \'start\', q.seqstart::text, \'cache\', q.seqcache::text, \'cycle\', q.seqcycle) FROM pg_sequence q WHERE q.seqrelid = c.oid)::text' : 'NULL'} AS opts
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      LEFT JOIN pg_depend d ON d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.refclassid = 'pg_class'::regclass AND d.deptype IN ('a', 'i')
      LEFT JOIN pg_attribute a ON a.attrelid = d.refobjid AND a.attnum = d.refobjsubid
      WHERE c.relkind = 'S' AND n.nspname = ANY($1) AND ${NOT_EXT('pg_class', 'c.oid')} ORDER BY 2, 3`, [schemas]);
  } catch (_) {}
  seqs = seqs.filter(q => !q.tbl || selOid.has(q.tbl)); // a sequence owned by a table that is not in the backup stays out
  const views = o.objects ? await cn.q(`SELECT c.oid::text AS oid, n.nspname AS s, c.relname AS n, c.relkind AS k, pg_get_viewdef(c.oid) AS def,
      (SELECT json_agg(DISTINCT d.refobjid::text) FROM pg_depend d JOIN pg_rewrite rw ON rw.oid = d.objid WHERE d.classid = 'pg_rewrite'::regclass AND rw.ev_class = c.oid AND d.refclassid = 'pg_class'::regclass AND d.refobjid <> c.oid)::text AS deps
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind IN ('v', 'm') AND n.nspname = ANY($1) AND ${NOT_EXT('pg_class', 'c.oid')} ORDER BY 2, 3`, [schemas]) : [];
  const kinds = ver >= 110000 ? 'p.prokind IN (\'f\', \'p\')' : 'NOT p.proisagg AND NOT p.proiswindow';
  const funcs = o.objects ? await cn.q(`SELECT p.oid::text AS oid, n.nspname AS s, p.proname AS n, pg_get_functiondef(p.oid) AS def,
      EXISTS (SELECT 1 FROM pg_depend d JOIN pg_type t ON t.oid = d.refobjid WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.refclassid = 'pg_type'::regclass AND t.typrelid <> 0) AS late
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = ANY($1) AND ${kinds} AND ${NOT_EXT('pg_proc', 'p.oid')} ORDER BY 2, 3, 1`, [schemas]) : [];

  if (o.drop) {
    let s = '-- drop what this file creates\n';
    for (const v of views.slice().reverse()) s += `DROP ${v.k === 'm' ? 'MATERIALIZED VIEW' : 'VIEW'} IF EXISTS ${fq(v.s, v.n)} CASCADE;\n`;
    for (const t of tables.slice().reverse()) s += `DROP TABLE IF EXISTS ${fq(t.s, t.n)} CASCADE;\n`;
    for (const q of seqs) if (q.dt !== 'i') s += `DROP SEQUENCE IF EXISTS ${fq(q.s, q.n)} CASCADE;\n`;
    for (const d of domains) s += `DROP DOMAIN IF EXISTS ${fq(d.s, d.n)} CASCADE;\n`;
    for (const e of enums) s += `DROP TYPE IF EXISTS ${fq(e.s, e.n)} CASCADE;\n`;
    await w.put(s + '\n');
  }
  for (const e of enums) await w.put(`CREATE TYPE ${fq(e.s, e.n)} AS ENUM (${(JSON.parse(e.labels || '[]') || []).map(sstr).join(', ')});\n`);
  for (const d of domains) {
    await w.put(`CREATE DOMAIN ${fq(d.s, d.n)} AS ${d.base}${d.def != null ? ' DEFAULT ' + d.def : ''}${tf(d.nn) ? ' NOT NULL' : ''}${(JSON.parse(d.checks || '[]') || []).map(c => ' ' + c).join('')};\n`);
  }
  const fn = async f => { if (f.def) await w.put(`${String(f.def).trim()};\n\n`); };
  for (const f of funcs.filter(x => !tf(x.late))) await fn(f);
  for (const q of seqs.filter(x => x.dt !== 'i')) {
    const p = q.opts ? JSON.parse(q.opts) : null;
    await w.put(`CREATE SEQUENCE ${fq(q.s, q.n)}${p ? ` AS ${p.t} INCREMENT BY ${p.inc} MINVALUE ${p.min} MAXVALUE ${p.max} START WITH ${p.start} CACHE ${p.cache}${tf(p.cycle) ? ' CYCLE' : ''}` : ''};\n`);
  }
  await w.put('\n');

  // tables
  const colsOf = new Map();
  for (const t of tables) {
    const cols = await cn.q(`SELECT a.attname AS n, format_type(a.atttypid, a.atttypmod) AS typ, a.attnotnull AS nn, pg_get_expr(d.adbin, d.adrelid) AS def,
        ${ver >= 100000 ? 'a.attidentity' : '\'\''} AS ident, ${ver >= 120000 ? 'a.attgenerated' : '\'\''} AS gen,
        CASE WHEN a.attcollation <> 0 AND a.attcollation <> ty.typcollation THEN (SELECT quote_ident(cn.nspname) || '.' || quote_ident(co.collname) FROM pg_collation co JOIN pg_namespace cn ON cn.oid = co.collnamespace WHERE co.oid = a.attcollation) END AS coll
      FROM pg_attribute a JOIN pg_type ty ON ty.oid = a.atttypid LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
      WHERE a.attrelid = $1::oid AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`, [t.oid]);
    colsOf.set(t.oid, cols);
    const name = fq(t.s, t.n);
    if (tf(t.part) && byOid.get(t.parent)) {
      const p = byOid.get(t.parent);
      await w.put(`CREATE TABLE ${name} PARTITION OF ${fq(p.s, p.n)} ${t.bound}${t.k === 'p' && t.pkey ? ' PARTITION BY ' + t.pkey : ''};\n\n`);
      continue;
    }
    const lines = cols.map(c => {
      let s = `    ${qp(c.n)} ${c.typ}`;
      if (c.coll) s += ' COLLATE ' + c.coll;
      if (c.gen === 's') s += ` GENERATED ALWAYS AS (${c.def}) STORED`;
      else if (c.ident === 'a' || c.ident === 'd') s += ` GENERATED ${c.ident === 'a' ? 'ALWAYS' : 'BY DEFAULT'} AS IDENTITY`;
      else if (c.def != null) s += ' DEFAULT ' + c.def;
      if (tf(c.nn)) s += ' NOT NULL';
      return s;
    });
    await w.put(`CREATE ${t.pers === 'u' ? 'UNLOGGED ' : ''}TABLE ${name} (\n${lines.join(',\n')}\n)${t.k === 'p' && t.pkey ? ' PARTITION BY ' + t.pkey : ''};\n\n`);
  }
  for (const q of seqs) if (q.dt === 'a' && q.tbl && byOid.get(q.tbl)) { const t = byOid.get(q.tbl); await w.put(`ALTER SEQUENCE ${fq(q.s, q.n)} OWNED BY ${fq(t.s, t.n)}.${qp(q.col)};\n`); }
  for (const f of funcs.filter(x => tf(x.late))) await fn(f);

  // data: one consistent snapshot, a cursor per table
  if (o.data) {
    w.phase('data');
    for (let i = 0; i < tables.length; i++) {
      const t = tables[i];
      w.table(t.s + '.' + t.n, i, tables.length);
      if (t.k === 'p') continue; // a partitioned table keeps no rows of its own
      const cols = colsOf.get(t.oid).filter(c => c.gen !== 's');
      if (!cols.length) continue;
      const over = cols.some(c => c.ident === 'a') ? ' OVERRIDING SYSTEM VALUE' : '';
      const ins = inserter(w, `INSERT INTO ${fq(t.s, t.n)} (${cols.map(c => qp(c.n)).join(', ')})${over} VALUES\n`, o.batch);
      await w.put(`--\n-- Data for ${commentSafe(fq(t.s, t.n))}\n--\n\n`);
      await cn.cursor(`SELECT ${cols.map(c => qp(c.n)).join(', ')} FROM ONLY ${fq(t.s, t.n)}`, (row, kinds) => ins.add('(' + row.map((v, j) => pgLit(v, kinds[j])).join(',') + ')'), w);
      await w.wait(ins.flush());
      await w.put('\n');
    }
  }
  // sequence values
  w.phase('objects');
  for (const q of seqs) {
    let r;
    try { r = (await cn.q(`SELECT last_value::text AS v, is_called AS c FROM ${fq(q.s, q.n)}`))[0]; } catch (_) { continue; }
    if (!r) continue;
    const t = q.tbl && byOid.get(q.tbl);
    const target = t && q.col ? `pg_get_serial_sequence(${sstr(fq(t.s, t.n))}, ${sstr(q.col)})` : sstr(fq(q.s, q.n));
    await w.put(`SELECT pg_catalog.setval(${target}, ${r.v}, ${tf(r.c) ? 'true' : 'false'});\n`);
  }
  await w.put('\n');
  // constraints (keys first, then checks; foreign keys at the end), indexes
  if (oids.length) {
    const cons = await cn.q(`SELECT c.conrelid::text AS rel, c.conname AS n, c.contype AS k, pg_get_constraintdef(c.oid) AS def
      FROM pg_constraint c WHERE c.conrelid = ANY($1::oid[]) AND c.contype IN ('p', 'u', 'x', 'c', 'f') AND c.conislocal ${ver >= 110000 ? 'AND c.conparentid = 0' : ''}
      ORDER BY CASE c.contype WHEN 'p' THEN 0 WHEN 'u' THEN 1 WHEN 'x' THEN 2 WHEN 'c' THEN 3 ELSE 4 END, c.conname`, [oids]);
    const idx = await cn.q(`SELECT pg_get_indexdef(i.indexrelid) AS def FROM pg_index i
      WHERE i.indrelid = ANY($1::oid[]) AND NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conindid = i.indexrelid AND c.contype IN ('p', 'u', 'x'))
        AND NOT EXISTS (SELECT 1 FROM pg_inherits h WHERE h.inhrelid = i.indexrelid) ORDER BY 1`, [oids]);
    const add = c => { const t = byOid.get(c.rel); return `ALTER TABLE ONLY ${fq(t.s, t.n)} ADD CONSTRAINT ${qp(c.n)} ${c.def};\n`; };
    let s = '';
    for (const c of cons.filter(x => x.k !== 'f')) s += add(c);
    for (const x of idx) s += x.def + ';\n';
    for (const c of cons.filter(x => x.k === 'f')) s += add(c);
    // ONLY would not reach the partitions: a partitioned table gets its keys with plain ALTER TABLE
    s = s.replace(/^ALTER TABLE ONLY ("(?:[^"]|"")*"\."(?:[^"]|"")*")/gm, (m, name) => (tables.some(t => t.k === 'p' && fq(t.s, t.n) === name) ? 'ALTER TABLE ' + name : m));
    await w.put(s + '\n');
  }
  // views (dependency order), then triggers
  if (o.objects) {
    const vs = views.map(v => ({ ...v, d: JSON.parse(v.deps || '[]') || [] }));
    for (const v of topo(vs, x => x.oid, x => x.d)) {
      const def = String(v.def || '').trim().replace(/;\s*$/, '');
      await w.put(v.k === 'm' ? `CREATE MATERIALIZED VIEW ${fq(v.s, v.n)} AS\n${def}\nWITH DATA;\n\n` : `CREATE OR REPLACE VIEW ${fq(v.s, v.n)} AS\n${def};\n\n`);
    }
    if (oids.length) {
      const trg = await cn.q(`SELECT pg_get_triggerdef(t.oid) AS def FROM pg_trigger t WHERE t.tgrelid = ANY($1::oid[]) AND NOT t.tgisinternal ${ver >= 130000 ? 'AND t.tgparentid = 0' : ''} ORDER BY t.tgname`, [oids]);
      for (const x of trg) await w.put(x.def + ';\n');
    }
  }
  await w.put('\n-- Dump completed\n');
}

/* ================= MSSQL ================= */
const DATEISH = new Set(['datetime', 'smalldatetime']);
const DATE2 = new Set(['datetime2', 'date', 'time', 'datetimeoffset']);
function msBase(c) { return c.asm ? c.tname : c.udt ? c.base : c.tname; }
function msType(c) {
  const t = msBase(c), lc = String(t).toLowerCase(), len = c.len;
  if (['varchar', 'char', 'varbinary', 'binary'].includes(lc)) return `${qb(t)}(${len === -1 ? 'max' : len})`;
  if (['nvarchar', 'nchar'].includes(lc)) return `${qb(t)}(${len === -1 ? 'max' : len / 2})`;
  if (['decimal', 'numeric'].includes(lc)) return `${qb(t)}(${c.prec}, ${c.scale})`;
  if (['datetime2', 'time', 'datetimeoffset'].includes(lc)) return `${qb(t)}(${c.scale})`;
  if (lc === 'float') return `${qb(t)}(${c.prec})`;
  return qb(t);
}
// the column as it is read for INSERTs: text for dates and decimals (exact), binary for CLR types
function msSel(c) {
  const lc = String(msBase(c)).toLowerCase(), n = qb(c.name);
  if (c.asm) return { expr: `CONVERT(varbinary(max), ${n})`, kind: 'bin' };
  if (DATEISH.has(lc)) return { expr: `CONVERT(nvarchar(40), ${n}, 126)`, kind: '' };
  if (DATE2.has(lc)) return { expr: `CONVERT(nvarchar(48), ${n})`, kind: '' };
  if (lc === 'decimal' || lc === 'numeric') return { expr: `CONVERT(varchar(64), ${n})`, kind: 'num' };
  if (lc === 'money' || lc === 'smallmoney') return { expr: `CONVERT(varchar(64), ${n}, 2)`, kind: 'num' };
  if (lc === 'sql_variant') return { expr: `CONVERT(nvarchar(4000), ${n})`, kind: '' };
  if (lc === 'xml') return { expr: `CONVERT(nvarchar(max), ${n})`, kind: '' };
  if (['bigint', 'int', 'smallint', 'tinyint', 'float', 'real', 'bit'].includes(lc)) return { expr: n, kind: 'num' };
  return { expr: n, kind: '' };
}
async function dumpMs(cn, o, w) {
  const GO = 'GO\n';
  const fq = (s, n) => qb(s) + '.' + qb(n);
  await w.put(`-- VoxStorm SQL dump (MSSQL)\n-- Server: ${commentSafe(o.server)}\n-- Database: ${commentSafe(o.db)}\n-- Created: ${stamp()}\n`
    + `-- Contents: ${o.data ? 'structure and data' : 'structure only'}; ${o.tables.length} table(s)${o.objects ? '; views, procedures, functions, triggers' : ''}\n`
    + '-- Restore: VoxStorm "Yedekten geri yükle", or: sqlcmd -d DBNAME -i file.sql (batches are separated by GO)\n'
    + '-- Best effort, rebuilt from sys catalog views: tables, columns, identity, defaults, computed columns, keys,\n'
    + '-- check constraints, rowstore indexes, foreign keys, sequences, views, procedures, functions, triggers.\n'
    + '-- Not included: users, permissions, synonyms, user-defined table / CLR types, columnstore / XML / spatial / full-text\n'
    + '-- indexes, partition schemes, temporal (system-versioned) settings. Alias types are written as their base type.\n'
    + '-- Data is read table by table (READ COMMITTED), not as one point-in-time snapshot.\n\n'
    + 'SET NOCOUNT ON;\nSET ANSI_NULLS ON;\nSET QUOTED_IDENTIFIER ON;\n' + GO + '\n');
  const all = await cn.q('SELECT t.object_id AS id, s.name AS s, t.name AS n FROM sys.tables t JOIN sys.schemas s ON s.schema_id = t.schema_id WHERE t.is_ms_shipped = 0 ORDER BY s.name, t.name');
  const want = new Set(o.tables.map(t => t.schema + '.' + t.name));
  const tables = all.filter(t => want.has(t.s + '.' + t.n));
  const ids = tables.map(t => Number(t.id));
  const idList = ids.length ? ids.join(',') : '0';
  const byId = new Map(tables.map(t => [Number(t.id), t]));
  const schemas = [...new Set(tables.map(t => t.s))];
  const mods = o.objects ? await cn.q(`SELECT o.object_id AS id, s.name AS s, o.name AS n, RTRIM(o.type) AS k, o.parent_object_id AS parent, m.definition AS def, m.uses_ansi_nulls AS an, m.uses_quoted_identifier AS qi
    FROM sys.sql_modules m JOIN sys.objects o ON o.object_id = m.object_id JOIN sys.schemas s ON s.schema_id = o.schema_id
    WHERE o.is_ms_shipped = 0 AND RTRIM(o.type) IN ('V', 'P', 'FN', 'IF', 'TF', 'TR') ORDER BY o.object_id`) : [];
  const modules = mods.filter(m => m.k !== 'TR' || byId.has(Number(m.parent)));
  for (const m of modules) if (!schemas.includes(m.s)) schemas.push(m.s);
  for (const s of schemas) if (s !== 'dbo') await w.put(`IF SCHEMA_ID(${nstr(s)}) IS NULL EXEC(${nstr('CREATE SCHEMA ' + qb(s))});\n` + GO);
  let deps = [];
  if (modules.length) { try { deps = await cn.q('SELECT DISTINCT referencing_id AS a, referenced_id AS b FROM sys.sql_expression_dependencies WHERE referenced_id IS NOT NULL'); } catch (_) {} }
  const depOf = new Map();
  for (const d of deps) { const a = Number(d.a); if (!depOf.has(a)) depOf.set(a, []); depOf.get(a).push(Number(d.b)); }
  const ordered = topo(modules, m => Number(m.id), m => depOf.get(Number(m.id)));
  const KW = { V: 'VIEW', P: 'PROCEDURE', FN: 'FUNCTION', IF: 'FUNCTION', TF: 'FUNCTION', TR: 'TRIGGER' };
  let seqs = [];
  if (o.objects) {
    // last_used_value (SQL Server 2017+) tells an unused sequence from one used once; older servers: current + increment
    const sq = lu => `SELECT s.name AS s, q.name AS n, TYPE_NAME(q.user_type_id) AS t, CONVERT(varchar(40), q.start_value) AS st, CONVERT(varchar(40), q.increment) AS inc,
        CONVERT(varchar(40), q.minimum_value) AS mn, CONVERT(varchar(40), q.maximum_value) AS mx, q.is_cycling AS cyc, CONVERT(varchar(40), q.current_value) AS cur,
        ${lu ? 'CONVERT(varchar(40), q.last_used_value)' : 'CONVERT(varchar(40), q.current_value)'} AS lu
      FROM sys.sequences q JOIN sys.schemas s ON s.schema_id = q.schema_id ORDER BY 1, 2`;
    try { seqs = await cn.q(sq(true)); } catch (_) { try { seqs = await cn.q(sq(false)); } catch (__) {} }
  }
  if (o.drop) {
    let s = '';
    for (const m of ordered.slice().reverse()) if (m.k !== 'TR') s += `IF OBJECT_ID(${nstr(fq(m.s, m.n))}) IS NOT NULL DROP ${KW[m.k]} ${fq(m.s, m.n)};\n`;
    for (const t of tables) {
      s += `DECLARE @vs_fk nvarchar(max) = N'';\nSELECT @vs_fk = @vs_fk + N'ALTER TABLE ' + QUOTENAME(OBJECT_SCHEMA_NAME(parent_object_id)) + N'.' + QUOTENAME(OBJECT_NAME(parent_object_id)) + N' DROP CONSTRAINT ' + QUOTENAME(name) + N';' FROM sys.foreign_keys WHERE referenced_object_id = OBJECT_ID(${nstr(fq(t.s, t.n))});\nEXEC sp_executesql @vs_fk;\n` + GO;
    }
    for (const t of tables) s += `IF OBJECT_ID(${nstr(fq(t.s, t.n))}, N'U') IS NOT NULL DROP TABLE ${fq(t.s, t.n)};\n`;
    for (const q of seqs) s += `IF OBJECT_ID(${nstr(fq(q.s, q.n))}, N'SO') IS NOT NULL DROP SEQUENCE ${fq(q.s, q.n)};\n`;
    await w.put(s + GO + '\n');
  }
  for (const q of seqs) {
    // the next value: last used + increment; never used: the start value
    let st = q.st;
    try { if (q.lu != null) st = String(BigInt(q.lu) + BigInt(q.inc)); } catch (_) { st = q.st; }
    await w.put(`IF OBJECT_ID(${nstr(fq(q.s, q.n))}, N'SO') IS NULL CREATE SEQUENCE ${fq(q.s, q.n)} AS ${qb(q.t)} START WITH ${st} INCREMENT BY ${q.inc} MINVALUE ${q.mn} MAXVALUE ${q.mx} ${q.cyc ? 'CYCLE' : 'NO CYCLE'};\n` + GO);
  }
  // tables
  const colsOf = new Map();
  const keys = ids.length ? await cn.q(`SELECT kc.parent_object_id AS t, kc.name AS n, kc.type AS k, i.type_desc AS kind, c.name AS col, ic.is_descending_key AS dsc
    FROM sys.key_constraints kc JOIN sys.indexes i ON i.object_id = kc.parent_object_id AND i.index_id = kc.unique_index_id
    JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id AND ic.key_ordinal > 0
    JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
    WHERE kc.parent_object_id IN (${idList}) ORDER BY kc.parent_object_id, kc.type, kc.name, ic.key_ordinal`) : [];
  for (let i = 0; i < tables.length; i++) {
    const t = tables[i], id = Number(t.id);
    const cols = await cn.q(`SELECT c.name, c.column_id AS cid, t.name AS tname, TYPE_NAME(c.system_type_id) AS base, t.is_user_defined AS udt, t.is_assembly_type AS asm,
        c.max_length AS len, c.precision AS prec, c.scale, c.is_nullable AS nl, c.is_identity AS ident, c.is_computed AS comp, c.collation_name AS coll, c.is_rowguidcol AS rg,
        CONVERT(varchar(40), ic.seed_value) AS seed, CONVERT(varchar(40), ic.increment_value) AS inc, cc.definition AS cdef, cc.is_persisted AS pers, dc.name AS dname, dc.definition AS ddef
      FROM sys.columns c JOIN sys.types t ON t.user_type_id = c.user_type_id
      LEFT JOIN sys.identity_columns ic ON ic.object_id = c.object_id AND ic.column_id = c.column_id
      LEFT JOIN sys.computed_columns cc ON cc.object_id = c.object_id AND cc.column_id = c.column_id
      LEFT JOIN sys.default_constraints dc ON dc.parent_object_id = c.object_id AND dc.parent_column_id = c.column_id
      WHERE c.object_id = ${id} ORDER BY c.column_id`);
    colsOf.set(id, cols);
    const lines = cols.map(c => {
      if (c.comp) return `    ${qb(c.name)} AS ${c.cdef}${c.pers ? ' PERSISTED' : ''}`;
      let s = `    ${qb(c.name)} ${msType(c)}`;
      if (c.coll) s += ' COLLATE ' + c.coll;
      if (c.ident) s += ` IDENTITY(${c.seed}, ${c.inc})`;
      if (c.rg) s += ' ROWGUIDCOL';
      s += c.nl ? ' NULL' : ' NOT NULL';
      if (c.ddef != null) s += ` CONSTRAINT ${qb(c.dname)} DEFAULT ${c.ddef}`;
      return s;
    });
    const kl = new Map();
    for (const k of keys.filter(x => Number(x.t) === id)) { if (!kl.has(k.n)) kl.set(k.n, { ...k, cols: [] }); kl.get(k.n).cols.push(`${qb(k.col)} ${k.dsc ? 'DESC' : 'ASC'}`); }
    for (const k of kl.values()) lines.push(`    CONSTRAINT ${qb(k.n)} ${String(k.k).trim() === 'PK' ? 'PRIMARY KEY' : 'UNIQUE'} ${k.kind === 'CLUSTERED' ? 'CLUSTERED' : 'NONCLUSTERED'} (${k.cols.join(', ')})`);
    await w.put(`CREATE TABLE ${fq(t.s, t.n)} (\n${lines.join(',\n')}\n);\n` + GO + '\n');
  }
  // data
  if (o.data) {
    w.phase('data');
    for (let i = 0; i < tables.length; i++) {
      const t = tables[i], id = Number(t.id);
      w.table(t.s + '.' + t.n, i, tables.length);
      const cols = colsOf.get(id).filter(c => !c.comp && !['timestamp', 'rowversion'].includes(String(c.tname).toLowerCase()));
      if (!cols.length) continue;
      const sels = cols.map(msSel);
      const ident = cols.some(c => c.ident);
      await w.put(`-- Data for ${commentSafe(fq(t.s, t.n))}\n${ident ? `SET IDENTITY_INSERT ${fq(t.s, t.n)} ON;\n` : ''}` + GO);
      const ins = inserter(w, `INSERT INTO ${fq(t.s, t.n)} (${cols.map(c => qb(c.name)).join(', ')}) VALUES\n`, Math.min(1000, o.batch), GO);
      await cn.stream(`SELECT ${sels.map(x => x.expr).join(', ')} FROM ${fq(t.s, t.n)}`, row => ins.add('(' + row.map((v, j) => msLit(v, sels[j].kind)).join(',') + ')'), w);
      await w.wait(ins.flush());
      if (ident) await w.put(`SET IDENTITY_INSERT ${fq(t.s, t.n)} OFF;\n` + GO);
      await w.put('\n');
    }
  }
  w.phase('objects');
  if (ids.length) {
    const checks = await cn.q(`SELECT parent_object_id AS t, name AS n, definition AS def, is_not_trusted AS nt, is_disabled AS dis FROM sys.check_constraints WHERE parent_object_id IN (${idList}) ORDER BY name`);
    for (const c of checks) {
      const t = byId.get(Number(c.t));
      await w.put(`ALTER TABLE ${fq(t.s, t.n)} WITH ${c.nt ? 'NOCHECK' : 'CHECK'} ADD CONSTRAINT ${qb(c.n)} CHECK ${c.def};\n${c.dis ? `ALTER TABLE ${fq(t.s, t.n)} NOCHECK CONSTRAINT ${qb(c.n)};\n` : ''}` + GO);
    }
    const ix = await cn.q(`SELECT i.object_id AS t, i.index_id AS iid, i.name AS n, i.is_unique AS u, i.type_desc AS kind, i.filter_definition AS f, c.name AS col, ic.is_descending_key AS dsc, ic.is_included_column AS inc, ic.key_ordinal AS ko
      FROM sys.indexes i JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
      WHERE i.object_id IN (${idList}) AND i.is_primary_key = 0 AND i.is_unique_constraint = 0 AND i.is_hypothetical = 0 AND i.type IN (1, 2)
      ORDER BY i.object_id, i.index_id, ic.is_included_column, ic.key_ordinal, ic.index_column_id`);
    const byIx = new Map();
    for (const r of ix) { const k = r.t + ':' + r.iid; if (!byIx.has(k)) byIx.set(k, { ...r, keys: [], incl: [] }); const x = byIx.get(k); if (r.inc) x.incl.push(qb(r.col)); else x.keys.push(`${qb(r.col)} ${r.dsc ? 'DESC' : 'ASC'}`); }
    for (const x of byIx.values()) {
      const t = byId.get(Number(x.t));
      await w.put(`CREATE ${x.u ? 'UNIQUE ' : ''}${x.kind === 'CLUSTERED' ? 'CLUSTERED' : 'NONCLUSTERED'} INDEX ${qb(x.n)} ON ${fq(t.s, t.n)} (${x.keys.join(', ')})${x.incl.length ? ` INCLUDE (${x.incl.join(', ')})` : ''}${x.f ? ' WHERE ' + x.f : ''};\n` + GO);
    }
    const fks = await cn.q(`SELECT f.object_id AS id, f.parent_object_id AS t, f.name AS n, OBJECT_SCHEMA_NAME(f.referenced_object_id) AS rs, OBJECT_NAME(f.referenced_object_id) AS rn,
        f.delete_referential_action_desc AS od, f.update_referential_action_desc AS ou, f.is_not_trusted AS nt, f.is_disabled AS dis, pc.name AS pcol, rc.name AS rcol
      FROM sys.foreign_keys f JOIN sys.foreign_key_columns k ON k.constraint_object_id = f.object_id
      JOIN sys.columns pc ON pc.object_id = k.parent_object_id AND pc.column_id = k.parent_column_id
      JOIN sys.columns rc ON rc.object_id = k.referenced_object_id AND rc.column_id = k.referenced_column_id
      WHERE f.parent_object_id IN (${idList}) ORDER BY f.name, k.constraint_column_id`);
    const byFk = new Map();
    for (const r of fks) { if (!byFk.has(r.id)) byFk.set(r.id, { ...r, p: [], r: [] }); byFk.get(r.id).p.push(qb(r.pcol)); byFk.get(r.id).r.push(qb(r.rcol)); }
    for (const f of byFk.values()) {
      const t = byId.get(Number(f.t));
      const act = (w2, v) => (v && v !== 'NO_ACTION' ? ` ON ${w2} ${String(v).replace(/_/g, ' ')}` : '');
      await w.put(`ALTER TABLE ${fq(t.s, t.n)} WITH ${f.nt ? 'NOCHECK' : 'CHECK'} ADD CONSTRAINT ${qb(f.n)} FOREIGN KEY (${f.p.join(', ')}) REFERENCES ${fq(f.rs, f.rn)} (${f.r.join(', ')})${act('DELETE', f.od)}${act('UPDATE', f.ou)};\n${f.dis ? `ALTER TABLE ${fq(t.s, t.n)} NOCHECK CONSTRAINT ${qb(f.n)};\n` : ''}` + GO);
    }
  }
  for (const m of ordered) {
    if (m.def == null) { await w.put(`-- ${KW[m.k]} ${commentSafe(fq(m.s, m.n))} skipped: encrypted or no permission\n`); continue; }
    await w.put(`SET ANSI_NULLS ${m.an ? 'ON' : 'OFF'};\nSET QUOTED_IDENTIFIER ${m.qi ? 'ON' : 'OFF'};\n${GO}${String(m.def).trim()}\n${GO}\n`);
  }
  await w.put('SET ANSI_NULLS ON;\nSET QUOTED_IDENTIFIER ON;\nGO\n-- Dump completed\n');
}

function dump(type, cn, o, w) {
  if (type === 'pg') return dumpPg(cn, o, w);
  if (type === 'mssql') return dumpMs(cn, o, w);
  return dumpMy(cn, o, w);
}

module.exports = { dump, myLit, pgLit, msLit, stripDefiner, topo, PG_NUM };
