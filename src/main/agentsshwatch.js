// VoxStorm — what Claude / Codex do on the saved SSH hosts, made visible to the user.
// agentlink.js (ssh_exec, ssh_log_read) and agenttools.js (ssh_upload, ssh_download) report every run
// here; the SSH view shows them live in a tab per host and agent (src/renderer/sshagent.js).
// Kept in memory only: commands and output are never written to disk. Passwords never pass through here
// (sudo passwords go to the command's stdin, which is not reported).
const { StringDecoder } = require('string_decoder');

const KEEP = 200; // runs kept per host
const MAX_RUN = 256 * 1024; // characters of output kept per run (the newest)
const MAX_ALL = 8 * 1024 * 1024; // characters kept in all
const FLUSH = 60; // ms between two output messages to the window

module.exports = function agentSshWatch({ ipcMain, sendTo, getWin }) {
  const runs = new Map(); // id -> { e: public entry, out: [[isErr, text]…], len, wait: [[isErr, text]…], stopFn, stopped }
  let seq = 0, timer = null;
  const send = ev => { const w = getWin(); if (w && !w.isDestroyed()) sendTo(w.webContents, 'sshagent:ev', ev); };

  const push = (list, err, text) => { const l = list[list.length - 1]; if (l && l[0] === err) l[1] += text; else list.push([err, text]); };
  function trim(r) {
    while (r.len > MAX_RUN) {
      const f = r.out[0], over = r.len - MAX_RUN;
      if (f[1].length <= over) { r.out.shift(); r.len -= f[1].length; } else { f[1] = f[1].slice(over); r.len -= over; }
      r.e.cut = true;
    }
  }
  function prune(hostId) {
    const done = [...runs.values()].filter(r => r.e.status === 'done');
    const mine = done.filter(r => r.e.hostId === hostId);
    for (const r of mine.slice(0, Math.max(0, mine.length - KEEP))) runs.delete(r.e.id);
    let all = 0;
    for (const r of runs.values()) all += r.len;
    for (const r of done) { if (all <= MAX_ALL) break; if (runs.delete(r.e.id)) all -= r.len; }
  }
  function flush() {
    clearTimeout(timer); timer = null;
    for (const r of runs.values()) {
      if (!r.wait.length) continue;
      const s = r.wait; r.wait = [];
      send({ t: 'out', id: r.e.id, s, n: r.e.n });
    }
  }
  function add(r, err, text) {
    if (!text || r.e.status === 'done') return;
    r.e.n += text.length; r.len += text.length;
    push(r.out, err, text); trim(r);
    push(r.wait, err, text);
    if (!timer) timer = setTimeout(flush, FLUSH);
  }
  const pub = r => ({ ...r.e, s: r.out.map(x => x.slice()) });

  /* a run starts: { host, info: sessionInfo(ptyId), cmd, kind: 'exec' | 'put' | 'get', sudo }
     -> { out, status, progress, onStop, end } */
  function begin({ host, info, cmd, kind = 'exec', sudo = false }) {
    const r = {
      e: {
        id: ++seq, hostId: host.id, hostName: host.name, agent: info.agent, project: info.project, kind, cmd: String(cmd), sudo,
        at: Date.now(), ms: 0, status: 'run', code: null, error: '', stopped: false, cut: false, pct: 0, n: 0,
      },
      out: [], len: 0, wait: [], stopFn: null,
    };
    runs.set(r.e.id, r);
    const dec = [new StringDecoder('utf8'), new StringDecoder('utf8')];
    send({ t: 'begin', e: pub(r) });
    let sentPct = 0;
    return {
      get stopped() { return r.e.stopped; },
      out(err, buf) { add(r, err ? 1 : 0, dec[err ? 1 : 0].write(buf)); },
      // 'run' | 'wait' (the user is being asked for the sudo password)
      status(s) { if (r.e.status === 'done' || r.e.status === s) return; r.e.status = s; flush(); send({ t: 'state', id: r.e.id, status: s }); },
      progress(done, total) {
        const p = total > 0 ? Math.min(100, Math.floor(done / total * 100)) : 0;
        if (p === sentPct) return;
        r.e.pct = sentPct = p;
        send({ t: 'state', id: r.e.id, pct: p });
      },
      onStop(fn) { r.stopFn = fn; if (r.e.stopped) fn(); },
      end({ code = null, error = '' } = {}) {
        if (r.e.status === 'done') return;
        add(r, 0, dec[0].end()); add(r, 1, dec[1].end());
        flush();
        Object.assign(r.e, { status: 'done', code, error: String(error || ''), ms: Date.now() - r.e.at });
        r.stopFn = null;
        const { id, status, ms, stopped } = r.e;
        send({ t: 'end', id, status, code, error: r.e.error, ms, stopped });
        prune(r.e.hostId);
      },
    };
  }

  // flush first: the output messages arrive before the list, so nothing is shown twice (sshagent.js compares n)
  ipcMain.handle('sshagent:list', () => { flush(); return [...runs.values()].map(pub); });
  ipcMain.handle('sshagent:stop', (_e, id) => {
    const r = runs.get(id);
    if (!r || r.e.status === 'done' || r.e.kind !== 'exec') return false;
    r.e.stopped = true;
    if (r.stopFn) r.stopFn();
    return true;
  });
  // forgets the finished runs of a tab
  ipcMain.handle('sshagent:clear', (_e, hostId, agent) => {
    for (const r of [...runs.values()]) if (r.e.status === 'done' && r.e.hostId === hostId && r.e.agent === agent) runs.delete(r.e.id);
    return true;
  });
  return { begin };
};
