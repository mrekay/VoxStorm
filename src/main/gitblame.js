// VoxStorm — git blame (annotate) and file history for one file (read-only)
// Used by the IDE (ipc: gitblame:*) and by the agents' MCP tools (git_blame, git_file_history in agenttools.js).
// Every call is for a file inside a project registered in VoxStorm; git runs in the file's folder.
const path = require('path');
const fsp = require('fs').promises;
const { execFile } = require('child_process');
const I18N = require('../i18n/i18n.js'); const __ = I18N.t;

const HASH = /^[0-9a-f]{4,40}$/i;
const ZERO = /^0+$/;
const TEXT_CAP = 4 * 1024 * 1024;
const PATCH_CAP = 2 * 1024 * 1024;
const LOG_FMT = '--format=%x1e%H%x1f%h%x1f%an%x1f%ae%x1f%at%x1f%P%x1f%s%x1f%b%x1d';

let ctx = { insideProject: null };

function git(cwd, args, { input = null, maxBuffer = 64 * 1024 * 1024, timeout = 20000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile('git', ['-C', cwd, '-c', 'core.quotepath=off', '-c', 'color.ui=never', ...args],
      { encoding: 'utf8', windowsHide: true, maxBuffer, timeout },
      (err, out, errOut) => (err ? reject(new Error(String(errOut || err.message).trim().split('\n')[0])) : resolve(out)));
    if (input != null) { child.stdin.on('error', () => {}); child.stdin.end(input); }
  });
}

/* the file's repository: { cwd, top, rel } (rel: path from the repository root, with /) */
async function locate(file) {
  if (typeof file !== 'string' || !file || file.includes('\0')) throw new Error(__('Geçersiz dosya'));
  const fp = path.resolve(file);
  if (!ctx.insideProject || !ctx.insideProject(fp)) throw new Error(__('Dosya VoxStorm’daki projelerin hiçbirinde değil.'));
  const cwd = path.dirname(fp);
  let out;
  try { out = await git(cwd, ['rev-parse', '--show-toplevel', '--show-prefix'], { timeout: 8000 }); } catch (_) { out = ''; }
  const [top, prefix = ''] = out.split(/\r?\n/);
  if (!top) { const e = new Error(__('Bu dosya bir git deposunda değil.')); e.code = 'NOREPO'; throw e; }
  return { fp, cwd, top, rel: (prefix + path.basename(fp)).replace(/\\/g, '/') };
}
const repoPath = p => { const s = String(p || ''); if (!s || s.includes('\0') || s.startsWith('-')) throw new Error(__('Geçersiz dosya')); return s; };
const checkHash = h => { if (!HASH.test(String(h || ''))) throw new Error(__('Geçersiz commit')); return String(h); };
const cap = (s, n = PATCH_CAP) => (s.length > n ? { text: s.slice(0, n), truncated: true } : { text: s, truncated: false });

/* full messages of a set of commits, in one call */
async function bodies(cwd, hashes) {
  const list = hashes.filter(h => HASH.test(h) && !ZERO.test(h));
  if (!list.length) return {};
  const out = await git(cwd, ['log', '--no-walk=unsorted', '--stdin', '--format=%x1e%H%x1f%B'], { input: list.join('\n') + '\n' }).catch(() => '');
  const map = {};
  for (const r of out.split('\x1e')) {
    const i = r.indexOf('\x1f'); if (i < 0) continue;
    map[r.slice(0, i).trim()] = r.slice(i + 1).trim().slice(0, 2000);
  }
  return map;
}

/* git blame --porcelain. contents: the editor's text (unsaved edits line up), or null for the file on disk.
   range: optional { from, to } (1-based). Returns line groups { h, s, n, o } and the commits by hash. */
async function blame(file, contents, range) {
  let loc;
  try { loc = await locate(file); } catch (e) { if (e.code === 'NOREPO') return { repo: false }; throw e; }
  const args = ['blame', '--porcelain', '-w'];
  if (range && range.from) {
    const a = Math.max(1, Math.floor(Number(range.from)) || 1), b = Math.max(a, Math.floor(Number(range.to)) || a);
    args.push('-L', `${a},${b}`);
  }
  if (typeof contents === 'string') args.push('--contents', '-');
  args.push('--', path.basename(loc.fp));
  let out;
  try { out = await git(loc.cwd, args, { input: typeof contents === 'string' ? contents : null, timeout: 45000 }); } catch (e) {
    if (/no such path|no such ref|bad revision|does not have any commits|is outside repository/i.test(e.message)) return { repo: true, top: loc.top, rel: loc.rel, untracked: true };
    throw e;
  }
  const commits = {}, groups = [];
  let cur = null, last = null;
  for (const line of out.split('\n')) {
    if (line[0] === '\t') { // the line's content: one final line for the current header
      if (last && last.h === cur.h && last.s + last.n === cur.final) last.n++;
      else { last = { h: cur.h, s: cur.final, n: 1, o: cur.orig }; groups.push(last); }
      cur.final++; cur.orig++;
      continue;
    }
    const m = line.match(/^([0-9a-f]{40}) (\d+) (\d+)/);
    if (m) {
      cur = { h: m[1], orig: +m[2], final: +m[3] };
      if (!commits[m[1]]) commits[m[1]] = { hash: m[1], uncommitted: ZERO.test(m[1]) };
      continue;
    }
    if (!cur) continue;
    const c = commits[cur.h], sp = line.indexOf(' ');
    const k = sp < 0 ? line : line.slice(0, sp), v = sp < 0 ? '' : line.slice(sp + 1).replace(/\r$/, '');
    if (k === 'author') c.author = v;
    else if (k === 'author-mail') c.email = v.replace(/^<|>$/g, '');
    else if (k === 'author-time') c.at = Number(v) * 1000;
    else if (k === 'summary') c.summary = v;
    else if (k === 'previous') { const i = v.indexOf(' '); c.prev = v.slice(0, i); c.prevPath = v.slice(i + 1); }
    else if (k === 'filename') c.path = v;
    else if (k === 'boundary') c.boundary = true;
  }
  const msg = await bodies(loc.cwd, Object.keys(commits));
  for (const c of Object.values(commits)) {
    c.short = c.hash.slice(0, 8);
    if (c.uncommitted) { c.author = ''; c.email = ''; c.summary = ''; } else c.body = msg[c.hash] || c.summary || '';
  }
  return { repo: true, top: loc.top, rel: loc.rel, commits, groups };
}

