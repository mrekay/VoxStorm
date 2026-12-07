// VoxStorm — database backup / restore and scheduled backups for Claude and Codex (served by agentlink.js next to db_query).
// Same rules as the other DB tools: the agent names a connection id or name, VoxStorm connects; host,
// user and password never reach the agent. First use of a connection in a session asks the user
// (authorize). A restore is asked about every time, in VoxStorm's own danger dialog.
const I18N = require('../i18n/i18n.js'); const __ = I18N.t;

module.exports = function agentDbBackup({ getDb, find, authorize, sessionInfo, showBox, confirmKind, clip }) {
  const str = d => ({ type: 'string', description: d });
  const bool = d => ({ type: 'boolean', description: d });
  const S = (description, props, required) => ({ description, inputSchema: { type: 'object', properties: props, required, additionalProperties: false } });
  const CONN = str(__('list_connections’taki id ya da ad'));
  const tools = () => [
    ['db_backup', S(__('VoxStorm’da kayıtlı bir veritabanının yedeğini (SQL dökümü) bu bilgisayara alır: tablolar, veriler, görünümler, yordamlar, tetikleyiciler. Harici araç (mysqldump, pg_dump) gerekmez; satırlar akış halinde yazılır. Dosya yolu, boyutu, tablo ve satır sayısı döner. Bağlantı bu oturumda ilk kez kullanılırken kullanıcıdan onay istenir; yedek almak sunucuda bir şey değiştirmez.'), {
      connection: CONN,
      database: str(__('Yedeklenecek veritabanı (boşsa bağlantının varsayılanı)')),
      tables: { type: 'array', items: { type: 'string' }, description: __('İsteğe bağlı: yalnızca bu tablolar (ad ya da şema.ad); boşsa hepsi') },
      structure_only: bool(__('true: yalnızca yapı, veri yok (varsayılan false)')),
      gzip: bool(__('Varsayılan true: .sql.gz olarak sıkıştır; false: düz .sql')),
      include_objects: bool(__('Varsayılan true: görünümler, yordamlar, fonksiyonlar ve tetikleyiciler de yedeğe girer')),
      output_path: str(__('İsteğe bağlı: dosyanın tam yolu ya da klasörü (varsayılan: VoxStorm’un yedek klasörü, Belgeler içinde “VoxStorm Backups”)')),
    }, ['connection'])],
    ['db_restore', S(__('Bir SQL yedeğini (.sql ya da .sql.gz; VoxStorm yedeği ya da düz SQL dökümü) VoxStorm’da kayıtlı bir veritabanına geri yükler: ifadeler sırayla çalışır, ilk hatada durur ve hatalı ifadeyi döndürür. Her seferinde kullanıcıya VoxStorm’da ayrıca sorulur; reddedilirse ısrar etme. Salt okunur bağlantılarda çalışmaz.'), {
      connection: CONN,
      database: str(__('Hedef veritabanı (boşsa bağlantının varsayılanı)')),
      file: str(__('Yedek dosyasının tam yolu')),
    }, ['connection', 'file'])],
    ['db_backup_schedules', S(__('VoxStorm’daki zamanlanmış (otomatik) veritabanı yedeklerini listeler: bağlantı, veritabanları, sıklık, klasör, saklama kuralı, açık/kapalı, son çalışmanın sonucu ve bir sonraki çalışma zamanı. Zamanlanmış yedekler yalnızca VoxStorm açıkken çalışır; kaçırılan bir çalışma açılışta bir kez yapılır.'), {
      connection: str(__('İsteğe bağlı: yalnızca bu bağlantının zamanlamaları (id ya da ad)')),
    }, [])],
    ['db_backup_schedule_set', S(__('Zamanlanmış bir veritabanı yedeği oluşturur ya da günceller (id verilirse günceller; verilmeyen alanlar değişmez). Kaydetmeden önce kullanıcıya VoxStorm’da onay sorulur; reddedilirse ısrar etme. Saklama kuralı yalnızca bu zamanlamanın kendi klasöründe kendi oluşturduğu dosyaları siler. Parolası kayıtlı olmayan bağlantılarda zamanlama çalışmaz, atlanır.'), {
      id: str(__('Güncellenecek zamanlamanın id’si (yeni için boş bırak)')),
      connection: CONN,
      name: str(__('İsteğe bağlı görünen ad')),
      databases: { type: 'array', items: { type: 'string' }, description: __('Yedeklenecek veritabanları; ["*"] = bağlantıdaki tüm veritabanları (sistem veritabanları hariç). Yeni zamanlamada verilmezse bağlantının varsayılanı') },
      frequency: { type: 'string', enum: ['daily', 'weekly', 'hourly'], description: __('daily: her gün; weekly: seçilen günlerde; hourly: every_hours saatte bir') },
      time: str(__('SS:DD (yerel saat; hourly için başlangıç saati). Varsayılan 03:00')),
      days: { type: 'array', items: { type: 'string' }, description: __('weekly için günler: mon, tue, wed, thu, fri, sat, sun') },
      every_hours: { type: 'integer', minimum: 1, maximum: 168, description: __('hourly için kaç saatte bir (varsayılan 6)') },
      structure_only: bool(__('true: yalnızca yapı, veri yok (varsayılan false)')),
      include_objects: bool(__('Varsayılan true: görünümler, yordamlar, fonksiyonlar ve tetikleyiciler de yedeğe girer')),
      drop: bool(__('Varsayılan true: geri yüklerken mevcut nesneleri önce sil (DROP … IF EXISTS)')),
      gzip: bool(__('Varsayılan true: .sql.gz olarak sıkıştır; false: düz .sql')),
      folder: str(__('İsteğe bağlı hedef klasörün tam yolu (varsayılan: VoxStorm’un yedek klasörü). İçinde bağlantı ve veritabanı adıyla alt klasörler açılır')),
      keep_last: { type: 'integer', minimum: 0, description: __('Son kaç yedek saklansın (0 = sınır yok; yeni zamanlamada varsayılan 7)') },
      keep_days: { type: 'integer', minimum: 0, description: __('Kaç günden eski yedekler silinsin (0 = kapalı)') },
      enabled: bool(__('Varsayılan true')),
    }, ['connection'])],
    ['db_backup_schedule_delete', S(__('Zamanlanmış bir yedeği siler (önceden alınmış yedek dosyalarına dokunulmaz). Kullanıcıya VoxStorm’da onay sorulur.'), {
      id: str(__('Zamanlamanın id’si (db_backup_schedules)')),
    }, ['id'])],
    ['db_backup_schedule_run', S(__('Zamanlanmış bir yedeği hemen çalıştırır ve bitmesini bekler; yazılan dosyaları, boyutu ve saklama kuralıyla silinen eski yedek sayısını döndürür. Başka bir zamanlanmış yedek çalışıyorsa sıraya girer.'), {
      id: str(__('Zamanlamanın id’si (db_backup_schedules)')),
    }, ['id'])],
  ].map(([name, def]) => ({ name, ...def }));
  // a schedule's connection, as list_connections shows it (null: gone, or closed to agents)
  const schedConn = s => getDb().agentList().find(c => c.id === s.connId) || null;
  const denied = c => new Error(__('Kullanıcı “{name}” bağlantısının kullanılmasına izin vermedi.', { name: c.name }));

  const mb = n => (n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB');
  const H = {
    async db_backup(a, info, ptyId) {
      const c = find(getDb().agentList(), a.connection, 'db');
      const t = getDb().backup.target(c.id, a.database);
      const what = __('Yedek alınacak: {db}', { db: t && t.db ? t.db : '?' });
      if (!(await authorize('db', c, ptyId, what))) throw new Error(__('Kullanıcı “{name}” bağlantısının kullanılmasına izin vermedi.', { name: c.name }));
      const r = await getDb().backup.backup(c.id, a, info.agent);
      return JSON.stringify({ file: r.file, size: r.size, size_text: mb(r.size), tables: r.tables, rows: r.rows, ms: r.ms }, null, 1);
    },
    async db_restore(a, info, ptyId) {
      const c = find(getDb().agentList(), a.connection, 'db');
      const t = getDb().backup.target(c.id, a.database);
      if (!t) throw new Error(__('Bağlantı bulunamadı.'));
      if (t.readOnly) throw new Error(__('Bu bağlantı salt okunur; yedekten geri yükleme yapılamaz.'));
      if (!t.db) throw new Error(__('Veritabanı belirtilmedi (database).'));
      const file = String(a.file || '').trim();
      if (!(await authorize('db', c, ptyId, __('Geri yüklenecek: {file} → {db}', { file, db: t.db })))) throw new Error(__('Kullanıcı “{name}” bağlantısının kullanılmasına izin vermedi.', { name: c.name }));
      // every restore is asked about, even on an allowed connection
      const ok = await showBox(sessionInfo(ptyId), {
        title: __('{agent} onay istiyor', { agent: info.agent }), danger: true, icon: 'fa-clock-rotate-left',
        message: __('{agent}, “{name}” bağlantısındaki “{db}” veritabanına bir yedeği geri yüklemek istiyor.', { agent: info.agent, name: c.name, db: t.db }),
        detail: [
          __('Bağlantı: {label}', { label: c.label }),
          __('Dosya: {path}', { path: file }),
          '',
          __('Dosyadaki ifadeler sırayla çalıştırılır: mevcut tablolar silinip yeniden oluşturulabilir, veriler değişir. Bu işlem geri alınamaz.'),
        ].join('\n'),
        ok: __('Geri yükle'), cancel: __('Vazgeç'), focusCancel: true,
      });
      if (!ok || !ok.ok) throw new Error(__('Kullanıcı geri yüklemeye izin vermedi.'));
      const r = await getDb().backup.restore(c.id, a, info.agent);
      if (r.ok) return __('Geri yükleme tamamlandı: {n} ifade çalıştı ({ms} ms).', { n: r.statements, ms: r.ms });
      if (r.cancelled) return { text: __('Geri yükleme kullanıcı tarafından durduruldu ({n} ifade çalışmıştı).', { n: r.statements }), isError: true };
      const parts = [__('Geri yükleme durdu: {error}', { error: r.error })];
      if (r.index) parts.push(__('{i}. ifade, dosyanın {line}. satırı ({n} ifade önceden çalışmıştı):', { i: r.index, line: r.line, n: r.statements }));
      if (r.statement) parts.push(clip(r.statement, 1500));
      return { text: parts.join('\n'), isError: true };
    },
    /* ---------------- scheduled backups (dbschedule.js) ---------------- */
    async db_backup_schedules(a) {
      let items = getDb().backup.schedule.list();
      if (a.connection) { const c = find(getDb().agentList(), a.connection, 'db'); items = items.filter(s => s.connection && s.connection.id === c.id); }
      return JSON.stringify({ schedules: items }, null, 1);
    },
    async db_backup_schedule_set(a, info, ptyId) {
      const SC = getDb().backup.schedule;
      const old = a.id ? SC.get(a.id) : null;
      if (a.id && (!old || !schedConn(old))) throw new Error(__('Zamanlama bulunamadı: {id}', { id: a.id }));
      const c = find(getDb().agentList(), a.connection, 'db');
      const s = SC.fromArgs(a, c.id, old); // validates before anything is asked
      if (!(await authorize('db', c, ptyId, __('Zamanlanmış yedek: {db}', { db: s.allDbs ? __('tüm veritabanları') : s.dbs.join(', ') })))) throw denied(c);
      // creating or changing a schedule is asked about (once per connection per session, if the user ticks so)
      const ok = await confirmKind(ptyId, 'sched-set:' + c.id, __('“{name}” için zamanlanmış yedek oluşturma ve değiştirme', { name: c.name }), {
        title: __('{agent} onay istiyor', { agent: info.agent }), icon: 'fa-calendar-days',
        message: old ? __('{agent}, “{name}” zamanlanmış yedeğini değiştirmek istiyor.', { agent: info.agent, name: old.name || old.id })
          : __('{agent}, “{name}” bağlantısı için zamanlanmış bir yedek oluşturmak istiyor.', { agent: info.agent, name: c.name }),
        detail: SC.describe(s), ok: __('Kaydet'), cancel: __('Vazgeç'),
      });
      if (!ok) throw new Error(__('Kullanıcı zamanlanmış yedeği onaylamadı.'));
      return JSON.stringify({ saved: SC.save(s, info.agent) }, null, 1);
    },
    async db_backup_schedule_delete(a, info, ptyId) {
      const SC = getDb().backup.schedule;
      const s = SC.get(a.id);
      const c = s && schedConn(s);
      if (!s || !c) throw new Error(__('Zamanlama bulunamadı: {id}', { id: a.id }));
      if (!(await authorize('db', c, ptyId, __('Zamanlanmış yedeği sil: {name}', { name: s.name || s.id })))) throw denied(c);
      const ok = await confirmKind(ptyId, 'sched-delete', __('zamanlanmış yedekleri silme'), {
        title: __('{agent} onay istiyor', { agent: info.agent }), danger: true, icon: 'fa-calendar-xmark',
        message: __('{agent}, “{name}” zamanlanmış yedeğini silmek istiyor.', { agent: info.agent, name: s.name || s.id }),
        detail: SC.describe(s) + '\n\n' + __('Daha önce alınmış yedek dosyaları silinmez.'),
        ok: __('Sil'), cancel: __('Vazgeç'),
      });
      if (!ok) throw new Error(__('Kullanıcı silmeye izin vermedi.'));
      SC.remove(s.id);
      return __('Zamanlama silindi.');
    },
    async db_backup_schedule_run(a, info, ptyId) {
      const SC = getDb().backup.schedule;
      const s = SC.get(a.id);
      const c = s && schedConn(s);
      if (!s || !c) throw new Error(__('Zamanlama bulunamadı: {id}', { id: a.id }));
      if (!(await authorize('db', c, ptyId, __('Zamanlanmış yedeği çalıştır: {name}', { name: s.name || s.id })))) throw denied(c);
      const r = await SC.run(s.id, info.agent);
      const text = JSON.stringify({ ...r, files: (r.files || []).map(f => ({ ...f, size_text: mb(f.size) })) }, null, 1);
      return r.ok ? text : { text, isError: true };
    },
  };
  return {
    tools,
    has: name => Object.prototype.hasOwnProperty.call(H, name),
    call: (name, a, ptyId) => H[name](a || {}, sessionInfo(ptyId), ptyId),
  };
};
