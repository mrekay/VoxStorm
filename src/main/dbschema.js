// VoxStorm — schema compare & sync for the DB mode (the separate "Şema karşılaştırma" window, dbsync.js).
// snapshot() reads the structure of one database (MySQL / MariaDB: one database; PostgreSQL and MSSQL:
// one schema of a database) into a plain form: tables as columns + parts (keys, indexes, foreign keys,
// checks) + options, each a DDL fragment, and code objects (views, procedures, functions, triggers) with
// their definitions. diff() compares two snapshots, script() writes the DDL that makes one side like the
// other for the items the user picked. Nothing here changes a database: the window runs the script
// through db:run (after asking), or opens it in a query tab.
const I18N = require('../i18n/i18n.js'); const __ = I18N.t;

const isMy = t => t === 'mysql' || t === 'mariadb';
const family = t => (isMy(t) ? 'my' : t);
const reEsc = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const ws = s => String(s || '').replace(/\s+/g, ' ').trim();
function qid(t, s) {
  if (t === 'mssql') return '[' + String(s).replace(/]/g, ']]') + ']';
  if (t === 'pg') return '"' + String(s).replace(/"/g, '""') + '"';
  return '`' + String(s).replace(/`/g, '``') + '`';
}
// a table / object name as written in the script for the side it runs on
const tq = (t, side, name) => (isMy(t) ? qid(t, name) : qid(t, side.schema) + '.' + qid(t, name));
// "schema." / "[schema]." / "\"schema\"." / "`db`." in a definition, for comparing across schemas
function stripQual(t, text, name) {
  if (!name) return text;
  const n = reEsc(name);
  const forms = isMy(t) ? [`\`${n}\`\\.`] : t === 'pg' ? [`"${n}"\\.`, `\\b${n}\\.`] : [`\\[${n}\\]\\.`, `\\b${n}\\.`];
  return forms.reduce((s, f) => s.replace(new RegExp(f, 'g'), ''), String(text || ''));
}
const KIND_ORDER = ['table', 'view', 'proc', 'func', 'trigger'];

/* ---------------- MySQL / MariaDB ---------------- */
function parseMyCreate(sql) {
  const lines = String(sql).split('\n');
  const cols = [], parts = {};
  let opts = '';
  const unq = s => s.replace(/``/g, '`');
  for (let i = 1; i < lines.length; i++) {
    const raw = lines[i];
    if (/^\)/.test(raw)) { opts = raw.slice(1).trim(); break; }
    const l = raw.trim().replace(/,$/, '');
    let m;
    if ((m = /^`((?:[^`]|``)+)`\s/.exec(l))) cols.push({ name: unq(m[1]), frag: l });
    else if (/^PRIMARY KEY/.test(l)) parts['PRIMARY'] = { kind: 'pk', name: 'PRIMARY', frag: l };
    else if ((m = /^(UNIQUE |FULLTEXT |SPATIAL |VECTOR |)(?:KEY|INDEX) `((?:[^`]|``)+)`/.exec(l))) parts['k:' + unq(m[2])] = { kind: m[1].trim() === 'UNIQUE' ? 'uk' : 'idx', name: unq(m[2]), frag: l };
    else if ((m = /^CONSTRAINT `((?:[^`]|``)+)` (FOREIGN KEY|CHECK)/.exec(l))) parts['c:' + unq(m[1])] = { kind: m[2] === 'CHECK' ? 'chk' : 'fk', name: unq(m[1]), frag: l };
  }
  opts = opts.replace(/\s*AUTO_INCREMENT=\d+/i, '').trim();
  return { cols, parts, opts };
}
const noDefiner = s => String(s || '').replace(/\s+DEFINER\s*=\s*(`[^`]*`|'[^']*'|\S+?)@(`[^`]*`|'[^']*'|\S+)/i, '');

