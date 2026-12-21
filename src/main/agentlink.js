// VoxStorm — lets Claude Code and Codex sessions use the SSH hosts and database connections saved in
// VoxStorm, through VoxStorm. A small MCP server (streamable HTTP, JSON answers) listens on 127.0.0.1;
// every session VoxStorm starts gets its address (Claude: --mcp-config file, Codex: -c mcp_servers.…).
// The agent only ever sees connection ids and names: host names, users, ports, passwords and keys stay
// in this process. VoxStorm opens the connection, runs the command / query and sends back the output.
// The first time a session wants a connection, the user is asked (Evet / Hayır, "her zaman hatırla");
// a remembered answer is kept on the connection (aiAccess: 'allow' | 'deny', '' = ask).
const http = require('http');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const I18N = require('../i18n/i18n.js'); const __ = I18N.t;
const killer = require('./agentsshstop');

const MAX_TEXT = 100 * 1024; // characters of tool output sent back
const toml = s => JSON.stringify(String(s));

module.exports = function setupAgentLink({ DATA, getSsh, getDb, getFtp, getDocker, getThemes, getRuntimes, enabled, sessionInfo, notify, notifyTab, winFor, onAccessChanged, getSshWatch, version, openDbSync, getHttp }) {
  const token = crypto.randomBytes(18).toString('hex');
  const DIR = path.join(DATA, 'mcp');
  let port = 0;
  try { fs.rmSync(DIR, { recursive: true, force: true }); } catch (_) {} // files of the last run
  const approved = new Map(); // pty id -> Set of 'ssh:<id>' / 'db:<id>' allowed for that session
  const pending = new Map(); // one question at a time per session and connection

  /* ---------------- launch arguments ---------------- */
  const url = ptyId => `http://127.0.0.1:${port}/mcp/${token}/${encodeURIComponent(ptyId)}`;
  // the server is always attached (show_file); the SSH / DB tools only when the setting allows them
  function claudeArgs(ptyId) {
    if (!port) return [];
    fs.mkdirSync(DIR, { recursive: true });
    const f = path.join(DIR, ptyId + '.json');
    fs.writeFileSync(f, JSON.stringify({ mcpServers: { voxstorm: { type: 'http', url: url(ptyId) } } }, null, 1));
    return ['--mcp-config', f];
  }
  function codexArgs(ptyId) {
    if (!port) return [];
    // a question waits for the user: give the tool call time
    return ['-c', `mcp_servers.voxstorm.url=${toml(url(ptyId))}`, '-c', 'mcp_servers.voxstorm.tool_timeout_sec=900'];
  }
  function release(ptyId) {
    approved.delete(ptyId);
    try { fs.unlinkSync(path.join(DIR, ptyId + '.json')); } catch (_) {}
    try { getDb().agentRelease(ptyId); } catch (_) {}
  }

  /* ---------------- asking the user ---------------- */
  // always VoxStorm's own themed dialog (ui.js uiAsk), never a system message box;
  // resolves to { ok, checked }. No window to ask in = no.
  async function showBox(info, opts) {
    const w = info.win && !info.win.isDestroyed() ? info.win : null;
    if (!w) return { ok: false, checked: false };
    if (!w.isVisible()) w.show();
    if (w.isMinimized()) w.restore();
    w.flashFrame(true);
    if (!w.isFocused()) notify(opts.title || 'VoxStorm', opts.message);
    try {
      const wc = w.webContents;
      if (wc.isLoading()) await new Promise(r => wc.once('did-finish-load', r));
      const r = await wc.executeJavaScript(`window.uiAsk(${JSON.stringify(opts)})`, true);
      return r && typeof r === 'object'
        ? { ok: !!r.ok, checked: !!r.checked, text: typeof r.text === 'string' ? r.text : '', checks: Array.isArray(r.checks) ? r.checks.map(Boolean) : [], auto: !!r.auto }
        : { ok: !!r, checked: false, text: '', checks: [], auto: false };
    } catch (_) {
      return { ok: false, checked: false };
    } finally {
      if (!w.isDestroyed()) w.flashFrame(false);
    }
  }
  // true when the session may use the connection
  function authorize(kind, item, ptyId, what) {
    if (item.aiAccess === 'allow') return Promise.resolve(true);
    if (item.aiAccess === 'deny') return Promise.resolve(false);
    const key = kind + ':' + item.id;
    const set = approved.get(ptyId);
    if (set && set.has(key)) return Promise.resolve(true);
    const pk = ptyId + '|' + key;
    if (pending.has(pk)) return pending.get(pk);
    const p = (async () => {
      const info = sessionInfo(ptyId);
      const r = await showBox(info, {
        title: __('{agent} izin istiyor', { agent: info.agent }), icon: kind === 'ssh' ? 'fa-server' : kind === 'ftp' ? 'fa-cloud-arrow-up' : 'fa-database',
        message: kind === 'ssh'
          ? __('{agent}, “{name}” SSH sunucusunu kullanmak istiyor.', { agent: info.agent, name: item.name })
          : kind === 'ftp' ? __('{agent}, “{name}” FTP / deployment sunucusunu kullanmak istiyor.', { agent: info.agent, name: item.name })
          : __('{agent}, “{name}” veritabanını kullanmak istiyor.', { agent: info.agent, name: item.name }),
        detail: [
          kind !== 'db' ? __('Sunucu: {label}', { label: item.label }) : __('Bağlantı: {label}', { label: item.label }),
          __('Oturum: {agent} · {project}', { agent: info.agent, project: info.project }),
          __('Bağlantı bilgileri ve parolalar ajana verilmez; bağlantıyı VoxStorm kurar, ajan yalnızca çıktıyı görür.'),
          __('Evet dersen bu oturum, kapanana kadar bu bağlantıyı yeniden sormadan kullanabilir.'),
          kind === 'ssh' ? __('İlk komut:') : kind === 'ftp' ? __('İlk işlem:') : __('İlk sorgu:'),
        ].join('\n'),
        code: clip(what, 600),
        ok: __('Evet'), cancel: __('Hayır'), focusCancel: true,
        check: __('Bu kararı her zaman hatırla (bütün Claude ve Codex oturumları için)'),
      });
      const yes = r.ok;
      if (r.checked) {
        if (kind === 'ftp') getFtp().agent.setAiAccess(item.id, yes ? 'allow' : 'deny');
        else (kind === 'ssh' ? getSsh() : getDb()).setAiAccess(item.id, yes ? 'allow' : 'deny');
        onAccessChanged(kind);
      } else if (yes) {
        if (!approved.has(ptyId)) approved.set(ptyId, new Set());
        approved.get(ptyId).add(key);
      }
      return yes;
    })().finally(() => pending.delete(pk));
    pending.set(pk, p);
    return p;
  }
  // a risky action (deleting, a destructive query…) is asked about each time, but the dialog has a
  // "don't ask again for this kind in this session" tick: ten deletes in a row need one yes, not ten.
  // `kind` is what is remembered (e.g. 'ftp-delete:<server id>'), `label` names it in the tick box.
  // Remembered per session only (released with the session, see release()).
  async function confirmKind(ptyId, kind, label, opts) {
    const key = 'kind:' + kind;
    const set = approved.get(ptyId);
    if (set && set.has(key)) return true;
    const r = await showBox(sessionInfo(ptyId), Object.assign({ focusCancel: true }, opts, {
      check: __('Bu oturumda bu tür işlemleri yeniden sorma: {what}', { what: label }),
    }));
    if (r.ok && r.checked) { if (!approved.has(ptyId)) approved.set(ptyId, new Set()); approved.get(ptyId).add(key); }
    return r.ok;
  }
  // a query that can delete data is asked about (on an allowed connection too), once per kind per session if ticked
  async function confirmDanger(ptyId, item, notes, sql) {
    const info = sessionInfo(ptyId);
    return confirmKind(ptyId, 'db-danger:' + item.id, __('“{name}” üzerinde veri silebilecek sorgular', { name: item.name }), {
      title: __('{agent} onay istiyor', { agent: info.agent }), danger: true,
      message: __('{agent}, “{name}” üzerinde veri silebilecek bir sorgu çalıştırmak istiyor.', { agent: info.agent, name: item.name }),
      detail: __('Bağlantı: {label}', { label: item.label }) + '\n\n' + notes.map(n => '• ' + n).join('\n'),
      code: clip(sql, 1500),
      ok: __('Çalıştır'), cancel: __('Vazgeç'),
    });
  }
  const clip = (s, n) => { s = String(s || ''); return s.length > n ? s.slice(0, n) + '…' : s; };
  /* sudo on SSH hosts: there is no terminal to type a password into, so VoxStorm asks the user (its own
     dialog, the command shown), and hands the password to `sudo -S` on stdin. The agent never sees it.
     Passwordless sudo is tried first (`sudo -n`), so hosts with NOPASSWD rules don't ask at all. */
  const sudoPw = new Map(); // pty id | host id -> password remembered for that session
  const shq = s => "'" + String(s).replace(/'/g, "'\\''") + "'";
  const NEEDS_PW = /a password is required|a terminal is required|no tty present|askpass/i;
  const BAD_PW = /incorrect password|sorry, try again|authentication failure|\d+ incorrect password attempt/i;
  /* -> { pw, session, all, auto } or null (refused). The ticks are applied by sshRun only after the
     password worked. With a saved password the dialog counts down 10 s and, untouched, tries it by
     itself; after a wrong password it opens again with the error (and without the countdown when the
     saved password is the one that failed). The host's "auto approve" skips the dialog altogether. */
  const SUDO_WAIT = 10;
  async function sudoPassword(ptyId, h, cmd, { error = '', failed = null } = {}) {
    const SSH = getSsh(), k = ptyId + '|' + h.id;
    if (!error && sudoPw.has(k)) return { pw: sudoPw.get(k) };
    const saved = SSH.agentSudoPassword ? SSH.agentSudoPassword(h.id) : null;
    const usable = saved != null && saved !== failed;
    if (!error && usable && SSH.agentSudoAuto && SSH.agentSudoAuto(h.id)) return { pw: saved };
    const info = sessionInfo(ptyId);
    const r = await showBox(info, {
      title: __('{agent} sudo yetkisi istiyor', { agent: info.agent }), icon: 'fa-user-shield',
      message: __('{agent}, “{name}” sunucusunda bir komutu sudo ile (yönetici olarak) çalıştırmak istiyor.', { agent: info.agent, name: h.name }),
      detail: [
        __('Oturum: {agent} · {project}', { agent: info.agent, project: info.project }),
        __('Parola ajana verilmez; VoxStorm komuta doğrudan iletir.'),
        saved != null ? __('Boş bırakırsan bu sunucunun kayıtlı sudo / giriş parolası kullanılır.') : '',
      ].filter(Boolean).join('\n'),
      code: clip(cmd, 800), input: '', password: true, maxLength: 512, error,
      placeholder: saved != null ? __('sudo parolası (boş: kayıtlı parola)') : __('sudo parolası'),
      ok: __('Çalıştır'), cancel: __('Vazgeç'),
      countdown: usable ? SUDO_WAIT : 0,
      countdownText: __('{n} sn içinde dokunmazsan kayıtlı parolayla denenecek.'),
      check: __('Bu oturum boyunca hatırla (sudo için yeniden sorma)'),
      checks: [
        { label: __('Tüm oturumlar için hatırla'), hint: __('Parola bu sunucunun ayarlarına “sudo parolası” olarak kaydedilir'), red: true },
        { label: __('sudo isteklerini otomatik onayla'), hint: __('Sunucu ayarı: bu sunucuda sudo bir daha sorulmaz, kayıtlı parola kullanılır'), red: true },
      ],
    });
    if (!r.ok) return null;
    const pw = r.text || (saved != null ? saved : '');
    return { pw, session: r.checked, all: !!r.checks[0], auto: !!r.checks[1] };
  }
  // run a command; with sudo (asked for, or a command that starts with "sudo ") as root
  // every run is shown live in the SSH view (agentsshwatch.js); `show`: what to display instead of the raw command
  async function sshRun(ptyId, h, cmd, a, show) {
    const run = getSshWatch().begin({ host: h, info: sessionInfo(ptyId), cmd: show || cmd, sudo: !!a.sudo || /^\s*sudo\s/.test(cmd) });
    try {
      const r = await sshRunIn(run, ptyId, h, cmd, a);
      run.end({ code: r.code });
      return r;
    } catch (e) { run.end({ error: (e && e.message) || e }); throw e; }
  }
  async function sshRunIn(run, ptyId, h, cmd, a) {
    const SSH = getSsh(), timeout = secs(a.timeout_sec, 120) * 1000;
    let body = cmd, sudo = !!a.sudo;
    const m = /^\s*sudo\s+(?:-[a-zA-Z]+\s+)*/.exec(cmd);
    if (m && !/^\s*sudo\s+-[a-zA-Z]*[ul]/.test(cmd)) { sudo = true; body = cmd.slice(m[0].length); } // "sudo -u x …" stays as written
    if (!sudo) {
      const r = await SSH.agentExec(h.id, cmd, { stdin: a.stdin, timeout, onData: run.out, onStart: run.onStop, kill: killer(SSH.agentExec, h.id) });
      if (r.code !== 0 && /\bsudo\b/.test(cmd) && NEEDS_PW.test(r.stderr)) r.stderr += '\n' + __('[VoxStorm] Bu komut sudo parolası istiyor. Komutu sudo: true ile (ya da “sudo …” ile başlayarak) yeniden gönder; VoxStorm parolayı kullanıcıdan ister.');
      return r;
    }
    const wrapped = `-- sh -c ${shq(body)}`;
    const r1 = await SSH.agentExec(h.id, `sudo -n ${wrapped}`, {
      stdin: a.stdin, timeout, onStart: run.onStop, kill: killer(SSH.agentExec, h.id, 'sudo -n -- '),
      onData: (err, d) => { if (!(err && NEEDS_PW.test(d.toString('utf8')))) run.out(err, d); }, // "password required" only leads to the question below
    });
    if (!(r1.code !== 0 && NEEDS_PW.test(r1.stderr))) return r1; // passwordless sudo (or a real result)
    const k = ptyId + '|' + h.id;
    let error = '', failed = null, r2 = null;
    for (let i = 0; i < 4; i++) {
      run.status('wait');
      const s = await sudoPassword(ptyId, h, body, { error, failed });
      run.status('run');
      if (s == null) throw new Error(__('Kullanıcı sudo ile çalıştırmaya izin vermedi.'));
      r2 = await SSH.agentExec(h.id, `sudo -S -p '' ${wrapped}`, { stdin: s.pw + '\n' + (a.stdin || ''), timeout, onData: run.out, onStart: run.onStop, kill: killer(SSH.agentExec, h.id, "sudo -S -p '' -- ", s.pw + '\n') });
      if (r2.code !== 0 && BAD_PW.test(r2.stderr)) {
        // wrong: forget it for the session and ask again, saying so
        sudoPw.delete(k);
        failed = s.pw;
        error = __('Parola yanlış, komut çalışmadı. Doğru sudo / root parolasını gir.');
        continue;
      }
      // the password worked: now keep what the ticks asked for
      if (s.session) sudoPw.set(k, s.pw);
      if ((s.all || s.auto) && s.pw && SSH.setSudoPassword) SSH.setSudoPassword(h.id, s.pw);
      if (s.auto && SSH.setSudoAuto) SSH.setSudoAuto(h.id, true);
      if (s.all || s.auto) onAccessChanged('ssh');
      return r2;
    }
    r2.stderr = __('[VoxStorm] sudo parolası yanlış; komut çalışmadı. Tekrar denersen kullanıcıya yeniden sorulur.');
    return r2;
  }

  // a yes / no in VoxStorm's dialog; ticking the box remembers yes for the rest of the session
  async function askOnce(ptyId, key, opts) {
    const set = approved.get(ptyId);
    if (set && set.has(key)) return true;
    const r = await showBox(sessionInfo(ptyId), Object.assign({ focusCancel: true, check: __('Bu oturumda bir daha sorma') }, opts));
    if (r.ok && r.checked) { if (!approved.has(ptyId)) approved.set(ptyId, new Set()); approved.get(ptyId).add(key); }
    return r.ok;
  }

  /* ---------------- tools ---------------- */
  // built on each call: the descriptions follow the interface language
  const TOOLS = () => [
    {
      name: 'list_connections',
      description: __('VoxStorm’da kayıtlı SSH sunucularını, veritabanı bağlantılarını ve FTP / SFTP deployment sunucularını listeler (yalnızca kimlik, ad, tür ve grup; adres ve parola verilmez). ssh_exec, db_query ve ftp_* araçları bu listedeki "id" ya da "name" ile çalışır.'),
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
      name: 'ssh_exec',
      description: __('VoxStorm’da kayıtlı bir SSH sunucusunda bir kabuk komutu çalıştırır ve çıktısını (stdout, stderr, çıkış kodu) döndürür. Bağlantıyı VoxStorm kurar. Bir sunucu bu oturumda ilk kez kullanılırken kullanıcıdan VoxStorm’da onay istenir; reddedilirse aynı isteği ısrarla tekrarlama. Etkileşimli komutlar (vim, top) çalışmaz. Yönetici yetkisi gerekiyorsa sudo: true ver (ya da komutu “sudo …” ile başlat): VoxStorm önce parolasız sudo dener, parola gerekirse kullanıcıya kendi penceresinde sorar ve komuta iletir; parolayı asla isteme ya da komuta yazma. Dosya yazmak için stdin kullan: ör. command "cat > /yol/dosya", stdin içerik.'),
      inputSchema: {
        type: 'object',
        properties: {
          connection: { type: 'string', description: __('list_connections’taki id ya da ad') },
          command: { type: 'string', description: __('Sunucuda çalışacak komut') },
          stdin: { type: 'string', description: __('İsteğe bağlı: komutun standart girdisine yazılacak metin') },
          timeout_sec: { type: 'number', description: __('Zaman aşımı (varsayılan 120, en çok 900)') },
          sudo: { type: 'boolean', description: __('true: komutu sudo ile (root olarak) çalıştır; parola gerekirse VoxStorm kullanıcıya sorar') },
        },
        required: ['connection', 'command'], additionalProperties: false,
      },
    },
    {
      name: 'db_query',
      description: __('VoxStorm’da kayıtlı bir veritabanı bağlantısında SQL çalıştırır ve sonuçları sekmeyle ayrılmış metin olarak döndürür. Bağlantıyı VoxStorm kurar; aynı oturumda aynı bağlantı açık kalır (USE, geçici tablolar korunur). Bağlantı bu oturumda ilk kez kullanılırken kullanıcıdan onay istenir. Salt okunur bağlantılarda yazma ifadeleri engellenir; DROP, TRUNCATE ve WHERE’siz UPDATE/DELETE her seferinde kullanıcıya sorulur. Tablo ve sütunlar için INFORMATION_SCHEMA sorgulayabilirsin.'),
      inputSchema: {
        type: 'object',
        properties: {
          connection: { type: 'string', description: __('list_connections’taki id ya da ad') },
          sql: { type: 'string', description: __('Çalışacak sorgu (MSSQL’de GO ile toplu işler ayrılabilir)') },
          database: { type: 'string', description: __('İsteğe bağlı: kullanılacak veritabanı (boşsa bağlantının varsayılanı)') },
          max_rows: { type: 'number', description: __('Sonuç kümesi başına döndürülecek en çok satır (varsayılan 200, en çok 5000)') },
          timeout_sec: { type: 'number', description: __('Zaman aşımı (varsayılan 120, en çok 900)') },
        },
        required: ['connection', 'sql'], additionalProperties: false,
      },
    },
    {
      name: 'db_schema_compare',
      description: __('İki veritabanının yapısını (tablolar, sütunlar, anahtarlar, indeksler, görünümler, yordamlar, fonksiyonlar, tetikleyiciler) karşılaştırır ve hedefi kaynağa benzetecek SQL script’ini döndürür; hiçbir şeyi değiştirmez. Script’i çalıştırmak için db_query’yi hedef bağlantıyla kullan (silme içeren ifadeler kullanıcıya sorulur) ya da open_window ile kullanıcıya VoxStorm’un karşılaştırma penceresini aç. İki taraf aynı türde olmalı (MySQL/MariaDB, PostgreSQL ya da MSSQL).'),
      inputSchema: {
        type: 'object',
        properties: {
          source: { type: 'string', description: __('Kaynak bağlantı (list_connections’taki id ya da ad)') },
          source_database: { type: 'string', description: __('Kaynak veritabanı (boşsa bağlantının varsayılanı)') },
          target: { type: 'string', description: __('Hedef bağlantı (list_connections’taki id ya da ad; kaynakla aynı olabilir)') },
          target_database: { type: 'string', description: __('Hedef veritabanı') },
          source_schema: { type: 'string', description: __('İsteğe bağlı, PostgreSQL / MSSQL: kaynak şema (varsayılan public / dbo)') },
          target_schema: { type: 'string', description: __('İsteğe bağlı, PostgreSQL / MSSQL: hedef şema') },
          include_drops: { type: 'boolean', description: __('true: yalnız hedefte olan nesneleri silen ifadeler de script’e girer (varsayılan false)') },
          open_window: { type: 'boolean', description: __('true: kullanıcıya VoxStorm’un şema karşılaştırma penceresi bu iki tarafla açılır') },
        },
        required: ['source', 'target'], additionalProperties: false,
      },
    },
  ];

  // kind: 'ssh' | 'db'
  function find(list, ref, kind) {
    const r = String(ref || '').trim();
    const lower = r.toLocaleLowerCase('tr');
    const x = list.find(c => c.id === r) || list.find(c => c.name.toLocaleLowerCase('tr') === lower);
    if (!x) {
      throw new Error(kind === 'ssh'
        ? __('“{name}” adında bir SSH sunucusu bulunamadı. list_connections ile kayıtlı bağlantılara bak.', { name: r })
        : __('“{name}” adında bir veritabanı bağlantısı bulunamadı. list_connections ile kayıtlı bağlantılara bak.', { name: r }));
    }
    return x;
  }
  // workspace tools: IDE, git, questions, terminals, Docker, plugins (agenttools.js)
  const WT = require('./agenttools')({ sessionInfo, winFor, notify, notifyTab, getDocker, getThemes, getRuntimes, getSsh, getSshWatch, getDb, find, authorize, askOnce, confirmKind, clip });
  // FTP / FTPS / SFTP deployment servers of the IDE (agentftp.js)
  const FT = require('./agentftp')({ getFtp, authorize, sessionInfo, showBox, confirmKind, clip, MAX_TEXT });
  // database backup / restore (agentdbbackup.js, dbbackup.js)
  const BK = require('./agentdbbackup')({ getDb, find, authorize, sessionInfo, showBox, confirmKind, clip });
  // SSH logs: read / follow a log, open the live viewer (agentsshlog.js, sshlog.js)
  const LG = require('./agentsshlog')({ getSsh, find, authorize, sshRun: (...x) => sshRun(...x), winFor, sessionInfo, clip, MAX_TEXT });
  const secs = (v, def) => Math.max(5, Math.min(900, Number(v) || def));
  // db_query, and run_saved_query through the same authorization, read-only rules and danger questions
  async function dbQuery(c, sql, a, ptyId) {
    if (!sql.trim()) throw new Error(__('Sorgu boş.'));
    if (!(await authorize('db', c, ptyId, sql))) throw new Error(__('Kullanıcı “{name}” bağlantısının kullanılmasına izin vermedi.', { name: c.name }));
    const info = sessionInfo(ptyId);
    const r = await getDb().agentQuery(c.id, sql, {
      session: ptyId, by: info.agent, db: a.database ? String(a.database) : '',
      maxRows: Math.max(1, Math.min(5000, Number(a.max_rows) || 200)),
      timeout: secs(a.timeout_sec, 120) * 1000,
      confirm: notes => confirmDanger(ptyId, c, notes, sql),
    });
    return { text: clip(formatQuery(r), MAX_TEXT), isError: r.failed };
  }
  // query history and saved queries (agentdbqueries.js, dbhistory.js)
  const QH = require('./agentdbqueries')({ getDb, find, authorize, sessionInfo, dbQuery, clip, MAX_TEXT });

  // the HTTP client: saved requests, sending, variables (agenthttp.js, httpclient.js)
  const HT = require('./agenthttp')({ getHttp, askOnce, sessionInfo, winFor, clip, MAX_TEXT });

  async function callTool(name, a, ptyId) {
    a = a || {};
    if (WT.has(name)) {
      if (WT.needsLink(name) && !enabled()) throw new Error(__('VoxStorm bağlantılarının ajanlarla kullanımı Ayarlar’da kapatılmış.'));
      return WT.call(name, a, ptyId);
    }
    if (!enabled()) throw new Error(__('VoxStorm bağlantılarının ajanlarla kullanımı Ayarlar’da kapatılmış.'));
    if (FT.has(name)) return FT.call(name, a, ptyId);
    if (BK.has(name)) return BK.call(name, a, ptyId);
    if (LG.has(name)) return LG.call(name, a, ptyId);
    if (QH.has(name)) return QH.call(name, a, ptyId);
    if (HT.has(name)) return HT.call(name, a, ptyId);
    if (name === 'list_connections') {
      const ssh = getSsh().agentList(), db = getDb().agentList();
      const note = c => (c.aiAccess === 'allow' ? __('izinli') : __('ilk kullanımda sorulur'));
      return JSON.stringify({
        ssh: ssh.map(c => ({ id: c.id, name: c.name, group: c.group || undefined, access: note(c) })),
        databases: db.map(c => ({ id: c.id, name: c.name, type: c.typeName, readOnly: c.readOnly || undefined, access: note(c) })),
        ftp: FT.list(ptyId),
      }, null, 1);
    }
    if (name === 'ssh_exec') {
      const h = find(getSsh().agentList(), a.connection, 'ssh');
      const cmd = String(a.command || '');
      if (!cmd.trim()) throw new Error(__('Komut boş.'));
      if (!(await authorize('ssh', h, ptyId, cmd))) throw new Error(__('Kullanıcı “{name}” sunucusunun kullanılmasına izin vermedi.', { name: h.name }));
      const r = await sshRun(ptyId, h, cmd, a);
      const parts = [r.code === -2 ? __('Zaman aşımı: komut durduruldu.') : r.code === -3 ? __('Kullanıcı bu komutu VoxStorm’dan durdurdu.') : __('Çıkış kodu: {code}', { code: r.code })];
      if (r.stdout) parts.push('--- stdout ---\n' + clip(r.stdout, MAX_TEXT) + (r.cut ? '\n' + __('… (çıktı kısaltıldı)') : ''));
      if (r.stderr) parts.push('--- stderr ---\n' + clip(r.stderr, MAX_TEXT / 4));
      if (!r.stdout && !r.stderr) parts.push(__('(çıktı yok)'));
      return { text: parts.join('\n'), isError: r.code !== 0 };
    }
    if (name === 'db_query') return dbQuery(find(getDb().agentList(), a.connection, 'db'), String(a.sql || ''), a, ptyId);
    if (name === 'db_schema_compare') {
      const list = getDb().agentList();
      const s = find(list, a.source, 'db'), t = find(list, a.target, 'db');
      for (const c of s.id === t.id ? [s] : [s, t]) {
        if (!(await authorize('db', c, ptyId, __('(şema karşılaştırma: yalnızca yapı okunur)')))) throw new Error(__('Kullanıcı “{name}” bağlantısının kullanılmasına izin vermedi.', { name: c.name }));
      }
      const src = { id: s.id, db: a.source_database ? String(a.source_database) : '', schema: a.source_schema ? String(a.source_schema) : '' };
      const tgt = { id: t.id, db: a.target_database ? String(a.target_database) : '', schema: a.target_schema ? String(a.target_schema) : '' };
      const r = await getDb().agentSchema(src, tgt, { drops: !!a.include_drops });
      if (a.open_window && openDbSync) openDbSync({ connId: s.id, db: src.db, target: { connId: t.id, db: tgt.db } });
      const head = __('Kaynak: {s}\nHedef: {t}\n{n} fark.', { s: r.source, t: r.target, n: r.items.length });
      return clip(head + '\n\n' + JSON.stringify(r.items, null, 1) + (r.script ? '\n\n' + __('--- hedef için script ({n} ifade) ---', { n: r.statements }) + '\n' + r.script : ''), MAX_TEXT);
    }
    throw new Error(__('Bilinmeyen araç: {name}', { name }));
  }
  const cellText = v => (v === null || v === undefined ? 'NULL' : String(v).replace(/\\/g, '\\\\').replace(/\t/g, '\\t').replace(/\r?\n/g, '\\n'));
  function formatQuery(r) {
    const out = [];
    r.results.forEach((x, i) => {
      out.push(x.rows.length < x.total
        ? __('# Sonuç {i}: {n} satır (ilk {shown} gösteriliyor)', { i: i + 1, n: x.total, shown: x.rows.length })
        : __('# Sonuç {i}: {n} satır', { i: i + 1, n: x.total }));
      out.push(x.columns.map(c => c.name).join('\t'));
      for (const row of x.rows) out.push(row.map(cellText).join('\t'));
      out.push('');
    });
    for (const m of r.messages) out.push(m.type === 'error' ? __('HATA: {text}', { text: m.text }) : m.text);
    out.push(`(${r.ms} ms${r.currentDb ? __(', veritabanı: {db}', { db: r.currentDb }) : ''}${r.cancelled ? __(', iptal edildi / zaman aşımı') : ''})`);
    return out.join('\n');
  }

  /* ---------------- MCP over HTTP ---------------- */
  const INSTRUCTIONS = () => __('Bu oturum VoxStorm’un içinde çalışıyor ve VoxStorm’u kullanabilirsin: dosyaları kullanıcının önünde IDE’de aç ya da işaretle (show_file, highlight_lines), kullanıcının açık dosyasını ve seçimini oku (get_editor_state), değişiklikleri git penceresinde göster ve onay iste (show_diff), soru sor (ask_user), iş bitince bildirim gönder (notify_user), görünür terminalde komut çalıştır ve terminalleri oku (run_in_terminal, read_terminal), diğer oturumlarla haberleş (send_to_session), Docker konteynerlerine bak (docker_*), eklenti araçlarını kullan (list_plugin_tools), VoxStorm’un arayüz temasını tasarla (get_theme, save_theme). Kullanıcıya bir şey göstermek ya da sormak gerektiğinde terminal metni yerine bu araçları tercih et. VoxStorm’da kayıtlı SSH sunucuları, veritabanı bağlantıları ve FTP / SFTP deployment sunucuları (ftp_*, deploy_upload): Önce list_connections ile hangi bağlantıların olduğuna bak. Bağlantı adresi ve parolası sana verilmez; komutu ya da sorguyu VoxStorm çalıştırır ve çıktıyı döndürür. Bir bağlantıyı ilk kullanışta kullanıcıya VoxStorm’da onay sorulur.')
    // runtimes (runtimes.js): a separate sentence, so the text above keeps its translations
    + ' ' + __('PHP ya da Python gerektiğinde (php -l, betik çalıştırma) makinede aramak yerine önce list_runtimes’a bak: VoxStorm’un kendi taşınabilir sürümleri ve yolları orada; yoksa install_runtime ile kurmayı önerebilirsin (kullanıcıya sorulur). Bir PHP / Python sayfasını ya da betiğini kullanıcıya çalıştırıp göstermek için serve_script kullan.')
    + ' ' + __('Bir HTML dosyasını kullanıcıya IDE’de sayfa olarak göstermek için show_file’ı preview: true ile çağır. İki veritabanının şemasını (tablolar, görünümler, rutinler) karşılaştırıp eşitleme script’i almak için db_schema_compare kullan; open_window: true sonucu kullanıcıya ayrı karşılaştırma penceresinde açar.')
    + ' ' + __('HTTP / API istekleri için (kullanıcının kayıtlı istekleri ve ortam değişkenleri, API denemeleri) http_list ve http_send kullan; işe yarayan istekleri http_save_request ile kullanıcının API moduna kaydedebilirsin.');
  async function rpc(msg, ptyId) {
    const { id, method, params } = msg || {};
    const ok = result => ({ jsonrpc: '2.0', id, result });
    const fail = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
    if (id === undefined || id === null) return null; // notification
    if (method === 'initialize') {
      return ok({
        protocolVersion: (params && params.protocolVersion) || '2025-06-18',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'voxstorm', title: __('VoxStorm bağlantıları'), version: version || '0' },
        instructions: INSTRUCTIONS(),
      });
    }
    if (method === 'ping') return ok({});
    if (method === 'tools/list') return ok({ tools: enabled() ? [...WT.tools(true), ...TOOLS(), ...FT.tools(), ...BK.tools(), ...QH.tools(), ...LG.tools(), ...HT.tools()] : WT.tools(false) });
    if (method === 'resources/list') return ok({ resources: [] });
    if (method === 'prompts/list') return ok({ prompts: [] });
    if (method === 'tools/call') {
      try {
        const r = await callTool(params && params.name, params && params.arguments, ptyId);
        const text = typeof r === 'string' ? r : r.text;
        return ok({ content: [{ type: 'text', text }], isError: !!(r && r.isError) });
      } catch (e) {
        return ok({ content: [{ type: 'text', text: String((e && e.message) || e) }], isError: true });
      }
    }
    return fail(-32601, __('Bilinmeyen yöntem: {method}', { method }));
  }

  function start() {
    return new Promise(resolve => {
      const server = http.createServer((req, res) => {
        const m = /^\/mcp\/([0-9a-f]+)\/([^/?]+)/.exec(req.url || '');
        if (!m || m[1] !== token) { res.writeHead(404); res.end(); return; }
        const ptyId = decodeURIComponent(m[2]);
        if (req.method === 'DELETE') { res.writeHead(200); res.end(); return; }
        if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST' }); res.end(); return; }
        const chunks = []; let size = 0;
        req.on('data', c => { chunks.push(c); size += c.length; if (size > 5e6) req.destroy(); });
        req.on('end', async () => {
          let body;
          try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (_) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }));
            return;
          }
          const batch = Array.isArray(body);
          const answers = (await Promise.all((batch ? body : [body]).map(x => rpc(x, ptyId)))).filter(Boolean);
          if (!answers.length) { res.writeHead(202); res.end(); return; }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(batch ? answers : answers[0]));
        });
      });
      server.requestTimeout = 0; server.timeout = 0; // a question can wait for the user
      server.listen(0, '127.0.0.1', () => { port = server.address().port; resolve(port); });
      server.on('error', () => resolve(0));
    });
  }

  return { start, claudeArgs, codexArgs, release };
};