/* commits that touched the file, following renames: newest first */
async function history(file, skip = 0, n = 200) {
  let loc;
  try { loc = await locate(file); } catch (e) { if (e.code === 'NOREPO') return { repo: false, commits: [] }; throw e; }
  n = Math.min(1000, Math.max(1, n | 0)); skip = Math.max(0, skip | 0);
  const out = await git(loc.cwd, ['log', '--follow', '-M', '--name-status', '-n', String(n), '--skip', String(skip), LOG_FMT, '--', path.basename(loc.fp)], { timeout: 45000 })
    .catch(e => { if (/does not have any commits|bad revision|unknown revision/i.test(e.message)) return ''; throw e; });
  const commits = [];
  for (const rec of out.split('\x1e')) {
    if (!rec.trim()) continue;
    const end = rec.indexOf('\x1d');
    const head = end < 0 ? rec : rec.slice(0, end), files = end < 0 ? '' : rec.slice(end + 1);
    const [hash, short, author, email, at, parents, subject, body = ''] = head.split('\x1f');
    let status = '', p = '', from = '';
    for (const l of files.split('\n')) {
      const f = l.replace(/\r$/, '').split('\t');
      if (f.length < 2 || !/^[A-Z]/.test(f[0])) continue;
      status = f[0][0];
      if (f.length >= 3) { from = f[1]; p = f[2]; } else p = f[1];
      break;
    }
    const b = body.trim();
    commits.push({
      hash, short, author, email, at: Number(at) * 1000, parents: parents ? parents.split(' ') : [], subject, body: b,
      status, path: p || loc.rel, from: from && from !== p ? from : '',
      claude: /co-authored-by:\s*claude\b|generated with \[?claude code/i.test(b) || /^claude\b/i.test(author),
    });
  }
  return { repo: true, top: loc.top, rel: loc.rel, commits, more: commits.length === n };
}

/* what one commit changed in the file (p: the file's path in that commit, from: its earlier name) */
async function commitDiff(file, hash, p, from) {
  const loc = await locate(file);
  checkHash(hash);
  const paths = [repoPath(p || loc.rel), ...(from ? [repoPath(from)] : [])].map(x => ':(top,literal)' + x);
  const parents = (await git(loc.top, ['rev-list', '--parents', '-n', '1', hash])).trim().split(/\s+/).slice(1);
  const patch = parents.length > 1
    ? await git(loc.top, ['diff', '-M', '--no-ext-diff', parents[0], hash, '--', ...paths])
    : await git(loc.top, ['show', '--format=', '--patch', '-M', '--no-ext-diff', hash, '--', ...paths]);
  return { patch: cap(patch) };
}

/* the file as it was in a commit */
async function fileAt(file, hash, p) {
  const loc = await locate(file);
  checkHash(hash);
  const rp = repoPath(p || loc.rel);
  const out = await git(loc.top, ['cat-file', '-p', `${hash}:${rp}`], { maxBuffer: TEXT_CAP * 2 });
  if (out.slice(0, 8000).includes('\0')) return { binary: true };
  if (out.length > TEXT_CAP) return { big: true };
  return { text: out.replace(/^﻿/, ''), path: rp };
}

/* that commit's version against the file as it is on disk now */
async function compare(file, hash, p) {
  const loc = await locate(file);
  checkHash(hash);
  const paths = [loc.rel, ...(p && p !== loc.rel ? [repoPath(p)] : [])].map(x => ':(top,literal)' + x);
  let exists = true; try { await fsp.access(loc.fp); } catch (_) { exists = false; }
  return { patch: cap(await git(loc.top, ['diff', '-M', '--no-ext-diff', hash, '--', ...paths])), exists };
}

function init(o) { ctx = Object.assign(ctx, o || {}); }
function ipc(ipcMain, o) {
  init(o);
  ipcMain.handle('gitblame:blame', (_e, f, contents) => blame(f, typeof contents === 'string' ? contents : null));
  ipcMain.handle('gitblame:history', (_e, f, skip, n) => history(f, skip, n));
  ipcMain.handle('gitblame:diff', (_e, f, h, p, from) => commitDiff(f, h, p, from));
  ipcMain.handle('gitblame:fileAt', (_e, f, h, p) => fileAt(f, h, p));
  ipcMain.handle('gitblame:compare', (_e, f, h, p) => compare(f, h, p));
}

module.exports = { init, ipc, blame, history, commitDiff, fileAt, compare };
