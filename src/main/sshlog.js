// VoxStorm — SSH log viewer, main-process side (the window part is src/renderer/sshlog.js).
// A log tab owns an SSH session of its own (ssh:connect in ssh.js); here a `tail -F` (or `journalctl -f`)
// runs on that session's client over an exec channel and the lines go to the window in batches.
// No orphan tails: the remote command is wrapped in a small sh script whose watcher reads the channel's
// stdin and kills tail when it hits EOF, which happens when the tab is closed (we end the channel), when
// the session is closed or when the connection drops. Nothing here ever reaches an agent.
const path = require('path');
const fs = require('fs');
const { StringDecoder } = require('string_decoder');
const I18N = require('../i18n/i18n.js'); const __ = I18N.t;

const MAX_KEEP = 20000; // lines held for one batch before the oldest are dropped
const MAX_LINE = 8000; // characters of one line
const FLUSH_MS = 70;
const NEEDS_PW = /a password is required|a terminal is required|no tty present|askpass/i;
const BAD_PW = /incorrect password|sorry, try again|authentication failure/i;
const NOT_SUDOER = /is not in the sudoers|not allowed to execute|may not run sudo/i;

const shq = s => "'" + String(s).replace(/'/g, "'\\''") + "'";
const clampInt = (v, lo, hi, def) => { const n = parseInt(v, 10); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : def; };
const UNIT_RE = /^[A-Za-z0-9@._:\\-]{1,200}$/;

/* The remote script. $1 is the file (or the unit), $2 the line count. fd 3 keeps the channel's stdin:
   the watcher sits on it and kills the follower when it reaches EOF. Exit 77 = the file exists but this
   user cannot read it (the window offers sudo then). */
function script(kind, hasUnit) {
  const follow = kind === 'journal'
    ? `journalctl -f --no-pager -n "$2"${hasUnit ? ' -u "$1"' : ''} 2>&1 &`
    : 'tail -n "$2" -F -- "$1" 2>&1 &';
  return [
    kind === 'journal' ? '' : 'if [ -e "$1" ] && [ ! -r "$1" ]; then echo VXLOG_NOREAD >&2; exit 77; fi',
    'exec 3<&0',
    follow,
    'p=$!',
    '( while read -r _ <&3; do :; done; kill $p 2>/dev/null ) &',
    'w=$!',
    'wait $p; c=$?',
    'kill $w 2>/dev/null',
    'exit $c',
  ].filter(Boolean).join('\n');
}
// the full command for a spec; sudo: 'n' (no password, sudo -n) | 'S' (password on stdin) | ''
function command(spec, sudo) {
  const kind = spec.kind === 'journal' ? 'journal' : 'file';
  const arg1 = kind === 'journal' ? (spec.unit || '') : spec.path;
  const sh = `sh -c ${shq(script(kind, !!spec.unit))} vxlog ${shq(arg1)} ${spec.lines}`;
  if (sudo === 'n') return `sudo -n -- ${sh}`;
  if (sudo === 'S') return `sudo -S -p '' -- ${sh}`;
  return sh;
}
function cleanSpec(s) {
  s = s || {};
  const kind = s.kind === 'journal' ? 'journal' : 'file';
  const out = { kind, lines: clampInt(s.lines, 0, 50000, 500), sudo: !!s.sudo, path: '', unit: '' };
  if (kind === 'file') {
    out.path = String(s.path || '').trim();
    if (!out.path) throw new Error(__('Log dosyasının yolu boş.'));
    if (out.path.length > 2048 || /[\0\n\r]/.test(out.path)) throw new Error(__('Geçersiz dosya yolu.'));
  } else {
    out.unit = String(s.unit || '').trim();
    if (out.unit && !UNIT_RE.test(out.unit)) throw new Error(__('Geçersiz servis (unit) adı.'));
  }
  return out;
}

module.exports = function registerSshLog({ ipcMain, app, dialog, getWin, getSsh, sendTo, DATA }) {
  /* ---------------- preferences (recent paths, highlight rules; per host) ---------------- */
  const FILE = path.join(DATA, 'ssh-log.json');
  let prefs = (() => { try { return JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch (_) { return {}; } })();
  if (!prefs || typeof prefs !== 'object' || !prefs.hosts || typeof prefs.hosts !== 'object') prefs = { hosts: {} };
  let saveT = null;
  const savePrefs = () => {
    clearTimeout(saveT);
    saveT = setTimeout(() => { try { const tmp = FILE + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(prefs, null, 1), 'utf8'); fs.renameSync(tmp, FILE); } catch (_) {} }, 300);
  };
  const COLORS = new Set(['red', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink', 'gray']);
  function cleanPrefs(p) {
    p = p || {};
    const recent = (Array.isArray(p.recent) ? p.recent : []).slice(0, 15).map(r => {
      try { const s = cleanSpec(r); return { kind: s.kind, path: s.path, unit: s.unit, lines: s.lines, sudo: s.sudo }; } catch (_) { return null; }
    }).filter(Boolean);
    const rules = (Array.isArray(p.rules) ? p.rules : []).slice(0, 40).map(r => ({
      word: String((r && r.word) || '').slice(0, 200), color: COLORS.has(r && r.color) ? r.color : 'yellow',
    })).filter(r => r.word.trim());
    return { recent, rules };
  }
  ipcMain.handle('sshlog:prefs', (_e, hostId) => cleanPrefs(prefs.hosts[String(hostId)]));
  ipcMain.handle('sshlog:setPrefs', (_e, hostId, p) => {
    if (!hostId) return false;
    prefs.hosts[String(hostId)] = cleanPrefs(Object.assign({}, prefs.hosts[String(hostId)], p));
    savePrefs();
    return true;
  });

  /* ---------------- streams ---------------- */
  const streams = new Map(); // id -> stream record
  let seq = 0;

  function flush(s) {
    clearTimeout(s.timer); s.timer = null;
    if (!s.buf.length && !s.dropped) return;
    const lines = s.buf; s.buf = [];
    const dropped = s.dropped; s.dropped = 0;
    sendTo(s.wc, 'sshlog:data', s.id, lines, dropped);
  }
  function push(s, text) {
    const parts = (s.partial + text).split('\n');
    s.partial = parts.pop();
    if (s.partial.length > MAX_LINE * 4) { parts.push(s.partial); s.partial = ''; } // a "line" without end
    for (let l of parts) {
      if (l.endsWith('\r')) l = l.slice(0, -1);
      if (l.length > MAX_LINE) l = l.slice(0, MAX_LINE) + ' …';
      s.buf.push(l);
    }
    if (s.buf.length > MAX_KEEP) { s.dropped += s.buf.length - MAX_KEEP; s.buf.splice(0, s.buf.length - MAX_KEEP); }
    if (!s.timer && (s.buf.length || s.dropped)) s.timer = setTimeout(() => flush(s), FLUSH_MS);
  }
  function finish(s, info) {
    if (s.ended) return;
    s.ended = true;
    clearTimeout(s.killT);
    if (s.partial) { s.buf.push(s.partial); s.partial = ''; }
    flush(s);
    streams.delete(s.id);
    if (!s.stopped) sendTo(s.wc, 'sshlog:end', s.id, info);
  }
  function stop(s) {
    if (!s || s.stopped) return;
    s.stopped = true;
    // EOF on the channel: the remote watcher kills tail and the script exits by itself
    try { if (s.stream) s.stream.end(); } catch (_) {}
    // in any case the channel goes away shortly after (the session's client may already be gone)
    s.killT = setTimeout(() => { try { if (s.stream) s.stream.close(); } catch (_) {} finish(s, { reason: 'stopped' }); }, 2500);
    if (s.killT.unref) s.killT.unref();
  }

  // run one attempt; resolves to the stream record (already streaming) or rejects
  function run(s, sudo, password) {
    return new Promise((resolve, reject) => {
      const info = getSsh().sessionClient(s.sid);
      if (!info) { reject(new Error(__('Bağlantı kapalı.'))); return; }
      info.client.exec(command(s.spec, sudo), (err, stream) => {
        if (err) { reject(new Error(__('Komut başlatılamadı: {msg}', { msg: err.message }))); return; }
        s.stream = stream;
        if (s.stopped) { try { stream.end(); stream.close(); } catch (_) {} }
        const dec = new StringDecoder('utf8'), dec2 = new StringDecoder('utf8');
        let err2 = '', got = false;
        stream.on('data', d => { got = true; push(s, dec.write(d)); });
        stream.stderr.on('data', d => {
          err2 = (err2 + dec2.write(d)).slice(-4000);
          // a wrong password makes sudo -S ask again on stdin: stop here and say so
          if (sudo === 'S' && !got && BAD_PW.test(err2)) { s.badPw = true; try { stream.close(); } catch (_) {} }
        });
        stream.on('exit', code => { s.code = code; });
        stream.on('close', () => {
          const code = s.code == null ? null : s.code;
          let reason = 'exit';
          if (s.badPw) reason = 'badpw';
          else if (code === 77 && /VXLOG_NOREAD/.test(err2)) reason = 'noread';
          else if (sudo === 'n' && code !== 0 && NEEDS_PW.test(err2)) reason = 'needpw';
          else if (sudo && NOT_SUDOER.test(err2)) reason = 'nosudo';
          finish(s, { reason, code, msg: err2.replace(/VXLOG_NOREAD\s*/g, '').trim().slice(-1500) });
        });
        if (sudo === 'S') stream.write(String(password || '') + '\n'); // not ended: the watcher keeps reading
        resolve(s);
      });
    });
  }

  ipcMain.handle('sshlog:start', async (e, sid, spec0, opts = {}) => {
    let spec;
    try { spec = cleanSpec(spec0); } catch (err) { return { error: err.message }; }
    const info = getSsh().sessionClient(sid);
    if (!info) return { error: __('Bağlantı kapalı.') };
    const wc = e.sender;
    const s = { id: 'l' + (++seq), sid, wc, spec, buf: [], partial: '', dropped: 0, timer: null, stream: null, stopped: false, ended: false };
    streams.set(s.id, s);
    if (!wc.__sshlogHooked) { wc.__sshlogHooked = true; wc.once('destroyed', () => { for (const x of [...streams.values()]) if (x.wc === wc) stop(x); }); }
    // sudo: the password given now, else the one saved for this host (if any), else sudo -n first
    let sudo = '', pw = null;
    if (spec.sudo) {
      if (typeof opts.password === 'string') { sudo = 'S'; pw = opts.password; }
      else {
        const saved = !opts.noSaved && getSsh().agentSudoPassword ? getSsh().agentSudoPassword(info.hostId) : null;
        if (saved != null) { sudo = 'S'; pw = saved; s.usedSaved = true; } else sudo = 'n';
      }
    }
    try { await run(s, sudo, pw); } catch (err) { streams.delete(s.id); return { error: err.message }; }
    return { id: s.id, savedPw: !!s.usedSaved };
  });
  ipcMain.handle('sshlog:stop', (_e, id) => { stop(streams.get(id)); return true; });
  // the window's visible lines to a local file
  ipcMain.handle('sshlog:save', async (_e, text, name) => {
    const base = String(name || 'log').replace(/[<>:"/\\|?*\x00-\x1f]+/g, '_').slice(0, 80) || 'log';
    const r = await dialog.showSaveDialog(getWin(), {
      title: __('Görünen satırları kaydet'), defaultPath: path.join(app.getPath('downloads'), base + '.log'),
      filters: [{ name: __('Log dosyası'), extensions: ['log', 'txt'] }, { name: __('Tüm dosyalar'), extensions: ['*'] }],
    });
    if (r.canceled || !r.filePath) return { canceled: true };
    try { await fs.promises.writeFile(r.filePath, String(text || ''), 'utf8'); return { path: r.filePath }; }
    catch (err) { return { error: err.message }; }
  });

  function shutdown() { for (const s of [...streams.values()]) { stop(s); try { if (s.stream) s.stream.close(); } catch (_) {} } }
  app.on('before-quit', shutdown);
  return { shutdown, command, script, cleanSpec };
};
module.exports.shq = shq;
