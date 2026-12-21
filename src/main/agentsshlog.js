// VoxStorm — log tools for Claude and Codex (served by agentlink.js next to ssh_exec).
// ssh_log_read: the last lines of a log file (or a systemd unit's journal) on a saved SSH host, optionally
// filtered and optionally followed for a few seconds. ssh_log_open: opens VoxStorm's live log viewer for
// the user. Same rules as ssh_exec: the agent names a connection id or name, VoxStorm connects (host,
// user and passwords never reach the agent), first use in a session asks the user (authorize) and sudo
// goes through agentlink's sshRun (the password is asked for in VoxStorm, never shown to the agent).
const I18N = require('../i18n/i18n.js'); const __ = I18N.t;
const { shq } = require('./sshlog');

const UNIT_RE = /^[A-Za-z0-9@._:\\-]{1,200}$/;

module.exports = function agentSshLog({ getSsh, find, authorize, sshRun, winFor, sessionInfo, clip, MAX_TEXT }) {
  const str = d => ({ type: 'string', description: d });
  const num = d => ({ type: 'number', description: d });
  const bool = d => ({ type: 'boolean', description: d });
  const S = (description, props, required) => ({ description, inputSchema: { type: 'object', properties: props, required, additionalProperties: false } });
  const tools = () => [
    ['ssh_log_read', S(__('VoxStorm’da kayıtlı bir SSH sunucusundaki bir log dosyasının (ya da journalctl ile bir systemd servisinin) son satırlarını döndürür; isteğe bağlı olarak düzenli ifadeyle süzer ve since_seconds verilirse o kadar saniye boyunca yeni gelen satırları da toplar (tail -F). Bağlantıyı VoxStorm kurar; sunucu bu oturumda ilk kez kullanılırken kullanıcıya sorulur. Dosya okunamıyorsa sudo: true ver; parola gerekirse VoxStorm kullanıcıya sorar.'), {
      connection: str(__('list_connections’taki id ya da ad')),
      path: str(__('Log dosyasının sunucudaki yolu, ör. /var/log/nginx/error.log (journal_unit verilmezse gerekli)')),
      journal_unit: str(__('Dosya yerine journalctl: systemd servis adı, ör. nginx ya da nginx.service ("*" bütün journal)')),
      lines: num(__('Döndürülecek en çok satır (varsayılan 200, en çok 5000)')),
      filter: str(__('İsteğe bağlı düzenli ifade (JavaScript sözdizimi): yalnızca eşleşen satırlar döner')),
      case_sensitive: bool(__('true: filtre büyük / küçük harfe duyarlı (varsayılan false)')),
      since_seconds: num(__('İsteğe bağlı: bu kadar saniye boyunca yeni satırları da topla (en çok 120). 0 ya da boş: yalnızca mevcut son satırlar')),
      sudo: bool(__('true: sudo ile (root olarak) oku; parola gerekirse VoxStorm kullanıcıya sorar')),
    }, ['connection'])],
    ['ssh_log_open', S(__('Kullanıcıya VoxStorm’un SSH modunda canlı log izleyicisini açar (tail -F; filtre, vurgulama, duraklatma). Kullanıcıya bir log’u canlı göstermek için kullan; satırları kendin okumak için ssh_log_read kullan.'), {
      connection: str(__('list_connections’taki id ya da ad')),
      path: str(__('Log dosyasının sunucudaki yolu (journal_unit verilmezse gerekli)')),
      journal_unit: str(__('Dosya yerine journalctl: systemd servis adı ("*" bütün journal)')),
      lines: num(__('Başta gösterilecek satır sayısı (varsayılan 500)')),
      filter: str(__('İsteğe bağlı: izleyicinin filtre kutusuna yazılacak metin ya da düzenli ifade')),
      regex: bool(__('true: filtre düzenli ifade olarak kullanılır')),
      only_matching: bool(__('true: yalnızca eşleşen satırlar gösterilir; false (varsayılan): eşleşmeler vurgulanır')),
      sudo: bool(__('true: sudo ile oku (parola gerekirse kullanıcıya sorulur)')),
    }, ['connection'])],
  ].map(([name, def]) => ({ name, ...def }));

  // { kind, path, unit } from the arguments
  function target(a) {
    const unit = a.journal_unit != null ? String(a.journal_unit).trim() : '';
    if (unit) {
      if (unit !== '*' && !UNIT_RE.test(unit)) throw new Error(__('Geçersiz servis (unit) adı.'));
      return { kind: 'journal', unit: unit === '*' ? '' : unit, path: '' };
    }
    const p = String(a.path || '').trim();
    if (!p) throw new Error(__('path ya da journal_unit ver.'));
    if (p.length > 2048 || /[\0\n\r]/.test(p)) throw new Error(__('Geçersiz dosya yolu.'));
    return { kind: 'file', path: p, unit: '' };
  }
  function regexOf(a) {
    if (a.filter == null || String(a.filter) === '') return null;
    try { return new RegExp(String(a.filter), a.case_sensitive ? '' : 'i'); }
    catch (e) { throw new Error(__('Filtre geçerli bir düzenli ifade değil: {msg}', { msg: e.message })); }
  }
  const MARK = '@@VXLOG_NEW_LINES@@';
  // one shell command: the last `n` lines, then (follow > 0) the new ones for `follow` seconds
  function readCommand(t, n, follow) {
    const tgt = t.kind === 'journal' ? shq(t.unit) : shq(t.path);
    const now = t.kind === 'journal' ? `journalctl --no-pager -n "$2"${t.unit ? ' -u "$1"' : ''}` : 'tail -n "$2" -- "$1"';
    const fol = t.kind === 'journal' ? `journalctl -f --no-pager -n 0${t.unit ? ' -u "$1"' : ''}` : 'tail -n 0 -F -- "$1"';
    const body = follow > 0
      ? `${now} 2>&1; echo ${MARK}; ${fol} 2>&1 & p=$!; ( sleep "$3"; kill $p 2>/dev/null ) & w=$!; { wait $p; } 2>/dev/null; kill $w 2>/dev/null; exit 0`
      : `${now} 2>&1`;
    return `sh -c ${shq(body)} vxlog ${tgt} ${n} ${follow}`;
  }

  const H = {
    async ssh_log_read(a, info, ptyId) {
      const h = find(getSsh().agentList(), a.connection, 'ssh');
      const t = target(a);
      const re = regexOf(a);
      const lines = Math.max(1, Math.min(5000, Math.floor(Number(a.lines) || 200)));
      const follow = Math.max(0, Math.min(120, Math.floor(Number(a.since_seconds) || 0)));
      // with a filter, look further back so that `lines` matching lines can be found
      const scan = re ? Math.min(50000, Math.max(lines * 20, 5000)) : lines;
      const cmd = readCommand(t, scan, follow);
      const what = t.kind === 'journal' ? `journalctl ${t.unit ? '-u ' + t.unit : ''} -n ${scan}${follow ? ' -f (' + follow + ' s)' : ''}` : `tail -n ${scan}${follow ? ' -F (' + follow + ' s)' : ''} -- ${t.path}`;
      if (!(await authorize('ssh', h, ptyId, what))) throw new Error(__('Kullanıcı “{name}” sunucusunun kullanılmasına izin vermedi.', { name: h.name }));
      const r = await sshRun(ptyId, h, cmd, { sudo: !!a.sudo, timeout_sec: follow + 60 }, what);
      const out = String(r.stdout || '');
      let [old, fresh] = out.includes(MARK) ? out.split(MARK + '\n') : [out, null];
      if (fresh == null && out.includes(MARK)) fresh = '';
      const split = s => s.split('\n').map(l => l.replace(/\r$/, '')).filter((l, i, arr) => !(i === arr.length - 1 && l === ''));
      const pick = arr => (re ? arr.filter(l => re.test(l)) : arr);
      let a1 = pick(split(old || '')), a2 = fresh != null ? pick(split(fresh)) : null;
      const total = a1.length + (a2 ? a2.length : 0);
      // keep the newest `lines` lines in all
      if (a2 && a2.length > lines) { a2 = a2.slice(-lines); a1 = []; }
      else if (a1.length + (a2 ? a2.length : 0) > lines) a1 = a1.slice(-(lines - (a2 ? a2.length : 0)));
      const head = [
        __('Sunucu: {name}', { name: h.name }) + ' · ' + (t.kind === 'journal' ? 'journalctl' + (t.unit ? ' -u ' + t.unit : '') : t.path),
        re ? __('Filtre: /{re}/ · {n} eşleşen satır', { re: re.source, n: total }) : '',
        r.code === -2 ? __('Zaman aşımı: komut durduruldu.') : r.code === -3 ? __('Kullanıcı bu komutu VoxStorm’dan durdurdu.') : '',
        r.code > 0 && !out.trim() ? __('Çıkış kodu: {code}', { code: r.code }) : '',
      ].filter(Boolean).join('\n');
      const body = [];
      body.push(a1.length ? a1.join('\n') : (re ? __('(eşleşen satır yok)') : __('(satır yok)')));
      if (a2) body.push(__('--- {n} sn içinde gelen yeni satırlar: {count} ---', { n: follow, count: a2.length }) + (a2.length ? '\n' + a2.join('\n') : ''));
      let text = body.join('\n');
      // the newest lines matter most: cut from the start
      if (text.length > MAX_TEXT) text = __('… (eski satırlar kısaltıldı)') + '\n' + text.slice(text.length - MAX_TEXT);
      const err = String(r.stderr || '').replace(/^.*\bTerminated\s*$/gm, '').trim();
      const tailErr = /No such file|cannot open|Permission denied|Is a directory/i.test(out.slice(0, 600)) && a1.length <= 2;
      return { text: head + '\n\n' + text + (err ? '\n--- stderr ---\n' + clip(err, 2000) : ''), isError: (r.code !== 0 && r.code !== null && !out.trim()) || tailErr };
    },
    async ssh_log_open(a, info, ptyId) {
      const h = find(getSsh().agentList(), a.connection, 'ssh');
      const t = target(a);
      const what = __('Canlı log izleyicisi: {target}', { target: t.kind === 'journal' ? 'journalctl -f' + (t.unit ? ' -u ' + t.unit : '') : 'tail -F ' + t.path });
      if (!(await authorize('ssh', h, ptyId, what))) throw new Error(__('Kullanıcı “{name}” sunucusunun kullanılmasına izin vermedi.', { name: h.name }));
      const w = winFor('ssh');
      if (!w || w.isDestroyed()) throw new Error(__('VoxStorm penceresi açık değil.'));
      if (!w.isVisible()) w.show();
      if (w.isMinimized()) w.restore();
      w.focus();
      const wc = w.webContents;
      if (wc.isLoading()) await new Promise(r => wc.once('did-finish-load', r));
      const args = {
        hostId: h.id, kind: t.kind, path: t.path, unit: t.unit,
        lines: Math.max(0, Math.min(50000, Math.floor(Number(a.lines) || 500))),
        filter: a.filter != null ? String(a.filter).slice(0, 500) : '', regex: !!a.regex, only: !!a.only_matching, sudo: !!a.sudo, by: info.agent,
      };
      const r = await wc.executeJavaScript(`window.sshLog ? window.sshLog.agentOpen(${JSON.stringify(args)}) : { error: 'no viewer' }`, true);
      if (r && r.error) throw new Error(r.error === 'no viewer' ? __('Log izleyicisi bu pencerede yüklü değil.') : r.error);
      return __('Canlı log izleyicisi “{name}” sunucusunda açıldı: {target}', { name: h.name, target: t.kind === 'journal' ? 'journalctl' + (t.unit ? ' -u ' + t.unit : '') : t.path });
    },
  };
  return {
    tools,
    has: name => Object.prototype.hasOwnProperty.call(H, name),
    call: (name, a, ptyId) => H[name](a || {}, sessionInfo(ptyId), ptyId),
  };
};
