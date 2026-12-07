// VoxStorm — scheduled (automatic) database backups with retention.
// dbbackup.js hands in its plain-connection helpers (rawConn, listTables, runBackup) so the dump code is the
// same as a manual backup. Schedules live in <data>/db-backup-schedules.json, a log of the last runs of each
// in <data>/db-backup-logs/<id>.json. While VoxStorm runs a timer starts due schedules, one backup at a time
// (queue). A run that was missed while the app was closed runs once at start-up, then the plan continues.
// Connections whose password is not stored ("ask every time") are skipped with a notice, never prompted.
// Retention deletes only files this schedule wrote: its own folder, its own file name pattern (…_s<id>.sql[.gz]).
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const I18N = require('../i18n/i18n.js'); const __ = I18N.t;

const DAY = 864e5, HOUR = 3600e3;
const MAX_LOG = 50;
const pad = n => String(n).padStart(2, '0');
const safe = x => String(x || '').replace(/[\\/:*?"<>|\s]+/g, '_').replace(/^[._]+/, '').slice(0, 60) || '_';
const escRe = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const SYS_DBS = { mssql: ['master', 'model', 'msdb', 'tempdb'], mysql: ['information_schema', 'mysql', 'performance_schema', 'sys'], mariadb: ['information_schema', 'mysql', 'performance_schema', 'sys'], pg: [] };

/* ---------------- pure helpers (tested in isolation; exported) ---------------- */
function parseHM(t, def = [3, 0]) {
  const m = /^\s*(\d{1,2})[:.](\d{2})\s*$/.exec(String(t || ''));
  if (!m) return def;
  const h = +m[1], mi = +m[2];
  return h > 23 || mi > 59 ? def : [h, mi];
}
const hm = t => { const [h, m] = parseHM(t); return `${pad(h)}:${pad(m)}`; };

// the first planned time strictly after `from` (local time); null when the plan has no time (weekly, no day)
function nextRun(s, from) {
  const f = (s && s.freq) || {};
  const [h, mi] = parseHM(f.time);
  if (f.kind === 'hours') {
    const step = Math.max(1, Math.min(168, parseInt(f.every, 10) || 6)) * HOUR;
    const a = new Date(s.anchor || s.created || from);
    a.setHours(h, mi, 0, 0); // the lattice: anchor day at HH:MM + k·N hours
    const base = a.getTime();
    return base + (Math.floor((from - base) / step) + 1) * step;
  }
  const days = f.kind === 'weekly' ? new Set((f.days || []).map(Number).filter(d => d >= 0 && d <= 6)) : null;
  if (days && !days.size) return null;
  const d = new Date(from);
  for (let i = 0; i <= 8; i++) {
    const c = new Date(d.getFullYear(), d.getMonth(), d.getDate() + i, h, mi, 0, 0);
    if (c.getTime() > from && (!days || days.has(c.getDay()))) return c.getTime();
  }
  return null;
}
// called by the timer: is the schedule due now, was the planned time missed (app closed / asleep), what comes next
function dueCheck(s, now, graceMs = 5 * 60e3) {
  if (!s.enabled) return { due: false, next: s.next || null };
  if (!s.next) return { due: false, next: nextRun(s, now) };
  if (now < s.next) return { due: false, next: s.next };
  // due: runs once however long ago it was planned; the next plan counts from now (no repeats)
  return { due: true, missed: now - s.next > graceMs, planned: s.next, next: nextRun(s, now) };
}
// file name of one backup, and the pattern that recognises this schedule's files (and nothing else)
function fileName(s, db, at) {
  const d = new Date(at);
  const ts = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  return `${safe(db)}_${ts}_s${s.id}.sql${s.gz ? '.gz' : ''}`;
}
const ownPattern = (s, db) => new RegExp(`^${escRe(safe(db))}_(\\d{4})-(\\d{2})-(\\d{2})_(\\d{2})(\\d{2})(\\d{2})_s${escRe(s.id)}\\.sql(\\.gz)?$`);
const timeOfName = m => new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime();
// names: every file in the schedule's folder; returns the names to delete (never the newest one)
function retentionPick(names, s, db, now) {
  const re = ownPattern(s, db);
  const own = [];
  for (const n of names) { const m = re.exec(n); if (m) own.push({ n, t: timeOfName(m) }); }
  own.sort((a, b) => b.t - a.t || (a.n < b.n ? 1 : -1));
  const keep = Math.max(0, parseInt(s.keep, 10) || 0), days = Math.max(0, Number(s.maxDays) || 0);
  if (!keep && !days) return [];
  return own.filter((f, i) => i > 0 && ((keep && i >= keep) || (days && now - f.t > days * DAY))).map(f => f.n);
}
// a schedule from the dialog / an agent, cleaned; `old` keeps id, created, run history
function normalize(x, old) {
  x = x || {};
  const o = old || {};
  const f = x.freq || o.freq || {};
  const kind = ['daily', 'weekly', 'hours'].includes(f.kind) ? f.kind : 'daily';
  const freq = { kind, time: hm(f.time || '03:00') };
  if (kind === 'weekly') {
    freq.days = [...new Set((Array.isArray(f.days) ? f.days : []).map(Number).filter(d => d >= 0 && d <= 6))].sort();
    if (!freq.days.length) throw new Error(__('Haftalık zamanlama için en az bir gün seç.'));
  }
  if (kind === 'hours') freq.every = Math.max(1, Math.min(168, parseInt(f.every, 10) || 6));
  const dbs = [...new Set((Array.isArray(x.dbs) ? x.dbs : o.dbs || []).map(d => String(d || '').trim()).filter(Boolean))].slice(0, 200);
  const allDbs = !!('allDbs' in x ? x.allDbs : o.allDbs);
  if (!allDbs && !dbs.length) throw new Error(__('Yedeklenecek veritabanını seç.'));
  const folder = String('folder' in x ? x.folder || '' : o.folder || '').trim();
  if (folder && !path.isAbsolute(folder)) throw new Error(__('Hedef klasör tam yol olmalı.'));
  const pick = (k, def) => (k in x ? x[k] : k in o ? o[k] : def);
  const s = {
    id: o.id || crypto.randomBytes(4).toString('hex'),
    name: String(pick('name', '') || '').trim().slice(0, 80),
    connId: String(x.connId || o.connId || ''),
    sub: o.sub || '', // the connection's folder name, fixed when created (a renamed connection keeps its folder)
    dbs: allDbs ? [] : dbs, allDbs,
    data: pick('data', true) !== false, objects: pick('objects', true) !== false, drop: pick('drop', true) !== false, gz: pick('gz', true) !== false,
    batch: Math.max(1, Math.min(5000, parseInt(pick('batch', 500), 10) || 500)),
    freq, folder: folder ? path.resolve(folder) : '',
    keep: Math.max(0, Math.min(10000, parseInt(pick('keep', 7), 10) || 0)),
    maxDays: Math.max(0, Math.min(3650, parseInt(pick('maxDays', 0), 10) || 0)),
    enabled: pick('enabled', true) !== false,
    created: o.created || Date.now(), updated: Date.now(),
    anchor: o.anchor && JSON.stringify(o.freq) === JSON.stringify(freq) ? o.anchor : Date.now(),
    last: o.last || null, next: null, by: x.by || o.by || '',
  };
  if (!s.connId) throw new Error(__('Bağlantı seçilmedi.'));
  return s;
}
const DAY_NAMES = () => [__('Paz'), __('Pzt'), __('Sal'), __('Çar'), __('Per'), __('Cum'), __('Cmt')];
function describeFreq(f) {
  f = f || {};
  if (f.kind === 'hours') return __('{n} saatte bir ({time} başlangıçlı)', { n: f.every || 6, time: hm(f.time) });
  if (f.kind === 'weekly') { const N = DAY_NAMES(); return __('Her hafta {days} {time}', { days: [1, 2, 3, 4, 5, 6, 0].filter(d => (f.days || []).includes(d)).map(d => N[d]).join(', '), time: hm(f.time) }); }
  return __('Her gün {time}', { time: hm(f.time) });
}

/* ---------------- the runner ---------------- */
function dbSchedule({ handle, connById, passwordOf, friendly, scrub, dialog, getWin, shell, DATA, rawConn, listTables, runBackup, defaultFolder }) {
  const FILE = path.join(DATA, 'db-backup-schedules.json');
  const LOGS = path.join(DATA, 'db-backup-logs');
  let list = [];
  try { const j = JSON.parse(fs.readFileSync(FILE, 'utf8')); if (Array.isArray(j.schedules)) list = j.schedules.filter(s => s && s.id && s.connId); } catch (_) {}
  const save = () => {
    try { const tmp = FILE + '.tmp'; fs.writeFileSync(tmp, JSON.stringify({ schedules: list }, null, 1), 'utf8'); fs.renameSync(tmp, FILE); } catch (_) {}
  };
  const byId = id => list.find(s => s.id === String(id || ''));
  const logFile = id => path.join(LOGS, safe(id) + '.json');
  const readLog = id => { try { const a = JSON.parse(fs.readFileSync(logFile(id), 'utf8')); return Array.isArray(a) ? a : []; } catch (_) { return []; } };
  function addLog(id, entry) {
    const a = readLog(id); a.unshift(entry); a.length = Math.min(a.length, MAX_LOG);
    try { fs.mkdirSync(LOGS, { recursive: true }); fs.writeFileSync(logFile(id), JSON.stringify(a, null, 1), 'utf8'); } catch (_) {}
  }
  const win = () => { const w = getWin(); return w && !w.isDestroyed() ? w : null; };
  const changed = () => { const w = win(); if (w) w.webContents.send('db:schedChanged'); };
  const connName = c => (c ? c.name || `${c.type}-${c.id}` : '');
  // where a schedule's files go: <target>\<connection>\<database>
  const baseOf = s => s.folder || defaultFolder();
  const dirOf = (s, db) => path.join(baseOf(s), s.sub || safe(connName(connById(s.connId)) || s.connId), safe(db));
  // stored = runs unattended; session = only while this run of VoxStorm knows it; missing = skipped
  function pwState(c) {
    if (!c) return 'missing';
    const pw = passwordOf(c);
    if (pw === null) return 'missing';
    return c.askPassword ? 'session' : 'stored';
  }
  const hide = (msg, c) => { msg = String(msg || ''); return c && c.host && c.host.length > 2 ? msg.split(c.host).join(c.name || '…') : msg; };

  // the plan is recomputed when loaded: a missed run stays due (s.next in the past) and runs once
  for (const s of list) if (s.enabled && !s.next) s.next = nextRun(s, Date.now());

  /* ---------------- queue ---------------- */
  const queue = []; // { id, why, by, resolve }
  let running = null; // { id, job }
  let seq = 0;
  function enqueue(id, why, by) {
    const had = queue.find(q => q.id === id);
    if (had && why === 'timer') return had.p;
    if (running && running.id === id && why === 'timer') return Promise.resolve(null);
    const q = { id, why, by };
    q.p = new Promise(r => { q.resolve = r; });
    queue.push(q);
    changed();
    pump();
    return q.p;
  }
  async function pump() {
    if (running || !queue.length) return;
    const q = queue.shift();
    running = { id: q.id };
    changed();
    let entry = null;
    try { entry = await runOne(q); } catch (e) { entry = { at: Date.now(), why: q.why, ok: false, error: String((e && e.message) || e) }; }
    running = null;
    q.resolve(entry);
    changed();
    setImmediate(pump);
  }

  async function listDbs(c, pw) {
    const cn = await rawConn(c, pw, c.type === 'pg' ? c.database || 'postgres' : c.database || undefined);
    try {
      let names;
      if (c.type === 'mssql') names = (await cn.q('SELECT name FROM sys.databases WHERE state = 0 AND HAS_DBACCESS(name) = 1 ORDER BY name')).map(r => r.name);
      else if (c.type === 'pg') names = (await cn.q("SELECT datname AS name FROM pg_database WHERE NOT datistemplate AND datallowconn AND has_database_privilege(datname, 'CONNECT') ORDER BY datname")).map(r => r.name);
      else names = (await cn.q('SHOW DATABASES')).map(r => r.Database || Object.values(r)[0]);
      const sys = SYS_DBS[c.type] || [];
      return names.filter(n => n && !sys.includes(String(n).toLowerCase()));
    } finally { cn.close(); }
  }

  // one run of a schedule: every database in turn, retention after each written file
  async function runOne(q) {
    const s = byId(q.id);
    const t0 = Date.now();
    if (!s) return null;
    const c = connById(s.connId);
    const entry = { at: t0, why: q.why, by: q.by || '', ok: false, files: [], size: 0, deleted: 0, errors: [] };
    const finish = () => {
      entry.ms = Date.now() - t0;
      s.last = { at: entry.at, ok: entry.ok, skipped: !!entry.skipped, cancelled: !!entry.cancelled, error: entry.error || '', size: entry.size, files: entry.files.length, file: entry.files.length ? entry.files[entry.files.length - 1].file : (s.last && s.last.file) || '', ms: entry.ms };
      save();
      addLog(s.id, entry);
      report(s, c, entry);
      return entry;
    };
    if (!c) { entry.skipped = true; entry.error = __('Bağlantı bulunamadı (silinmiş olabilir).'); return finish(); }
    const pw = passwordOf(c);
    if (pw === null) {
      entry.skipped = true;
      entry.error = __('“{name}” bağlantısının parolası kayıtlı değil (her bağlanışta soruluyor); zamanlanmış yedek gözetimsiz çalışamaz. Bağlantıyı DB modunda aç ya da parolayı kaydet.', { name: connName(c) });
      return finish();
    }
    let dbs = s.dbs;
    if (s.allDbs) {
      try { dbs = await listDbs(c, pw); } catch (e) { entry.error = scrub(friendly(e, c), pw); return finish(); }
      if (!dbs.length) { entry.error = __('Bu bağlantıda yedeklenecek veritabanı bulunamadı.'); return finish(); }
    }
    for (const db of dbs) {
      const job = 'sch' + s.id + '-' + (++seq);
      running.job = job;
      try {
        const dir = dirOf(s, db);
        let tables;
        const cn = await rawConn(c, pw, db);
        try { tables = await listTables(cn, c.type); } finally { cn.close(); }
        const file = path.join(dir, fileName(s, db, Date.now()));
        const r = await runBackup(c, pw, { db, tables, data: s.data, objects: s.objects, drop: s.drop, gz: s.gz, batch: s.batch, file }, job,
          { sched: s.name || connName(c), quiet: q.why === 'timer' || q.why === 'missed' });
        if (r.cancelled) { entry.cancelled = true; break; }
        entry.files.push({ db, file: r.file, size: r.size, rows: r.rows, tables: r.tables });
        entry.size += r.size;
        entry.deleted += prune(s, db, dir);
      } catch (e) {
        entry.errors.push({ db, error: scrub(friendly(e, c), pw) });
      }
    }
    entry.ok = !entry.cancelled && !entry.errors.length && entry.files.length > 0;
    if (entry.cancelled) entry.error = __('Kullanıcı durdurdu.');
    else if (entry.errors.length) entry.error = entry.errors.map(x => `${x.db}: ${x.error}`).join('\n');
    return finish();
  }
  // retention: only this schedule's own files in its own folder; stale .part files of it too
  function prune(s, db, dir) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch (_) { return 0; }
    let n = 0;
    for (const name of retentionPick(names, s, db, Date.now())) {
      try { fs.unlinkSync(path.join(dir, name)); n++; } catch (_) {}
    }
    const re = ownPattern(s, db);
    for (const name of names) {
      if (!name.endsWith('.part') || !re.test(name.slice(0, -5))) continue;
      try { const p = path.join(dir, name); if (Date.now() - fs.statSync(p).mtimeMs > DAY) fs.unlinkSync(p); } catch (_) {}
    }
    return n;
  }
  const mb = n => (n >= 1073741824 ? (n / 1073741824).toFixed(2) + ' GB' : n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB');
  // results become VoxStorm notifications: success quietly (the bell), failure loudly (sound + desktop)
  function report(s, c, e) {
    const name = s.name || `${connName(c) || '?'} · ${s.allDbs ? __('tüm veritabanları') : s.dbs.join(', ')}`;
    let ev;
    if (e.ok) ev = { level: 'ok', title: __('Zamanlanmış yedek alındı'), body: `${name} · ${mb(e.size)}${e.files.length > 1 ? ' · ' + __('{n} veritabanı', { n: e.files.length }) : ''}${e.deleted ? ' · ' + __('{n} eski yedek silindi', { n: e.deleted }) : ''}` };
    else if (e.cancelled) ev = { level: 'info', title: __('Zamanlanmış yedek durduruldu'), body: name };
    else if (e.skipped) ev = { level: 'bad', title: __('Zamanlanmış yedek atlandı'), body: `${name}: ${e.error}` };
    else ev = { level: 'bad', title: __('Zamanlanmış yedek alınamadı'), body: `${name}: ${String(e.error || '').split('\n')[0]}${e.files.length ? ' · ' + __('{n} veritabanı yedeklendi', { n: e.files.length }) : ''}` };
    ev.id = s.id;
    const w = win();
    if (w && !w.webContents.isLoading()) { w.webContents.send('db:schedEvent', ev); return; }
    if (ev.level === 'bad') { try { const { Notification } = require('electron'); new Notification({ title: ev.title, body: ev.body }).show(); } catch (_) {} }
  }

  /* ---------------- timer ---------------- */
  function tick() {
    const now = Date.now();
    let dirty = false;
    for (const s of list) {
      const r = dueCheck(s, now);
      if (r.next !== s.next) { s.next = r.next; dirty = true; }
      if (r.due) enqueue(s.id, r.missed ? 'missed' : 'timer');
    }
    if (dirty) { save(); changed(); }
  }
  const startT = setTimeout(tick, 20000); // start-up: give the app a moment, then catch up on missed runs
  const timer = setInterval(tick, 30000);
  if (startT.unref) startT.unref();
  if (timer.unref) timer.unref();

  /* ---------------- views ---------------- */
  function view(s) {
    const c = connById(s.connId);
    return {
      ...s, connName: c ? connName(c) : '', connType: c ? c.type : '', connMissing: !c, pw: pwState(c),
      base: baseOf(s), dir: s.allDbs ? path.join(baseOf(s), s.sub || safe(connName(c))) : dirOf(s, s.dbs[0] || ''),
      running: !!(running && running.id === s.id), queued: queue.some(q => q.id === s.id), freqText: describeFreq(s.freq),
    };
  }
  function put(x, by) {
    const old = x && x.id ? byId(x.id) : null;
    if (x && x.id && !old) throw new Error(__('Zamanlama bulunamadı.'));
    const s = normalize(by ? { ...x, by } : x, old);
    const c = connById(s.connId);
    if (!c) throw new Error(__('Bağlantı bulunamadı.'));
    if (!s.sub || (old && old.connId !== s.connId)) s.sub = safe(connName(c));
    if (!s.folder) s.folder = defaultFolder(); // fixed now: a later manual backup elsewhere does not move it
    s.next = s.enabled ? nextRun(s, Date.now()) : null;
    if (old) list[list.indexOf(old)] = s; else list.push(s);
    save(); changed();
    return s;
  }
  function remove(id) {
    const s = byId(id); if (!s) throw new Error(__('Zamanlama bulunamadı.'));
    list = list.filter(x => x !== s);
    for (let i = queue.length - 1; i >= 0; i--) if (queue[i].id === s.id) { queue[i].resolve(null); queue.splice(i, 1); }
    save(); changed();
    try { fs.unlinkSync(logFile(s.id)); } catch (_) {}
    return s;
  }
  function setEnabled(id, on) {
    const s = byId(id); if (!s) throw new Error(__('Zamanlama bulunamadı.'));
    s.enabled = !!on;
    s.next = s.enabled ? nextRun(s, Date.now()) : null; // turning on never runs what was missed while off
    save(); changed();
    return s;
  }

  /* ---------------- IPC (DB mode window) ---------------- */
  handle('db:schedList', () => ({ items: list.map(view), folder: defaultFolder(), running: running ? running.id : '' }));
  handle('db:schedSave', x => ({ item: view(put(x)) }));
  handle('db:schedDelete', id => { remove(id); return { ok: true }; });
  handle('db:schedToggle', (id, on) => ({ item: view(setEnabled(id, on)) }));
  handle('db:schedRun', id => {
    const s = byId(id); if (!s) throw new Error(__('Zamanlama bulunamadı.'));
    if (running && running.id === s.id) return { error: __('Bu zamanlama zaten çalışıyor.') };
    if (queue.some(q => q.id === s.id)) return { error: __('Bu zamanlama zaten sırada.') };
    enqueue(s.id, 'manual');
    return { ok: true, queued: !!running && running.id !== s.id };
  });
  handle('db:schedLog', id => ({ items: readLog(id) }));
  handle('db:schedOpenFolder', async id => {
    const s = byId(id); if (!s) throw new Error(__('Zamanlama bulunamadı.'));
    const v = view(s);
    const dir = fs.existsSync(v.dir) ? v.dir : fs.existsSync(path.dirname(v.dir)) ? path.dirname(v.dir) : v.base;
    if (!fs.existsSync(dir)) return { error: __('Klasör henüz yok; ilk yedekten sonra oluşur.') };
    const err = await shell.openPath(dir);
    return err ? { error: err } : { ok: true };
  });
  handle('db:schedPickFolder', async current => {
    const w = win();
    const opts = { title: __('Yedek klasörünü seç'), defaultPath: current && path.isAbsolute(current) ? current : defaultFolder(), properties: ['openDirectory', 'createDirectory'] };
    const r = await (w ? dialog.showOpenDialog(w, opts) : dialog.showOpenDialog(opts));
    if (r.canceled || !r.filePaths || !r.filePaths[0]) return { canceled: true };
    return { folder: r.filePaths[0] };
  });

  /* ---------------- agents (agentdbbackup.js): no host, no password ---------------- */
  const agentView = s => {
    const c = connById(s.connId);
    const last = s.last ? { at: new Date(s.last.at).toISOString(), ok: s.last.ok, skipped: s.last.skipped || undefined, error: s.last.error ? hide(s.last.error, c) : undefined, size: s.last.size, file: s.last.file || undefined } : null;
    return {
      id: s.id, name: s.name, connection: c ? { id: c.id, name: c.name || '' } : null,
      databases: s.allDbs ? '*' : s.dbs, structure_only: !s.data, include_objects: s.objects, drop: s.drop, gzip: s.gz,
      frequency: s.freq.kind === 'hours' ? 'hourly' : s.freq.kind, time: s.freq.time, days: s.freq.days, every_hours: s.freq.every, description: describeFreq(s.freq),
      folder: view(s).dir, keep_last: s.keep, keep_days: s.maxDays, enabled: s.enabled,
      next_run: s.next ? new Date(s.next).toISOString() : null, last_run: last,
      password_stored: pwState(c) === 'stored', running: !!(running && running.id === s.id),
    };
  };
  const agent = {
    list: () => list.filter(s => { const c = connById(s.connId); return c && c.aiAccess !== 'deny'; }).map(agentView),
    get: id => byId(id),
    // MCP arguments -> dialog shape (merged onto `old` when updating)
    fromArgs(a, connId, old) {
      const x = { connId };
      if (old) x.id = old.id;
      if ('name' in a) x.name = a.name;
      if ('databases' in a) {
        const d = a.databases;
        if (d === '*' || (Array.isArray(d) && d.length === 1 && d[0] === '*')) { x.allDbs = true; x.dbs = []; } else { x.allDbs = false; x.dbs = Array.isArray(d) ? d : String(d || '').split(',').map(v => v.trim()).filter(Boolean); }
      } else if (!old) { const c = connById(connId); x.allDbs = false; x.dbs = c && c.database ? [c.database] : []; }
      if ('structure_only' in a) x.data = !a.structure_only;
      if ('include_objects' in a) x.objects = a.include_objects !== false;
      if ('drop' in a) x.drop = a.drop !== false;
      if ('gzip' in a) x.gz = a.gzip !== false;
      if ('folder' in a) x.folder = a.folder || '';
      if ('keep_last' in a) x.keep = a.keep_last;
      if ('keep_days' in a) x.maxDays = a.keep_days;
      if ('enabled' in a) x.enabled = a.enabled !== false;
      if (['frequency', 'time', 'days', 'every_hours'].some(k => k in a)) {
        const of = (old && old.freq) || {};
        const kind = a.frequency ? ({ daily: 'daily', weekly: 'weekly', hourly: 'hours', hours: 'hours' }[String(a.frequency).toLowerCase()] || '') : of.kind || 'daily';
        if (!kind) throw new Error(__('frequency şunlardan biri olmalı: daily, weekly, hourly.'));
        const DN = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6, paz: 0, pzt: 1, sal: 2, çar: 3, car: 3, per: 4, cum: 5, cmt: 6 };
        const days = 'days' in a ? (Array.isArray(a.days) ? a.days : [a.days]).map(d => (typeof d === 'number' ? d % 7 : DN[String(d).trim().toLowerCase().slice(0, 3)])).filter(d => d != null) : of.days;
        if ('time' in a && !/^\s*\d{1,2}[:.]\d{2}\s*$/.test(String(a.time || ''))) throw new Error(__('time SS:DD biçiminde olmalı (ör. 03:00).'));
        x.freq = { kind, time: a.time || of.time || '03:00', days, every: a.every_hours || of.every || 6 };
      }
      return normalize(x, old); // validates; the caller saves with put()
    },
    describe(s) {
      const c = connById(s.connId);
      return [
        __('Bağlantı: {name}', { name: connName(c) }),
        __('Veritabanı: {list}', { list: s.allDbs ? __('tüm veritabanları') : s.dbs.join(', ') }),
        __('İçerik: {what}', { what: (s.data ? __('yapı ve veriler') : __('yalnızca yapı')) + (s.objects ? ', ' + __('görünümler ve yordamlar') : '') + (s.gz ? ', gzip' : '') }),
        __('Sıklık: {text}', { text: describeFreq(s.freq) }),
        __('Klasör: {path}', { path: path.join(baseOf(s), s.sub || safe(connName(c))) }),
        __('Saklama: {text}', { text: [s.keep ? __('son {n} yedek', { n: s.keep }) : '', s.maxDays ? __('{n} günden eskiler silinir', { n: s.maxDays }) : ''].filter(Boolean).join(', ') || __('hepsi saklanır') }),
        s.enabled ? '' : __('Kapalı olarak kaydedilecek.'),
        pwState(c) === 'stored' ? '' : __('Uyarı: bu bağlantının parolası kayıtlı değil; zamanlanmış yedek gözetimsiz çalışamaz, atlanır.'),
      ].filter(Boolean).join('\n');
    },
    // s: from fromArgs; a new one is saved without the preview's id
    save: (s, by) => { const { id, ...rest } = s; return agentView(put(byId(id) ? s : rest, by)); },
    remove: id => remove(id),
    // runs now and waits for the result
    async run(id, by) {
      const s = byId(id); if (!s) throw new Error(__('Zamanlama bulunamadı.'));
      if (running && running.id === s.id) throw new Error(__('Bu zamanlama zaten çalışıyor.'));
      const e = await enqueue(s.id, 'agent', by);
      if (!e) throw new Error(__('Zamanlama silindi.'));
      const c = connById(s.connId);
      return { ok: e.ok, skipped: !!e.skipped, cancelled: !!e.cancelled, error: e.error ? hide(e.error, c) : undefined, files: e.files, size: e.size, deleted_old: e.deleted, ms: e.ms };
    },
  };
  return { agent, stop: () => { clearTimeout(startT); clearInterval(timer); } };
}

module.exports = dbSchedule;
Object.assign(module.exports, { nextRun, dueCheck, fileName, ownPattern, retentionPick, normalize, describeFreq, parseHM });