async function snapMy(m, db) {
  const out = { tables: {}, objects: {} };
  const tables = await m.q('SELECT TABLE_NAME AS n, TABLE_TYPE AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME', [db]);
  const qdb = qid('mysql', db) + '.';
  const pool = async (list, fn, n = 3) => { let i = 0; await Promise.all(Array.from({ length: n }, async () => { while (i < list.length) { const x = list[i++]; await fn(x); } })); };
  const base = tables.filter(x => x.t !== 'VIEW'), views = tables.filter(x => x.t === 'VIEW');
  await pool(base, async x => {
    const r = (await m.q(`SHOW CREATE TABLE ${qdb}${qid('mysql', x.n)}`))[0] || {};
    const create = String(r['Create Table'] || '').replace(/\s*AUTO_INCREMENT=\d+/i, '');
    if (!create) return;
    out.tables[x.n] = { name: x.n, create, ...parseMyCreate(create) };
  });
  await pool(views, async x => {
    const r = (await m.q(`SHOW CREATE VIEW ${qdb}${qid('mysql', x.n)}`))[0] || {};
    const def = noDefiner(stripQual('mysql', r['Create View'] || '', db));
    out.objects['view:' + x.n] = { kind: 'view', name: x.n, def };
  });
  const routines = await m.q('SELECT ROUTINE_NAME AS n, ROUTINE_TYPE AS t FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = ? ORDER BY ROUTINE_NAME', [db]);
  await pool(routines, async x => {
    const kw = x.t === 'PROCEDURE' ? 'PROCEDURE' : 'FUNCTION';
    const r = (await m.q(`SHOW CREATE ${kw} ${qdb}${qid('mysql', x.n)}`).catch(() => []))[0] || {};
    const def = noDefiner(r['Create Procedure'] || r['Create Function'] || '');
    const kind = kw === 'PROCEDURE' ? 'proc' : 'func';
    out.objects[kind + ':' + x.n] = { kind, name: x.n, def: def || __('-- tanım okunamadı (yetki yok)'), unreadable: !def };
  });
  const triggers = await m.q('SELECT TRIGGER_NAME AS n, EVENT_OBJECT_TABLE AS tb FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ? ORDER BY TRIGGER_NAME', [db]);
  await pool(triggers, async x => {
    const r = (await m.q(`SHOW CREATE TRIGGER ${qdb}${qid('mysql', x.n)}`).catch(() => []))[0] || {};
    const def = noDefiner(stripQual('mysql', r['SQL Original Statement'] || '', db));
    out.objects['trigger:' + x.n] = { kind: 'trigger', name: x.n, table: x.tb, def: def || __('-- tanım okunamadı (yetki yok)'), unreadable: !def };
  });
  return out;
}

