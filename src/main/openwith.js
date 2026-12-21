// VoxStorm — "VoxStorm ile aç": files and folders given to the app from outside (Explorer's right-click
// menu, Finder, a file manager, the command line).
// A folder becomes a project and opens in IDE mode. A file opens in the light editor: a small window of
// its own without a project (src/renderer/light.html), like PhpStorm's LightEdit.
// Only paths that came in this way can be read or written by that window; the page can't add any.
const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const { execFile } = require('child_process');
const I18N = require('../i18n/i18n.js'); const __ = I18N.t;

const IS_WIN = process.platform === 'win32', IS_MAC = process.platform === 'darwin';
const MAX = 10 * 1024 * 1024;

/* ---------------- text encodings: a file is written back the way it was read ---------------- */
// UTF-8 (with or without BOM), UTF-16 LE / BE with BOM; anything else is read as Windows-1254 (Turkish)
const T1254 = new TextDecoder('windows-1254');
let back1254 = null;
function decode(buf) {
  if (buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) return { text: buf.toString('utf8', 3), enc: 'utf8bom' };
  if (buf[0] === 0xFF && buf[1] === 0xFE) return { text: buf.toString('utf16le', 2), enc: 'utf16le' };
  if (buf[0] === 0xFE && buf[1] === 0xFF) return { text: Buffer.from(buf.subarray(2, buf.length - buf.length % 2)).swap16().toString('utf16le'), enc: 'utf16be' };
  if (buf.subarray(0, 8000).includes(0)) return null; // binary
  try { return { text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buf), enc: 'utf8' }; } catch (_) {}
  return { text: T1254.decode(buf), enc: '1254' };
}
function encode(text, enc) {
  if (enc === 'utf8bom') return Buffer.from('\ufeff' + text, 'utf8');
  if (enc === 'utf16le') return Buffer.from('\ufeff' + text, 'utf16le');
  if (enc === 'utf16be') return Buffer.from('\ufeff' + text, 'utf16le').swap16();
  if (enc === '1254') {
    if (!back1254) { back1254 = new Map(); for (let i = 0; i < 256; i++) back1254.set(T1254.decode(Uint8Array.of(i)), i); }
    const out = Buffer.alloc(text.length);
    for (let i = 0; i < text.length; i++) { const b = back1254.get(text[i]); if (b === undefined) return null; out[i] = b; }
    return out;
  }
  return Buffer.from(text, 'utf8');
}

