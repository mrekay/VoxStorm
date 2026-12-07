// VoxStorm — built-in portable runtimes (PHP, Python). Many machines have no php or python; Claude then
// cannot lint (php -l) or run a script. VoxStorm downloads portable builds into its own data folder
// (<userData>/runtimes/<lang>/<version>), several versions side by side, one default per language, and
// puts the defaults first on PATH of the terminals and Claude / Codex sessions it starts (nothing is
// changed on the machine itself). Sources:
//   PHP, Windows: the official builds of windows.php.net (releases.json, NTS x64 zip, sha256 checked)
//   PHP, Linux / macOS: static-php-cli's prebuilt static binaries (dl.static-php.dev, "common" set)
//   Python, everywhere: astral-sh/python-build-standalone (GitHub releases, *-install_only.tar.gz, sha256)
// Archives are unpacked with the system's tar (Windows 10+ ships bsdtar, which also reads zip).
const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const net = require('net');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');
const { IS_WIN, IS_MAC, whereAll } = require('./platform');
const I18N = require('../i18n/i18n.js'); const __ = I18N.t;

const LANGS = ['php', 'python'];
const NAMES = { php: 'PHP', python: 'Python' };
const UA = { 'User-Agent': 'VoxStorm' }; // a generic client name, nothing about the user
const PHP_WIN_JSON = 'https://windows.php.net/downloads/releases/releases.json';
const SPC = 'https://dl.static-php.dev';
const PBS_API = 'https://api.github.com/repos/astral-sh/python-build-standalone/releases/latest';
const CACERT = 'https://curl.se/ca/cacert.pem'; // Windows PHP has no CA bundle: curl / openssl https would fail
// php.ini of the Windows build: these are switched on when their DLL is there
const PHP_EXT = ['bz2', 'curl', 'fileinfo', 'gd', 'gettext', 'intl', 'mbstring', 'exif', 'mysqli', 'openssl', 'pdo_mysql', 'pdo_sqlite', 'pdo_pgsql', 'sqlite3', 'zip', 'sodium'];

const ARCH = { x64: 'x86_64', arm64: 'aarch64' }[process.arch] || '';
// python-build-standalone target triple of this machine
const PY_TRIPLE = !ARCH ? '' : IS_WIN ? `${ARCH}-pc-windows-msvc` : IS_MAC ? `${ARCH}-apple-darwin` : process.platform === 'linux' ? `${ARCH}-unknown-linux-gnu` : '';
// static-php-cli platform key (Windows uses the official builds; on Windows on Arm the x64 build runs emulated)
const SPC_KEY = !ARCH || IS_WIN ? '' : IS_MAC ? `macos-${ARCH}` : process.platform === 'linux' ? `linux-${ARCH}` : '';

const cmpVer = (a, b) => { const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number); for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0); return 0; };
// windows.php.net gives sizes as text ("37.82MB"); everything else in bytes
const toBytes = x => { if (typeof x === 'number') return x; const m = /^([\d.]+)\s*([KMG]?)B?$/i.exec(String(x || '').trim()); return m ? Math.round(parseFloat(m[1]) * ({ '': 1, K: 1024, M: 1048576, G: 1073741824 })[m[2].toUpperCase()]) : 0; };
const minor = v => String(v).split('.').slice(0, 2).join('.');
const okVersion = v => /^\d+\.\d+\.\d+$/.test(String(v || ''));
// where the program and its bin folders are, inside an installed version's folder
const LAYOUT = {
  php: IS_WIN ? { exe: 'php.exe', bins: ['.'] } : { exe: 'php', bins: ['.'] },
  python: IS_WIN ? { exe: 'python/python.exe', bins: ['python', 'python/Scripts'] } : { exe: 'python/bin/python3', bins: ['python/bin'] },
};