/* ---------------- PostgreSQL ---------------- */
async function snapPg(m, schema) {
  const out = { tables: {}, objects: {} };
  const cols = await m.q(`SELECT c.relname AS t, a.attname AS n, format_type(a.atttypid, a.atttypmod) AS ty, a.attnotnull AS nn,
      pg_get_expr(d.adbin, d.adrelid) AS d, a.attidentity AS idn
    FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace ns ON ns.oid = c.relnamespace
    LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    WHERE ns.nspname = $1 AND c.relkind IN ('r','p') AND a.attnum > 0 AND NOT a.attisdropped
      AND NOT EXISTS (SELECT 1 FROM pg_depend dp WHERE dp.objid = c.oid AND dp.deptype = 'e')
    ORDER BY c.relname, a.attnum`, [schema]);
  for (const r of cols) {
    const t = out.tables[r.t] || (out.tables[r.t] = { name: r.t, cols: [], parts: {}, opts: '' });
    let ty = r.ty, def = r.d;
    // serial columns: the sequence is not synced, the type says it
    if (def && /^nextval\(/i.test(def) && /^(integer|bigint|smallint)$/.test(ty)) { ty = { integer: 'serial', bigint: 'bigserial', smallint: 'smallserial' }[ty]; def = null; }
    const ident = r.idn === 'a' ? ' GENERATED ALWAYS AS IDENTITY' : r.idn === 'd' ? ' GENERATED BY DEFAULT AS IDENTITY' : '';
    const frag = `${qid('pg', r.n)} ${ty}${ident}${def != null ? ' DEFAULT ' + stripQual('pg', def, schema) : ''}${r.nn && !/serial$/.test(ty) && !ident ? ' NOT NULL' : ''}`;
    t.cols.push({ name: r.n, frag, ty, nn: !!r.nn, def: def == null ? null : stripQual('pg', def, schema), ident: !!ident });
  }
  const cons = await m.q(`SELECT c.relname AS t, co.conname AS n, co.contype AS k, pg_get_constraintdef(co.oid) AS def
    FROM pg_constraint co JOIN pg_class c ON c.oid = co.conrelid JOIN pg_namespace ns ON ns.oid = c.relnamespace
    WHERE ns.nspname = $1 AND co.contype IN ('p','u','f','c') AND c.relkind IN ('r','p') ORDER BY c.relname, co.conname`, [schema]);
  for (const r of cons) {
    const t = out.tables[r.t]; if (!t) continue;
    const kind = { p: 'pk', u: 'uk', f: 'fk', c: 'chk' }[r.k];
    t.parts['c:' + r.n] = { kind, name: r.n, frag: `CONSTRAINT ${qid('pg', r.n)} ${stripQual('pg', r.def, schema)}` };
  }
  const idx = await m.q(`SELECT i.tablename AS t, i.indexname AS n, i.indexdef AS def FROM pg_indexes i
    WHERE i.schemaname = $1 AND NOT EXISTS (SELECT 1 FROM pg_constraint co JOIN pg_namespace ns ON ns.oid = co.connamespace WHERE ns.nspname = $1 AND co.conname = i.indexname AND co.contype IN ('p','u','x'))
    ORDER BY i.tablename, i.indexname`, [schema]);
  for (const r of idx) {
    const t = out.tables[r.t]; if (!t) continue;
    t.parts['i:' + r.n] = { kind: 'idx', name: r.n, frag: stripQual('pg', r.def, schema) };
  }
  for (const r of await m.q(`SELECT c.relname AS n, pg_get_viewdef(c.oid, true) AS def FROM pg_class c JOIN pg_namespace ns ON ns.oid = c.relnamespace
      WHERE ns.nspname = $1 AND c.relkind = 'v' AND NOT EXISTS (SELECT 1 FROM pg_depend dp WHERE dp.objid = c.oid AND dp.deptype = 'e') ORDER BY c.relname`, [schema])) {
    out.objects['view:' + r.n] = { kind: 'view', name: r.n, def: stripQual('pg', r.def, schema) };
  }
  const fns = await m.q(`SELECT p.proname AS n, pg_get_function_identity_arguments(p.oid) AS args, p.prokind AS k, pg_get_functiondef(p.oid) AS def
    FROM pg_proc p JOIN pg_namespace ns ON ns.oid = p.pronamespace
    WHERE ns.nspname = $1 AND p.prokind IN ('f','p') AND NOT EXISTS (SELECT 1 FROM pg_depend dp WHERE dp.objid = p.oid AND dp.deptype = 'e')
    ORDER BY p.proname`, [schema]).catch(() => []);
  for (const r of fns) {
    const kind = r.k === 'p' ? 'proc' : 'func', name = `${r.n}(${r.args})`;
    out.objects[kind + ':' + name] = { kind, name, base: r.n, args: r.args, def: stripQual('pg', r.def, schema) };
  }
  for (const r of await m.q(`SELECT t.tgname AS n, c.relname AS tb, pg_get_triggerdef(t.oid) AS def FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
      JOIN pg_namespace ns ON ns.oid = c.relnamespace WHERE ns.nspname = $1 AND NOT t.tgisinternal ORDER BY t.tgname`, [schema])) {
    out.objects['trigger:' + r.n + '@' + r.tb] = { kind: 'trigger', name: r.n, table: r.tb, def: stripQual('pg', r.def, schema) };
  }
  return out;
}

/* ---------------- MSSQL ---------------- */
function msType(r) {
  let type = r.tn;
  if (/char|binary/.test(type)) type += `(${r.len === -1 ? 'max' : /^n/.test(type) ? r.len / 2 : r.len})`;
  else if (/^(decimal|numeric)$/.test(type)) type += `(${r.prec},${r.sc})`;
  else if (/^(datetime2|datetimeoffset|time)$/.test(type)) type += `(${r.sc})`;
  return type;
}
async function snapMs(m, db, schema) {
  const out = { tables: {}, objects: {} };
  const D = qid('mssql', db) + '.sys.';
  const cols = await m.q(`SELECT o.name AS t, c.name AS n, ty.name AS tn, c.max_length AS len, c.precision AS prec, c.scale AS sc, c.is_nullable AS nl,
      c.is_identity AS idn, CAST(ic.seed_value AS bigint) AS seed, CAST(ic.increment_value AS bigint) AS inc, dc.definition AS d, dc.name AS dn, cc.definition AS comp
    FROM ${D}columns c JOIN ${D}tables o ON o.object_id = c.object_id JOIN ${D}schemas s ON s.schema_id = o.schema_id JOIN ${D}types ty ON ty.user_type_id = c.user_type_id
    LEFT JOIN ${D}identity_columns ic ON ic.object_id = c.object_id AND ic.column_id = c.column_id
    LEFT JOIN ${D}default_constraints dc ON dc.parent_object_id = c.object_id AND dc.parent_column_id = c.column_id
    LEFT JOIN ${D}computed_columns cc ON cc.object_id = c.object_id AND cc.column_id = c.column_id
    WHERE s.name = @s AND o.is_ms_shipped = 0 ORDER BY o.name, c.column_id`, { s: schema });
  for (const r of cols) {
    const t = out.tables[r.t] || (out.tables[r.t] = { name: r.t, cols: [], parts: {}, opts: '' });
    const ty = msType(r), ident = r.idn ? ` IDENTITY(${r.seed},${r.inc})` : '';
    const frag = r.comp ? `${qid('mssql', r.n)} AS ${r.comp}` : `${qid('mssql', r.n)} ${ty}${ident} ${r.nl ? 'NULL' : 'NOT NULL'}${r.d ? ' DEFAULT ' + r.d : ''}`;
    t.cols.push({ name: r.n, frag, ty, nn: !r.nl, def: r.d || null, defName: r.dn || '', ident: !!r.idn, comp: !!r.comp });
  }
  const ix = await m.q(`SELECT o.name AS t, i.name AS n, i.is_primary_key AS pk, i.is_unique AS uq, i.is_unique_constraint AS uc, i.type_desc AS td,
      c.name AS col, ic.is_descending_key AS dsc, ic.is_included_column AS inc, ic.key_ordinal AS ko, ic.index_column_id AS icid
    FROM ${D}indexes i JOIN ${D}tables o ON o.object_id = i.object_id JOIN ${D}schemas s ON s.schema_id = o.schema_id
    JOIN ${D}index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id JOIN ${D}columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
    WHERE s.name = @s AND i.type > 0 AND o.is_ms_shipped = 0 AND i.is_hypothetical = 0 ORDER BY o.name, i.name, ic.key_ordinal, ic.index_column_id`, { s: schema });
  const ixs = {};
  for (const r of ix) {
    const k = r.t + '\u0000' + r.n;
    const x = ixs[k] || (ixs[k] = { t: r.t, n: r.n, pk: r.pk, uq: r.uq, uc: r.uc, td: r.td, keys: [], incl: [] });
    if (r.inc) x.incl.push(qid('mssql', r.col)); else x.keys.push(qid('mssql', r.col) + (r.dsc ? ' DESC' : ''));
  }
  for (const x of Object.values(ixs)) {
    const t = out.tables[x.t]; if (!t) continue;
    const cl = /^CLUSTERED/.test(x.td) ? 'CLUSTERED' : 'NONCLUSTERED';
    if (x.pk) t.parts['c:' + x.n] = { kind: 'pk', name: x.n, frag: `CONSTRAINT ${qid('mssql', x.n)} PRIMARY KEY ${cl} (${x.keys.join(', ')})` };
    else if (x.uc) t.parts['c:' + x.n] = { kind: 'uk', name: x.n, frag: `CONSTRAINT ${qid('mssql', x.n)} UNIQUE ${cl} (${x.keys.join(', ')})` };
    else t.parts['i:' + x.n] = { kind: 'idx', name: x.n, cols: x.keys, frag: `CREATE ${x.uq ? 'UNIQUE ' : ''}${cl} INDEX ${qid('mssql', x.n)} ON {T} (${x.keys.join(', ')})${x.incl.length ? ` INCLUDE (${x.incl.join(', ')})` : ''}` };
  }
  const fk = await m.q(`SELECT o.name AS t, f.name AS n, pc.name AS col, rs.name AS rsch, ro.name AS rt, rc.name AS rcol, f.delete_referential_action_desc AS del, f.update_referential_action_desc AS upd
    FROM ${D}foreign_keys f JOIN ${D}tables o ON o.object_id = f.parent_object_id JOIN ${D}schemas s ON s.schema_id = o.schema_id
    JOIN ${D}foreign_key_columns fc ON fc.constraint_object_id = f.object_id
    JOIN ${D}columns pc ON pc.object_id = fc.parent_object_id AND pc.column_id = fc.parent_column_id
    JOIN ${D}objects ro ON ro.object_id = f.referenced_object_id JOIN ${D}schemas rs ON rs.schema_id = ro.schema_id
    JOIN ${D}columns rc ON rc.object_id = fc.referenced_object_id AND rc.column_id = fc.referenced_column_id
    WHERE s.name = @s ORDER BY o.name, f.name, fc.constraint_column_id`, { s: schema });
  const fks = {};
  for (const r of fk) {
    const k = r.t + '\u0000' + r.n;
    const x = fks[k] || (fks[k] = { ...r, cols: [], rcols: [] });
    x.cols.push(qid('mssql', r.col)); x.rcols.push(qid('mssql', r.rcol));
  }
  const act = s => String(s || 'NO_ACTION').replace(/_/g, ' ');
  for (const x of Object.values(fks)) {
    const t = out.tables[x.t]; if (!t) continue;
    const ref = (x.rsch === schema ? '{S}.' : qid('mssql', x.rsch) + '.') + qid('mssql', x.rt);
    t.parts['c:' + x.n] = { kind: 'fk', name: x.n, frag: `CONSTRAINT ${qid('mssql', x.n)} FOREIGN KEY (${x.cols.join(', ')}) REFERENCES ${ref} (${x.rcols.join(', ')}) ON DELETE ${act(x.del)} ON UPDATE ${act(x.upd)}` };
  }
  const ck = await m.q(`SELECT o.name AS t, k.name AS n, k.definition AS def FROM ${D}check_constraints k JOIN ${D}tables o ON o.object_id = k.parent_object_id
    JOIN ${D}schemas s ON s.schema_id = o.schema_id WHERE s.name = @s`, { s: schema });
  for (const r of ck) { const t = out.tables[r.t]; if (t) t.parts['c:' + r.n] = { kind: 'chk', name: r.n, frag: `CONSTRAINT ${qid('mssql', r.n)} CHECK ${r.def}` }; }
  const mods = await m.q(`SELECT o.name AS n, RTRIM(o.type) AS ty, m.definition AS def, po.name AS parent
    FROM ${D}sql_modules m JOIN ${D}objects o ON o.object_id = m.object_id JOIN ${D}schemas s ON s.schema_id = o.schema_id
    LEFT JOIN ${D}objects po ON po.object_id = o.parent_object_id
    WHERE s.name = @s AND o.is_ms_shipped = 0 AND o.type IN ('V','P','FN','IF','TF','TR') ORDER BY o.name`, { s: schema });
  for (const r of mods) {
    const kind = { V: 'view', P: 'proc', FN: 'func', IF: 'func', TF: 'func', TR: 'trigger' }[r.ty];
    out.objects[kind + ':' + r.n] = { kind, name: r.n, table: r.parent || '', def: String(r.def || '').trim() || __('-- tanım okunamadı (şifreli ya da yetki yok)'), unreadable: !r.def };
  }
  return out;
}

/* ---------------- snapshot ---------------- */
async function snapshot(m, type, db, schema) {
  const s = isMy(type) ? await snapMy(m, db) : type === 'pg' ? await snapPg(m, schema || 'public') : await snapMs(m, db, schema || 'dbo');
  s.type = type; s.db = db; s.schema = isMy(type) ? '' : schema || (type === 'pg' ? 'public' : 'dbo');
  return s;
}

/* text of a table for the side-by-side view */
function tableText(t, s) {
  if (!t) return '';
  if (isMy(s.type)) return t.create;
  const T = tq(s.type, s, t.name);
  const inner = [...t.cols.map(c => c.frag), ...Object.values(t.parts).filter(p => p.kind !== 'idx').map(p => p.frag.replace(/\{S\}/g, qid(s.type, s.schema)))];
  const idx = Object.values(t.parts).filter(p => p.kind === 'idx').map(p => p.frag.replace('{T}', T) + ';');
  return `CREATE TABLE ${T} (\n  ${inner.join(',\n  ')}\n);` + (idx.length ? '\n' + idx.join('\n') : '');
}
const normCode = (s, snap) => ws(stripQual(snap.type, s, snap.schema || snap.db)).replace(/\s*;\s*$/, '');
const normFrag = (s, snap) => ws(String(s).replace(/\{S\}\./g, ''));

/* ---------------- diff ---------------- */
function diff(A, B) {
  if (family(A.type) !== family(B.type)) throw new Error(__('Farklı türde veritabanları karşılaştırılamaz ({a} ↔ {b}).', { a: A.type, b: B.type }));
  const items = [];
  const names = new Set([...Object.keys(A.tables), ...Object.keys(B.tables)]);
  for (const n of [...names].sort((x, y) => x.localeCompare(y))) {
    const a = A.tables[n], b = B.tables[n];
    const it = { id: 'table:' + n, kind: 'table', name: n, state: !b ? 'onlyA' : !a ? 'onlyB' : 'same', details: [], aText: tableText(a, A), bText: tableText(b, B) };
    if (a && b) {
      const ac = new Map(a.cols.map(c => [c.name, c])), bc = new Map(b.cols.map(c => [c.name, c]));
      for (const c of a.cols) if (!bc.has(c.name)) it.details.push({ what: 'col', name: c.name, state: 'onlyA' });
        else if (normFrag(c.frag, A) !== normFrag(bc.get(c.name).frag, B)) it.details.push({ what: 'col', name: c.name, state: 'diff' });
      for (const c of b.cols) if (!ac.has(c.name)) it.details.push({ what: 'col', name: c.name, state: 'onlyB' });
      const ao = a.cols.map(c => c.name).filter(x => bc.has(x)).join('\u0000'), bo = b.cols.map(c => c.name).filter(x => ac.has(x)).join('\u0000');
      if (isMy(A.type) && ao !== bo) it.details.push({ what: 'order', name: '', state: 'diff' });
      for (const [k, p] of Object.entries(a.parts)) if (!b.parts[k]) it.details.push({ what: p.kind, name: p.name, state: 'onlyA' });
        else if (normFrag(p.frag, A) !== normFrag(b.parts[k].frag, B)) it.details.push({ what: p.kind, name: p.name, state: 'diff' });
      for (const [k, p] of Object.entries(b.parts)) if (!a.parts[k]) it.details.push({ what: p.kind, name: p.name, state: 'onlyB' });
      if (ws(a.opts) !== ws(b.opts)) it.details.push({ what: 'opts', name: '', state: 'diff' });
      if (it.details.length) it.state = 'diff';
    }
    items.push(it);
  }
  const keys = new Set([...Object.keys(A.objects), ...Object.keys(B.objects)]);
  for (const k of [...keys].sort((x, y) => KIND_ORDER.indexOf(x.split(':')[0]) - KIND_ORDER.indexOf(y.split(':')[0]) || x.localeCompare(y))) {
    const a = A.objects[k], b = B.objects[k], o = a || b;
    const state = !b ? 'onlyA' : !a ? 'onlyB' : normCode(a.def, A) === normCode(b.def, B) ? 'same' : 'diff';
    items.push({ id: k, kind: o.kind, name: o.name, table: o.table || '', state, details: [], aText: a ? a.def : '', bText: b ? b.def : '', unreadable: !!((a && a.unreadable) || (b && b.unreadable)) });
  }
  return items;
}

/* ---------------- script ---------------- */
// phases, so a script runs in a workable order: drop foreign keys and code first, tables, then keys and code
const PH = { dropFk: 1, dropCode: 2, dropTable: 3, table: 4, addFk: 5, view: 6, code: 7, trigger: 8 };

function tableSteps(F, T, from, to, out) {
  const t = to.type, Tn = tq(t, to, (F || T).name), add = (ph, sql) => out.push({ ph, sql });
  const S = qid(t, to.schema || to.db);
  const fix = frag => frag.replace(/\{S\}/g, S).replace('{T}', Tn);
  if (!F) { add(PH.dropTable, `DROP TABLE ${Tn}`); return; }
  if (!T) {
    if (isMy(t)) add(PH.table, F.create);
    else {
      const inner = [...F.cols.map(c => c.frag), ...Object.values(F.parts).filter(p => p.kind !== 'idx' && p.kind !== 'fk').map(p => fix(p.frag))];
      add(PH.table, `CREATE TABLE ${Tn} (\n  ${inner.join(',\n  ')}\n)`);
      for (const p of Object.values(F.parts)) {
        if (p.kind === 'fk') add(PH.addFk, `ALTER TABLE ${Tn} ADD ${fix(p.frag)}`);
        else if (p.kind === 'idx') add(PH.table, t === 'pg' ? reQualPg(p.frag, Tn) : fix(p.frag));
      }
    }
    return;
  }
  const dropPart = p => {
    const ph = p.kind === 'fk' ? PH.dropFk : PH.table;
    if (isMy(t)) add(ph, `ALTER TABLE ${Tn} ${p.kind === 'pk' ? 'DROP PRIMARY KEY' : p.kind === 'fk' ? `DROP FOREIGN KEY ${qid(t, p.name)}` : p.kind === 'chk' ? `DROP CONSTRAINT ${qid(t, p.name)}` : `DROP INDEX ${qid(t, p.name)}`}`);
    else if (p.kind === 'idx') add(ph, t === 'pg' ? `DROP INDEX ${qid(t, to.schema)}.${qid(t, p.name)}` : `DROP INDEX ${qid(t, p.name)} ON ${Tn}`);
    else add(ph, `ALTER TABLE ${Tn} DROP CONSTRAINT ${qid(t, p.name)}`);
  };
  const addPart = p => {
    const ph = p.kind === 'fk' ? PH.addFk : PH.table;
    if (p.kind === 'idx' && !isMy(t)) add(ph, t === 'pg' ? reQualPg(p.frag, Tn) : fix(p.frag));
    else add(ph, `ALTER TABLE ${Tn} ADD ${fix(p.frag)}`);
  };
  const same = (x, y) => normFrag(x.frag, from) === normFrag(y.frag, to);
  for (const [k, p] of Object.entries(T.parts)) if (!F.parts[k] || !same(F.parts[k], p)) dropPart(p);
  const fc = new Map(F.cols.map(c => [c.name, c])), tc = new Map(T.cols.map(c => [c.name, c]));
  for (const c of T.cols) if (!fc.has(c.name)) {
    if (t === 'mssql' && c.defName) add(PH.table, `ALTER TABLE ${Tn} DROP CONSTRAINT ${qid(t, c.defName)}`);
    add(PH.table, `ALTER TABLE ${Tn} DROP COLUMN ${qid(t, c.name)}`);
  }
  const order = isMy(t) && F.cols.map(c => c.name).filter(x => tc.has(x)).join('\u0000') !== T.cols.map(c => c.name).filter(x => fc.has(x)).join('\u0000');
  F.cols.forEach((c, i) => {
    const o = tc.get(c.name), prev = i ? qid(t, F.cols[i - 1].name) : '';
    if (!o) {
      if (isMy(t)) add(PH.table, `ALTER TABLE ${Tn} ADD COLUMN ${c.frag} ${prev ? 'AFTER ' + prev : 'FIRST'}`);
      else add(PH.table, `ALTER TABLE ${Tn} ADD ${t === 'pg' ? 'COLUMN ' : ''}${c.frag}`);
      return;
    }
    if (same(c, o) && !order) return;
    if (isMy(t)) { add(PH.table, `ALTER TABLE ${Tn} MODIFY COLUMN ${c.frag} ${prev ? 'AFTER ' + prev : 'FIRST'}`); return; }
    if (same(c, o)) return;
    const C = qid(t, c.name);
    if (t === 'pg') {
      if (c.ident !== o.ident || /serial$/.test(c.ty) !== /serial$/.test(o.ty)) { add(PH.table, __('-- {table}.{col}: identity / serial değişikliği elle yapılmalı', { table: F.name, col: c.name })); return; }
      if (c.ty !== o.ty) add(PH.table, `ALTER TABLE ${Tn} ALTER COLUMN ${C} TYPE ${c.ty} USING ${C}::${c.ty}`);
      if (c.def !== o.def) add(PH.table, c.def == null ? `ALTER TABLE ${Tn} ALTER COLUMN ${C} DROP DEFAULT` : `ALTER TABLE ${Tn} ALTER COLUMN ${C} SET DEFAULT ${c.def}`);
      if (c.nn !== o.nn) add(PH.table, `ALTER TABLE ${Tn} ALTER COLUMN ${C} ${c.nn ? 'SET' : 'DROP'} NOT NULL`);
      return;
    }
    // mssql
    if (c.ident !== o.ident || c.comp || o.comp) { add(PH.table, __('-- {table}.{col}: identity / hesaplanan sütun değişikliği elle yapılmalı', { table: F.name, col: c.name })); return; }
    if (c.def !== o.def && o.defName) add(PH.table, `ALTER TABLE ${Tn} DROP CONSTRAINT ${qid(t, o.defName)}`);
    if (c.ty !== o.ty || c.nn !== o.nn) add(PH.table, `ALTER TABLE ${Tn} ALTER COLUMN ${C} ${c.ty} ${c.nn ? 'NOT NULL' : 'NULL'}`);
    if (c.def !== o.def && c.def) add(PH.table, `ALTER TABLE ${Tn} ADD DEFAULT ${c.def} FOR ${C}`);
  });
  for (const [k, p] of Object.entries(F.parts)) if (!T.parts[k] || !same(p, T.parts[k])) addPart(p);
  if (ws(F.opts) !== ws(T.opts) && isMy(t) && F.opts) add(PH.table, `ALTER TABLE ${Tn} ${F.opts}`);
}
// "CREATE INDEX x ON public.t USING …" / "ON t" -> on the target's table
const reQualPg = (def, Tn) => String(def).replace(/\sON\s+(ONLY\s+)?("(?:[^"]|"")+"|[\w$]+)(\.("(?:[^"]|"")+"|[\w$]+))?/, (_m, only) => ` ON ${only || ''}${Tn}`);

