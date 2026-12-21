// VoxStorm — the HTTP client for Claude and Codex (served by agentlink.js; the client is httpclient.js).
// The agent uses the user's saved requests and {{variables}} by name. Secret variables and saved
// passwords / tokens are filled in by VoxStorm, are never shown to the agent and are blanked out of the
// response. A session's first request to each server is asked about; one that carries a secret is asked
// about separately, because it hands the secret to that server.
const I18N = require('../i18n/i18n.js'); const __ = I18N.t;

const SECRET_HEADER = /authorization|cookie|token|secret|api-?key|password/i;

module.exports = function agentHttp({ getHttp, askOnce, sessionInfo, winFor, clip, MAX_TEXT }) {
  const str = d => ({ type: 'string', description: d });
  const num = d => ({ type: 'number', description: d });
  const bool = d => ({ type: 'boolean', description: d });
  const map = d => ({ type: 'object', description: d, additionalProperties: { type: ['string', 'number', 'boolean'] } });
  const S = (description, props, required) => ({ description, inputSchema: { type: 'object', properties: props, required, additionalProperties: false } });
  const REQ = () => ({
    method: str(__('HTTP yöntemi (varsayılan GET; gövde verilirse POST)')),
    url: str(__('Adres; {{değişken}} kullanılabilir, ör. {{base_url}}/users')),
    headers: map(__('İstek başlıkları; değerlerde {{değişken}} kullanılabilir')),
    query: map(__('Adrese eklenecek sorgu parametreleri')),
    body: { type: ['string', 'object', 'array'], description: __('İstek gövdesi: nesne ya da dizi JSON olarak gönderilir, metin olduğu gibi') },
    body_type: { type: 'string', enum: ['json', 'text', 'form'], description: __('Gövde türü (varsayılan: json; form: body nesnesi x-www-form-urlencoded olur)') },
    bearer: str(__('İsteğe bağlı: Bearer belirteci; gizli değer yazmak yerine {{değişken}} kullan')),
  });
  const tools = () => [
    ['http_list', S(__('Kullanıcının VoxStorm’daki API modunda kayıtlı HTTP isteklerini (klasör/ad, yöntem, adres) ve ortamlarını (değişken adları; gizli olanların değeri verilmez) listeler.'), { text: str(__('İsteğe bağlı: ad ya da adres içinde aranacak metin')) }, [])],
    ['http_send', S(__('VoxStorm üzerinden bir HTTP isteği gönderir ve yanıtı döndürür: kayıtlı bir istek (request) ya da kendi verdiğin adres. {{değişken}}ler seçili ortamdan VoxStorm tarafından doldurulur; gizli değerler sana gösterilmez. Bir sunucuya bu oturumdaki ilk istekte kullanıcıya sorulur. İstek kullanıcının API modundaki geçmişinde görünür. Kayıtlı bir isteği denerken ya da API test ederken curl yerine bunu kullan.'), {
      request: str(__('Kayıtlı isteğin kimliği, adı ya da klasör/adı; diğer alanlar verilirse onun üzerine yazılır')), ...REQ(),
      environment: str(__('İsteğe bağlı: ortamın adı (varsayılan: kullanıcının seçili ortamı)')),
      follow_redirects: bool(__('Yönlendirmeleri izle (varsayılan true)')), timeout_sec: num(__('Zaman aşımı (varsayılan 60, en çok 900)')),
      show: bool(__('true: isteği ve yanıtını kullanıcıya API modunda aç')),
    }, [])],
    ['http_save_request', S(__('Bir HTTP isteğini kullanıcının API modundaki koleksiyonlarına kaydeder; aynı klasörde aynı adda istek varsa günceller. Belirteç ve parolaları açık yazma, {{değişken}} kullan.'), { name: str(__('İsteğin adı')), folder: str(__('Koleksiyon / klasör, ör. “Mağaza API/Siparişler”; yoksa oluşturulur')), ...REQ() }, ['name', 'folder', 'url'])],
    ['http_set_variable', S(__('Bir ortamda değişken oluşturur ya da değerini değiştirir (ör. base_url). Gizli değişkenler buradan değiştirilemez; onları kullanıcı girer.'), { name: str(__('Değişkenin adı')), value: str(__('Değeri')), environment: str(__('İsteğe bağlı: ortamın adı; yoksa oluşturulur (varsayılan: seçili ortam)')) }, ['name', 'value'])],
  ].map(([name, def]) => ({ name, ...def }));

  const low = s => String(s || '').trim().toLocaleLowerCase('tr');
  function findReq(q) {
    const C = getHttp(), all = C.items().filter(i => i.type === 'req'), k = low(q);
    const hit = all.filter(i => i.id === q || low(C.pathOf(i.id)) === k), l = hit.length ? hit : all.filter(i => low(i.name) === k);
    if (!l.length) throw new Error(__('Kayıtlı istek bulunamadı: {name}. http_list ile bak.', { name: q }));
    if (l.length > 1) throw new Error(__('Bu adda birden fazla istek var; kimliğini ver: {list}', { list: l.map(i => `${C.pathOf(i.id)} (${i.id})`).join(', ') }));
    return l[0];
  }
  function envId(name) {
    const C = getHttp(); if (!name) return C.activeEnv();
    const e = C.envs().find(x => x.id === name || low(x.name) === low(name));
    if (!e) throw new Error(__('Ortam bulunamadı: {name}', { name }));
    return e.id;
  }
  // the agent's fields over a saved request (or an empty one)
  function merge(a, base) {
    const C = getHttp(), r = C.clean(base ? JSON.parse(JSON.stringify(base)) : {});
    if (a.url) { r.url = String(a.url); r.params = []; }
    if (a.query && typeof a.query === 'object') {
      const add = Object.entries(a.query).map(([k, v]) => encodeURIComponent(k) + '=' + (/^\{\{[^{}]+\}\}$/.test(v) ? v : encodeURIComponent(v))).join('&');
      if (add) r.url += (r.url.includes('?') ? '&' : '?') + add;
    }
    for (const [k, v] of Object.entries(a.headers || {})) { r.headers = r.headers.filter(h => h.k.toLowerCase() !== k.toLowerCase()); r.headers.push({ k, v: String(v), on: true }); }
    if (a.body != null) {
      const obj = typeof a.body === 'object', type = a.body_type || (obj ? 'json' : /^\s*[[{]/.test(a.body) ? 'json' : 'text');
      if (type === 'form') r.body = { type, form: obj ? Object.entries(a.body).map(([k, v]) => ({ k, v: String(v), on: true })) : [...new URLSearchParams(a.body)].map(([k, v]) => ({ k, v, on: true })) };
      else r.body = { type, text: obj ? JSON.stringify(a.body, null, 2) : String(a.body), ctype: '' };
      if (!a.method && !base) r.method = 'POST';
    }
    if (a.bearer) r.auth = { type: 'bearer', token: String(a.bearer) };
    if (a.method) r.method = String(a.method);
    if (a.follow_redirects != null) r.opts.redirect = !!a.follow_redirects;
    if (a.timeout_sec) r.opts.timeout = Number(a.timeout_sec);
    return C.clean(r);
  }
  // secrets out of what goes back; also as they look in a URL or a Basic header
  function hide(text, secrets) {
    const forms = new Set();
    for (const s of secrets) if (s && s.length >= 4) { forms.add(s); forms.add(encodeURIComponent(s)); forms.add(JSON.stringify(s).slice(1, -1)); forms.add(Buffer.from(s).toString('base64')); }
    for (const s of [...forms].sort((a, b) => b.length - a.length)) text = text.split(s).join('•••');
    return text;
  }

  const H = {
    http_list(a) {
      const C = getHttp(), q = low(a.text);
      const reqs = C.items().filter(i => i.type === 'req').map(i => ({ id: i.id, name: C.pathOf(i.id), method: i.req.method, url: i.req.url.replace(/([?&]([^=&]+)=)([^&#]*)/g, (m, a, k, v) => (SECRET_HEADER.test(k) && v && !/^\{\{[^{}]+\}\}$/.test(v) ? a + '•••' : m)), auth: i.req.auth.type === 'none' ? undefined : i.req.auth.type, headers: i.req.headers.filter(h => h.on).map(h => (SECRET_HEADER.test(h.k) && !/^\{\{[^{}]+\}\}$/.test(h.v) ? h.k + ': •••' : `${h.k}: ${h.v}`)), body: i.req.body.type === 'none' ? undefined : i.req.body.type, body_preview: i.req.body.text ? clip(i.req.body.text, 300) : undefined }))
        .filter(r => !q || low(r.name + ' ' + r.url).includes(q));
      return clip(JSON.stringify({
        requests: reqs,
        environments: C.envs().map(e => ({ name: e.name, selected: e.id === C.activeEnv() || undefined, variables: e.vars.filter(v => v.on).map(v => (v.secret ? { name: v.k, secret: true } : { name: v.k, value: clip(v.v, 300) })) })),
      }, null, 1), MAX_TEXT);
    },
    async http_send(a, info, ptyId) {
      const C = getHttp(), it = a.request ? findReq(a.request) : null;
      if (!it && !a.url) throw new Error(__('request ya da url ver.'));
      const r = merge(a, it && it.req), env = envId(a.environment), p = C.prepare(r, env);
      const keep = [...p.secrets].some(s => s), origin = p.url.origin;
      const ok = await askOnce(ptyId, `http:${origin}${keep ? ':secret' : ''}`, {
        title: __('{agent} HTTP isteği göndermek istiyor', { agent: info.agent }), icon: 'fa-paper-plane',
        message: __('{agent}, {origin} adresine istek göndermek istiyor.', { agent: info.agent, origin }),
        detail: [__('Oturum: {agent} · {project}', { agent: info.agent, project: info.project }), keep ? __('İstek, kayıtlı gizli değerlerini (parola ya da belirteç) bu sunucuya gönderir; ajan bu değerleri görmez.') : ''].filter(Boolean).join('\n'),
        code: clip(`${r.method} ${hide(p.url.href, p.secrets)}`, 600) + (r.body.text ? '\n\n' + clip(r.body.text, 600) : ''),
        ok: __('Gönder'), cancel: __('Vazgeç'),
      });
      if (!ok) throw new Error(__('Kullanıcı bu isteğe izin vermedi.'));
      const res = await C.run(r, { envId: env, by: info.agent, name: it ? it.name : '', itemId: it ? it.id : '' });
      if (a.show) {
        const w = winFor('http');
        if (w && !w.isDestroyed()) {
          if (!w.isVisible()) w.show(); if (w.isMinimized()) w.restore();
          if (w.webContents.isLoading()) await new Promise(ok2 => w.webContents.once('did-finish-load', ok2));
          await w.webContents.executeJavaScript(`window.httpMode && window.httpMode.agentOpen(${JSON.stringify({ req: r, res, name: it ? it.name : '', itemId: it ? it.id : '' })})`, true).catch(() => {});
        }
      }
      if (res.error) return { text: hide(__('İstek başarısız: {msg}', { msg: res.error }), res.secrets), isError: true };
      const head = `HTTP ${res.status} ${res.statusText || ''} · ${res.ms} ms · ${res.size} B` + (res.hops.length ? '\n' + res.hops.map(h => `${h.status} → ${h.url}`).join('\n') : '');
      const heads = res.headers.map(([k, v]) => (/^set-cookie$/i.test(k) ? `${k}: ${v.replace(/=[^;]*/, '=•••')}` : `${k}: ${v}`)).join('\n');
      const body = res.text == null ? __('(ikili yanıt: {type}, {n} bayt)', { type: res.type || '?', n: res.size }) : res.text || __('(boş yanıt)');
      return { text: clip(hide(`${head}\n\n${heads}\n\n${body}`, res.secrets), MAX_TEXT), isError: false };
    },
    http_save_request(a, info) {
      const C = getHttp(), name = String(a.name || '').trim(); if (!name || !a.url) throw new Error(__('name ve url gerekli.'));
      const parent = C.folderAt(a.folder || info.agent), old = C.items().find(i => i.type === 'req' && i.parent === parent && low(i.name) === low(name));
      // what the agent did not give stays as it was
      const it = C.saveItem({ id: old && old.id, type: 'req', name, parent, req: merge(a, old && old.req), by: old ? old.by : info.agent });
      return old ? __('İstek güncellendi: {name}', { name: C.pathOf(it.id) }) : __('İstek kaydedildi: {name}', { name: C.pathOf(it.id) });
    },
    http_set_variable(a) {
      const C = getHttp(), k = String(a.name || '').trim(); if (!k) throw new Error(__('Değişken adı boş.'));
      const want = a.environment ? C.envs().find(x => low(x.name) === low(a.environment)) : C.envs().find(x => x.id === C.activeEnv());
      const e = want || C.saveEnv({ name: a.environment || __('Varsayılan'), vars: [] });
      const v = e.vars.find(x => x.k === k);
      if (v && v.secret) throw new Error(__('“{name}” gizli bir değişken; değerini yalnızca kullanıcı değiştirebilir.', { name: k }));
      C.saveEnv({ id: e.id, vars: v ? e.vars.map(x => (x === v ? { ...x, v: String(a.value) } : x)) : [...e.vars, { k, v: String(a.value), on: true }] });
      return __('{name} değişkeni “{env}” ortamına yazıldı.', { name: k, env: e.name });
    },
  };
  return {
    tools,
    has: name => Object.prototype.hasOwnProperty.call(H, name),
    call: (name, a, ptyId) => H[name](a || {}, sessionInfo(ptyId), ptyId),
  };
};
