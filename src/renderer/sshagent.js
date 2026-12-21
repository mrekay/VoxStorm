/* VoxStorm SSH mode: what Claude / Codex run on the saved hosts, live. One tab per host and agent
   ("Claude · sunucu") in the SSH tab strip, opened in the background when the agent uses the host.
   Each command is a block: command, state, duration, output as it arrives, and a stop button.
   The runs are kept by the main process (src/main/agentsshwatch.js), so nothing is missed while the
   SSH view has not been opened yet. Uses globals from app.js / ssh.js: api, esc, toast, sshMode. */
(() => {
  'use strict';
  const H = () => window.sshMode && window.sshMode.logHooks;
  const built = () => !!document.getElementById('sshBody');
  const MAX_RUN = 256 * 1024, KEEP = 200; // as in agentsshwatch.js
  const runs = new Map(); // id -> { e, el, pre, len, tab }
  const tabs = new Map(); // hostId|agent -> tab record
  const closedAt = new Map(); // hostId|agent -> newest run id when the user closed the tab
  const keyOf = e => e.hostId + '|' + e.agent;
  const live = e => e.status !== 'done';

  // colours and cursor moves have no meaning in a block of text
  const plain = s => s.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '').replace(/\x1b\[[0-9;:?<=>]*[ -/]*[@-~]/g, '').replace(/\x1b[()][A-Z0-9]|\x1b[=>78]/g, '')
    .replace(/\r+\n/g, '\n').replace(/\r/g, '\n').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '');
  const dur = ms => (ms < 1000 ? ms + ' ms' : ms < 60000 ? (ms / 1000).toFixed(1) + ' s' : Math.floor(ms / 60000) + ' m ' + Math.floor(ms % 60000 / 1000) + ' s');
  const clock = at => new Date(at).toLocaleTimeString(I18N.locale(), { hour: '2-digit', minute: '2-digit', second: '2-digit' });

  /* ---------------- tab ---------------- */
  function openTab(e) {
    const hk = H(), h = hk.host(e.hostId), name = h ? hk.label(h) : e.hostName;
    const t = { id: 'ag' + Math.random().toString(36).slice(2, 10), kind: 'agent', hostId: e.hostId, title: e.agent + ' · ' + name, status: 'idle', view: 'agent', key: keyOf(e), agent: e.agent, follow: true };
    t.onClose = () => {
      tabs.delete(t.key);
      let last = 0;
      for (const r of [...runs.values()]) if (r.tab === t) { last = Math.max(last, r.e.id); runs.delete(r.e.id); }
      closedAt.set(t.key, last);
    };
    t.el = document.createElement('div');
    t.el.className = 'ssh-sess sag';
    t.el.dataset.sess = t.id;
    t.el.innerHTML = `
      <div class="ssh-bar">
        <span class="ssh-dot" data-sg="dot"></span><i class="fa-solid fa-robot ssh-lgi"></i>
        <span class="ssh-addr"><b>${esc(e.agent)}</b> · ${esc(name)}</span>
        <span class="ssh-grow"></span>
        <span class="lg-stat" data-sg="stat"></span>
        <button class="ssh-tb" data-sa="clear" title="${esc(__('Biten komutları listeden kaldır'))}"><i class="fa-solid fa-eraser"></i>${__('Temizle')}</button>
      </div>
      <div class="sag-wrap">
        <div class="sag-list" data-sg="list" tabindex="0"></div>
        <button class="lg-jump" data-sa="bottom" hidden><i class="fa-solid fa-arrow-down"></i><span>${__('Sona git')}</span></button>
      </div>`;
    t.list = t.el.querySelector('[data-sg=list]');
    t.jump = t.el.querySelector('[data-sa=bottom]');
    t.list.addEventListener('scroll', () => { t.follow = t.list.scrollHeight - t.list.scrollTop - t.list.clientHeight < 30; t.jump.hidden = t.follow; }, { passive: true });
    t.el.addEventListener('click', ev => onClick(t, ev));
    tabs.set(t.key, t);
    hk.add(t, true); // in the background: never takes the user's tab away
    return t;
  }
  function refresh(t) {
    const mine = [...runs.values()].filter(r => r.tab === t), n = mine.filter(r => live(r.e)).length;
    t.el.querySelector('[data-sg=stat]').textContent = (n ? __('{n} çalışıyor', { n }) + ' · ' : '') + __('{n} işlem', { n: mine.length });
    t.el.querySelector('[data-sg=dot]').className = 'ssh-dot ' + (n ? 'busy' : 'idle');
    const st = n ? 'connecting' : 'idle';
    if (t.status !== st) { t.status = st; H().update(); }
  }
  // both the block and the list stay at the newest line unless the user scrolled up
  function stick(t) { if (t.follow && !t.el.hidden) t.list.scrollTop = t.list.scrollHeight; }

  /* ---------------- blocks ---------------- */
  const ICON = { exec: 'fa-terminal', put: 'fa-upload', get: 'fa-download' };
  function addRun(e) {
    const key = keyOf(e);
    if (closedAt.has(key) && e.id <= closedAt.get(key)) return;
    const t = tabs.get(key) || openTab(e);
    const el = document.createElement('section');
    el.className = 'sag-run';
    el.dataset.run = e.id;
    el.innerHTML = `
      <header data-sa="fold" title="${esc(__('Çıktıyı gizle / göster'))}">
        <i class="fa-solid ${ICON[e.kind] || ICON.exec} sag-k"></i>
        <span class="sag-meta">${esc(clock(e.at))} · ${esc(e.project)}</span>${e.sudo ? '<span class="lg-sudo">sudo</span>' : ''}
        <span class="ssh-grow"></span><span class="sag-st" data-sg="st"></span>
        <button class="ssh-tb danger" data-sa="stop" title="${esc(__('Komutu sunucuda durdur'))}"><i class="fa-solid fa-stop"></i>${__('Durdur')}</button>
        <button class="ssh-ib sm" data-sa="copy" title="${esc(__('Komutu ve çıktıyı kopyala'))}" aria-label="${esc(__('Kopyala'))}"><i class="fa-regular fa-copy"></i></button>
      </header>
      <pre class="sag-cmd" data-raw></pre><pre class="sag-out" data-raw></pre>`;
    el.querySelector('.sag-cmd').textContent = e.cmd;
    const r = { e, el, pre: el.querySelector('.sag-out'), len: 0, tab: t };
    runs.set(e.id, r);
    // a run found later (sync) goes to its place
    const next = [...t.list.children].find(x => +x.dataset.run > e.id);
    t.list.insertBefore(el, next || null);
    if (e.s && e.s.length) write(r, e.s);
    renderState(r);
    const mine = [...t.list.children];
    for (const x of mine.slice(0, Math.max(0, mine.length - KEEP))) { const o = runs.get(+x.dataset.run); if (o && !live(o.e)) { runs.delete(o.e.id); x.remove(); } }
    refresh(t); stick(t);
  }
  function write(r, segs) {
    const p = r.pre, atEnd = p.scrollHeight - p.scrollTop - p.clientHeight < 30;
    for (const [err, raw] of segs) {
      const s = plain(raw); if (!s) continue;
      const span = document.createElement('span');
      if (err) span.className = 'err';
      span.textContent = s;
      p.appendChild(span); r.len += s.length;
    }
    while (r.len > MAX_RUN && p.childNodes.length > 1) { r.len -= p.firstChild.textContent.length; p.firstChild.remove(); r.e.cut = true; }
    if (atEnd) p.scrollTop = p.scrollHeight;
  }
  function renderState(r) {
    const e = r.e, st = r.el.querySelector('[data-sg=st]');
    let text, cls;
    if (e.status === 'wait') { text = __('sudo parolası bekleniyor'); cls = 'busy'; }
    else if (live(e)) { text = e.stopped ? __('Durduruluyor…') : (e.kind === 'exec' ? __('Çalışıyor') : '%' + (e.pct || 0)) + ' · ' + dur(Math.max(0, Date.now() - e.at)); cls = 'busy'; }
    else if (e.stopped && e.code === -3) { text = __('Sen durdurdun'); cls = 'bad'; }
    else if (e.error) { text = __('Hata'); cls = 'bad'; }
    else if (e.code === -2) { text = __('Zaman aşımı'); cls = 'bad'; }
    else if (e.kind !== 'exec') { text = __('Tamamlandı'); cls = 'ok'; }
    else { text = __('Çıkış kodu: {code}', { code: e.code }); cls = e.code === 0 ? 'ok' : 'bad'; }
    if (!live(e)) text += ' · ' + dur(e.ms);
    st.textContent = text; st.className = 'sag-st ' + cls;
    r.el.querySelector('[data-sa=stop]').hidden = e.kind !== 'exec' || e.status !== 'run' || e.stopped;
    let er = r.el.querySelector('.sag-err');
    if (e.error && !er) { er = document.createElement('div'); er.className = 'sag-err'; r.el.appendChild(er); }
    if (er) er.textContent = e.error;
  }

  /* ---------------- actions ---------------- */
  async function onClick(t, ev) {
    const b = ev.target.closest('[data-sa]'); if (!b) return;
    const a = b.dataset.sa, box = b.closest('[data-run]'), r = box && runs.get(+box.dataset.run);
    if (a === 'fold') box.classList.toggle('shut');
    else if (a === 'bottom') { t.follow = true; t.jump.hidden = true; stick(t); }
    else if (a === 'stop' && r) { r.e.stopped = true; renderState(r); await api.invoke('sshagent:stop', r.e.id).catch(() => {}); }
    else if (a === 'copy' && r) { navigator.clipboard.writeText(r.e.cmd + '\n\n' + r.pre.textContent).catch(() => {}); toast(__('Kopyalandı'), ''); }
    else if (a === 'clear') {
      await api.invoke('sshagent:clear', t.hostId, t.agent).catch(() => {});
      for (const x of [...runs.values()]) if (x.tab === t && !live(x.e)) { runs.delete(x.e.id); x.el.remove(); }
      refresh(t);
    }
  }

  /* ---------------- the SSH mode button shows that something is running ---------------- */
  const running = new Set();
  function badge() {
    const b = document.querySelector('.mode-pill [data-mode="ssh"]'); if (!b) return;
    let d = b.querySelector('.sag-live');
    if (!running.size) { if (d) d.remove(); return; }
    if (!d) { d = document.createElement('span'); d.className = 'sag-live'; b.appendChild(d); }
    d.title = __('Bir ajan SSH’ta komut çalıştırıyor');
  }

  /* ---------------- main-process events ---------------- */
  api.on('sshagent:ev', ev => {
    const id = ev.t === 'begin' ? ev.e.id : ev.id;
    if (ev.t === 'begin') running.add(id); else if (ev.t === 'end') running.delete(id);
    if (ev.t === 'begin' || ev.t === 'end') badge();
    if (!built()) return; // the list is fetched when the SSH view opens (sync)
    if (ev.t === 'begin') { if (!runs.has(id)) addRun(ev.e); return; }
    const r = runs.get(id); if (!r) return;
    if (ev.t === 'out') { r.e.n = ev.n; write(r, ev.s); stick(r.tab); return; }
    const { t: _t, id: _id, ...rest } = ev;
    Object.assign(r.e, rest);
    renderState(r); refresh(r.tab); stick(r.tab);
  });
  // everything the main process holds: when the SSH view opens, or comes back from its own window
  async function sync() {
    if (!built() || !H()) return;
    const list = await api.invoke('sshagent:list').catch(() => null);
    if (!Array.isArray(list)) return;
    running.clear();
    for (const e of list) {
      if (live(e)) running.add(e.id);
      const r = runs.get(e.id);
      if (!r) { addRun(e); continue; }
      if (r.e.n !== e.n) { r.pre.textContent = ''; r.len = 0; write(r, e.s); }
      Object.assign(r.e, e);
      renderState(r); refresh(r.tab);
    }
    badge();
  }
  setInterval(() => { for (const r of runs.values()) if (r.e.status === 'run' && !r.tab.el.hidden) renderState(r); }, 1000);
  // a tab that becomes visible goes to its newest line
  new MutationObserver(list => {
    for (const m of list) for (const t of tabs.values()) if (t.el === m.target && !t.el.hidden) stick(t);
  }).observe(document.getElementById('sshView') || document.body, { subtree: true, attributes: true, attributeFilter: ['hidden'] });

  window.sshAgent = { sync };
  sync();
})();
