// VoxStorm — HTML preview in the IDE: voxpreview://<project id>/<path in the project> serves the files
// of a registered project to the preview frame of the editor, so a page loads its own CSS, scripts and
// pictures by relative paths. The frame is another origin than the window (and sandboxed), so the page
// cannot reach VoxStorm's own api. Only files inside the project (after following links) are served.
const path = require('path');
const fsp = require('fs').promises;

const SCHEME = 'voxpreview';
const PRIVILEGED = { scheme: SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } };

const MIME = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.xhtml': 'application/xhtml+xml', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.cjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8', '.xml': 'application/xml; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif',
  '.ico': 'image/x-icon', '.bmp': 'image/bmp', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf', '.eot': 'application/vnd.ms-fontobject',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.ogg': 'audio/ogg', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.wasm': 'application/wasm', '.pdf': 'application/pdf',
};

module.exports = function preview({ protocol, getProjects }) {
  const reply = (status, body, type) => new Response(body, {
    status, headers: { 'Content-Type': type || 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
  });
  async function serve(req) {
    let u;
    try { u = new URL(req.url); } catch (_) { return reply(400, 'bad url'); }
    const pr = getProjects().find(p => String(p.id).toLowerCase() === u.hostname.toLowerCase());
    if (!pr) return reply(404, 'not found');
    const base = path.resolve(pr.path);
    let rel;
    try { rel = decodeURIComponent(u.pathname).replace(/^\/+/, ''); } catch (_) { return reply(400, 'bad url'); }
    if (rel.includes('\0')) return reply(400, 'bad url');
    let file = path.resolve(base, rel);
    if (file !== base && !file.startsWith(base + path.sep)) return reply(404, 'not found');
    try {
      const real = await fsp.realpath(file), realBase = await fsp.realpath(base);
      if (real !== realBase && !real.startsWith(realBase + path.sep)) return reply(404, 'not found');
      file = real;
      let st = await fsp.stat(file);
      if (st.isDirectory()) { file = path.join(file, 'index.html'); st = await fsp.stat(file); }
      if (!st.isFile() || st.size > 64 * 1024 * 1024) return reply(404, 'not found');
    } catch (_) { return reply(404, 'not found'); }
    return reply(200, await fsp.readFile(file), MIME[path.extname(file).toLowerCase()] || 'application/octet-stream');
  }
  protocol.handle(SCHEME, req => serve(req).catch(e => reply(500, String((e && e.message) || e))));
};
module.exports.SCHEME = SCHEME;
module.exports.PRIVILEGED = PRIVILEGED;