function codeSteps(F, T, from, to, out) {
  const t = to.type, o = F || T, add = (ph, sql) => out.push({ ph, sql });
  const ph = o.kind === 'trigger' ? PH.trigger : o.kind === 'view' ? PH.view : PH.code;
  const KW = { view: 'VIEW', proc: 'PROCEDURE', func: 'FUNCTION', trigger: 'TRIGGER' }[o.kind];
  if (F && F.unreadable) { add(ph, __('-- {name}: kaynaktaki tanım okunamadığı için atlandı', { name: F.name })); return; }
  let drop;
  if (isMy(t)) drop = o.kind === 'view' ? `DROP VIEW IF EXISTS ${qid(t, o.name)}` : `DROP ${KW} IF EXISTS ${qid(t, o.name)}`;
  else if (t === 'pg') drop = o.kind === 'trigger' ? `DROP TRIGGER IF EXISTS ${qid(t, o.name)} ON ${tq(t, to, o.table)}` : o.kind === 'view' ? `DROP VIEW IF EXISTS ${tq(t, to, o.name)}` : `DROP ${KW} IF EXISTS ${qid(t, to.schema)}.${qid(t, o.base)}(${o.args})`;
  else drop = `DROP ${KW} IF EXISTS ${tq(t, to, o.name)}`;
  if (!F) { add(PH.dropCode, drop); return; }
  let def = F.def;
  if (t === 'pg') {
    if (F.kind === 'view') def = `CREATE OR REPLACE VIEW ${tq(t, to, F.name)} AS\n${def}`;
    else if (F.kind === 'trigger') def = def.replace(/\sON\s+("(?:[^"]|"")+"|[\w$]+)(\.("(?:[^"]|"")+"|[\w$]+))?/, ` ON ${tq(t, to, F.table)}`);
    else def = def.replace(/^(CREATE OR REPLACE (?:FUNCTION|PROCEDURE)\s+)("(?:[^"]|"")+"|[\w$]+)\.(?=("|[\w$]))/i, `$1${qid(t, to.schema)}.`);
    // a view whose columns changed cannot be replaced in place
    if (T && F.kind === 'view') add(ph, drop);
    if (T && F.kind === 'trigger') add(ph, drop);
    add(ph, def);
    return;
  }
  if (T || isMy(t)) add(ph, drop);
  if (isMy(t) && F.kind === 'view') def = def.replace(/^CREATE\s+/i, 'CREATE OR REPLACE ');
  add(ph, def);
}

