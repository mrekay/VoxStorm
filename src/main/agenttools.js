// VoxStorm — the workspace tools Claude Code and Codex sessions get through VoxStorm's MCP server
// (agentlink.js serves them next to the SSH / DB tools). Most of them act in a window: the main process
// calls window.agentApi.<fn> there (src/renderer/agentapi.js) and returns its answer. Anything that asks
// the user does so in VoxStorm's own dialogs, never in a system message box.
const path = require('path');
const fs = require('fs');
const I18N = require('../i18n/i18n.js'); const __ = I18N.t;
const GB = require('./gitblame'); // git blame / file history (read-only)

const S = (description, properties = {}, required = []) => ({ description, inputSchema: { type: 'object', properties, required, additionalProperties: false } });
const str = d => ({ type: 'string', description: d });
const num = d => ({ type: 'number', description: d });
const bool = d => ({ type: 'boolean', description: d });

// built on each call: the descriptions follow the interface language
const tools = () => [
  ['show_file', S(__('Bir dosyayı kullanıcının önüne getirir: VoxStorm penceresi öne gelir, IDE moduna geçer, dosya soldaki dosya ağacında senin adınla yanıp sönerek işaretlenir ve (open_tab false değilse) editörde sekme olarak açılır, istenirse bir satıra gidilir. Kullanıcı bir dosyanın nerede olduğunu sorduğunda, bir dosyayı görmek istediğinde ya da değiştirdiğin bir yeri göstermek istediğinde kullan. Dosya VoxStorm’a eklenmiş projelerden birinin içinde olmalı. Göreli yol oturumun klasörüne göre çözülür.'), {
    path: str(__('Dosyanın tam yolu ya da oturum klasörüne göre göreli yolu')),
    line: num(__('İsteğe bağlı: gidilecek satır (1’den başlar)')),
    open_tab: bool(__('Varsayılan true: dosya editörde sekme olarak da açılır. false: yalnızca dosya ağacında yeri gösterilir (işaretlenir).')),
    preview: bool(__('İsteğe bağlı: true ise HTML dosyası IDE’nin önizlemesinde (sayfa olarak, dosyalar değişince kendiliğinden yenilenir), Markdown dosyası biçimlendirilmiş görünümde açılır. Bir sayfa yaptığında ya da değiştirdiğinde kullanıcıya göstermek için kullan.')),
  }, ['path'])],
  ['highlight_lines', S(__('Bir dosyada bir ya da birkaç satır aralığını VoxStorm IDE’de renkli işaretler ve her aralığın altına senin notunu yazar (kod incelemesi gibi: "şu üç yere bak"). Bir önceki işaretleme kalkar; kullanıcı notlardaki × ile de kaldırabilir. Dosya bir proje içinde olmalı.'), {
    path: str(__('Dosyanın tam yolu ya da oturum klasörüne göre göreli yolu')),
    ranges: { type: 'array', description: __('İşaretlenecek yerler (en çok 30)'), items: { type: 'object', properties: { line: num(__('Başlangıç satırı (1’den başlar)')), end_line: num(__('İsteğe bağlı: bitiş satırı')), note: str(__('İsteğe bağlı: bu yer için kısa not')) }, required: ['line'], additionalProperties: false } },
  }, ['path', 'ranges'])],
  ['get_editor_state', S(__('VoxStorm IDE’de kullanıcının o an baktığı şeyi döndürür: proje, açık dosya, imlecin satırı/sütunu, seçili metin, açık sekmeler ve kaydedilmemiş dosyalar. Kullanıcı "şuna bak", "seçtiğim yer" dediğinde ya da bir dosyayı değiştirmeden önce (kaydedilmemiş değişikliklerin üstüne yazmamak için) kullan.'))],
  ['show_diff', S(__('VoxStorm’un git penceresini açar ve projedeki değişiklikleri gösterir; path verilirse o dosyanın farkı seçili gelir. ask true ise farkın üstünde "Kabul et / Geri al" çubuğu çıkar ve kullanıcının cevabını beklersin (accepted / rejected / dismissed). rejected gelirse değişikliği geri almak senin işin.'), {
    path: str(__('İsteğe bağlı: farkı gösterilecek dosya (tam ya da göreli yol)')),
    ask: bool(__('true: kullanıcıya kabul / geri al diye sor ve cevabı bekle')),
    message: str(__('İsteğe bağlı: çubukta görünecek kısa soru / açıklama')),
  })],
  ['ask_user', S(__('Kullanıcıya VoxStorm’un kendi penceresinde soru sorar ve cevabı bekler (pencere arkadaysa öne gelir, bildirim gider). Seçenek verirsen kullanıcı birini (multi ile birkaçını) seçer; allow_text ile kendi cevabını da yazabilir. Seçenek yoksa yazılı cevap ister; allow_text false ise Evet / Hayır sorar. Kullanıcı cevap vermeden kapatırsa answered false döner.'), {
    question: str(__('Soru')),
    detail: str(__('İsteğe bağlı: açıklama')),
    options: { type: 'array', description: __('İsteğe bağlı: seçenekler (en çok 12)'), items: { type: 'object', properties: { label: str(__('Seçenek')), description: str(__('İsteğe bağlı: kısa açıklama')) }, required: ['label'], additionalProperties: false } },
    multi: bool(__('true: birden fazla seçenek seçilebilir')),
    allow_text: bool(__('Seçeneklerle birlikte serbest metin kutusu da göster (seçenek yoksa false: Evet / Hayır sorusu)')),
  }, ['question'])],
  ['notify_user', S(__('Kullanıcıya masaüstü bildirimi gönderir (ör. "APK hazır", "testler geçti"); bildirime tıklanınca VoxStorm bu oturumun sekmesine gider. Uzun süren bir iş bittiğinde ya da kullanıcının dikkati gerektiğinde kullan; her küçük adımda kullanma.'), {
    title: str(__('Kısa başlık')), message: str(__('İsteğe bağlı: bir iki cümlelik açıklama')),
  }, ['title'])],
  ['list_terminals', S(__('VoxStorm’da açık terminal sekmelerini listeler: Claude / Codex oturumları ve kabuk terminalleri (id, başlık, proje, durum). Senin kendi sekmen "you": true ile işaretlidir.'))],
  ['read_terminal', S(__('VoxStorm’daki bir terminal sekmesinin son satırlarını okur (ör. kullanıcının çalıştırdığı sunucunun hatası, başka bir oturumun çıktısı).'), {
    terminal: str(__('list_terminals’taki id ya da başlık')), lines: num(__('Son kaç satır (varsayılan 200, en çok 3000)')),
  }, ['terminal'])],
  ['run_in_terminal', S(__('Bir komutu VoxStorm’da görünür yeni bir terminal sekmesinde başlatır (npm run dev, gradlew assembleDebug, docker compose up…). Kullanıcı çıktıyı canlı izler; sen read_terminal ile okursun. Uzun süren ya da kullanıcının görmesi gereken işler için kendi kabuğun yerine bunu kullan. Terminal projenin klasöründe açılır.'), {
    command: str(__('Çalışacak komut')), title: str(__('İsteğe bağlı: sekme başlığı')), cwd: str(__('İsteğe bağlı: proje klasörü (varsayılan: bu oturumun projesi)')),
  }, ['command'])],
  ['send_to_session', S(__('VoxStorm’da açık başka bir Claude / Codex oturumuna mesaj gönderir (o oturuma kullanıcı yazmış gibi). İki oturum birlikte çalışırken (ör. biri backend, biri frontend) haberleşmek için. İlk seferde kullanıcıdan onay istenir.'), {
    target: str(__('list_terminals’taki id ya da başlık')), message: str(__('Gönderilecek mesaj')),
  }, ['target', 'message'])],
  ['docker_list', S(__('Bu bilgisayardaki Docker konteynerlerini listeler (ad, imaj, durum, portlar, compose projesi).'))],
  ['docker_logs', S(__('Bu bilgisayardaki bir Docker konteynerinin son loglarını döndürür.'), {
    container: str(__('Konteyner adı ya da kimliği')), tail: num(__('Son kaç satır (varsayılan 200, en çok 5000)')),
  }, ['container'])],
  ['docker_action', S(__('Bu bilgisayardaki bir Docker konteynerini başlatır, durdurur ya da yeniden başlatır. Kullanıcıya onay sorulur.'), {
    container: str(__('Konteyner adı ya da kimliği')), action: { type: 'string', enum: ['start', 'stop', 'restart'], description: 'start | stop | restart' },
  }, ['container', 'action'])],
  ['list_plugin_tools', S(__('VoxStorm eklentilerinin sana sunduğu araçları listeler (eklenti kimliği, araç adı, açıklama, parametre şeması). call_plugin_tool ile çağrılır.'))],
  ['call_plugin_tool', S(__('Bir VoxStorm eklentisinin aracını çağırır ve sonucunu döndürür.'), {
    plugin: str(__('Eklenti kimliği (list_plugin_tools’taki "plugin")')), tool: str(__('Araç adı')), args: { type: 'object', description: __('Aracın parametreleri') },
  }, ['plugin', 'tool'])],
  ['get_theme', S(__('VoxStorm’un şu anki arayüz temasını (on temel renk, koyu/açık, pencere ve panel resimleri, terminal renkleri), renk alanlarının ne işe yaradığını ve kullanıcının özel temalarını döndürür. save_theme’den önce bak.'))],
  ['save_theme', S(__('VoxStorm için bir arayüz teması kaydeder ve hemen uygular (kullanıcı Tema menüsünden geri dönebilir ya da düzenleyebilir). Aynı adda bir tema varsa onun yerine geçer: tema bu çağrıda verilenlerden oluşur, verilmeyen resimler kaldırılır. On temel renk verilir (#rrggbb); ara tonları VoxStorm hesaplar. Yazı ile zemin arasında okunur kontrast bırak. İstersen yerel bir resmi tüm pencerenin (image_path) ya da yalnızca yan panellerin, terminalin, kod editörünün (panel_images) arka planı yapabilirsin; Claude Code konsolunun yazı renkleri için term_colors ve ansi.'), {
    name: str(__('Temanın adı')),
    dark: bool(__('Koyu tema mı (false: açık)')),
    colors: { type: 'object', description: __('Renkler: bg, surface, fg, muted, accent, warn, ok, danger, termBg, termFg (hepsi #rrggbb). Verilmeyenler varsayılan koyu temadan gelir.'), properties: Object.fromEntries(['bg', 'surface', 'fg', 'muted', 'accent', 'warn', 'ok', 'danger', 'termBg', 'termFg'].map(k => [k, { type: 'string' }])), additionalProperties: false },
    image_path: str(__('İsteğe bağlı: arka plan resmi olacak yerel dosyanın tam yolu (png, jpg, webp…)')),
    image_show: num(__('Resmin görünürlüğü, yüzde (5–90, varsayılan 35)')),
    image_blur: num(__('Resmin bulanıklığı, piksel (0–30, varsayılan 0)')),
    popup_opacity: num(__('Açılan pencerelerin (ayarlar, diyaloglar, menüler, bildirimler) opaklığı, yüzde (50–100, varsayılan 100: tam opak, arkadaki resim görünmez)')),
    panel_images: { type: 'object', description: __('İsteğe bağlı: yalnızca bir panelin arkasına resim. Anahtarlar: side (yan paneller), term (terminal), editor (kod editörü); her biri { path: yerel tam yol, show: 5–90, blur: 0–30 }. Tüm pencere resminden (image_path) bağımsızdır.'), additionalProperties: false,
      properties: Object.fromEntries(['side', 'term', 'editor'].map(k => [k, { type: ['object', 'null'], properties: { path: { type: 'string' }, show: { type: 'number' }, blur: { type: 'number' } } }])) },
    term_colors: { type: 'string', enum: ['theme', 'windows'], description: __('Terminal yazı renkleri: "theme" — Claude Code konsolu termFg ve ansi renklerini kullanır; "windows" — Windows Terminal renkleri (termFg ve ansi kullanılmaz). Konsol yazı rengini değiştirmek istiyorsan "theme" ver.') },
    ansi: { type: 'object', description: __('İsteğe bağlı: terminalin 16 rengi (#rrggbb): black, red, green, yellow, blue, magenta, cyan, white ve bright… sürümleri. Yalnızca term_colors "theme" iken kullanılır.'), additionalProperties: false,
      properties: Object.fromEntries(['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white', 'brightBlack', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta', 'brightCyan', 'brightWhite'].map(k => [k, { type: 'string' }])) },
  }, ['name', 'colors'])],
  ['delete_theme', S(__('Kullanıcının kendi temalarından birini siler (id ya da ad; aynı adda birden çok varsa hepsi). Kullanıcıya VoxStorm’da onay sorulur. Hazır temalar silinmez.'), {
    theme: str(__('Temanın id’si (get_theme’deki custom listesinden) ya da adı')),
  }, ['theme'])],
  // VoxStorm's portable PHP / Python (runtimes.js)
  ['list_runtimes', S(__('VoxStorm’un kendi taşınabilir PHP ve Python sürümlerini listeler: kurulu sürümler, exe yolları, PATH klasörleri, varsayılanlar, makinede ayrıca kurulu olan php / python ve bu sistemde çevrimiçi kurulum yapılabilir mi. PHP ya da Python gerektiğinde makinede aramadan önce buna bak.'))],
  ['install_runtime', S(__('VoxStorm’a taşınabilir bir PHP ya da Python sürümü indirip kurar (VoxStorm’un veri klasörüne; makinede başka hiçbir şey değişmez). Kullanıcıya VoxStorm’da onay sorulur. Kurulan sürüm, VoxStorm’dan sonra açılan terminallerin ve oturumların PATH’ine girer; bu oturumda exe’nin tam yolunu kullan.'), {
    language: { type: 'string', enum: ['php', 'python'], description: 'php | python' },
    version: str(__('İsteğe bağlı: sürüm (ör. "8.4" ya da "3.13.1"); boşsa en yenisi')),
  }, ['language'])],
  ['serve_script', S(__('Bir PHP sayfasını PHP’nin yerleşik sunucusunda (php -S 127.0.0.1:<port>, kök: dosyanın klasörü) VoxStorm’da görünür bir terminal sekmesinde başlatır ve sayfayı IDE önizlemesinde (ya da tarayıcıda) açar; aynı klasör için açık sunucu varsa onu kullanır. .py dosyası terminalde python ile çalıştırılır; .html dosyası ya da klasör için statik sunucu açılır. stop: true sunucuyu durdurur. Dosya VoxStorm’daki bir projenin içinde olmalı.'), {
    path: str(__('Dosyanın (ya da klasörün) tam yolu veya oturum klasörüne göre göreli yolu')),
    open: { type: 'string', enum: ['ide', 'browser', 'none'], description: __('Sayfa nerede açılsın: ide (varsayılan, IDE önizlemesi), browser, none') },
    args: str(__('İsteğe bağlı: .py betiğine verilecek argümanlar')),
    stop: bool(__('true: bu dosyanın klasöründeki sunucuyu durdur')),
  }, ['path'])],
  // git blame / file history of one file (gitblame.js), read-only
  ['git_blame', S(__('Bir dosyanın git blame bilgisini döndürür (diskteki hâline göre): her satır aralığını hangi commit’in, kimin, ne zaman yazdığı ve commit özeti. Ardışık aynı commit satırları tek aralıkta birleşir; commit edilmemiş satırlarda commit null olur. Dosya VoxStorm’daki bir projenin içinde olmalı.'), {
    path: str(__('Dosyanın tam yolu ya da oturum klasörüne göre göreli yolu')),
    start_line: num(__('İsteğe bağlı: başlangıç satırı (1’den başlar)')),
    end_line: num(__('İsteğe bağlı: bitiş satırı')),
  }, ['path'])],
  ['git_file_history', S(__('Bir dosyaya dokunan commitleri yeniden adlandırmaları da izleyerek (git log --follow) en yeniden eskiye döndürür: hash, yazar, tarih, özet, değişiklik türü ve o commit’teki dosya yolu. Dosya VoxStorm’daki bir projenin içinde olmalı.'), {
    path: str(__('Dosyanın tam yolu ya da oturum klasörüne göre göreli yolu')),
    limit: num(__('En çok kaç commit (varsayılan 50, en çok 500)')),
  }, ['path'])],
  ['show_blame', S(__('Bir dosyayı kullanıcının VoxStorm IDE’sinde açar ve git blame (annotate) sütununu açar: her satırın yanında commit, yazar ve tarih görünür. İstenirse bir satıra gidilir.'), {
    path: str(__('Dosyanın tam yolu ya da oturum klasörüne göre göreli yolu')),
    line: num(__('İsteğe bağlı: gidilecek satır (1’den başlar)')),
  }, ['path'])],
  // these need the "SSH / DB for agents" setting (served with the SSH / DB tools)
  ['show_query', S(__('Bir SQL sorgusunu VoxStorm’un DB modunda, kullanıcının önünde bir sorgu sekmesinde açar; salt okunur bir sorguysa (SELECT, WITH, SHOW…) hemen çalıştırır ve sonuç tablo olarak görünür, değilse çalıştırmayı kullanıcıya bırakır. Kullanıcıya bir sonucu göstermek istediğinde db_query yerine bunu kullan.'), {
    connection: str(__('list_connections’taki id ya da ad')), sql: str(__('Sorgu')), database: str(__('İsteğe bağlı: veritabanı')),
  }, ['connection', 'sql']), 'link'],
  ['ssh_upload', S(__('Bu bilgisayardaki bir dosyayı VoxStorm’da kayıtlı bir SSH sunucusuna SFTP ile kopyalar.'), {
    connection: str(__('list_connections’taki id ya da ad')), local_path: str(__('Yerel dosyanın tam yolu')), remote_path: str(__('Sunucudaki hedef yol (dosya adıyla)')),
  }, ['connection', 'local_path', 'remote_path']), 'link'],
  ['ssh_download', S(__('VoxStorm’da kayıtlı bir SSH sunucusundaki bir dosyayı SFTP ile bu bilgisayara indirir.'), {
    connection: str(__('list_connections’taki id ya da ad')), remote_path: str(__('Sunucudaki dosyanın yolu')), local_path: str(__('Yereldeki hedef yol (tam yol, dosya adıyla)')),
  }, ['connection', 'remote_path', 'local_path']), 'link'],
].map(([name, def, group]) => ({ name, group: group || 'work', ...def }));

module.exports = function agentTools({ sessionInfo, winFor, notify, notifyTab, getDocker, getThemes, getRuntimes, getSsh, getSshWatch, getDb, find, authorize, askOnce, clip }) {
  // a call into window.agentApi; front: bring the window forward, attention: flash and notify instead
  async function ui(win, fn, args, { front = false, attention = false, title = '' } = {}) {
    const w = win && !win.isDestroyed() ? win : null;
    if (!w) throw new Error(__('VoxStorm penceresi açık değil.'));
    if (front || attention) { if (!w.isVisible()) w.show(); if (w.isMinimized()) w.restore(); }
    if (front) w.focus();
    if (attention) { w.flashFrame(true); if (!w.isFocused()) notify(title || 'VoxStorm', String(args.question || '')); }
    const wc = w.webContents;
    try {
      if (wc.isLoading()) await new Promise(r => wc.once('did-finish-load', r));
      const r = await wc.executeJavaScript(`window.agentApi[${JSON.stringify(fn)}](${JSON.stringify(args)})`, true);
      if (r && r.error) throw new Error(r.error);
      return r;
    } finally { if (attention && !w.isDestroyed()) w.flashFrame(false); }
  }
  const json = o => JSON.stringify(o, null, 1);
  function filePath(info, p) {
    let fp = String(p || '').trim().replace(/^file:\/\/\/?/i, '');
    if (!fp) throw new Error(__('Dosya yolu boş.'));
    if (!path.isAbsolute(fp)) { if (!info.cwd) throw new Error(__('Göreli yol çözülemedi; tam yolu ver.')); fp = path.resolve(info.cwd, fp); }
    return path.normalize(fp);
  }
  const callerWin = info => info.win;

  const H = {
    async show_file(a, info) {
      const fp = filePath(info, a.path);
      const r = await ui(winFor('ide'), 'showFile', { path: fp, line: Math.max(0, Math.floor(Number(a.line) || 0)), openTab: a.open_tab !== false, preview: a.preview === true ? true : a.preview === false ? false : null, by: info.agent }, { front: true });
      if (r.preview) return __('Dosya VoxStorm IDE’de önizleme olarak açıldı (proje: {project}): {path}', { project: r.project, path: fp });
      const msg = !r.opened
        ? (a.open_tab === false ? '' : __('Bu dosya metin değil; editörde açılmadı. ') ) + __('Dosya VoxStorm IDE’de dosya ağacında gösterildi (proje: {project}): {path}', { project: r.project, path: fp })
        : __('Dosya VoxStorm IDE’de açıldı (proje: {project}): {path}', { project: r.project, path: fp });
      return msg + (a.line && r.opened ? __(' · satır {line}', { line: Math.floor(Number(a.line)) }) : '');
    },
    async highlight_lines(a, info) {
      const fp = filePath(info, a.path);
      const r = await ui(winFor('ide'), 'highlight', { path: fp, ranges: a.ranges, by: info.agent }, { front: true });
      return __('{n} yer işaretlendi: {path}', { n: r.marked, path: fp });
    },
    async get_editor_state() { return json(await ui(winFor('ide'), 'editorState', {})); },
    async show_diff(a, info) {
      const r = await ui(callerWin(info), 'showDiff', { path: a.path ? filePath(info, a.path) : '', cwd: info.cwd, ask: !!a.ask, message: a.message ? String(a.message).slice(0, 300) : '', by: info.agent }, { front: true });
      if (a.ask) return { accepted: __('Kullanıcı değişiklikleri KABUL ETTİ.'), rejected: __('Kullanıcı değişiklikleri REDDETTİ: geri al.'), dismissed: __('Kullanıcı cevap vermeden kapattı.') }[r.answer] || json(r);
      return r.note ? __('Git penceresi açıldı: {note}', { note: r.note }) : __('Git penceresi açıldı.');
    },
    async ask_user(a, info) {
      const r = await ui(callerWin(info), 'askUser', {
        question: a.question, detail: a.detail, options: a.options, multi: !!a.multi, allowText: a.allow_text, by: info.agent, project: info.project,
      }, { attention: true, title: __('{agent} soruyor', { agent: info.agent }) });
      return json(r);
    },
    async notify_user(a, info, ptyId) {
      notifyTab(clip(a.title, 120) || info.agent, clip(a.message, 400), ptyId);
      return __('Bildirim gönderildi.');
    },
    async list_terminals(a, info, ptyId) { return json(await ui(callerWin(info), 'listTerminals', { from: ptyId })); },
    async read_terminal(a, info) {
      const r = await ui(callerWin(info), 'readTerminal', { terminal: a.terminal, lines: a.lines });
      return `# ${r.terminal.title} (${r.terminal.kind}${r.terminal.project ? ', ' + r.terminal.project : ''})\n` + clip(r.text, 100 * 1024);
    },
    async run_in_terminal(a, info, ptyId) {
      if (!String(a.command || '').trim()) throw new Error(__('Komut boş.'));
      const r = await ui(callerWin(info), 'runInTerminal', { command: String(a.command), title: a.title, cwd: a.cwd || info.cwd, from: ptyId, by: info.agent });
      return __('Komut “{title}” sekmesinde başladı (id: {id}). Çıktı için read_terminal kullan.', { title: r.terminal.title, id: r.terminal.id });
    },
    async send_to_session(a, info, ptyId) {
      const r = await ui(callerWin(info), 'sendToSession', { target: a.target, message: a.message, from: ptyId, by: info.agent });
      return __('Mesaj “{title}” oturumuna gönderildi.', { title: r.sentTo.title });
    },
    async docker_list() {
      const r = await getDocker().agent.containers();
      if (r.error) throw new Error(r.error);
      return json(r.items.map(c => ({ name: c.name, id: c.id, image: c.image, state: c.state, status: c.status, ports: c.ports || undefined, compose: c.project ? c.project + '/' + c.service : undefined })));
    },
    async docker_logs(a) {
      const r = await getDocker().agent.logs(String(a.container || ''), a.tail);
      if (r.error) throw new Error(r.error);
      return clip(r.text || __('(log yok)'), 100 * 1024);
    },
    async docker_action(a, info, ptyId) {
      const id = String(a.container || ''), act = String(a.action || '');
      const vars = { agent: info.agent, name: id };
      const message = {
        start: () => __('{agent}, “{name}” konteynerini başlatmak istiyor.', vars),
        stop: () => __('{agent}, “{name}” konteynerini durdurmak istiyor.', vars),
        restart: () => __('{agent}, “{name}” konteynerini yeniden başlatmak istiyor.', vars),
      }[act];
      if (!message) throw new Error(__('Geçersiz işlem.'));
      // the tick remembers the action for every container (start / stop / restart), not just this one
      const ok = await askOnce(ptyId, 'docker:' + act, {
        check: __('Bu oturumda bu tür işlemleri yeniden sorma: konteyner {action}', { action: act }),
        title: __('{agent} onay istiyor', { agent: info.agent }), icon: 'fa-cube', message: message(),
        detail: __('Oturum: {agent} · {project}', { agent: info.agent, project: info.project }), ok: __('İzin ver'), cancel: __('Hayır'),
      });
      if (!ok) throw new Error(__('Kullanıcı izin vermedi.'));
      const r = await getDocker().agent.action(id, act);
      if (r.error) throw new Error(r.error);
      return __('“{name}”: {action} tamam.', { name: id, action: act });
    },
    async list_plugin_tools() {
      const list = await ui(winFor('main'), 'pluginTools', {});
      return list.length ? json(list) : __('Araç sunan bir eklenti yok.');
    },
    async call_plugin_tool(a) {
      const r = await ui(winFor('main'), 'callPluginTool', { plugin: a.plugin, tool: a.tool, args: a.args || {} });
      return typeof r.result === 'string' ? r.result : json(r.result);
    },
    async delete_theme(a, info) {
      const r = await ui(winFor('main'), 'deleteTheme', { theme: a.theme, by: info.agent }, { front: true });
      return __('Silindi: {list}', { list: r.deleted.map(x => `${x.name} (${x.id})`).join(', ') });
    },
    async get_theme() { return json(await ui(winFor('main'), 'getTheme', {})); },
    async save_theme(a, info) {
      let image = null;
      if (a.image_path) { const im = getThemes().importImage(String(a.image_path)); image = { url: im.url, file: im.file, show: a.image_show || 35, blur: a.image_blur || 0 }; }
      let panels;
      if (a.panel_images && typeof a.panel_images === 'object') {
        panels = {};
        for (const k of ['side', 'term', 'editor']) {
          const p = a.panel_images[k];
          if (p && p.path) { const im = getThemes().importImage(String(p.path)); panels[k] = { url: im.url, file: im.file, show: p.show || 35, blur: p.blur || 0 }; }
        }
      }
      const r = await ui(winFor('main'), 'saveTheme', { name: a.name, dark: a.dark, colors: a.colors, popup: a.popup_opacity, image, panels, ansi: a.ansi, termColors: a.term_colors, by: info.agent }, { front: true });
      return __('“{name}” teması kaydedildi ve uygulandı (custom:{id}).', { name: r.name, id: r.id });
    },
    async show_query(a, info, ptyId) {
      const c = find(getDb().agentList(), a.connection, 'db');
      const sql = String(a.sql || '');
      if (!sql.trim()) throw new Error(__('Sorgu boş.'));
      if (!(await authorize('db', c, ptyId, sql))) throw new Error(__('Kullanıcı “{name}” bağlantısının kullanılmasına izin vermedi.', { name: c.name }));
      const r = await ui(winFor('db'), 'showQuery', { connId: c.id, sql, database: a.database ? String(a.database) : '' }, { front: true });
      return r.ran ? __('Sorgu DB modunda açıldı ve çalıştırıldı; sonuç kullanıcının önünde.') : r.note;
    },
    async list_runtimes() { return json(getRuntimes().agentInfo()); },
    async install_runtime(a, info, ptyId) {
      const RT = getRuntimes(), lang = String(a.language || '');
      if (lang !== 'php' && lang !== 'python') throw new Error(__('language php ya da python olmalı.'));
      const want = String(a.version || '').trim();
      const { versions, error } = await RT.online(lang);
      const rel = !want ? versions[0] : versions.find(v => v.version === want) || versions.find(v => v.version.startsWith(want + '.'));
      if (!rel) throw new Error(error || __('Bu sürüm indirilebilecekler arasında yok. Sürümler: {list}', { list: versions.map(v => v.version).join(', ') || '–' }));
      const name = lang === 'php' ? 'PHP' : 'Python';
      const ok = await askOnce(ptyId, 'runtime:' + lang + '@' + rel.version, {
        title: __('{agent} onay istiyor', { agent: info.agent }), icon: 'fa-download',
        message: __('{agent}, VoxStorm’a {name} {version} kurmak istiyor.', { agent: info.agent, name, version: rel.version }),
        detail: __('İndirilip VoxStorm’un veri klasörüne açılır, makinede başka bir şey değişmez. Ayarlar → Çalışma ortamları’ndan kaldırabilirsin.') + '\n' + rel.url,
        ok: __('Kur'), cancel: __('Hayır'),
      });
      if (!ok) throw new Error(__('Kullanıcı izin vermedi.'));
      const r = await RT.install(lang, rel.version);
      return __('{name} {version} kuruldu: {exe}', { name, version: r.version, exe: r.exe }) + (r.info ? '\n' + r.info : '') + '\n' + __('Bu oturumun PATH’inde değil; tam yolu kullan. Yeni açılan terminallerde ve oturumlarda doğrudan çalışır.');
    },
    async serve_script(a, info, ptyId) {
      const fp = filePath(info, a.path), open = ['ide', 'browser', 'none'].includes(a.open) ? a.open : 'ide';
      const r = await ui(winFor('ide'), 'serveScript', { path: fp, open, args: a.args ? String(a.args) : '', stop: !!a.stop, from: ptyId, by: info.agent }, { front: open === 'ide' });
      if (r.stopped) return __('Sunucu durduruldu.');
      if (!r.url) return __('“{title}” sekmesinde çalışıyor (id: {id}). Çıktı için read_terminal kullan.', { title: r.terminal.title, id: r.terminal.id });
      return __('{url} adresinde çalışıyor (terminal: “{title}”, id: {id}){reused}. Hatalar için read_terminal kullan.', { url: r.url, title: r.terminal.title, id: r.terminal.id, reused: r.reused ? __(', zaten açıktı') : '' });
    },
    async git_blame(a, info) {
      const fp = filePath(info, a.path);
      const from = Math.floor(Number(a.start_line) || 0), to = Math.floor(Number(a.end_line) || 0);
      const r = await GB.blame(fp, null, from || to ? { from: from || 1, to: to || from } : null);
      if (!r.repo) throw new Error(__('Bu dosya bir git deposunda değil.'));
      if (r.untracked) return __('Bu dosya git’te takip edilmiyor ya da henüz commit edilmedi: {path}', { path: fp });
      const day = ms => new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z');
      const lines = r.groups.map(g => {
        const c = r.commits[g.h];
        return c.uncommitted ? { from: g.s, to: g.s + g.n - 1, commit: null, summary: __('Henüz commit edilmedi') }
          : { from: g.s, to: g.s + g.n - 1, commit: c.short, author: c.author, date: day(c.at), summary: c.summary };
      });
      return clip(json({ file: r.rel, lines }), 100 * 1024);
    },
    async git_file_history(a, info) {
      const fp = filePath(info, a.path);
      const r = await GB.history(fp, 0, Math.min(500, Math.max(1, Math.floor(Number(a.limit) || 50))));
      if (!r.repo) throw new Error(__('Bu dosya bir git deposunda değil.'));
      if (!r.commits.length) return __('Bu dosyaya dokunan commit yok: {path}', { path: fp });
      return clip(json({ file: r.rel, commits: r.commits.map(c => ({ hash: c.hash, author: c.author, date: new Date(c.at).toISOString().replace(/\.\d+Z$/, 'Z'), subject: c.subject, change: c.status, path: c.path, renamed_from: c.from || undefined })) }), 100 * 1024);
    },
    async show_blame(a, info) {
      const fp = filePath(info, a.path);
      const r = await ui(winFor('ide'), 'showBlame', { path: fp, line: Math.max(0, Math.floor(Number(a.line) || 0)), by: info.agent }, { front: true });
      return __('Dosya VoxStorm IDE’de git blame sütunuyla açıldı (proje: {project}): {path}', { project: r.project, path: fp });
    },
    async ssh_upload(a, info, ptyId) { return sftp('put', a, info, ptyId); },
    async ssh_download(a, info, ptyId) { return sftp('get', a, info, ptyId); },
  };
  async function sftp(op, a, info, ptyId) {
    const h = find(getSsh().agentList(), a.connection, 'ssh');
    const local = String(a.local_path || ''), remote = String(a.remote_path || '');
    if (!path.isAbsolute(local)) throw new Error(__('local_path tam yol olmalı.'));
    if (!remote.trim()) throw new Error(__('remote_path boş.'));
    if (op === 'put' && !fs.existsSync(local)) throw new Error(__('Yerel dosya bulunamadı: {path}', { path: local }));
    const what = op === 'put' ? __('Yükleme: {from} → {to}', { from: local, to: remote }) : __('İndirme: {from} → {to}', { from: remote, to: local });
    if (!(await authorize('ssh', h, ptyId, what))) throw new Error(__('Kullanıcı “{name}” sunucusunun kullanılmasına izin vermedi.', { name: h.name }));
    if (op === 'get') fs.mkdirSync(path.dirname(local), { recursive: true });
    const run = getSshWatch().begin({ host: h, info, cmd: op === 'put' ? `${local} → ${remote}` : `${remote} → ${local}`, kind: op });
    try { await getSsh().agentSftp(h.id, op, local, remote, run.progress); run.end(); }
    catch (e) { run.end({ error: (e && e.message) || e }); throw e; }
    return op === 'put' ? __('Yüklendi: {path}', { path: remote }) : __('İndirildi: {path}', { path: local });
  }

  return {
    tools: linkOn => tools().filter(t => linkOn || t.group !== 'link').map(({ group, ...t }) => t),
    has: name => Object.prototype.hasOwnProperty.call(H, name),
    needsLink: name => (tools().find(t => t.name === name) || {}).group === 'link',
    call: (name, a, ptyId) => H[name](a || {}, sessionInfo(ptyId), ptyId),
  };
};