module.exports = function setupRuntimes({ ipcMain, DATA, fetch, shell, send = () => {} }) {
  const ROOT = path.join(DATA, 'runtimes');
  const STATE = path.join(ROOT, 'state.json');
  const doFetch = fetch || globalThis.fetch;
  let st = { path: true, defaults: {} };
  try { st = Object.assign(st, JSON.parse(fs.readFileSync(STATE, 'utf8'))); } catch (_) {}
  const save = () => { try { fs.mkdirSync(ROOT, { recursive: true }); fs.writeFileSync(STATE, JSON.stringify(st, null, 1)); } catch (_) {} };
  const jobs = new Map(); // 'lang@version' -> { lang, version, phase, got, total, abort, child }
  const onlineCache = {}; // lang -> { at, list }
  const dirOf = (lang, v) => path.join(ROOT, lang, v);

  /* ---------------- installed versions ---------------- */
  function installed(lang) {
    const base = path.join(ROOT, lang);
    let names = [];
    try { names = fs.readdirSync(base); } catch (_) { return []; }
    const out = [];
    for (const v of names) {
      if (!okVersion(v)) continue; // .tmp folders of an unfinished install
      let m; try { m = JSON.parse(fs.readFileSync(path.join(base, v, '.voxstorm.json'), 'utf8')); } catch (_) { continue; }
      const dir = path.join(base, v), L = LAYOUT[lang];
      out.push({ lang, version: v, dir, exe: path.join(dir, L.exe), bins: L.bins.map(b => path.join(dir, b)), info: m.info || '', installedAt: m.installedAt || '' });
    }
    return out.sort((a, b) => cmpVer(b.version, a.version));
  }
  // the default version of a language: the chosen one if it is still there, else the newest
  function current(lang) {
    const list = installed(lang);
    return list.find(x => x.version === st.defaults[lang]) || list[0] || null;
  }
  // php / python on the machine's own PATH (not ours); the Store's python alias does not count
  function systemExe(lang) {
    const names = lang === 'php' ? ['php'] : IS_WIN ? ['python', 'py'] : ['python3', 'python'];
    for (const n of names) { const hit = whereAll(n).find(p => !/WindowsApps/i.test(p) && !p.startsWith(ROOT)); if (hit) return hit; }
    return null;
  }
  // the folders put first on PATH of the terminals VoxStorm starts
  function pathDirs() {
    if (st.path === false) return [];
    return LANGS.map(current).filter(Boolean).flatMap(x => x.bins).filter(d => fs.existsSync(d));
  }
  function applyEnv(env) {
    const dirs = pathDirs();
    if (!dirs.length) return env;
    const key = Object.keys(env).find(k => k.toUpperCase() === 'PATH') || 'PATH';
    env[key] = [...dirs, env[key] || ''].filter(Boolean).join(path.delimiter);
    return env;
  }
  function support(lang) {
    if (lang === 'php') return IS_WIN ? { ok: true, source: 'windows.php.net' } : SPC_KEY ? { ok: true, source: 'static-php-cli (dl.static-php.dev)' } : { ok: false, reason: __('Bu sistem ({platform} {arch}) için hazır PHP derlemesi yok.', { platform: process.platform, arch: process.arch }) };
    return PY_TRIPLE ? { ok: true, source: 'python-build-standalone (GitHub)' } : { ok: false, reason: __('Bu sistem ({platform} {arch}) için hazır Python derlemesi yok.', { platform: process.platform, arch: process.arch }) };
  }
  function state() {
    const out = { path: st.path !== false, root: ROOT, langs: {} };
    for (const lang of LANGS) {
      const cur = current(lang);
      out.langs[lang] = { name: NAMES[lang], installed: installed(lang).map(x => Object.assign(x, { default: !!cur && cur.version === x.version })), support: support(lang) };
    }
    out.jobs = [...jobs.values()].map(jobInfo);
    return out;
  }
  // what VoxStorm itself uses for a language (serving a page, the agent's list): ours first, then the machine's
  function resolve(lang) {
    const cur = current(lang);
    if (cur) return { exe: cur.exe, version: cur.version, source: 'voxstorm' };
    const sys = systemExe(lang);
    return sys ? { exe: sys, version: '', source: 'system' } : null;
  }

  /* ---------------- versions online ---------------- */
  async function getJson(url) {
    const r = await doFetch(url, { headers: Object.assign({ Accept: 'application/json' }, UA) });
    if (!r.ok) throw new Error(__('Sunucu cevap vermedi ({status}): {url}', { status: r.status, url }));
    return { json: await r.json(), url: r.url || url };
  }
  async function online(lang, force) {
    const sp = support(lang);
    if (!sp.ok) return { versions: [], error: sp.reason };
    const c = onlineCache[lang];
    if (!force && c && Date.now() - c.at < 30 * 60 * 1000) return { versions: c.list };
    let list = [];
    try {
      if (lang === 'php' && IS_WIN) {
        const { json, url } = await getJson(PHP_WIN_JSON);
        const base = url.replace(/[^/]*$/, ''); // the file lives next to releases.json (after the redirect)
        for (const v of Object.values(json)) {
          const k = Object.keys(v || {}).find(x => /^nts-v[sc]\d+-x64$/.test(x));
          if (!k || !v[k].zip || !okVersion(v.version)) continue;
          list.push({ version: v.version, url: base + v[k].zip.path, sha256: v[k].zip.sha256 || '', size: toBytes(v[k].zip.size) });
        }
      } else if (lang === 'php') {
        const { json } = await getJson(SPC + '/static-php-cli/common/?format=json');
        const best = {};
        for (const f of json) {
          const m = /^php-(\d+\.\d+\.\d+)-cli-([a-z]+-[a-z0-9_]+)\.tar\.gz$/.exec(f.name || '');
          if (!m || m[2] !== SPC_KEY) continue;
          const k = minor(m[1]);
          if (!best[k] || cmpVer(m[1], best[k].version) > 0) best[k] = { version: m[1], url: SPC + f.full_path, sha256: '', size: toBytes(f.size) };
        }
        list = Object.values(best);
      } else {
        const { json } = await getJson(PBS_API);
        const re = new RegExp(`^cpython-(\\d+\\.\\d+\\.\\d+)\\+(\\d+)-${PY_TRIPLE}-install_only\\.tar\\.gz$`); // no freethreaded, no alpha / rc
        for (const a of json.assets || []) {
          const m = re.exec(a.name || '');
          if (!m) continue;
          list.push({ version: m[1], url: a.browser_download_url, sha256: String(a.digest || '').replace(/^sha256:/, ''), size: a.size || 0, build: m[2] });
        }
      }
    } catch (e) { return { versions: (c && c.list) || [], error: __('Sürüm listesi alınamadı: {error}', { error: e.message }) }; }
    list.sort((a, b) => cmpVer(b.version, a.version));
    onlineCache[lang] = { at: Date.now(), list };
    return { versions: list };
  }

  /* ---------------- install ---------------- */
  const jobInfo = j => ({ key: j.key, lang: j.lang, version: j.version, phase: j.phase, got: j.got, total: j.total, error: j.error || '', done: !!j.done });
  let lastSent = 0;
  const progress = (j, force) => { if (force || Date.now() - lastSent > 200) { lastSent = Date.now(); send('runtimes:progress', jobInfo(j)); } };
  const changed = () => send('runtimes:changed');
  const run = (j, file, args, opts = {}) => new Promise((ok, bad) => {
    const ch = execFile(file, args, Object.assign({ windowsHide: true, timeout: 10 * 60 * 1000, maxBuffer: 8 * 1024 * 1024 }, opts), (err, stdout, stderr) => {
      if (j) j.child = null;
      if (err) { err.stdout = stdout; err.stderr = stderr; bad(err); } else ok({ stdout: String(stdout), stderr: String(stderr) });
    });
    if (j) j.child = ch;
  });
  async function download(j, url, file, sha256) {
    const r = await doFetch(url, { headers: Object.assign({ Accept: 'application/octet-stream' }, UA), signal: j.abort.signal });
    if (!r.ok || !r.body) throw new Error(__('İndirme başarısız: {status}', { status: r.status }));
    j.total = Number(r.headers.get('content-length')) || j.total || 0;
    const out = fs.createWriteStream(file), h = crypto.createHash('sha256');
    try {
      const reader = r.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.from(value);
        h.update(buf); j.got += buf.length;
        if (!out.write(buf)) await new Promise(ok => out.once('drain', ok));
        progress(j);
      }
    } finally { await new Promise(ok => out.end(ok)); }
    if (sha256 && h.digest('hex') !== String(sha256).toLowerCase()) throw new Error(__('İndirilen dosya doğrulanamadı (sha256 tutmuyor); kurulmadı.'));
  }
  async function extract(j, archive, dest) {
    if (IS_WIN) {
      const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
      if (fs.existsSync(tar)) return run(j, tar, ['-xf', archive, '-C', dest]);
      if (!/\.zip$/i.test(archive)) throw new Error(__('Arşivi açmak için Windows’un tar.exe’si gerekli (Windows 10 1803 ve sonrası).'));
      // very old Windows 10: PowerShell's Expand-Archive for the zip
      return run(j, 'powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Expand-Archive -LiteralPath $env:VOX_ZIP -DestinationPath $env:VOX_OUT -Force'], { env: Object.assign({}, process.env, { VOX_ZIP: archive, VOX_OUT: dest }) });
    }
    return run(j, 'tar', ['-xzf', archive, '-C', dest]);
  }
  // php.ini for the Windows build: php.ini-development with extension_dir and the usual extensions on
  // dir: where it is unpacked now; final: where it will live (the paths written into php.ini)
  async function phpIni(j, dir, final) {
    let ini;
    try { ini = await fsp.readFile(path.join(dir, 'php.ini-development'), 'utf8'); } catch (_) { return; }
    const ext = path.join(final, 'ext');
    const has = e => fs.existsSync(path.join(dir, 'ext', `php_${e}.dll`));
    ini = ini.replace(/^;\s*extension_dir\s*=\s*"ext"\s*$/m, `extension_dir = "${ext}"`);
    for (const e of PHP_EXT) {
      if (!has(e)) continue;
      const re = new RegExp(`^;\\s*extension\\s*=\\s*${e}\\s*$`, 'm');
      if (re.test(ini)) ini = ini.replace(re, `extension=${e}`); else ini += `\nextension=${e}`;
    }
    // a CA bundle so https works from curl and openssl (best effort: without it PHP still runs)
    try {
      const r = await doFetch(CACERT, { headers: UA, signal: j.abort.signal });
      if (r.ok) {
        const pem = path.join(final, 'cacert.pem');
        await fsp.writeFile(path.join(dir, 'cacert.pem'), Buffer.from(await r.arrayBuffer()));
        ini = ini.replace(/^;\s*curl\.cainfo\s*=.*$/m, `curl.cainfo = "${pem}"`).replace(/^;\s*openssl\.cafile\s*=.*$/m, `openssl.cafile = "${pem}"`);
      }
    } catch (_) { if (j.abort.signal.aborted) throw new Error('aborted'); }
    await fsp.writeFile(path.join(dir, 'php.ini'), ini);
  }
  // the Visual C++ 2015–2022 runtime (x64) the Windows builds need: Microsoft's own installer, downloaded,
  // its Authenticode signature checked (valid, signed by Microsoft Corporation), then run; Windows asks
  // for admin rights (UAC) and the installer shows its own progress (/passive), no restart
  const VC_URL = 'https://aka.ms/vs/17/release/vc_redist.x64.exe';
  async function vcRedist(j) {
    const file = path.join(ROOT, '.tmp', 'vc_redist.x64.exe');
    await fsp.mkdir(path.dirname(file), { recursive: true });
    const ps = (cmd, timeout) => run(j, 'powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], { env: Object.assign({}, process.env, { VOX_EXE: file }), timeout });
    try {
      j.phase = 'vcdownload'; j.got = 0; j.total = 0; progress(j, true);
      await download(j, VC_URL, file);
      j.phase = 'vcinstall'; progress(j, true);
      const sig = (await ps('$s = Get-AuthenticodeSignature -LiteralPath $env:VOX_EXE; "$($s.Status)|$($s.SignerCertificate.Subject)"', 60000)).stdout.trim().split('|');
      if (sig[0] !== 'Valid' || !/O=Microsoft Corporation/.test(sig[1] || '')) throw new Error(__('Visual C++ kurulum dosyasının Microsoft imzası doğrulanamadı; kurulmadı.'));
      let code;
      try {
        code = parseInt((await ps("$p = Start-Process -FilePath $env:VOX_EXE -ArgumentList '/install','/passive','/norestart' -Verb RunAs -Wait -PassThru; $p.ExitCode", 20 * 60 * 1000)).stdout.trim(), 10);
      } catch (e) {
        if (j.abort.signal.aborted) throw e;
        throw new Error(__('Visual C++ kurulumu için yönetici izni verilmedi.'));
      }
      // 1638: a newer one is already there; 3010: installed, a restart is advised
      if (![0, 1638, 3010].includes(code)) throw new Error(__('Visual C++ kurulumu başarısız oldu (çıkış kodu {code}).', { code }));
    } finally { fsp.rm(file, { force: true }).catch(() => {}); }
  }
  const vcMissing = e => IS_WIN && /^(3221225781|-1073741515)$/.test(String(e && e.vcCode));
  // does it run? returns the first line of its version text; on Windows a missing Visual C++ runtime
  // is installed once (vcRedist) and the check is tried again
  async function verify(j, lang, dir) {
    try { return await verifyOnce(j, lang, dir); }
    catch (e) {
      if (!vcMissing(e) || j.abort.signal.aborted) throw e;
      await vcRedist(j);
      j.phase = 'verify'; progress(j, true);
      try { return await verifyOnce(j, lang, dir); }
      catch (e2) { throw vcMissing(e2) ? new Error(__('{name} çalışmadı: Microsoft Visual C++ Redistributable (x64) eksik. https://aka.ms/vs/17/release/vc_redist.x64.exe adresinden kurup tekrar dene.', { name: NAMES[lang] })) : e2; }
    }
  }
  async function verifyOnce(j, lang, dir) {
    const exe = path.join(dir, LAYOUT[lang].exe);
    try {
      const r = await run(j, exe, lang === 'php' ? ['-v'] : ['--version'], { timeout: 30000, cwd: dir });
      const all = r.stdout + '\n' + r.stderr;
      if (/Unable to load dynamic library/i.test(all)) throw Object.assign(new Error('php.ini'), { stderr: all.split(/\r?\n/).find(l => /Unable to load/.test(l)) });
      if (lang === 'python') {
        await run(j, exe, ['-m', 'pip', '--version'], { timeout: 60000, cwd: dir });
        // the Windows build has no pip.exe; reinstalling the bundled pip wheel (offline) writes the
        // Scripts\pip*.exe launchers with this folder's python in them, so `pip` works in any shell
        if (IS_WIN) {
          const py = path.dirname(exe), bundled = path.join(py, 'Lib', 'ensurepip', '_bundled');
          if (!fs.existsSync(path.join(py, 'Scripts', 'pip.exe')) && fs.existsSync(bundled)) {
            await run(j, exe, ['-m', 'pip', 'install', '--no-index', '--find-links', bundled, '--force-reinstall', '--no-deps', '--disable-pip-version-check', '--no-warn-script-location', 'pip'], { timeout: 5 * 60 * 1000, cwd: py }).catch(() => {});
          }
        }
      }
      return all.trim().split(/\r?\n/)[0].trim();
    } catch (e) {
      // 0xC0000135: a DLL is missing, on Windows nearly always the Visual C++ runtime
      if (IS_WIN && (e.code === 3221225781 || e.code === -1073741515)) throw Object.assign(new Error(__('{name} çalışmadı: Microsoft Visual C++ Redistributable (x64) eksik. https://aka.ms/vs/17/release/vc_redist.x64.exe adresinden kurup tekrar dene.', { name: NAMES[lang] })), { vcCode: e.code });
      throw new Error(__('{name} kuruldu ama çalışmadı: {error}', { name: NAMES[lang], error: String(e.stderr || e.message || e).trim().slice(0, 400) }));
    }
  }
  async function install(lang, version) {
    if (!LANGS.includes(lang)) throw new Error(__('Bilinmeyen dil: {lang}', { lang }));
    const sp = support(lang); if (!sp.ok) throw new Error(sp.reason);
    const { versions, error } = await online(lang);
    const want = String(version || '').trim();
    // "8.3" picks the newest 8.3.x; empty: the newest
    const rel = !want ? versions[0] : versions.find(v => v.version === want) || versions.find(v => minor(v.version) === want);
    if (!rel) throw new Error(error || __('{name} {version} indirilebilecek sürümler arasında yok. Sürümler: {list}', { name: NAMES[lang], version: want, list: versions.map(v => v.version).join(', ') || '–' }));
    const key = lang + '@' + rel.version;
    if (jobs.has(key)) throw new Error(__('{name} {version} zaten kuruluyor.', { name: NAMES[lang], version: rel.version }));
    if (installed(lang).some(x => x.version === rel.version)) return { version: rel.version, already: true, exe: path.join(dirOf(lang, rel.version), LAYOUT[lang].exe) };
    const j = { key, lang, version: rel.version, phase: 'download', got: 0, total: Number(rel.size) || 0, abort: new AbortController(), child: null };
    jobs.set(key, j); progress(j, true);
    const tmpDir = path.join(ROOT, '.tmp'), archive = path.join(tmpDir, path.basename(new URL(rel.url).pathname).replace(/[^\w.+-]/g, '_'));
    const work = path.join(ROOT, lang, '.' + rel.version + '.tmp'), dest = dirOf(lang, rel.version);
    let moved = false;
    try {
      await fsp.mkdir(tmpDir, { recursive: true });
      await fsp.rm(work, { recursive: true, force: true }); await fsp.mkdir(work, { recursive: true });
      await download(j, rel.url, archive, rel.sha256);
      j.phase = 'extract'; progress(j, true);
      await extract(j, archive, work);
      if (j.abort.signal.aborted) throw new Error('aborted');
      if (lang === 'php' && IS_WIN) await phpIni(j, work, dest);
      if (lang === 'php' && !IS_WIN) await fsp.chmod(path.join(work, 'php'), 0o755).catch(() => {});
      // python3 works on Windows too (Claude often types it); the launcher finds its DLLs next to it
      if (lang === 'python' && IS_WIN) await fsp.copyFile(path.join(work, 'python', 'python.exe'), path.join(work, 'python', 'python3.exe')).catch(() => {});
      // checked in its final folder (php.ini and pip's launchers hold absolute paths); the marker
      // file is written last, so a failed check leaves nothing that counts as installed
      await fsp.rm(dest, { recursive: true, force: true });
      await fsp.rename(work, dest); moved = true;
      j.phase = 'verify'; progress(j, true);
      const info = await verify(j, lang, dest);
      await fsp.writeFile(path.join(dest, '.voxstorm.json'), JSON.stringify({ lang, version: rel.version, url: rel.url, info, installedAt: new Date().toISOString() }, null, 1));
      if (!st.defaults[lang] || !installed(lang).some(x => x.version === st.defaults[lang])) { st.defaults[lang] = rel.version; save(); }
      j.phase = 'done'; j.done = true; progress(j, true);
      return { version: rel.version, info, exe: path.join(dest, LAYOUT[lang].exe) };
    } catch (e) {
      const cancelled = j.abort.signal.aborted;
      j.phase = 'error'; j.done = true; j.error = cancelled ? __('İptal edildi.') : e.message; progress(j, true);
      await fsp.rm(moved ? dest : work, { recursive: true, force: true }).catch(() => {});
      throw new Error(j.error);
    } finally {
      jobs.delete(key);
      fsp.rm(archive, { force: true }).catch(() => {});
      changed();
    }
  }
  function cancel(key) {
    const j = jobs.get(key); if (!j) return false;
    j.abort.abort();
    if (j.child) { try { j.child.kill(); } catch (_) {} }
    return true;
  }
  async function remove(lang, version) {
    if (!LANGS.includes(lang) || !okVersion(version)) throw new Error(__('Geçersiz sürüm.'));
    const dir = dirOf(lang, version);
    try { await fsp.rm(dir, { recursive: true, force: true, maxRetries: 2 }); }
    catch (e) { throw new Error(__('Silinemedi (bir terminal ya da sunucu hâlâ kullanıyor olabilir): {error}', { error: e.message })); }
    if (st.defaults[lang] === version) { const n = installed(lang)[0]; st.defaults[lang] = n ? n.version : ''; save(); }
    changed();
    return true;
  }
  function setDefault(lang, version) {
    if (!installed(lang).some(x => x.version === version)) throw new Error(__('Bu sürüm kurulu değil.'));
    st.defaults[lang] = version; save(); changed();
    return true;
  }

  /* ---------------- serving pages: a free port, then wait until it answers ---------------- */
  const portFree = port => new Promise(ok => { const s = net.createServer(); s.once('error', () => ok(false)); s.listen(port, '127.0.0.1', () => s.close(() => ok(true))); });
  async function freePort() {
    for (let p = 8000; p < 8100; p++) if (await portFree(p)) return p; // friendly numbers first
    return new Promise((ok, bad) => { const s = net.createServer(); s.once('error', bad); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });
  }
  const answers = port => new Promise(ok => { const c = net.connect(port, '127.0.0.1'); c.once('connect', () => { c.destroy(); ok(true); }); c.once('error', () => ok(false)); c.setTimeout(800, () => { c.destroy(); ok(false); }); });
  async function waitPort(port, ms = 8000) {
    const end = Date.now() + Math.min(30000, ms);
    while (Date.now() < end) { if (await answers(port)) return true; await new Promise(r => setTimeout(r, 200)); }
    return false;
  }

  // for the agent: what is there, where, and what could be installed
  function agentInfo() {
    const out = { voxstorm_runtimes_on_session_path: st.path !== false, note: __('VoxStorm’dan bu ayar açıkken başlatılan oturumlarda varsayılan sürümler PATH’in başında; daha önce açılmış oturumlarda exe yolunu tam yazarak kullan.') };
    for (const lang of LANGS) {
      const cur = current(lang), sp = support(lang);
      out[lang] = {
        installed: installed(lang).map(x => ({ version: x.version, exe: x.exe, path_dirs: x.bins, default: !!cur && cur.version === x.version })),
        system: systemExe(lang),
        online_install: sp.ok ? sp.source : false,
        reason: sp.ok ? undefined : sp.reason,
      };
    }
    return out;
  }

  if (ipcMain) {
    const h = (ch, fn) => ipcMain.handle(ch, async (_e, ...a) => { try { return await fn(...a); } catch (e) { return { error: e.message }; } });
    h('runtimes:state', () => state());
    h('runtimes:online', (lang, force) => online(String(lang), !!force));
    h('runtimes:install', (lang, version) => install(String(lang), String(version || '')));
    h('runtimes:cancel', key => cancel(String(key)));
    h('runtimes:remove', (lang, version) => remove(String(lang), String(version)));
    h('runtimes:setDefault', (lang, version) => setDefault(String(lang), String(version)));
    h('runtimes:setPath', on => { st.path = !!on; save(); changed(); return true; });
    h('runtimes:openDir', async (lang, version) => {
      const d = lang && version && okVersion(version) && LANGS.includes(lang) ? dirOf(lang, version) : ROOT;
      await fsp.mkdir(d, { recursive: true });
      const r = await shell.openPath(d);
      return r ? { error: r } : true;
    });
    h('runtimes:resolve', lang => resolve(String(lang)));
    h('runtimes:freePort', () => freePort());
    h('runtimes:waitPort', (port, ms) => waitPort(Number(port) | 0, Number(ms) || 8000));
  }

  return {
    state, online, install, cancel, remove, setDefault, resolve, applyEnv, pathDirs, agentInfo, freePort, waitPort, ROOT,
    shutdown() { for (const k of [...jobs.keys()]) cancel(k); },
  };
};