/* picks: [{ id, dir: 'toB' | 'toA' }] -> { toB: sql, toA: sql } */
function script(A, B, picks) {
  const res = {};
  for (const dir of ['toB', 'toA']) {
    const ids = new Set(picks.filter(p => p.dir === dir).map(p => p.id));
    if (!ids.size) continue;
    const [from, to] = dir === 'toB' ? [A, B] : [B, A];
    const steps = [];
    for (const id of ids) {
      const [kind, ...rest] = id.split(':'), key = rest.join(':');
      if (kind === 'table') tableSteps(from.tables[key], to.tables[key], from, to, steps);
      else codeSteps(from.objects[id], to.objects[id], from, to, steps);
    }
    steps.sort((x, y) => x.ph - y.ph);
    const t = to.type;
    const head = __('-- VoxStorm şema senkronizasyonu: {from} → {to}', { from: from.label, to: to.label }) + '\n' + __('-- Çalıştırmadan önce gözden geçir.') + '\n';
    let body;
    if (t === 'mssql') body = steps.map(s => (s.sql.startsWith('--') ? s.sql : s.sql.replace(/;\s*$/, '') + '\nGO')).join('\n\n');
    else body = steps.map(s => (s.sql.startsWith('--') ? s.sql : s.sql.replace(/;\s*$/, '') + ';')).join('\n\n');
    if (isMy(t)) body = 'SET FOREIGN_KEY_CHECKS = 0;\n\n' + body + '\n\nSET FOREIGN_KEY_CHECKS = 1;';
    res[dir] = { sql: head + '\n' + body + '\n', count: steps.filter(s => !s.sql.startsWith('--')).length };
  }
  return res;
}

module.exports = { snapshot, diff, script, family };
