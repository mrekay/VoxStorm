/* VoxStorm — file types: editor mode, language name, icon. Shared by the IDE (app.js) and the light editor (light.js). */
const MODES = {
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'jsx', ts: 'text/typescript', tsx: 'text/typescript-jsx', json: 'application/json',
  css: 'css', scss: 'text/x-scss', less: 'text/x-less', html: 'htmlmixed', htm: 'htmlmixed', xml: 'xml', svg: 'xml', vue: 'htmlmixed',
  md: 'markdown', markdown: 'markdown', py: 'python', go: 'go', rs: 'rust', c: 'text/x-csrc', h: 'text/x-csrc', cpp: 'text/x-c++src', hpp: 'text/x-c++src', cc: 'text/x-c++src',
  cs: 'text/x-csharp', java: 'text/x-java', kt: 'text/x-kotlin', dart: 'text/x-java', sh: 'shell', bash: 'shell', ps1: 'powershell', psm1: 'powershell',
  yml: 'yaml', yaml: 'yaml', sql: 'sql', toml: 'toml', dockerfile: 'dockerfile', gd: 'python',
  php: 'application/x-httpd-php', phtml: 'application/x-httpd-php', php3: 'application/x-httpd-php', php4: 'application/x-httpd-php', php5: 'application/x-httpd-php', php7: 'application/x-httpd-php', php8: 'application/x-httpd-php', phps: 'application/x-httpd-php', inc: 'application/x-httpd-php',
};
const LANG_NAMES = {
  javascript: 'JavaScript', jsx: 'JSX', 'text/typescript': 'TypeScript', 'text/typescript-jsx': 'TSX', 'application/json': 'JSON', css: 'CSS', 'text/x-scss': 'SCSS',
  'text/x-less': 'Less', htmlmixed: 'HTML', xml: 'XML', markdown: 'Markdown', python: 'Python', go: 'Go', rust: 'Rust', 'text/x-csrc': 'C', 'text/x-c++src': 'C++',
  'text/x-csharp': 'C#', 'text/x-java': 'Java', 'text/x-kotlin': 'Kotlin', shell: 'Shell', powershell: 'PowerShell', yaml: 'YAML', sql: 'SQL', toml: 'TOML', dockerfile: 'Dockerfile', 'application/x-httpd-php': 'PHP',
};
const extOf = p => { const b = p.split(/[\\/]/).pop().toLowerCase(); return b === 'dockerfile' ? 'dockerfile' : (b.includes('.') ? b.split('.').pop() : ''); };
const baseName = p => p.split(/[\\/]/).pop();
const langName = fp => ({ dart: 'Dart', gd: 'GDScript', svg: 'SVG', vue: 'Vue' })[extOf(fp)] || LANG_NAMES[MODES[extOf(fp)]] || __('Düz metin');
const isImage = fp => /\.(png|jpe?g|gif|webp|bmp|ico|avif)$/i.test(fp);
const isHtml = fp => /\.(html?|xhtml)$/i.test(fp);
/* files that are never text: the IDE shows a card for them (size, open in folder / default app) instead of
   reading them, and a Ctrl+click in the terminal shows them in their folder (an APK in build/…) */
