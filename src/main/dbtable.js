// VoxStorm — DB mode, main-process side of the table tools (the SSMS-like part): table structure
// (columns, keys, indexes, triggers), reading and editing rows, the table designer's DDL, execution
// plans, running queries and the data for the relation diagram. Registered by db.js, which owns the
// connections and passwords. The window sends what the user wants, never SQL to be trusted as "only
// an edit": the statements are built here, and the same builder makes both the preview and the run.
const I18N = require('../i18n/i18n.js'); const __ = I18N.t;

const isMy = t => t === 'mysql' || t === 'mariadb';
const base = type => String(type || '').toLowerCase().replace(/\(.*$/, '').replace(/ unsigned| zerofill/g, '').trim();
const NUM = new Set(['tinyint', 'smallint', 'mediumint', 'int', 'integer', 'bigint', 'decimal', 'numeric', 'dec', 'float', 'double', 'real', 'double precision', 'money', 'smallmoney', 'year', 'bit', 'serial', 'bigserial', 'smallserial', 'int2', 'int4', 'int8', 'float4', 'float8', 'oid']);
const isText = type => /^(n?(var)?char|character|n?text|tinytext|mediumtext|longtext|enum|set|citext|bpchar)/.test(base(type));
const isBin = type => /^(binary|varbinary|image|(tiny|medium|long)?blob|bytea)$/.test(base(type));
// types that can be read but not typed into a cell
const RO_TYPE = /^(geometry|geography|point|linestring|polygon|multi\w+|geometrycollection|hierarchyid|timestamp|rowversion|sql_variant|vector)$/;

function qid(t, s) {
  if (t === 'mssql') return '[' + String(s).replace(/]/g, ']]') + ']';
  if (isMy(t)) return '`' + String(s).replace(/`/g, '``') + '`';
  return '"' + String(s).replace(/"/g, '""') + '"';
}
const tname = (t, schema, name) => (isMy(t) || !schema ? qid(t, name) : qid(t, schema) + '.' + qid(t, name));
const cols = (t, list) => list.map(c => qid(t, c)).join(', ');

/* a value as SQL. Strings are escaped for the server's own rules; numbers only go bare when they look like one */
function str(t, s) {
  s = String(s);
  if (isMy(t)) return "'" + s.replace(/\\/g, '\\\\').replace(/'/g, "''").replace(/\0/g, '\\0') + "'";
  s = "'" + s.replace(/'/g, "''") + "'";
  if (t !== 'mssql') return s;
  // a line that says only GO would end the batch, even inside a string
  if (/(^|\n)\s*GO\s*(\d+)?\s*(--.*)?\r?(\n|$)/i.test(s)) return '(N' + s.split('\n').join("' + NCHAR(10) + N'") + ')';
  return 'N' + s;
}
function lit(t, type, v) {
  if (v === null) return 'NULL';
  if (v && typeof v === 'object' && v.def) return 'DEFAULT';
  const b = base(type);
  if (typeof v === 'boolean') return t === 'pg' ? (v ? 'TRUE' : 'FALSE') : (v ? '1' : '0');
  const s = String(v);
  if (typeof v === 'number') return s;
  if (t !== 'pg' && isBin(type) && /^0x([0-9a-f]{2})*$/i.test(s)) return s.length === 2 && isMy(t) ? "''" : s;
  if (t === 'mssql' && b === 'bit' && /^(true|false)$/i.test(s)) return /^true$/i.test(s) ? '1' : '0';
  if (NUM.has(b) && /^-?\d+(\.\d+)?(e[+-]?\d+)?$/i.test(s)) return s;
  // "2026-12-21 10:00" depends on the login's language for the old datetime types; with a T it does not
  if (t === 'mssql' && /^(small)?datetime$/.test(b) && /^\d{4}-\d\d-\d\d \d\d:\d\d/.test(s)) return str(t, s.replace(' ', 'T'));
  return str(t, s);
}

/* ================= structure ================= */
const unesc = s => String(s).replace(/\\(.)/g, '$1');
function myDefault(d, type, extra, maria) {
  if (d == null) return '';
  d = String(d);
  if (maria) return d.toUpperCase() === 'NULL' ? '' : d;
  if (/DEFAULT_GENERATED/i.test(extra)) return /^(current_timestamp|now)/i.test(d) ? d : '(' + unesc(d) + ')';
  if (/^(current_timestamp|now\()/i.test(d) || /^b'[01]*'$/.test(d)) return d;
  return NUM.has(base(type)) && /^-?[\d.]+(e[+-]?\d+)?$/i.test(d) ? d : str('mysql', d);
}
const group = (rows, key, make, add) => { const m = new Map(); for (const r of rows) { let x = m.get(r[key]); if (!x) m.set(r[key], x = make(r)); add(x, r); } return [...m.values()]; };
const mkFk = r => ({ name: r.name, cols: [], refSchema: r.rs, refTable: r.rt, refCols: [], onDelete: String(r.od || 'NO ACTION').replace(/_/g, ' '), onUpdate: String(r.ou || 'NO ACTION').replace(/_/g, ' ') });
const addFk = (x, r) => { x.cols.push(r.col); x.refCols.push(r.rc); };

async function infoMy(m, db, table) {
  const ver = String((await m.q('SELECT VERSION() AS v'))[0].v);
  const vm = /^(\d+)\.(\d+)\.(\d+)-mariadb/i.exec(ver) || /(\d+)\.(\d+)\.(\d+)-mariadb/i.exec(ver);
  const maria = !!vm && (+vm[1] > 10 || (+vm[1] === 10 && (+vm[2] > 2 || (+vm[2] === 2 && +vm[3] >= 7))));
  const [t, cs, st, fk, tr, cr] = await Promise.all([
    m.q('SELECT TABLE_COMMENT AS cm, TABLE_COLLATION AS co, ENGINE AS en, TABLE_ROWS AS n, TABLE_TYPE AS ty FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?', [db, table]),
    m.q('SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nl, COLUMN_KEY AS ck, COLUMN_DEFAULT AS df, EXTRA AS extra, COLLATION_NAME AS co, CHARACTER_SET_NAME AS cs, COLUMN_COMMENT AS cm FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION', [db, table]),
    m.q('SELECT INDEX_NAME AS name, NON_UNIQUE AS nu, COLUMN_NAME AS col, SUB_PART AS sp, INDEX_TYPE AS ty, COLLATION AS dir FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY INDEX_NAME, SEQ_IN_INDEX', [db, table]),
    m.q('SELECT k.CONSTRAINT_NAME AS name, k.COLUMN_NAME AS col, k.REFERENCED_TABLE_SCHEMA AS rs, k.REFERENCED_TABLE_NAME AS rt, k.REFERENCED_COLUMN_NAME AS rc, r.DELETE_RULE AS od, r.UPDATE_RULE AS ou FROM information_schema.KEY_COLUMN_USAGE k JOIN information_schema.REFERENTIAL_CONSTRAINTS r ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME AND r.TABLE_NAME = k.TABLE_NAME WHERE k.TABLE_SCHEMA = ? AND k.TABLE_NAME = ? AND k.REFERENCED_TABLE_NAME IS NOT NULL ORDER BY k.CONSTRAINT_NAME, k.ORDINAL_POSITION', [db, table]),
    m.q('SELECT TRIGGER_NAME AS name, ACTION_TIMING AS tm, EVENT_MANIPULATION AS ev, ACTION_STATEMENT AS def FROM information_schema.TRIGGERS WHERE EVENT_OBJECT_SCHEMA = ? AND EVENT_OBJECT_TABLE = ? ORDER BY TRIGGER_NAME', [db, table]),
    m.q(`SHOW CREATE TABLE ${qid('mysql', db)}.${qid('mysql', table)}`).catch(() => []),
  ]);
  const create = String((cr[0] && cr[0]['Create Table']) || '');
  const checks = {}; // column-level CHECKs (MariaDB json_valid and friends) are lost by CHANGE unless repeated
  for (const l of create.split('\n')) { const x = /^\s*`((?:[^`]|``)+)`\s.*?\s(CHECK \(.*\)),?$/.exec(l); if (x) checks[x[1].replace(/``/g, '`')] = x[2]; }
  const tb = t[0] || {};
  const keys = group(st, 'name', r => ({ name: r.name, unique: !Number(r.nu), cols: [], special: '' }), (x, r) => {
    x.cols.push(r.col == null ? '(…)' : r.col);
    if (r.sp || r.ty !== 'BTREE' || r.dir === 'D' || r.col == null) x.special = r.ty !== 'BTREE' ? r.ty : r.sp ? __('kısmi uzunluk') : r.col == null ? __('ifade') : 'DESC';
  });
  const pk = keys.find(k => k.name === 'PRIMARY');
  return {
    comment: tb.ty === 'VIEW' ? '' : tb.cm || '', engine: tb.en || '', rows: tb.n == null ? null : Number(tb.n), create, view: tb.ty === 'VIEW',
    columns: cs.map(c => {
      const ex = String(c.extra || '');
      const upd = /on update (current_timestamp(\(\d*\))?)/i.exec(ex);
      return {
        name: c.name, type: String(c.type), nullable: c.nl === 'YES', def: myDefault(c.df, c.type, ex, maria), ident: /auto_increment/i.test(ex), comment: c.cm || '',
        pk: !!pk && pk.cols.includes(c.name), computed: /generated/i.test(ex.replace(/default_generated/ig, '')), locked: /generated|invisible/i.test(ex.replace(/default_generated/ig, '')),
        h: { collate: c.co && c.co !== tb.co ? ` CHARACTER SET ${c.cs} COLLATE ${c.co}` : '', upd: upd ? ' ON UPDATE ' + upd[1] : '', check: checks[c.name] || '' },
      };
    }),
    pk: pk ? pk.cols : [], pkName: 'PRIMARY',
    indexes: keys.filter(k => k !== pk), fks: group(fk, 'name', mkFk, addFk).map(f => ({ ...f, refSchema: f.refSchema === db ? '' : f.refSchema })),
    triggers: tr.map(r => ({ name: r.name, when: `${r.tm} ${r.ev}`, def: `CREATE TRIGGER ${qid('mysql', r.name)} ${r.tm} ${r.ev} ON ${qid('mysql', table)} FOR EACH ROW\n${r.def}` })), checks: [],
  };
}

async function infoPg(m, schema, table) {
  const reg = `(SELECT c.oid FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r','p','v','m','f'))`;
  const a = [schema, table];
  const [t, cs, ix, fk, ck, tr] = await Promise.all([
    m.q(`SELECT obj_description(c.oid, 'pg_class') AS cm, c.reltuples AS n, c.relkind AS k FROM pg_class c WHERE c.oid = ${reg}`, a),
    m.q(`SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS nn, a.attidentity AS idn, a.attgenerated AS gen, pg_get_expr(d.adbin, d.adrelid) AS df, col_description(a.attrelid, a.attnum) AS cm
      FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum WHERE a.attrelid = ${reg} AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`, a),
    m.q(`SELECT ic.relname AS name, i.indisunique AS u, i.indisprimary AS p, a.attname AS col, am.amname AS am, (i.indpred IS NOT NULL) AS part, (i.indnkeyatts <> i.indnatts) AS inc, i.indoption[k.ord - 1] AS opt, (co.oid IS NOT NULL) AS con
      FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid JOIN pg_am am ON am.oid = ic.relam CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(att, ord)
      LEFT JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.att AND k.att > 0 LEFT JOIN pg_constraint co ON co.conindid = i.indexrelid AND co.contype IN ('p','u')
      WHERE i.indrelid = ${reg} ORDER BY ic.relname, k.ord`, a),
    m.q(`SELECT co.conname AS name, a.attname AS col, rn.nspname AS rs, rc.relname AS rt, ra.attname AS rc, co.confdeltype AS od, co.confupdtype AS ou
      FROM pg_constraint co JOIN pg_class rc ON rc.oid = co.confrelid JOIN pg_namespace rn ON rn.oid = rc.relnamespace CROSS JOIN LATERAL unnest(co.conkey, co.confkey) WITH ORDINALITY AS k(c, r, ord)
      JOIN pg_attribute a ON a.attrelid = co.conrelid AND a.attnum = k.c JOIN pg_attribute ra ON ra.attrelid = co.confrelid AND ra.attnum = k.r
      WHERE co.contype = 'f' AND co.conrelid = ${reg} ORDER BY co.conname, k.ord`, a),
    m.q(`SELECT conname AS name, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE contype = 'c' AND conrelid = ${reg} ORDER BY conname`, a),
    m.q(`SELECT tgname AS name, pg_get_triggerdef(oid, true) AS def FROM pg_trigger WHERE NOT tgisinternal AND tgrelid = ${reg} ORDER BY tgname`, a),
  ]);
  const RULE = { a: 'NO ACTION', r: 'RESTRICT', c: 'CASCADE', n: 'SET NULL', d: 'SET DEFAULT' };
  const keys = group(ix, 'name', r => ({ name: r.name, unique: !!r.u, primary: !!r.p, constraint: !!r.con, cols: [], special: '' }), (x, r) => {
    x.cols.push(r.col == null ? '(…)' : r.col);
    if (r.am !== 'btree') x.special = r.am; else if (r.col == null) x.special = __('ifade'); else if (r.part) x.special = __('koşullu'); else if (r.inc) x.special = 'INCLUDE'; else if (Number(r.opt)) x.special = 'DESC';
  });
  const pk = keys.find(k => k.primary), tb = t[0] || {};
  return {
    comment: tb.cm || '', rows: tb.n == null || Number(tb.n) < 0 ? null : Number(tb.n), view: ['v', 'm'].includes(tb.k),
    columns: cs.map(c => ({ name: c.name, type: c.type, nullable: !c.nn, def: c.gen ? '' : c.df || '', ident: !!c.idn, serial: /^nextval\(/i.test(c.df || ''), comment: c.cm || '', pk: !!pk && pk.cols.includes(c.name), computed: !!c.gen, locked: !!c.gen, h: { gen: c.gen ? c.df : '' } })),
    pk: pk ? pk.cols : [], pkName: pk ? pk.name : '',
    indexes: keys.filter(k => k !== pk), fks: group(fk, 'name', r => mkFk({ ...r, od: RULE[r.od], ou: RULE[r.ou] }), addFk),
    triggers: tr.map(r => ({ name: r.name, when: ((/ (BEFORE|AFTER|INSTEAD OF) (.+?) ON /.exec(r.def) || []).slice(1).join(' ')), def: r.def + ';' })), checks: ck.map(r => ({ name: r.name, def: r.def })),
  };
}

function msType(r) {
  let type = r.type;
  if (/char|binary/.test(type)) type += `(${r.len === -1 ? 'max' : /^n/.test(type) ? r.len / 2 : r.len})`;
  else if (/decimal|numeric/.test(type)) type += `(${r.prec},${r.scale})`;
  else if (/^(datetime2|datetimeoffset|time)$/.test(type) && r.scale !== 7) type += `(${r.scale})`;
  return type;
}
async function infoMs(m, db, schema, table) {
  const d = qid('mssql', db) + '.sys.', p = { full: `${qid('mssql', db)}.${qid('mssql', schema)}.${qid('mssql', table)}` };
  const [t, cs, ix, fk, ck, tr] = await Promise.all([
    m.q(`SELECT o.type AS k, (SELECT SUM(ps.rows) FROM ${d}partitions ps WHERE ps.object_id = o.object_id AND ps.index_id IN (0,1)) AS n FROM ${d}objects o WHERE o.object_id = OBJECT_ID(@full)`, p),
    m.q(`SELECT c.name, t.name AS type, c.max_length AS len, c.precision AS prec, c.scale, c.is_nullable AS nl, c.is_identity AS idn, c.is_computed AS comp, cc.definition AS cdef, dc.definition AS df, dc.name AS dfn, c.collation_name AS co, CAST(DATABASEPROPERTYEX(@db, 'Collation') AS nvarchar(128)) AS dbco
      FROM ${d}columns c JOIN ${d}types t ON t.user_type_id = c.user_type_id LEFT JOIN ${d}default_constraints dc ON dc.object_id = c.default_object_id LEFT JOIN ${d}computed_columns cc ON cc.object_id = c.object_id AND cc.column_id = c.column_id
      WHERE c.object_id = OBJECT_ID(@full) ORDER BY c.column_id`, { ...p, db }),
    m.q(`SELECT i.name, i.is_unique AS u, i.is_primary_key AS p, i.is_unique_constraint AS con, i.type_desc AS ty, i.has_filter AS flt, c.name AS col, ic.is_descending_key AS ds, ic.is_included_column AS inc
      FROM ${d}indexes i JOIN ${d}index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id JOIN ${d}columns c ON c.object_id = i.object_id AND c.column_id = ic.column_id
      WHERE i.object_id = OBJECT_ID(@full) AND i.name IS NOT NULL ORDER BY i.name, ic.is_included_column, ic.key_ordinal`, p),
    m.q(`SELECT f.name, c.name AS col, s.name AS rs, ro.name AS rt, rc.name AS rc, f.delete_referential_action_desc AS od, f.update_referential_action_desc AS ou
      FROM ${d}foreign_keys f JOIN ${d}foreign_key_columns fc ON fc.constraint_object_id = f.object_id JOIN ${d}columns c ON c.object_id = fc.parent_object_id AND c.column_id = fc.parent_column_id
      JOIN ${d}objects ro ON ro.object_id = f.referenced_object_id JOIN ${d}schemas s ON s.schema_id = ro.schema_id JOIN ${d}columns rc ON rc.object_id = fc.referenced_object_id AND rc.column_id = fc.referenced_column_id
      WHERE f.parent_object_id = OBJECT_ID(@full) ORDER BY f.name, fc.constraint_column_id`, p),
    m.q(`SELECT name, definition AS def FROM ${d}check_constraints WHERE parent_object_id = OBJECT_ID(@full) ORDER BY name`, p),
    m.q(`SELECT t.name, t.is_instead_of_trigger AS io, sm.definition AS def FROM ${d}triggers t LEFT JOIN ${d}sql_modules sm ON sm.object_id = t.object_id WHERE t.parent_id = OBJECT_ID(@full) ORDER BY t.name`, p),
  ]);
  const keys = group(ix, 'name', r => ({ name: r.name, unique: !!r.u, primary: !!r.p, constraint: !!r.con, cols: [], special: /^(NON)?CLUSTERED$/.test(r.ty) ? '' : r.ty, clustered: r.ty === 'CLUSTERED' }), (x, r) => {
    if (r.inc) { x.special = 'INCLUDE'; return; }
    x.cols.push(r.col);
    if (r.flt) x.special = __('koşullu'); else if (r.ds) x.special = 'DESC'; else if (x.clustered && !x.primary) x.special = 'CLUSTERED';
  });
  const pk = keys.find(k => k.primary), tb = t[0] || {};
  return {
    comment: '', rows: tb.n == null ? null : Number(tb.n), view: String(tb.k || '').trim() === 'V',
    columns: cs.map(c => ({ name: c.name, type: msType(c), nullable: !!c.nl, def: c.df || '', ident: !!c.idn, comment: '', pk: !!pk && pk.cols.includes(c.name), computed: !!c.comp, locked: !!c.comp, h: { dfn: c.dfn || '', gen: c.cdef || '', collate: c.co && c.co !== c.dbco ? ` COLLATE ${c.co}` : '' } })),
    pk: pk ? pk.cols : [], pkName: pk ? pk.name : '',
    indexes: keys.filter(k => k !== pk), fks: group(fk, 'name', mkFk, addFk),
    triggers: tr.map(r => ({ name: r.name, when: r.io ? 'INSTEAD OF' : 'AFTER', def: r.def || '' })), checks: ck.map(r => ({ name: r.name, def: 'CHECK ' + r.def })),
  };
}
async function tableInfo(m, t, db, schema, table) {
  const i = isMy(t) ? await infoMy(m, db, table) : t === 'pg' ? await infoPg(m, schema, table) : await infoMs(m, db, schema, table);
  if (!i.columns.length) throw new Error(__('Tablo bulunamadı: {name}', { name: table }));
  return { schema: isMy(t) ? '' : schema, name: table, ...i };
}

/* ================= designer: what the user wants -> DDL ================= */
const KEEP_DEF = /^(null|true|false|current_\w+|localtime\w*|sysdate|n?'|b'|e'|x'|\(|-?\d+(\.\d+)?$|0x)/i;
// a default typed as plain text gets its quotes: abc -> 'abc' (now(), 5, 'x' and (expr) stay)
function normDef(t, type, d) {
  d = String(d == null ? '' : d).trim();
  if (!d || KEEP_DEF.test(d) || /\w\s*\(.*\)|::/.test(d)) return d;
  return NUM.has(base(type)) || base(type) === 'boolean' ? d : str(t === 'mssql' ? 'mssql' : t, d);
}
function longestKept(order) { // indexes of the longest increasing run: the rows that do not have to move
  const n = order.length, len = Array(n).fill(1), prev = Array(n).fill(-1); let best = -1;
  for (let i = 0; i < n; i++) { for (let j = 0; j < i; j++) if (order[j] < order[i] && len[j] + 1 > len[i]) { len[i] = len[j] + 1; prev[i] = j; } if (best < 0 || len[i] > len[best]) best = i; }
  const keep = new Set(); for (let i = best; i >= 0; i = prev[i]) keep.add(i); return keep;
}
function colDef(t, c, h = {}, o = {}) {
  const def = normDef(t, c.type, c.def), type = String(c.type).trim();
  if (isMy(t)) return `${type}${isText(type) ? h.collate || '' : ''} ${c.nullable ? 'NULL' : 'NOT NULL'}${def && !c.ident ? ' DEFAULT ' + def : ''}${/^(timestamp|datetime)/.test(base(type)) ? h.upd || '' : ''}${c.ident ? ' AUTO_INCREMENT' : ''}${c.comment ? ' COMMENT ' + str(t, c.comment) : ''}${h.check ? ' ' + h.check : ''}`;
  if (h.gen) return t === 'pg' ? `${type} GENERATED ALWAYS AS (${h.gen}) STORED` : `AS ${h.gen}`;
  if (t === 'pg') return `${type}${c.ident ? ' GENERATED BY DEFAULT AS IDENTITY' : def ? ' DEFAULT ' + def : ''}${c.nullable && !o.pk ? '' : ' NOT NULL'}`;
  return `${type}${isText(type) ? h.collate || '' : ''}${c.ident ? ' IDENTITY(1,1)' : ''} ${c.nullable && !o.pk ? 'NULL' : 'NOT NULL'}${def && !c.ident ? ' DEFAULT ' + def : ''}`;
}
const RULES = new Set(['NO ACTION', 'RESTRICT', 'CASCADE', 'SET NULL', 'SET DEFAULT']);
const fkDef = (t, f) => {
  const act = (k, v) => (RULES.has(v) && v !== 'NO ACTION' ? ` ${k} ${t === 'mssql' && v === 'RESTRICT' ? 'NO ACTION' : v}` : '');
  const ref = isMy(t) ? (f.refSchema ? qid(t, f.refSchema) + '.' : '') + qid(t, f.refTable) : tname(t, f.refSchema, f.refTable);
  return `${f.name ? 'CONSTRAINT ' + qid(t, f.name) + ' ' : ''}FOREIGN KEY (${cols(t, f.cols)}) REFERENCES ${ref} (${cols(t, f.refCols)})${act('ON DELETE', f.onDelete)}${act('ON UPDATE', f.onUpdate)}`;
};
function checkWant(w) {
  const bad = m => { throw new Error(m); };
  if (!String(w.name || '').trim()) bad(__('Tabloya bir ad ver.'));
  if (!w.columns.length) bad(__('En az bir sütun gerekli.'));
  const seen = new Set();
  for (const c of w.columns) {
    if (!String(c.name || '').trim()) bad(__('Adı boş bir sütun var.'));
    if (!String(c.type || '').trim() && !c.locked) bad(__('“{name}” sütununun türü boş.', { name: c.name }));
    const k = c.name.toLowerCase(); if (seen.has(k)) bad(__('“{name}” sütunu iki kez yazılmış.', { name: c.name })); seen.add(k);
    // the type and the default go into the script as they are typed: one definition, not a second statement
    for (const s of [c.type, c.def]) { const bare = String(s || '').replace(/'(?:[^']|'')*'/g, ''); if (/;|--|\/\*/.test(bare)) bad(__('“{name}” sütununun türünde ya da varsayılanında geçersiz karakter var.', { name: c.name })); }
  }
  const has = n => seen.has(String(n).toLowerCase());
  for (const x of w.indexes) { if (!x.special && !x.cols.length) bad(__('“{name}” indeksinde sütun yok.', { name: x.name || '?' })); if (!x.special) for (const c of x.cols) if (!has(c)) bad(__('“{name}” indeksindeki “{col}” sütunu tabloda yok.', { name: x.name || '?', col: c })); }
  for (const f of w.fks) {
    if (!f.cols.length || !f.refTable || f.cols.length !== f.refCols.length) bad(__('“{name}” yabancı anahtarı eksik: sütun, hedef tablo ve hedef sütun gerekli.', { name: f.name || '?' }));
    for (const c of f.cols) if (!has(c)) bad(__('“{name}” yabancı anahtarındaki “{col}” sütunu tabloda yok.', { name: f.name || '?', col: c }));
  }
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const ixName = (w, x, pre) => x.name || `${pre}_${w.name}_${x.cols.join('_')}`.slice(0, 60);

function design(t, now, w) {
  checkWant(w);
  const my = isMy(t), out = [], warn = [];
  const T = tname(t, w.schema, now ? now.name : w.name);
  const createIx = (tn, x) => `CREATE ${x.unique ? 'UNIQUE ' : ''}INDEX ${qid(t, ixName(w, x, x.unique ? 'uq' : 'ix'))} ON ${tn} (${cols(t, x.cols)})`;
  if (!now) {
    const L = w.columns.map(c => `  ${qid(t, c.name)} ${colDef(t, c, c.h, { pk: w.pk.includes(c.name) })}`);
    if (w.pk.length) L.push(`  PRIMARY KEY (${cols(t, w.pk)})`);
    if (my) for (const x of w.indexes) L.push(`  ${x.unique ? 'UNIQUE ' : ''}KEY ${qid(t, ixName(w, x, x.unique ? 'uq' : 'ix'))} (${cols(t, x.cols)})`);
    for (const c of w.checks || []) L.push(`  CONSTRAINT ${qid(t, c.name)} ${c.def}`);
    for (const f of w.fks) L.push('  ' + fkDef(t, f));
    out.push(`CREATE TABLE ${T} (\n${L.join(',\n')}\n)${my && w.comment ? ' COMMENT = ' + str(t, w.comment) : ''}`);
    if (!my) for (const x of w.indexes) if (!x.special) out.push(createIx(T, x));
    if (t === 'pg') { if (w.comment) out.push(`COMMENT ON TABLE ${T} IS ${str(t, w.comment)}`); for (const c of w.columns) if (c.comment) out.push(`COMMENT ON COLUMN ${T}.${qid(t, c.name)} IS ${str(t, c.comment)}`); }
    return { stmts: out, warn };
  }
  const old = new Map(now.columns.map(c => [c.name, c]));
  const to = new Map(); for (const c of w.columns) if (c.from) to.set(c.from, c.name);
  const map = list => list.map(n => to.get(n) || (old.has(n) ? '\0' + n : n)); // a dropped column never equals a new one
  const dropped = now.columns.filter(c => !to.has(c.name));
  for (const c of dropped) warn.push(__('“{name}” sütunu ve içindeki tüm veriler silinir.', { name: c.name }));
  const longer = (a, b) => { const x = /^(\w+)\((\d+)\)$/.exec(ws(a)), y = /^(\w+)\((\d+|max)\)$/.exec(ws(b)); return !!x && !!y && x[1] === y[1] && (y[2] === 'max' || +y[2] >= +x[2]); };
  const typeChanged = w.columns.filter(c => c.from && !old.get(c.from).locked && ws(c.type) !== ws(old.get(c.from).type) && !longer(old.get(c.from).type, c.type));
  for (const c of typeChanged) warn.push(__('“{name}” sütununun türü değişiyor ({a} → {b}): sığmayan değerler kırpılabilir ya da işlem hata verebilir.', { name: c.name, a: old.get(c.from).type, b: c.type }));

  // keys that go or change are dropped first, new ones are added last
  const fkKey = (f, m) => [f.name, m ? map(f.cols) : f.cols, f.refSchema || '', f.refTable, f.refCols, f.onDelete === 'RESTRICT' && my ? 'NO ACTION' : f.onDelete || 'NO ACTION', f.onUpdate === 'RESTRICT' && my ? 'NO ACTION' : f.onUpdate || 'NO ACTION'];
  const ixKey = (x, m) => [x.name, !!x.unique, m ? map(x.cols) : x.cols];
  const wf = new Map(w.fks.filter(f => f.from).map(f => [f.from, f])), wi = new Map(w.indexes.filter(x => x.from).map(x => [x.from, x]));
  const goFk = now.fks.filter(f => !wf.has(f.name) || !same(fkKey(f, true), fkKey(wf.get(f.name)))), goIx = now.indexes.filter(x => !wi.has(x.name) || (!x.special && !same(ixKey(x, true), ixKey(wi.get(x.name)))));
  const newFk = w.fks.filter(f => !f.from || goFk.some(g => g.name === f.from)), newIx = w.indexes.filter(x => !x.special && (!x.from || goIx.some(g => g.name === x.from)));
  const pkChanged = !same(map(now.pk), w.pk);

  for (const f of goFk) out.push(`ALTER TABLE ${T} DROP ${my ? 'FOREIGN KEY' : 'CONSTRAINT'} ${qid(t, f.name)}`);
  if (my) {
    const L = [];
    for (const x of goIx) L.push(`DROP INDEX ${qid(t, x.name)}`);
    if (pkChanged && now.pk.length) L.push('DROP PRIMARY KEY');
    for (const c of dropped) L.push(`DROP COLUMN ${qid(t, c.name)}`);
    const pos = new Map(now.columns.map((c, i) => [c.name, i]));
    const kept = w.columns.map((c, i) => [c, i]).filter(([c]) => c.from), keep = longestKept(kept.map(([c]) => pos.get(c.from)));
    const stay = new Set(kept.filter((_, k) => keep.has(k)).map(([c]) => c));
    w.columns.forEach((c, i) => {
      const at = i ? ` AFTER ${qid(t, w.columns[i - 1].name)}` : ' FIRST';
      if (!c.from) { L.push(`ADD COLUMN ${qid(t, c.name)} ${colDef(t, c)}${at}`); return; }
      const o = old.get(c.from), moved = !stay.has(c);
      const changed = c.name !== o.name || ws(c.type) !== ws(o.type) || !!c.nullable !== o.nullable || normDef(t, c.type, c.def) !== o.def || !!c.ident !== o.ident || (c.comment || '') !== o.comment;
      if (!changed && !moved) return;
      if (o.locked) throw new Error(__('“{name}” hesaplanan ya da gizli bir sütun; burada değiştirilemez ya da taşınamaz.', { name: o.name }));
      const h = { ...o.h, check: o.h.check && c.name !== o.name ? o.h.check.split(qid(t, o.name)).join(qid(t, c.name)) : o.h.check };
      L.push(`${c.name !== o.name ? `CHANGE COLUMN ${qid(t, o.name)} ${qid(t, c.name)}` : `MODIFY COLUMN ${qid(t, c.name)}`} ${colDef(t, c, h)}${moved ? at : ''}`);
    });
    if (pkChanged && w.pk.length) L.push(`ADD PRIMARY KEY (${cols(t, w.pk)})`);
    for (const x of newIx) L.push(`ADD ${x.unique ? 'UNIQUE ' : ''}INDEX ${qid(t, ixName(w, x, x.unique ? 'uq' : 'ix'))} (${cols(t, x.cols)})`);
    if ((w.comment || '') !== (now.comment || '')) L.push(`COMMENT = ${str(t, w.comment || '')}`);
    if (L.length) out.push(`ALTER TABLE ${T}\n  ${L.join(',\n  ')}`);
  } else {
    const A = s => out.push(`ALTER TABLE ${T} ${s}`);
    for (const x of goIx) { if (x.constraint) A(`DROP CONSTRAINT ${qid(t, x.name)}`); else out.push(t === 'pg' ? `DROP INDEX ${tname(t, w.schema, x.name)}` : `DROP INDEX ${qid(t, x.name)} ON ${T}`); }
    if (pkChanged && now.pk.length) A(`DROP CONSTRAINT ${qid(t, now.pkName)}`);
    for (const c of dropped) { if (c.h && c.h.dfn) A(`DROP CONSTRAINT ${qid(t, c.h.dfn)}`); A(`DROP COLUMN ${qid(t, c.name)}`); }
    for (const c of w.columns) {
      if (!c.from) { A(`ADD ${t === 'pg' ? 'COLUMN ' : ''}${qid(t, c.name)} ${colDef(t, c, {}, { pk: w.pk.includes(c.name) })}`); if (t === 'pg' && c.comment) out.push(`COMMENT ON COLUMN ${T}.${qid(t, c.name)} IS ${str(t, c.comment)}`); continue; }
      const o = old.get(c.from), n = qid(t, c.name);
      if (c.name !== o.name) out.push(t === 'pg' ? `ALTER TABLE ${T} RENAME COLUMN ${qid(t, o.name)} TO ${n}` : `EXEC sp_rename ${str(t, `${T}.${qid(t, o.name)}`)}, ${str(t, c.name)}, N'COLUMN'`);
      if (o.locked) continue;
      const ty = ws(c.type) !== ws(o.type), nullable = !!c.nullable && !w.pk.includes(c.name), nl = nullable !== o.nullable, def = normDef(t, c.type, c.def), df = def !== o.def;
      if (t === 'pg') {
        if (df && o.def && (ty || !def)) A(`ALTER COLUMN ${n} DROP DEFAULT`);
        if (ty) A(`ALTER COLUMN ${n} TYPE ${c.type} USING ${n}::${c.type}`);
        if (df && def) A(`ALTER COLUMN ${n} SET DEFAULT ${def}`);
        if (nl) A(`ALTER COLUMN ${n} ${nullable ? 'DROP' : 'SET'} NOT NULL`);
        if (!!c.ident !== o.ident) A(`ALTER COLUMN ${n} ${c.ident ? 'ADD GENERATED BY DEFAULT AS IDENTITY' : 'DROP IDENTITY'}`);
        if ((c.comment || '') !== o.comment) out.push(`COMMENT ON COLUMN ${T}.${n} IS ${c.comment ? str(t, c.comment) : 'NULL'}`);
      } else {
        if (!!c.ident !== o.ident) throw new Error(__('MSSQL var olan bir sütunun otomatik artan özelliğini değiştiremez: “{name}”.', { name: c.name }));
        const redo = o.h.dfn && (df || ty);
        if (redo) A(`DROP CONSTRAINT ${qid(t, o.h.dfn)}`);
        if (ty || nl) A(`ALTER COLUMN ${n} ${c.type}${isText(c.type) ? o.h.collate || '' : ''} ${nullable ? 'NULL' : 'NOT NULL'}`);
        if (def && (df || redo)) A(`ADD DEFAULT ${def} FOR ${n}`);
      }
    }
    if (pkChanged && w.pk.length) A(`ADD PRIMARY KEY (${cols(t, w.pk)})`);
    for (const x of newIx) out.push(createIx(T, x));
    if (t === 'pg' && (w.comment || '') !== (now.comment || '')) out.push(`COMMENT ON TABLE ${T} IS ${w.comment ? str(t, w.comment) : 'NULL'}`);
  }
  for (const f of newFk) out.push(`ALTER TABLE ${T} ADD ${fkDef(t, f)}`);
  if (w.name !== now.name) out.push(my ? `RENAME TABLE ${T} TO ${qid(t, w.name)}` : t === 'pg' ? `ALTER TABLE ${T} RENAME TO ${qid(t, w.name)}` : `EXEC sp_rename ${str(t, T)}, ${str(t, w.name)}`);
  return { stmts: out, warn };
}
const ws = s => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase().replace(/ ?([(),]) ?/g, '$1');

function script(t, i) {
  if (i.create) return [i.create, ...i.triggers.map(x => x.def)].join(';\n\n') + ';';
  const s = design(t, null, i).stmts.map(x => x + ';').join('\n\n');
  const skipped = i.indexes.filter(x => x.special);
  return s + (skipped.length ? '\n\n' + skipped.map(x => `-- ${__('özel indeks ({kind}) atlandı: {name}', { kind: x.special, name: x.name })}`).join('\n') : '')
    + i.triggers.map(x => (t === 'mssql' ? '\nGO\n' : '\n\n') + x.def).join('');
}

/* ================= rows ================= */
function rowKey(i) {
  if (i.pk.length) return i.pk;
  const nn = new Set(i.columns.filter(c => !c.nullable).map(c => c.name));
  const u = i.indexes.find(x => x.unique && !x.special && x.cols.every(c => nn.has(c)));
  return u ? u.cols : [];
}
function readCol(t, c) {
  const q = 't.' + qid(t, c.name), b = base(c.type), as = ' AS ' + qid(t, c.name);
  if (isMy(t)) {
    if (b === 'json') return `CAST(${q} AS CHAR)${as}`;
    if (b === 'bit') return `CAST(${q} AS UNSIGNED)${as}`;
    if (RO_TYPE.test(b) && b !== 'timestamp') return `ST_AsText(${q})${as}`;
  } else if (t === 'mssql') { // text from the server keeps every digit; the driver's numbers and dates do not
    if (/^(date|time|datetime|datetime2|smalldatetime|datetimeoffset)$/.test(b)) return `CONVERT(varchar(40), ${q}, 121)${as}`;
    if (/^(decimal|numeric)$/.test(b)) return `CONVERT(varchar(60), ${q})${as}`;
    if (/money$/.test(b)) return `CONVERT(varchar(60), ${q}, 2)${as}`;
    if (/^(geometry|geography|hierarchyid)$/.test(b)) return `${q}.ToString()${as}`;
    if (b === 'sql_variant') return `CONVERT(nvarchar(4000), ${q})${as}`;
  } else if (t === 'pg' && /^(real|double precision)$/.test(b)) return `${q}::text${as}`;
  return q + as;
}
const readOnlyCol = (t, c) => !!c.computed || (RO_TYPE.test(base(c.type)) && !(t !== 'mssql' && base(c.type) === 'timestamp')) || (t === 'mssql' && c.ident);
const CUT = 200000;
function dataCell(v, cell) {
  if (typeof v === 'string' && v.length > CUT) return [v.slice(0, 2000) + '…', true];
  if ((Buffer.isBuffer(v) || v instanceof Uint8Array) && v.length > 4096) return [cell(v), true];
  return [cell(v), false];
}
function dataSql(t, i, db, o, T) {
  const known = new Set(i.columns.map(c => c.name));
  const sort = (o.sort || []).filter(s => known.has(s.col));
  const order = sort.length ? sort.map(s => `t.${qid(t, s.col)}${s.desc ? ' DESC' : ''}`) : rowKey(i).map(c => `t.${qid(t, c)}`);
  const size = Math.max(10, Math.min(5000, o.size | 0 || 200)), off = Math.max(0, o.page | 0) * size;
  const where = String(o.where || '').trim();
  // one extra row tells whether there is a next page
  return { size, off, sql: `SELECT ${i.columns.map(c => readCol(t, c)).join(', ')}\nFROM ${T} ${t === 'mssql' || isMy(t) || t === 'pg' ? 'AS t' : ''}${where ? `\nWHERE (${where}\n)` : ''}${order.length ? `\nORDER BY ${order.join(', ')}` : t === 'mssql' ? '\nORDER BY (SELECT NULL)' : ''}\n${t === 'mssql' ? `OFFSET ${off} ROWS FETCH NEXT ${size + 1} ROWS ONLY` : `LIMIT ${size + 1} OFFSET ${off}`}`, count: `SELECT COUNT(*) AS n FROM ${T} AS t${where ? ` WHERE (${where}\n)` : ''}` };
}
function editStmts(t, i, T, changes) {
  const by = new Map(i.columns.map(c => [c.name, c])), key = rowKey(i);
  const L = (n, v) => { const c = by.get(n); if (!c) throw new Error(__('Sütun bulunamadı: {name}', { name: n })); return lit(t, c.type, v); };
  const where = k => {
    if (!key.length) throw new Error(__('Bu tabloda birincil anahtar yok; satırlar güvenle ayırt edilemediği için düzenlenemez.'));
    return key.map(n => { if (k[n] === undefined || k[n] === null) throw new Error(__('Satırın anahtarı eksik: {name}', { name: n })); return `${qid(t, n)} = ${L(n, k[n])}`; }).join(' AND ');
  };
  const rank = { delete: 0, update: 1, insert: 2 };
  return [...changes].sort((a, b) => rank[a.op] - rank[b.op]).map(ch => {
    if (ch.op === 'delete') return { op: ch.op, id: ch.id, sql: `DELETE FROM ${T} WHERE ${where(ch.key)}` };
    const names = Object.keys(ch.set || {});
    for (const n of names) if (by.has(n) && readOnlyCol(t, by.get(n))) throw new Error(__('“{name}” sütunu düzenlenemez.', { name: n }));
    if (ch.op === 'update') return { op: ch.op, id: ch.id, sql: `UPDATE ${T} SET ${names.map(n => `${qid(t, n)} = ${L(n, ch.set[n])}`).join(', ')} WHERE ${where(ch.key)}` };
    if (ch.op !== 'insert') throw new Error(__('Bilinmeyen istek: {what}', { what: ch.op }));
    return { op: 'insert', id: ch.id, sql: names.length ? `INSERT INTO ${T} (${cols(t, names)}) VALUES (${names.map(n => L(n, ch.set[n])).join(', ')})` : isMy(t) ? `INSERT INTO ${T} () VALUES ()` : `INSERT INTO ${T} DEFAULT VALUES` };
  });
}

/* ================= execution plan -> one shape for all servers ================= */
function planPg(json) {
  const walk = p => ({
    op: p['Node Type'] + (p['Join Type'] && p['Join Type'] !== 'Inner' ? ` (${p['Join Type']})` : ''),
    on: [p['Relation Name'], p['Index Name']].filter(Boolean).join(' · '), info: [p['Index Cond'], p['Hash Cond'], p['Merge Cond'], p.Filter, p['Sort Key'] && [].concat(p['Sort Key']).join(', ')].filter(Boolean).join(' · '),
    rows: p['Plan Rows'], cost: p['Total Cost'], scan: p['Node Type'] === 'Seq Scan', kids: (p.Plans || []).map(walk),
  });
  return [walk((typeof json === 'string' ? JSON.parse(json) : json)[0].Plan)];
}
function planMs(names, rows) {
  const at = n => names.indexOf(n), nodes = new Map(), top = [];
  for (const r of rows) {
    const g = n => r[at(n)];
    const node = { op: g('PhysicalOp') || g('Type') || '', on: (/OBJECT:\(([^)]*)\)/.exec(g('Argument') || '') || [])[1] || '', info: String(g('PhysicalOp') ? g('Argument') || '' : g('StmtText') || '').replace(/OBJECT:\([^)]*\),?\s*/, '').trim(), rows: g('EstimateRows'), cost: g('TotalSubtreeCost'), scan: /Table Scan|Clustered Index Scan/.test(g('PhysicalOp') || ''), kids: [] };
    nodes.set(g('NodeId') + ':' + g('StmtId'), node);
    const up = nodes.get(g('Parent') + ':' + g('StmtId')); if (up && up !== node) up.kids.push(node); else top.push(node);
  }
  return top;
}
const MY_ACCESS = { ALL: () => __('Tam tablo taraması'), index: () => __('Tam indeks taraması'), range: () => __('İndeks aralığı'), ref: () => __('İndeks araması'), eq_ref: () => __('Tekil indeks araması'), const: () => __('Tek satır (sabit)'), system: () => __('Tek satır (sabit)') };
function planMy(names, rows) {
  const g = (r, n) => { const i = names.findIndex(x => x.toLowerCase() === n); return i < 0 ? null : r[i]; };
  return rows.map(r => ({ op: g(r, 'type') ? (MY_ACCESS[g(r, 'type')] ? MY_ACCESS[g(r, 'type')]() : g(r, 'type')) : g(r, 'select_type') || '', on: [g(r, 'table'), g(r, 'key')].filter(Boolean).join(' · '), info: [g(r, 'select_type') !== 'SIMPLE' ? g(r, 'select_type') : '', g(r, 'extra')].filter(Boolean).join(' · '), rows: g(r, 'rows') == null ? null : Number(g(r, 'rows')), cost: null, scan: g(r, 'type') === 'ALL', kids: [] }));
}

/* ================= running queries ================= */
async function activity(m, t) {
  if (isMy(t)) {
    const rows = await m.q("SELECT ID AS id, USER AS usr, HOST AS host, DB AS db, COMMAND AS cmd, TIME AS sec, STATE AS state, INFO AS q, (ID = CONNECTION_ID()) AS me FROM information_schema.PROCESSLIST ORDER BY COMMAND = 'Sleep', TIME DESC");
    let locks = [];
    for (const q of ['SELECT waiting_pid AS w, blocking_pid AS b FROM sys.innodb_lock_waits', 'SELECT r.trx_mysql_thread_id AS w, b.trx_mysql_thread_id AS b FROM information_schema.INNODB_LOCK_WAITS l JOIN information_schema.INNODB_TRX r ON r.trx_id = l.requesting_trx_id JOIN information_schema.INNODB_TRX b ON b.trx_id = l.blocking_trx_id']) { try { locks = await m.q(q); break; } catch (_) {} } // needs rights; without them the list still shows
    const by = {}; for (const l of locks) by[l.w] = String(l.b);
    return rows.map(r => ({ id: String(r.id), user: r.usr, host: String(r.host || ''), db: r.db || '', state: [r.cmd, r.state].filter(Boolean).join(' · '), sec: Number(r.sec) || 0, sql: r.q || '', busy: r.cmd !== 'Sleep' && r.cmd !== 'Daemon', blockedBy: by[r.id] || '', me: !!Number(r.me) }));
  }
  if (t === 'pg') return (await m.q("SELECT pid, usename, client_addr::text AS host, datname, state, wait_event_type AS wt, wait_event AS we, EXTRACT(EPOCH FROM now() - COALESCE(CASE WHEN state = 'active' THEN query_start END, state_change))::int AS sec, query, array_to_string(pg_blocking_pids(pid), ', ') AS bl, pid = pg_backend_pid() AS me FROM pg_stat_activity WHERE backend_type = 'client backend' ORDER BY state = 'active' DESC, sec DESC")).map(r => ({ id: String(r.pid), user: r.usename || '', host: r.host || '', db: r.datname || '', state: [r.state, r.state === 'active' && r.we ? `${r.wt}: ${r.we}` : ''].filter(Boolean).join(' · '), sec: Number(r.sec) || 0, sql: r.query || '', busy: r.state === 'active' || /in transaction/.test(r.state || ''), blockedBy: r.bl || '', me: !!r.me }));
  return (await m.q("SELECT s.session_id AS id, s.login_name AS usr, s.host_name AS host, DB_NAME(COALESCE(r.database_id, s.database_id)) AS db, COALESCE(r.status, s.status) AS st, r.wait_type AS wt, r.blocking_session_id AS bl, DATEDIFF(second, COALESCE(r.start_time, s.last_request_end_time, s.login_time), GETDATE()) AS sec, tx.text AS q, CASE WHEN s.session_id = @@SPID THEN 1 ELSE 0 END AS me, CASE WHEN r.session_id IS NULL THEN 0 ELSE 1 END AS busy FROM sys.dm_exec_sessions s LEFT JOIN sys.dm_exec_requests r ON r.session_id = s.session_id LEFT JOIN sys.dm_exec_connections c ON c.session_id = s.session_id AND c.parent_connection_id IS NULL OUTER APPLY sys.dm_exec_sql_text(COALESCE(r.sql_handle, c.most_recent_sql_handle)) tx WHERE s.is_user_process = 1 ORDER BY busy DESC, sec DESC")).map(r => ({ id: String(r.id), user: r.usr || '', host: r.host || '', db: r.db || '', state: [r.st, r.wt].filter(Boolean).join(' · '), sec: Math.max(0, Number(r.sec) || 0), sql: r.q || '', busy: !!r.busy, blockedBy: r.bl ? String(r.bl) : '', me: !!r.me }));
}
function killSql(t, id, whole) {
  const n = parseInt(id, 10); if (!(n > 0)) throw new Error(__('Geçersiz oturum numarası.'));
  return isMy(t) ? `KILL ${whole ? 'CONNECTION' : 'QUERY'} ${n}` : t === 'pg' ? `SELECT pg_${whole ? 'terminate' : 'cancel'}_backend(${n})` : `KILL ${n}`;
}

/* ================= relations (diagram) ================= */
async function relations(m, t, db, schema) {
  let c, f;
  if (isMy(t)) {
    c = await m.q("SELECT c.TABLE_NAME AS t, c.COLUMN_NAME AS n, c.COLUMN_TYPE AS ty, c.COLUMN_KEY = 'PRI' AS pk FROM information_schema.COLUMNS c JOIN information_schema.TABLES b ON b.TABLE_SCHEMA = c.TABLE_SCHEMA AND b.TABLE_NAME = c.TABLE_NAME AND b.TABLE_TYPE <> 'VIEW' WHERE c.TABLE_SCHEMA = ? ORDER BY c.TABLE_NAME, c.ORDINAL_POSITION", [db]);
    f = await m.q('SELECT CONSTRAINT_NAME AS n, TABLE_NAME AS t, COLUMN_NAME AS c, REFERENCED_TABLE_NAME AS rt, REFERENCED_COLUMN_NAME AS rc FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA = ? AND REFERENCED_TABLE_SCHEMA = ? ORDER BY CONSTRAINT_NAME, ORDINAL_POSITION', [db, db]);
  } else if (t === 'pg') {
    c = await m.q("SELECT c.relname AS t, a.attname AS n, format_type(a.atttypid, a.atttypmod) AS ty, EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = c.oid AND i.indisprimary AND a.attnum = ANY(i.indkey)) AS pk FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relkind IN ('r','p') AND a.attnum > 0 AND NOT a.attisdropped ORDER BY c.relname, a.attnum", [schema]);
    f = await m.q("SELECT co.conname AS n, c.relname AS t, a.attname AS c, rc.relname AS rt, ra.attname AS rc FROM pg_constraint co JOIN pg_class c ON c.oid = co.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_class rc ON rc.oid = co.confrelid AND rc.relnamespace = c.relnamespace CROSS JOIN LATERAL unnest(co.conkey, co.confkey) WITH ORDINALITY AS k(c, r, ord) JOIN pg_attribute a ON a.attrelid = co.conrelid AND a.attnum = k.c JOIN pg_attribute ra ON ra.attrelid = co.confrelid AND ra.attnum = k.r WHERE co.contype = 'f' AND n.nspname = $1 ORDER BY co.conname, k.ord", [schema]);
  } else {
    const d = qid(t, db) + '.sys.';
    c = await m.q(`SELECT o.name AS t, c.name AS n, ty.name AS ty, CASE WHEN EXISTS (SELECT 1 FROM ${d}index_columns ic JOIN ${d}indexes i ON i.object_id = ic.object_id AND i.index_id = ic.index_id WHERE i.is_primary_key = 1 AND ic.object_id = c.object_id AND ic.column_id = c.column_id) THEN 1 ELSE 0 END AS pk FROM ${d}columns c JOIN ${d}objects o ON o.object_id = c.object_id JOIN ${d}schemas s ON s.schema_id = o.schema_id JOIN ${d}types ty ON ty.user_type_id = c.user_type_id WHERE o.type = 'U' AND o.is_ms_shipped = 0 AND s.name = @s ORDER BY o.name, c.column_id`, { s: schema });
    f = await m.q(`SELECT f.name AS n, o.name AS t, c.name AS c, ro.name AS rt, rc.name AS rc FROM ${d}foreign_keys f JOIN ${d}foreign_key_columns fc ON fc.constraint_object_id = f.object_id JOIN ${d}objects o ON o.object_id = f.parent_object_id JOIN ${d}schemas s ON s.schema_id = o.schema_id JOIN ${d}columns c ON c.object_id = fc.parent_object_id AND c.column_id = fc.parent_column_id JOIN ${d}objects ro ON ro.object_id = f.referenced_object_id AND ro.schema_id = o.schema_id JOIN ${d}columns rc ON rc.object_id = fc.referenced_object_id AND rc.column_id = fc.referenced_column_id WHERE s.name = @s ORDER BY f.name, fc.constraint_column_id`, { s: schema });
  }
  return {
    tables: group(c, 't', r => ({ name: r.t, cols: [] }), (x, r) => x.cols.push({ name: r.n, type: String(r.ty), pk: !!Number(r.pk) })),
    fks: group(f.map(r => ({ ...r, k: r.t + '\0' + r.n })), 'k', r => ({ name: r.n, table: r.t, refTable: r.rt, cols: [], refCols: [] }), (x, r) => { x.cols.push(r.c); x.refCols.push(r.rc); }),
  };
}

/* ================= handlers ================= */
function register({ handle, withConn, meta, openSession, makeCtx, analyze, tokenize, cell, scrub, friendly, hist }) {
  const target = (c, a) => ({ db: String((a && a.db) || c.database || ''), schema: String((a && a.schema) || ''), table: String((a && a.table) || '') });
  // reading rows happens on the shared connection; names are fully qualified there
  const fullName = (t, x) => (isMy(t) ? qid(t, x.db) + '.' + qid(t, x.table) : t === 'mssql' ? `${qid(t, x.db)}.${qid(t, x.schema)}.${qid(t, x.table)}` : tname(t, x.schema, x.table));
  const info = async (c, pw, x) => tableInfo(await meta(c, pw, x.db), c.type, x.db, x.schema, x.table);
  const writable = c => { if (c.readOnly) throw new Error(__('Bu bağlantı salt okunur; değişiklik yapılamaz.')); };
  function checkWhere(sql, type) {
    if (tokenize(sql, type).some(k => k.t === ';' || k.t === 'GO') || /(^|\n)\s*GO\s*(\n|$)/i.test(sql)) throw new Error(__('Filtreye yalnızca bir WHERE koşulu yazılabilir.'));
    const a = analyze('SELECT 1 WHERE ' + sql, type);
    if (a.blocked.length) throw new Error(__('Filtrede kullanılamaz: {list}', { list: a.blocked.join(', ') }));
  }
  /* statements one by one on a connection of their own. tx: all or nothing */
  async function runAll(c, pw, db, list, o) {
    const s = await openSession(c, pw, db);
    const one = async sql => { const ctx = makeCtx('__table', 10); await s.run(sql, ctx); const e = ctx.messages.find(x => x.type === 'error'); if (ctx.failed) throw new Error(e ? e.text : __('Hata')); return ctx.affectedTotal; };
    let done = 0, began = false;
    try {
      if (isMy(c.type)) await one("SET SESSION sql_mode = REPLACE(@@SESSION.sql_mode, 'NO_BACKSLASH_ESCAPES', '')");
      if (o.tx) { await one(isMy(c.type) ? 'START TRANSACTION' : c.type === 'pg' ? 'BEGIN' : 'SET XACT_ABORT ON; BEGIN TRANSACTION'); began = true; }
      for (const x of list) {
        const n = await one(x.sql);
        if (o.rows && !n && x.op !== 'insert') throw new Error(__('Satır bulunamadı; bu arada değiştirilmiş ya da silinmiş olabilir. Hiçbir değişiklik kaydedilmedi, listeyi yenile.'));
        done++;
      }
      if (began) { await one('COMMIT'); began = false; }
      return { ok: true, done };
    } catch (e) {
      if (began) await one(c.type === 'mssql' ? 'IF @@TRANCOUNT > 0 ROLLBACK' : 'ROLLBACK').catch(() => {});
      return { error: scrub(friendly(e, c), pw), done: o.tx ? 0 : done, at: done, sql: list[done] ? list[done].sql : '' };
    } finally { await Promise.resolve(s.close()).catch(() => {}); }
  }
  const log = (c, db, list, r, t0) => { if (hist()) hist().add({ connId: c.id, db, sql: list.map(x => x.sql + ';').join('\n').slice(0, 100000), ms: Date.now() - t0, summary: r.error ? __('Hata') : __('{n} ifade çalıştı', { n: r.done }), ok: !r.error, error: r.error || '', affected: r.done }); };

  handle('db:table', (id, a, pw) => withConn(id, pw, async (c, p) => ({ info: await info(c, p, target(c, a)) })));
  handle('db:tableScript', (id, a, pw) => withConn(id, pw, async (c, p) => ({ sql: script(c.type, await info(c, p, target(c, a))) })));
  handle('db:data', (id, a, pw) => withConn(id, pw, async (c, p) => {
    const x = target(c, a), i = await info(c, p, x), m = await meta(c, p, x.db);
    if (a.where) checkWhere(String(a.where), c.type);
    const q = dataSql(c.type, i, x.db, a, fullName(c.type, x));
    const t0 = Date.now(), raw = await m.q(q.sql);
    const cut = [];
    const rows = raw.slice(0, q.size).map((r, n) => i.columns.map((k, j) => { const [v, short] = dataCell(r[k.name], cell); if (short) cut.push(n + ':' + j); return v; }));
    return {
      columns: i.columns.map(k => ({ name: k.name, type: k.type, nullable: k.nullable, pk: k.pk, ident: k.ident || !!k.serial, def: k.def, ro: readOnlyCol(c.type, k), fk: (i.fks.find(f => f.cols.length === 1 && f.cols[0] === k.name) || null) })),
      rows, cut, more: raw.length > q.size, offset: q.off, ms: Date.now() - t0, key: rowKey(i), view: i.view, readOnly: !!c.readOnly, sql: q.sql.replace(/\n\)/, ')'), estimate: i.rows,
    };
  }));
  handle('db:dataCount', (id, a, pw) => withConn(id, pw, async (c, p) => {
    const x = target(c, a); if (a.where) checkWhere(String(a.where), c.type);
    const r = await (await meta(c, p, x.db)).q(dataSql(c.type, { columns: [], pk: [], indexes: [] }, x.db, a, fullName(c.type, x)).count);
    return { n: Number(r[0].n) };
  }));
  // apply: false = only the statements (the preview), true = run them in one transaction
  handle('db:dataSave', (id, a, apply, pw) => withConn(id, pw, async (c, p) => {
    writable(c);
    const x = target(c, a), i = await info(c, p, x);
    if (i.view) throw new Error(__('Görünümler burada düzenlenemez.'));
    const list = editStmts(c.type, i, tname(c.type, x.schema, x.table), Array.isArray(a.changes) ? a.changes : []);
    if (!apply) return { statements: list };
    const t0 = Date.now(), r = await runAll(c, p, x.db, list, { tx: true, rows: true });
    log(c, x.db, list, r, t0);
    return r;
  }));
  handle('db:design', (id, a, apply, pw) => withConn(id, pw, async (c, p) => {
    if (apply) writable(c);
    const x = target(c, a), w = a.want || {};
    for (const k of ['columns', 'pk', 'indexes', 'fks']) if (!Array.isArray(w[k])) w[k] = [];
    w.name = String(w.name || '').trim(); w.schema = x.schema; w.checks = [];
    for (const k of w.columns) { delete k.h; k.name = String(k.name || '').trim(); k.type = String(k.type || '').trim(); }
    const r = design(c.type, x.table ? await info(c, p, x) : null, w);
    const list = r.stmts.map(sql => ({ sql }));
    if (!apply) return { statements: r.stmts, warn: r.warn };
    if (!list.length) return { ok: true, done: 0 };
    const t0 = Date.now(), o = await runAll(c, p, x.db, list, { tx: !isMy(c.type) }); // MySQL commits every DDL by itself
    log(c, x.db, list, o, t0);
    return o;
  }));
  // truncate / drop / rename a table, new database: small, each asked by the window
  handle('db:tableOp', (id, a, pw) => withConn(id, pw, async (c, p) => {
    writable(c);
    const x = target(c, a), T = tname(c.type, x.schema, x.table), t = c.type;
    const name = String(a.name || '').trim();
    if ((a.op === 'rename' || a.op === 'createDb') && !name) throw new Error(__('Bir ad yaz.'));
    const sql = {
      truncate: () => `TRUNCATE TABLE ${T}`,
      drop: () => `DROP ${a.kind === 'views' ? 'VIEW' : 'TABLE'} ${T}`,
      rename: () => (isMy(t) ? `RENAME TABLE ${T} TO ${qid(t, name)}` : t === 'pg' ? `ALTER TABLE ${T} RENAME TO ${qid(t, name)}` : `EXEC sp_rename ${str(t, T)}, ${str(t, name)}`),
      createDb: () => `CREATE DATABASE ${qid(t, name)}${isMy(t) ? ' CHARACTER SET utf8mb4' : ''}`,
    }[a.op];
    if (!sql) throw new Error(__('Bilinmeyen istek: {what}', { what: a.op }));
    const list = [{ sql: sql() }], t0 = Date.now(), r = await runAll(c, p, a.op === 'createDb' ? c.database || '' : x.db, list, {});
    log(c, a.op === 'createDb' ? '' : x.db, list, r, t0);
    return r;
  }));
  handle('db:plan', (id, db, sql, pw) => withConn(id, pw, async (c, p) => {
    sql = String(sql || '').trim().replace(/;\s*$/, '');
    const k = tokenize(sql, c.type);
    if (!k.length) throw new Error(__('Çalıştırılacak sorgu yok.'));
    // EXPLAIN covers the first statement only; a second one would really run
    if (k.some(x => x.t === ';' || x.t === 'GO') || /(^|\n)\s*GO\b/i.test(sql) || k.some(x => /^SHOWPLAN/.test(x.t))) throw new Error(__('Plan tek bir ifade için alınır; imleci ifadenin üstüne getir ya da onu seç.'));
    if (k[0].t === 'EXPLAIN' || (k[0].t === 'ANALYZE')) throw new Error(__('EXPLAIN yazmadan yalnızca sorguyu bırak.'));
    const s = await openSession(c, p, db);
    try {
      const go = async t => { const ctx = makeCtx('__plan', 5000); await s.run(t, ctx); if (ctx.failed) throw new Error((ctx.messages.find(x => x.type === 'error') || {}).text || __('Hata')); return ctx.results; };
      if (c.type === 'pg') return { nodes: planPg((await go('EXPLAIN (FORMAT JSON) ' + sql))[0].rows[0][0]) };
      if (c.type === 'mssql') { await go('SET SHOWPLAN_ALL ON'); const r = (await go(sql))[0]; return { nodes: r ? planMs(r.columns.map(x => x.name), r.rows) : [] }; }
      const r = (await go('EXPLAIN ' + sql))[0];
      return { nodes: planMy(r.columns.map(x => x.name), r.rows) };
    } finally { await Promise.resolve(s.close()).catch(() => {}); }
  }));
  handle('db:activity', (id, pw) => withConn(id, pw, async (c, p) => ({ items: await activity(await meta(c, p, null), c.type), readOnly: !!c.readOnly })));
  handle('db:kill', (id, pid, whole, pw) => withConn(id, pw, async (c, p) => { writable(c); await (await meta(c, p, null)).q(killSql(c.type, pid, whole)); return { ok: true }; }));
  handle('db:relations', (id, a, pw) => withConn(id, pw, async (c, p) => { const x = target(c, a); return relations(await meta(c, p, x.db), c.type, x.db, x.schema); }));
}
module.exports = { register, tableInfo, design, script, editStmts, lit, planPg, planMs, planMy, rowKey };
