// VoxStorm — query history and saved queries for Claude and Codex (served by agentlink.js next to db_query).
// Storage is dbhistory.js. Same rules as the other DB tools: connections are named by id or name only, host /
// user / password never reach the agent. run_saved_query runs through db_query's own path (dbQuery in
// agentlink.js): first-use authorization, read-only connections, danger questions, history.
// Entries of connections closed to agents (aiAccess 'deny') are never shown.
const I18N = require('../i18n/i18n.js'); const __ = I18N.t;

module.exports = function agentDbQueries({ getDb, find, authorize, sessionInfo, dbQuery, clip, MAX_TEXT }) {
  const str = d => ({ type: 'string', description: d });
  const num = d => ({ type: 'number', description: d });
  const S = (description, props, required) => ({ description, inputSchema: { type: 'object', properties: props, required, additionalProperties: false } });
  const CONN = str(__('list_connections’taki id ya da ad'));
  const tools = () => [
    ['list_saved_queries', S(__('Kullanıcının VoxStorm’da kayıtlı sorgularını listeler: kimlik, ad, klasör, bağlı olduğu bağlantının adı ve veritabanı, :ad biçimindeki parametreleri ve SQL’in başı. Çalıştırmak için run_saved_query kullan.'), {
      folder: str(__('İsteğe bağlı: yalnızca bu klasör (ve alt klasörleri)')),
      text: str(__('İsteğe bağlı: ad, klasör ya da SQL içinde aranacak metin')),
    }, [])],
    ['run_saved_query', S(__('Kayıtlı bir sorguyu çalıştırır; db_query ile aynı kurallar geçerlidir (ilk kullanımda kullanıcı onayı, salt okunur bağlantılar, silme içeren ifadeler için onay). Bağlantı ve veritabanı verilmezse sorgunun kayıtlı olduğu bağlantı kullanılır. SQL’deki :ad parametreleri params ile verilir ve sürücüye uygun, kaçışlı değişmezler olarak yerleştirilir (metin, sayı, true/false, null); eksik parametre varsa sorgu çalışmaz.'), {
      query: str(__('Kayıtlı sorgunun kimliği ya da adı (klasör/ad da olur)')),
      connection: str(__('İsteğe bağlı: başka bir bağlantı (list_connections’taki id ya da ad)')),
      database: str(__('İsteğe bağlı: kullanılacak veritabanı')),
      params: { type: 'object', description: __('İsteğe bağlı: :ad parametrelerinin değerleri, ör. {"musteri_id": 42, "durum": "aktif"}'), additionalProperties: { type: ['string', 'number', 'boolean', 'null'] } },
      max_rows: num(__('Sonuç kümesi başına döndürülecek en çok satır (varsayılan 200, en çok 5000)')),
      timeout_sec: num(__('Zaman aşımı (varsayılan 120, en çok 900)')),
    }, ['query'])],
    ['save_query', S(__('Bir SQL sorgusunu kullanıcının VoxStorm’daki kayıtlı sorgularına ekler (DB modunda “Kayıtlı” listesinde, senin kaydettiğin işaretiyle görünür). Aynı adda bir sorgu varsa üzerine yazılır; kopya oluşturmamak için var olanı güncellerken aynı adı kullan. Tekrar kullanılabilecek, kullanıcı için yararlı sorguları kaydet; :ad biçiminde parametre kullanabilirsin.'), {
      name: str(__('Sorgunun adı')),
      sql: str(__('Kaydedilecek SQL')),
      folder: str(__('İsteğe bağlı: klasör (alt klasör için “Raporlar/Aylık” gibi)')),
      connection: str(__('İsteğe bağlı: sorgunun bağlanacağı bağlantı (list_connections’taki id ya da ad)')),
      database: str(__('İsteğe bağlı: veritabanı')),
    }, ['name', 'sql'])],
    ['query_history', S(__('VoxStorm’da çalıştırılmış sorguların geçmişini döndürür (en yeniler önce): zaman, bağlantı adı, veritabanı, kaynak (kullanıcı ya da ajan), süre, satır sayısı, hata ve SQL.'), {
      connection: str(__('İsteğe bağlı: yalnızca bu bağlantı (id ya da ad)')),
      database: str(__('İsteğe bağlı: yalnızca bu veritabanı')),
      text: str(__('İsteğe bağlı: SQL içinde aranacak metin')),
      limit: num(__('En çok kaç kayıt (varsayılan 20, en çok 200)')),
    }, [])],
  ].map(([name, def]) => ({ name, ...def }));

  const H0 = () => getDb().history;
  const visible = () => new Map(getDb().agentList().map(c => [c.id, c]));

  const H = {
    list_saved_queries(a) {
      const vis = visible(), hist = H0();
      const folder = String(a.folder || '').trim().replace(/^\/+|\/+$/g, '').toLocaleLowerCase('tr');
      const text = String(a.text || '').trim().toLocaleLowerCase('tr');
      const items = hist.saved().filter(q => {
        const f = (q.folder || '').toLocaleLowerCase('tr');
        if (folder && f !== folder && !f.startsWith(folder + '/')) return false;
        return !text || (q.name + ' ' + (q.folder || '') + ' ' + q.sql).toLocaleLowerCase('tr').includes(text);
      }).map(q => {
        const c = q.connId ? vis.get(q.connId) : null;
        const params = hist.paramNames(q.sql, hist.typeOf(q.connId) || 'mysql');
        return {
          id: q.id, name: q.name, folder: q.folder || undefined,
          connection: c ? c.name : q.connId ? __('(ajanlara kapalı ya da silinmiş bağlantı)') : undefined,
          database: q.db || undefined, params: params.length ? params : undefined,
          saved_by: q.by || undefined, sql_preview: clip(q.sql, 300),
        };
      });
      if (!items.length) return __('Kayıtlı sorgu yok.');
      return clip(JSON.stringify(items, null, 1), MAX_TEXT);
    },
    async run_saved_query(a, info, ptyId) {
      const hist = H0();
      const q = hist.findSaved(a.query);
      if (!q) throw new Error(__('“{name}” adında kayıtlı bir sorgu bulunamadı. list_saved_queries ile kayıtlı sorgulara bak.', { name: String(a.query || '') }));
      const list = getDb().agentList();
      let c;
      if (a.connection) c = find(list, a.connection, 'db');
      else {
        if (!q.connId) throw new Error(__('Bu sorgu bir bağlantıya bağlı değil; connection ver.'));
        c = list.find(x => x.id === q.connId);
        if (!c) throw new Error(__('Sorgunun bağlı olduğu bağlantı ajanlara kapalı ya da silinmiş; connection ile başka bir bağlantı ver.'));
      }
      const sql = hist.substitute(q.sql, a.params, hist.typeOf(c.id));
      const db = a.database ? String(a.database) : (!a.connection || c.id === q.connId ? q.db || '' : '');
      return dbQuery(c, sql, { ...a, database: db }, ptyId);
    },
    async save_query(a, info, ptyId) {
      const name = String(a.name || '').trim();
      const sql = String(a.sql || '');
      if (!name) throw new Error(__('Sorgunun adı boş.'));
      if (!sql.trim()) throw new Error(__('Sorgu boş.'));
      let c = null;
      if (a.connection) {
        c = find(getDb().agentList(), a.connection, 'db');
        if (!(await authorize('db', c, ptyId, sql))) throw new Error(__('Kullanıcı “{name}” bağlantısının kullanılmasına izin vermedi.', { name: c.name }));
      }
      const hist = H0();
      // left out: an overwritten query keeps its folder, connection and database
      const r = hist.save({ name, sql, folder: a.folder == null ? undefined : String(a.folder), connId: c ? c.id : undefined, db: a.database == null ? undefined : String(a.database), by: info.agent }, { byName: true });
      hist.changed('saved', { by: info.agent, name: r.item.name, updated: r.updated });
      return r.updated
        ? __('“{name}” kayıtlı sorgusu güncellendi (kimlik {id}).', { name: r.item.name, id: r.item.id })
        : __('“{name}” kayıtlı sorgulara eklendi (kimlik {id}).', { name: r.item.name, id: r.item.id });
    },
    query_history(a) {
      const vis = visible(), list = [...vis.values()];
      const f = { connIds: new Set(vis.keys()), text: a.text, db: a.database ? String(a.database) : '', limit: Math.max(1, Math.min(200, Number(a.limit) || 20)) };
      if (a.connection) f.connId = find(list, a.connection, 'db').id;
      const items = H0().query(f).map(h => ({
        id: h.id, time: new Date(h.at).toISOString(), connection: (vis.get(h.connId) || {}).name, database: h.db || undefined,
        source: h.source || __('Kullanıcı'), ok: h.ok, cancelled: h.cancelled || undefined, ms: h.ms,
        rows: h.rows, affected: h.affected, error: h.error, sql: clip(h.sql, 2000),
      }));
      if (!items.length) return __('Geçmişte eşleşen sorgu yok.');
      return clip(JSON.stringify(items, null, 1), MAX_TEXT);
    },
  };
  return {
    tools,
    has: name => Object.prototype.hasOwnProperty.call(H, name),
    call: (name, a, ptyId) => H[name](a || {}, sessionInfo(ptyId), ptyId),
  };
};