const NOT_TEXT = /\.(apk|aab|xapk|ipa|exe|dll|so|dylib|lib|a|o|obj|pdb|ilk|exp|class|jar|war|aar|dex|odex|bin|img|iso|dmg|msi|msix|appx|deb|rpm|appimage|zip|rar|7z|tar|gz|tgz|bz2|xz|zst|lz|cab|pdf|docx?|xlsx?|pptx?|odt|ods|odp|rtf|mp3|mp4|m4a|m4v|mov|avi|mkv|wav|flac|ogg|oga|webm|wmv|aac|ttf|otf|woff2?|eot|psd|ai|sketch|fig|xd|blend|fbx|glb|gltf|obj3d|unitypackage|db|sqlite3?|mdb|accdb|keystore|jks|pfx|p12|der|node|wasm|pyc|pyo|pak|dat|tiff?|heic|raw|cr2|nef)$/i;
const ideCanOpen = fp => isImage(fp) || !NOT_TEXT.test(fp);
const dirOf = fp => fp.slice(0, Math.max(fp.lastIndexOf('\\'), fp.lastIndexOf('/')));
/* file icons (Font Awesome): [icon class, colour] per extension */
const FILE_TYPES = {
  js: ['fa-brands fa-js', '#e5c04a'], mjs: ['fa-brands fa-js', '#e5c04a'], cjs: ['fa-brands fa-js', '#e5c04a'], jsx: ['fa-brands fa-react', '#38bdf8'],
  ts: ['fa-solid fa-file-code', '#4b8fe0'], tsx: ['fa-brands fa-react', '#4b8fe0'], json: ['fa-solid fa-file-code', '#f2b155'],
  md: ['fa-brands fa-markdown', '#a78bfa'], markdown: ['fa-brands fa-markdown', '#a78bfa'],
  css: ['fa-brands fa-css3-alt', '#38bdf8'], scss: ['fa-brands fa-sass', '#e070a8'], sass: ['fa-brands fa-sass', '#e070a8'], less: ['fa-brands fa-less', '#5b8fd0'],
  html: ['fa-brands fa-html5', '#f0884a'], htm: ['fa-brands fa-html5', '#f0884a'], xml: ['fa-solid fa-file-code', '#f0884a'], svg: ['fa-solid fa-file-image', '#f0b44a'],
  vue: ['fa-brands fa-vuejs', '#42b883'], py: ['fa-brands fa-python', '#5a9fd4'], java: ['fa-brands fa-java', '#e07a4f'], go: ['fa-brands fa-golang', '#29beb0'],
  rs: ['fa-brands fa-rust', '#e0855a'], php: ['fa-brands fa-php', '#8892d8'], swift: ['fa-brands fa-swift', '#f07a4a'], dart: ['fa-solid fa-file-code', '#3cb4e6'],
  cs: ['fa-solid fa-hashtag', '#9b7be6'], c: ['fa-solid fa-c', '#6b9be0'], h: ['fa-solid fa-c', '#8a9bb0'], cpp: ['fa-solid fa-file-code', '#6b9be0'],
  kt: ['fa-solid fa-file-code', '#a97bff'], rb: ['fa-solid fa-gem', '#e05555'], gd: ['fa-solid fa-gamepad', '#6aa0d8'],
  sh: ['fa-solid fa-terminal', '#7fc47f'], bash: ['fa-solid fa-terminal', '#7fc47f'], ps1: ['fa-solid fa-terminal', '#5a8fe6'], bat: ['fa-solid fa-terminal', '#9aa3ad'], cmd: ['fa-solid fa-terminal', '#9aa3ad'],
  yml: ['fa-solid fa-sliders', '#e07a8a'], yaml: ['fa-solid fa-sliders', '#e07a8a'], toml: ['fa-solid fa-sliders', '#c6a080'], ini: ['fa-solid fa-sliders', '#9aa3ad'],
  conf: ['fa-solid fa-sliders', '#9aa3ad'], config: ['fa-solid fa-sliders', '#9aa3ad'], env: ['fa-solid fa-key', '#e5c04a'], htaccess: ['fa-solid fa-shield-halved', '#9aa3ad'],
  sql: ['fa-solid fa-database', '#f0a640'], db: ['fa-solid fa-database', '#f0a640'], sqlite: ['fa-solid fa-database', '#f0a640'],
  xlsx: ['fa-solid fa-file-excel', '#3fae6a'], xls: ['fa-solid fa-file-excel', '#3fae6a'], csv: ['fa-solid fa-file-csv', '#3fae6a'],
  docx: ['fa-solid fa-file-word', '#4b84e0'], doc: ['fa-solid fa-file-word', '#4b84e0'], pptx: ['fa-solid fa-file-powerpoint', '#e0703f'], pdf: ['fa-solid fa-file-pdf', '#e05555'],
  png: ['fa-solid fa-file-image', '#3fbfa0'], jpg: ['fa-solid fa-file-image', '#3fbfa0'], jpeg: ['fa-solid fa-file-image', '#3fbfa0'], gif: ['fa-solid fa-file-image', '#3fbfa0'],
  webp: ['fa-solid fa-file-image', '#3fbfa0'], ico: ['fa-solid fa-file-image', '#3fbfa0'], bmp: ['fa-solid fa-file-image', '#3fbfa0'], avif: ['fa-solid fa-file-image', '#3fbfa0'],
  txt: ['fa-solid fa-file-lines', '#9aa3ad'], log: ['fa-solid fa-file-lines', '#9aa3ad'], lock: ['fa-solid fa-lock', '#8a8f98'],
  zip: ['fa-solid fa-file-zipper', '#b8925a'], rar: ['fa-solid fa-file-zipper', '#b8925a'], '7z': ['fa-solid fa-file-zipper', '#b8925a'],
  exe: ['fa-brands fa-windows', '#9aa3ad'], dll: ['fa-solid fa-gears', '#9aa3ad'], dockerfile: ['fa-brands fa-docker', '#3b9ce6'],
  gitignore: ['fa-brands fa-git-alt', '#e0703f'], gitattributes: ['fa-brands fa-git-alt', '#e0703f'], npmrc: ['fa-brands fa-npm', '#e05555'],
};
const SPECIAL_FILES = { 'package.json': ['fa-brands fa-node-js', '#7fc47f'], 'package-lock.json': ['fa-brands fa-npm', '#e05555'], 'claude.md': ['fa-solid fa-robot', '#a78bfa'] };
function fileIcon(name) {
  const b = baseName(name).toLowerCase();
  const ext = b === 'dockerfile' ? 'dockerfile' : b.startsWith('.env') ? 'env' : b.startsWith('.') && !b.slice(1).includes('.') ? b.slice(1) : (b.includes('.') ? b.split('.').pop() : '');
  const [icon, color] = SPECIAL_FILES[b] || FILE_TYPES[ext] || ['fa-regular fa-file', '#8e95a0'];
  return `<i class="fic ${icon}" style="--c:${color}" aria-hidden="true"></i>`;
}