module.exports = function openWith({ app, ipcMain, BrowserWindow, appIcon, config, saveConfig, visibleBounds, addProject, projectsChanged, projectOf, openInIde, onIdle }) {
  const norm = p => path.resolve(p).toLowerCase();
  const granted = new Set(); // files this run was asked to open
  let win = null, ready = false, queue = [], dirty = 0, closing = false;
  const alive = () => win && !win.isDestroyed();

  /* ---------------- arguments ---------------- */
  // paths in a command line; flags and things that don't exist are left out
  function parse(argv, cwd) {
    let list = argv.slice(1);
    if (!app.isPackaged) { // electron [options] <app folder> …
      const root = norm(app.getAppPath()), i = list.findIndex(a => !a.startsWith('-') && norm(path.resolve(cwd || process.cwd(), a)) === root);
      list = i < 0 ? [] : list.slice(i + 1);
    }
    const out = [];
    for (let a of list) {
      if (!a || a.startsWith('-')) continue;
      if (/^file:/i.test(a)) { try { a = require('url').fileURLToPath(a); } catch (_) { continue; } }
      if (IS_WIN && a.endsWith('"')) a = a.slice(0, -1) + '\\'; // "D:\" arrives as D:"
      const p = path.resolve(cwd || process.cwd(), a);
      if (fs.existsSync(p)) out.push(p);
    }
    return out;
  }

  /* ---------------- opening ---------------- */
  function open(paths) {
    const files = [], dirs = [];
    for (const p of paths) { let st; try { st = fs.statSync(p); } catch (_) { continue; } (st.isDirectory() ? dirs : files).push(p); }
    let last = null;
    for (const d of dirs) last = addProject(d);
    if (last) { projectsChanged(); openInIde({ projectId: last.id }); }
    if (files.length) openFiles(files);
  }
  function openFiles(files) {
    for (const f of files) granted.add(norm(f));
    if (alive()) {
      if (ready) win.webContents.send('light:open', files); else queue.push(...files);
      if (win.isMinimized()) win.restore();
      win.show(); win.focus();
      return;
    }
    queue = files.slice(); ready = false; closing = false; dirty = 0;
    const w = win = new BrowserWindow({
      ...(visibleBounds(config().lightBounds) || { width: 1000, height: 720 }), minWidth: 480, minHeight: 300,
      ...(IS_MAC ? { titleBarStyle: 'hidden', trafficLightPosition: { x: 14, y: 11 } } : { frame: false }),
      backgroundColor: '#0b0a12', show: false, title: 'VoxStorm', icon: appIcon(64, 1),
      webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true },
    });
    w.loadFile(path.join(__dirname, '..', 'renderer', 'light.html'));
    w.once('ready-to-show', () => { w.show(); w.focus(); });
    w.webContents.on('will-navigate', e => e.preventDefault());
    w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    w.on('close', e => {
      config().lightBounds = w.isMaximized() || w.isMinimized() ? w.getNormalBounds() : w.getBounds(); saveConfig();
      if (closing || !dirty) return;
      e.preventDefault();
      canQuit().then(ok => { if (ok && !w.isDestroyed()) { closing = true; w.close(); } });
    });
    w.on('closed', () => { if (win === w) win = null; dirty = 0; granted.clear(); onIdle(); });
  }
  // unsaved files: the page asks (VoxStorm's own dialog); true when the window may go
  async function canQuit() {
    if (!alive() || !dirty) return true;
    if (win.isMinimized()) win.restore();
    win.show(); win.focus();
    try { return !!(await win.webContents.executeJavaScript('window.lightMayClose()', true)); } catch (_) { return true; }
  }

  /* ---------------- the light editor's file access ---------------- */
  const mine = (e, p) => {
    if (!alive() || e.sender !== win.webContents || typeof p !== 'string' || !granted.has(norm(p))) throw new Error(__('Bu dosyaya erişim yok.'));
    return path.resolve(p);
  };
  ipcMain.handle('light:ready', e => {
    if (!alive() || e.sender !== win.webContents) return [];
    ready = true; const q = queue; queue = []; return q;
  });
  ipcMain.handle('light:read', async (e, p) => {
    p = mine(e, p);
    try {
      const st = await fsp.stat(p);
      if (st.size > MAX) return { error: __('Dosya çok büyük (10 MB üstü).') };
      const d = decode(await fsp.readFile(p));
      if (!d) return { error: __('İkili (binary) dosya, metin olarak açılamaz.') };
      const pr = projectOf(p);
      return { ...d, mtime: st.mtimeMs, project: pr ? pr.name : '' };
    } catch (err) { return { error: err.message }; }
  });
  ipcMain.handle('light:write', async (e, p, text, enc) => {
    p = mine(e, p);
    const buf = encode(String(text), enc);
    if (!buf) return { badEnc: true };
    try { await fsp.writeFile(p, buf); return { mtime: (await fsp.stat(p)).mtimeMs }; } catch (err) { return { error: err.message }; }
  });
  ipcMain.handle('light:mtime', async (e, p) => { p = mine(e, p); try { return (await fsp.stat(p)).mtimeMs; } catch (_) { return 0; } });
  ipcMain.on('light:dirty', (e, n) => { if (alive() && e.sender === win.webContents) dirty = Number(n) || 0; });
  // "Projede aç": the project the file is in, or its folder as a new project
  ipcMain.handle('light:toProject', (e, p) => {
    p = mine(e, p);
    let pr = projectOf(p);
    if (!pr) { pr = addProject(path.dirname(p)); projectsChanged(); }
    openInIde({ projectId: pr.id, file: p });
    return true;
  });

  /* ---------------- Explorer's right-click menu (Windows, this user only) ---------------- */
  const KEYS = [['*\\shell\\VoxStorm', '%1'], ['Directory\\shell\\VoxStorm', '%V'], ['Directory\\Background\\shell\\VoxStorm', '%V']];
  const reg = args => new Promise(res => execFile('reg.exe', args, { windowsHide: true }, err => res(!err)));
  async function applyShell() {
    if (!IS_WIN || !app.isPackaged) return;
    // the portable build runs from a temporary folder; the file the user started is the one to register
    const exe = process.env.PORTABLE_EXECUTABLE_FILE || process.execPath;
    const on = config().settings.explorerMenu !== false;
    for (const [k, arg] of KEYS) {
      const key = 'HKCU\\Software\\Classes\\' + k;
      if (!on) { await reg(['delete', key, '/f']); continue; }
      await reg(['add', key, '/ve', '/d', __('VoxStorm ile aç'), '/f']);
      await reg(['add', key, '/v', 'Icon', '/d', `"${exe}",0`, '/f']);
      await reg(['add', key + '\\command', '/ve', '/d', `"${exe}" "${arg}"`, '/f']);
    }
  }
  return { parse, open, canQuit, applyShell, isOpen: alive, _enc: { decode, encode } };
};
