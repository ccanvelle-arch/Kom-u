// Komşu oyun sunucusu, tek dosyada. Çalıştır: npm start
import * as $node_path from 'node:path';
import * as $node_url from 'node:url';
import * as $node_http from 'node:http';
import * as $node_fs_promises from 'node:fs/promises';
import * as $node_crypto from 'node:crypto';
import * as $node_zlib from 'node:zlib';
import * as $node_sqlite from 'node:sqlite';

// ──────── shared/ulkeler.js
const $shared_ulkeler = (() => {
// Ülke sunucuları: her ülke ayrı bir dünyadır. Ortak mekânları, daireleri, listeleri ve kalabalığı kendinindir;
// hesap, jeton, eşya ve arkadaşlar hepsinde ortaktır.
// Yeni ülke eklemek: listenin SONUNA yaz (sıra, bayrak eşyasının kayıtlı rengidir), bayrağını client/art/flags.js
// içine çiz, giriş holünü game/halls.js içinde döşe.
const COUNTRIES = [
  { id: 'tr', name: 'Türkiye', city: 'İstanbul', hex: '#e30a17' },
  { id: 'az', name: 'Azerbaycan', city: 'Bakü', hex: '#00a3cc' },
  { id: 'de', name: 'Almanya', city: 'Berlin', hex: '#2a2a2e' },
  { id: 'fr', name: 'Fransa', city: 'Paris', hex: '#1f55a8' },
  { id: 'nl', name: 'Hollanda', city: 'Amsterdam', hex: '#e8772e' },
  { id: 'gb', name: 'İngiltere', city: 'Londra', hex: '#1d2f6f' },
  { id: 'es', name: 'İspanya', city: 'Madrid', hex: '#f1bf00' },
  { id: 'it', name: 'İtalya', city: 'Roma', hex: '#008c45' },
  { id: 'se', name: 'İsveç', city: 'Stockholm', hex: '#006aa7' },
  { id: 'us', name: 'ABD', city: 'New York', hex: '#b22234' },
  { id: 'br', name: 'Brezilya', city: 'Rio', hex: '#009739' },
  { id: 'jp', name: 'Japonya', city: 'Tokyo', hex: '#bc002d' },
];
const HOME = COUNTRIES[0].id;

const BY = new Map(COUNTRIES.map((c, i) => [c.id, { ...c, i }]));
const isCountry = (id) => BY.has(id);
const country = (id) => BY.get(id) || BY.get(HOME);

/** Odanın bulunduğu ülke. Ülkeler gelmeden önce açılmış daireler Türkiye'dedir. */
const srvOf = (rec) => rec.srv || HOME;
/** Ortak mekânın oda kimliği. Türkiye'dekiler eski kimliklerini korur: 'pub:hol'; ötekiler 'pub:de:hol'. */
const pubId = (srv, place = 'hol') => (srv === HOME ? `pub:${place}` : `pub:${srv}:${place}`);
return { COUNTRIES, HOME, isCountry, country, srvOf, pubId };
})();

// ──────── server/sqlite-store.js
const $server_sqlite_store = (() => {
// Kalıcı depo: SQLite (Node'un yerleşik node:sqlite modülü; kurulum gerekmez).
// Aynı arayüzle başka bir veritabanı (ör. PostgreSQL) sürücüsü yazılabilir.
const { DatabaseSync } = $node_sqlite;
const { srvOf } = $shared_ulkeler;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY, key TEXT UNIQUE NOT NULL, seen INTEGER, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS auth(uid TEXT PRIMARY KEY REFERENCES users(id), hash TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sessions(h TEXT PRIMARY KEY, uid TEXT NOT NULL, exp INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS ix_sess ON sessions(uid);
CREATE TABLE IF NOT EXISTS rooms(id TEXT PRIMARY KEY, owner TEXT NOT NULL, key TEXT NOT NULL, access TEXT NOT NULL, cat INTEGER, visits INTEGER, created INTEGER, data TEXT NOT NULL, srv TEXT NOT NULL DEFAULT 'tr');
CREATE INDEX IF NOT EXISTS ix_room_owner ON rooms(owner);
CREATE TABLE IF NOT EXISTS items(id TEXT PRIMARY KEY, t TEXT NOT NULL, c INTEGER, o TEXT NOT NULL, r TEXT, x REAL, y REAL, z REAL, d INTEGER, s INTEGER, w TEXT, n INTEGER, ts INTEGER);
CREATE INDEX IF NOT EXISTS ix_item_room ON items(r) WHERE r IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_item_inv ON items(o) WHERE r IS NULL;
CREATE TABLE IF NOT EXISTS friends(a TEXT, b TEXT, ts INTEGER, PRIMARY KEY(a,b)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS reqs(f TEXT, t TEXT, ts INTEGER, PRIMARY KEY(t,f)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS blocks(a TEXT, b TEXT, PRIMARY KEY(a,b)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS dms(id INTEGER PRIMARY KEY, f TEXT, t TEXT, m TEXT, ts INTEGER, r INTEGER DEFAULT 0);
CREATE INDEX IF NOT EXISTS ix_dm ON dms(f,t,id);
CREATE INDEX IF NOT EXISTS ix_dm_un ON dms(t,r) WHERE r=0;
CREATE TABLE IF NOT EXISTS reports(id TEXT PRIMARY KEY, done INTEGER, ts INTEGER, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS ledger(id INTEGER PRIMARY KEY, uid TEXT, amt INTEGER, why TEXT, ts INTEGER);
CREATE INDEX IF NOT EXISTS ix_led ON ledger(uid, id);
`;

class SqliteStore {
  constructor(file) {
    const db = (this.db = new DatabaseSync(file));
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=OFF; PRAGMA busy_timeout=4000; PRAGMA cache_size=-32000;');
    db.exec(SCHEMA);
    // ülke sunucularından önceki veritabanı: eski daireler Türkiye'de kalır
    if (!db.prepare("SELECT 1 FROM pragma_table_info('rooms') WHERE name='srv'").get()) db.exec("ALTER TABLE rooms ADD COLUMN srv TEXT NOT NULL DEFAULT 'tr'");
    db.exec('CREATE INDEX IF NOT EXISTS ix_room_srv_vis ON rooms(srv, visits DESC); CREATE INDEX IF NOT EXISTS ix_room_srv_new ON rooms(srv, created DESC);');
    this.q = new Map();
    this.depth = 0;
    // Çevrimiçi oyuncuların kaydı tek nesne olarak paylaşılsın diye küçük önbellek
    this.users = new Map();
    this.rooms = new Map();
    this.pins = new Set(); // oyunda olan kayıtlar önbellekten atılmaz
  }
  pin(id) {
    this.pins.add(id);
  }
  unpin(id) {
    this.pins.delete(id);
  }
  p(sql) {
    let s = this.q.get(sql);
    if (!s) this.q.set(sql, (s = this.db.prepare(sql)));
    return s;
  }
  tx(fn) {
    if (this.depth) return fn();
    this.depth = 1;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const r = fn();
      this.db.exec('COMMIT');
      return r;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    } finally {
      this.depth = 0;
    }
  }
  _cache(map, id, v) {
    if (map.size > 20000) {
      let n = 5000;
      for (const k of map.keys()) {
        if (!n) break;
        if (this.pins.has(k) || k === id) continue;
        map.delete(k);
        n--;
      }
    }
    map.set(id, v);
    return v;
  }

  // --- kullanıcılar
  getUser(id) {
    const c = this.users.get(id);
    if (c) return c;
    const r = this.p('SELECT data FROM users WHERE id=?').get(id);
    return r ? this._cache(this.users, id, JSON.parse(r.data)) : null;
  }
  findUser(key) {
    const r = this.p('SELECT id FROM users WHERE key=?').get(key);
    return r ? this.getUser(r.id) : null;
  }
  putUser(u) {
    this.p('INSERT INTO users(id,key,seen,data) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET key=excluded.key, seen=excluded.seen, data=excluded.data').run(u.id, u.key, u.seen, JSON.stringify(u));
    this._cache(this.users, u.id, u);
  }
  searchUsers(key, limit = 20) {
    const like = key.replace(/[\\%_]/g, (c) => '\\' + c);
    return this.p("SELECT id FROM users WHERE key LIKE ? ESCAPE '\\' ORDER BY (key LIKE ? ESCAPE '\\') DESC, seen DESC LIMIT ?").all(`%${like}%`, `${like}%`, limit).map((r) => this.getUser(r.id));
  }
  countUsers() {
    return this.p('SELECT COUNT(*) n FROM users').get().n;
  }
  getAuth(uid) {
    return this.p('SELECT hash FROM auth WHERE uid=?').get(uid)?.hash || null;
  }
  putAuth(uid, hash) {
    this.p('INSERT INTO auth VALUES(?,?) ON CONFLICT(uid) DO UPDATE SET hash=excluded.hash').run(uid, hash);
  }
  getSession(h) {
    return this.p('SELECT uid,exp FROM sessions WHERE h=?').get(h) || null;
  }
  putSession(h, s) {
    this.p('INSERT OR REPLACE INTO sessions VALUES(?,?,?)').run(h, s.uid, s.exp);
  }
  delSession(h) {
    this.p('DELETE FROM sessions WHERE h=?').run(h);
  }
  delSessionsOf(uid) {
    this.p('DELETE FROM sessions WHERE uid=?').run(uid);
  }

  // --- odalar
  _room(r) {
    return this.rooms.get(r.id) || this._cache(this.rooms, r.id, JSON.parse(r.data));
  }
  getRoom(id) {
    const c = this.rooms.get(id);
    if (c) return c;
    const r = this.p('SELECT id,data FROM rooms WHERE id=?').get(id);
    return r ? this._room(r) : null;
  }
  putRoom(r) {
    this.p('INSERT INTO rooms(id,owner,key,access,cat,visits,created,data,srv) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET owner=excluded.owner,key=excluded.key,access=excluded.access,cat=excluded.cat,visits=excluded.visits,data=excluded.data').run(r.id, r.owner, r.key, r.access, r.cat, r.visits, r.created, JSON.stringify(r), srvOf(r));
    this._cache(this.rooms, r.id, r);
  }
  delRoom(id) {
    this.p('DELETE FROM rooms WHERE id=?').run(id);
    this.rooms.delete(id);
  }
  roomsOf(uid) {
    return this.p('SELECT id,data FROM rooms WHERE owner=? ORDER BY created').all(uid).map((r) => this._room(r));
  }
  listRooms({ q = '', srv = null, cat = null, sort = 'new', limit = 40 } = {}) {
    const w = ["access<>'hidden'"];
    const a = [];
    if (srv !== null) {
      w.push('srv=?');
      a.push(srv);
    }
    if (q) {
      w.push("key LIKE ? ESCAPE '\\'");
      a.push(`%${q.replace(/[\\%_]/g, (c) => '\\' + c)}%`);
    }
    if (cat !== null) {
      w.push('cat=?');
      a.push(cat);
    }
    return this.p(`SELECT id,data FROM rooms WHERE ${w.join(' AND ')} ORDER BY ${sort === 'pop' ? 'visits' : 'created'} DESC LIMIT ?`).all(...a, limit).map((r) => this._room(r));
  }

  // --- eşyalar
  getItem(id) {
    const r = this.p('SELECT * FROM items WHERE id=?').get(id);
    return r ? { ...r } : null;
  }
  putItem(i) {
    this.p('INSERT INTO items VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET c=excluded.c,o=excluded.o,r=excluded.r,x=excluded.x,y=excluded.y,z=excluded.z,d=excluded.d,s=excluded.s,w=excluded.w').run(i.id, i.t, i.c | 0, i.o, i.r ?? null, i.x || 0, i.y || 0, i.z || 0, i.d | 0, i.s | 0, i.w ?? null, i.n | 0, i.ts || 0);
  }
  delItem(id) {
    this.p('DELETE FROM items WHERE id=?').run(id);
  }
  roomItems(rid) {
    return this.p('SELECT * FROM items WHERE r=? ORDER BY z, ts').all(rid).map((r) => ({ ...r }));
  }
  userItems(uid) {
    return this.p('SELECT * FROM items WHERE o=? AND r IS NULL ORDER BY ts DESC').all(uid).map((r) => ({ ...r }));
  }

  // --- sosyal
  friendsOf(uid) {
    return this.p('SELECT b FROM friends WHERE a=?').all(uid).map((r) => r.b);
  }
  isFriend(a, b) {
    return !!this.p('SELECT 1 x FROM friends WHERE a=? AND b=?').get(a, b);
  }
  addFriend(a, b, ts) {
    this.tx(() => {
      this.p('INSERT OR IGNORE INTO friends VALUES(?,?,?)').run(a, b, ts);
      this.p('INSERT OR IGNORE INTO friends VALUES(?,?,?)').run(b, a, ts);
    });
  }
  delFriend(a, b) {
    this.p('DELETE FROM friends WHERE (a=? AND b=?) OR (a=? AND b=?)').run(a, b, b, a);
  }
  reqsFor(uid) {
    return this.p('SELECT f FROM reqs WHERE t=? ORDER BY ts DESC LIMIT 100').all(uid).map((r) => r.f);
  }
  hasReq(from, to) {
    return !!this.p('SELECT 1 x FROM reqs WHERE t=? AND f=?').get(to, from);
  }
  addReq(from, to, ts) {
    this.p('INSERT OR IGNORE INTO reqs VALUES(?,?,?)').run(from, to, ts);
  }
  delReq(from, to) {
    this.p('DELETE FROM reqs WHERE t=? AND f=?').run(to, from);
  }
  blocksOf(uid) {
    return this.p('SELECT b FROM blocks WHERE a=?').all(uid).map((r) => r.b);
  }
  isBlocked(by, uid) {
    return !!this.p('SELECT 1 x FROM blocks WHERE a=? AND b=?').get(by, uid);
  }
  addBlock(by, uid) {
    this.p('INSERT OR IGNORE INTO blocks VALUES(?,?)').run(by, uid);
  }
  delBlock(by, uid) {
    this.p('DELETE FROM blocks WHERE a=? AND b=?').run(by, uid);
  }

  // --- özel mesajlar
  addDm(from, to, m, ts) {
    this.p('INSERT INTO dms(f,t,m,ts) VALUES(?,?,?,?)').run(from, to, m, ts);
  }
  listDm(a, b, limit = 50) {
    return this.p('SELECT f,m,ts FROM (SELECT * FROM dms WHERE f=? AND t=? UNION ALL SELECT * FROM dms WHERE f=? AND t=?) ORDER BY id DESC LIMIT ?').all(a, b, b, a, limit).map((r) => ({ ...r })).reverse();
  }
  markRead(uid, other) {
    this.p('UPDATE dms SET r=1 WHERE t=? AND f=? AND r=0').run(uid, other);
  }
  unread(uid) {
    return Object.fromEntries(this.p('SELECT f, COUNT(*) n FROM dms WHERE t=? AND r=0 GROUP BY f').all(uid).map((r) => [r.f, r.n]));
  }

  // --- raporlar, sayaçlar, hesap defteri
  addReport(r) {
    this.p('INSERT INTO reports VALUES(?,?,?,?)').run(r.id, r.done, r.ts, JSON.stringify(r));
  }
  listReports(open = true, limit = 60) {
    return this.p(`SELECT data FROM reports ${open ? 'WHERE done=0' : ''} ORDER BY ts DESC LIMIT ?`).all(limit).map((r) => JSON.parse(r.data));
  }
  getReport(id) {
    const r = this.p('SELECT data FROM reports WHERE id=?').get(id);
    return r ? JSON.parse(r.data) : null;
  }
  putReport(r) {
    this.p('UPDATE reports SET done=?, data=? WHERE id=?').run(r.done, JSON.stringify(r), r.id);
  }
  get(k) {
    const r = this.p('SELECT v FROM kv WHERE k=?').get(k);
    return r ? JSON.parse(r.v) : null;
  }
  set(k, v) {
    this.p('INSERT INTO kv VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(k, JSON.stringify(v));
  }
  addLedger(e) {
    this.p('INSERT INTO ledger(uid,amt,why,ts) VALUES(?,?,?,?)').run(e.uid, e.amt, e.why, e.ts);
  }

  /** Gecelik bakım: eski oturum ve mesajları temizle. */
  maintain(now) {
    this.p('DELETE FROM sessions WHERE exp<?').run(now);
    this.p('DELETE FROM dms WHERE ts<?').run(now - 180 * 86400000);
    this.p('DELETE FROM ledger WHERE ts<?').run(now - 365 * 86400000);
  }
  close() {
    this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    this.db.close();
  }
}
return { SqliteStore };
})();

// ──────── server/websocket.js
const $server_websocket = (() => {
// Bağımlılıksız WebSocket sunucusu (RFC 6455). Metin mesajları, parçalı çerçeveler, ping/pong, geri basınç.
const { createHash } = $node_crypto;

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_MSG = 16 * 1024; // istemciden gelen en büyük mesaj
const MAX_BUFFER = 1024 * 1024; // yavaş istemci için gönderim tamponu sınırı

class Conn {
  constructor(socket, ip) {
    this.s = socket;
    this.ip = ip;
    this.open = true;
    this.alive = true;
    this.buf = Buffer.alloc(0);
    this.frag = null;
    this.onmessage = () => {};
    this.onclose = () => {};
    socket.setNoDelay(true);
    socket.setTimeout(0);
    socket.on('data', (d) => this._data(d));
    socket.on('close', () => this._end());
    socket.on('error', () => this._end());
  }
  _end() {
    if (!this.open) return;
    this.open = false;
    this.onclose();
  }

  _data(d) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
    for (;;) {
      const b = this.buf;
      if (b.length < 2) return;
      const fin = b[0] & 0x80;
      const op = b[0] & 0x0f;
      const masked = b[1] & 0x80;
      let len = b[1] & 0x7f;
      let o = 2;
      if (b[0] & 0x70 || !masked) return this.close(1002);
      if (len === 126) {
        if (b.length < 4) return;
        len = b.readUInt16BE(2);
        o = 4;
      } else if (len === 127) {
        if (b.length < 10) return;
        if (b.readUInt32BE(2) !== 0) return this.close(1009);
        len = b.readUInt32BE(6);
        o = 10;
      }
      if (len > MAX_MSG) return this.close(1009);
      if (op >= 8 && (len > 125 || !fin)) return this.close(1002);
      if (b.length < o + 4 + len) return;
      const mask = b.subarray(o, o + 4);
      o += 4;
      const p = Buffer.allocUnsafe(len);
      for (let i = 0; i < len; i++) p[i] = b[o + i] ^ mask[i & 3];
      this.buf = b.subarray(o + len);
      if (op === 8) return this.close(1000);
      if (op === 9) {
        this._frame(10, p);
        continue;
      }
      if (op === 10) {
        this.alive = true;
        continue;
      }
      if (op === 0) {
        if (!this.frag) return this.close(1002);
        this.frag.push(p);
        if (this.frag.reduce((a, x) => a + x.length, 0) > MAX_MSG) return this.close(1009);
      } else if (op === 1) {
        if (this.frag) return this.close(1002);
        this.frag = [p];
      } else return this.close(1003);
      if (fin) {
        const m = Buffer.concat(this.frag).toString('utf8');
        this.frag = null;
        this.alive = true;
        this.onmessage(m);
        if (!this.open) return;
      }
    }
  }

  _frame(op, payload) {
    if (!this.open || this.s.destroyed) return;
    const n = payload.length;
    let h;
    if (n < 126) h = Buffer.from([0x80 | op, n]);
    else if (n < 65536) {
      h = Buffer.allocUnsafe(4);
      h[0] = 0x80 | op;
      h[1] = 126;
      h.writeUInt16BE(n, 2);
    } else {
      h = Buffer.allocUnsafe(10);
      h[0] = 0x80 | op;
      h[1] = 127;
      h.writeUInt32BE(0, 2);
      h.writeUInt32BE(n, 6);
    }
    this.s.cork();
    this.s.write(h);
    this.s.write(payload);
    this.s.uncork();
    if (this.s.writableLength > MAX_BUFFER) this.terminate();
  }

  send(str) {
    this._frame(1, Buffer.from(str, 'utf8'));
  }
  ping() {
    this._frame(9, Buffer.alloc(0));
  }
  close(code = 1000) {
    if (!this.open) return;
    const b = Buffer.allocUnsafe(2);
    b.writeUInt16BE(code, 0);
    this._frame(8, b);
    this.s.end();
    setTimeout(() => this.s.destroy(), 1500).unref(); // karşı taraf kapatmazsa bağlantı askıda kalmasın
    this._end();
  }
  terminate() {
    this.s.destroy();
    this._end();
  }
}

const protocols = (req) => (req.headers['sec-websocket-protocol'] || '').split(',').map((s) => s.trim());
/** Başka adresteki sayfanın oturum anahtarı. Tarayıcı WebSocket'e başlık ekletmez, anahtar alt protokol adı olarak gelir: ['komsu', anahtar] */
function protocolKey(req) {
  const [name, key = ''] = protocols(req);
  return name === 'komsu' && /^[\w-]{20,100}$/.test(key) ? key : '';
}

/** HTTP yükseltme isteğini tamamlar; geçersizse null döner. */
function accept(req, socket, ip) {
  const key = req.headers['sec-websocket-key'];
  if (req.headers.upgrade?.toLowerCase() !== 'websocket' || !key || req.headers['sec-websocket-version'] !== '13') {
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    return null;
  }
  const a = createHash('sha1').update(key + GUID).digest('base64');
  const sub = protocols(req)[0] === 'komsu' ? 'Sec-WebSocket-Protocol: komsu\r\n' : '';
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${a}\r\n${sub}\r\n`);
  return new Conn(socket, ip);
}
return { Conn, protocolKey, accept };
})();

// ──────── server/crypto.js
const $server_crypto = (() => {
// Şifre ve oturum güvenliği: scrypt (tuzlu), sabit süreli karşılaştırma, rastgele oturum anahtarı.
const { randomBytes, scrypt, timingSafeEqual, createHash } = $node_crypto;

const N = 16384;
const R = 8;
const P = 1;
const LEN = 32;
const derive = (pass, salt) =>
  new Promise((ok, no) => scrypt(pass.normalize('NFKC'), salt, LEN, { N, r: R, p: P, maxmem: 64 * 1024 * 1024 }, (e, k) => (e ? no(e) : ok(k))));

async function hashPass(pass) {
  const salt = randomBytes(16);
  const k = await derive(pass, salt);
  return `s1$${salt.toString('base64')}$${k.toString('base64')}`;
}
const DUMMY = `s1$${Buffer.alloc(16, 7).toString('base64')}$${Buffer.alloc(LEN, 1).toString('base64')}`;
async function verifyPass(pass, stored) {
  const [v, s, h] = (stored || DUMMY).split('$');
  if (v !== 's1') return false;
  const want = Buffer.from(h, 'base64');
  const got = await derive(String(pass), Buffer.from(s, 'base64'));
  return timingSafeEqual(want, got) && !!stored;
}

const AB = '0123456789abcdefghijkmnpqrstuvwxyz';
function newId(n = 12) {
  const b = randomBytes(n);
  let s = '';
  for (let i = 0; i < n; i++) s += AB[b[i] % AB.length];
  return s;
}
const newToken = () => randomBytes(32).toString('base64url');
const hashToken = (t) => createHash('sha256').update(String(t)).digest('base64url');

const plat = { id: newId, token: newToken, hashToken, hashPass, verifyPass };
return { hashPass, verifyPass, newId, newToken, hashToken, plat };
})();

// ──────── shared/constants.js
const $shared_constants = (() => {
// Oyunun değişmez ayarları (sunucu ve istemci ortak kullanır).
const GAME = { name: 'Komşu', building: 'Komşu Apartmanı', coin: 'jeton', version: 1 };

const LIMITS = {
  nameMin: 3,
  nameMax: 16,
  passMin: 8,
  passMax: 72,
  motto: 60,
  chat: 140,
  dm: 300,
  roomName: 30,
  roomDesc: 120,
  roomsPerUser: 20,
  itemsPerRoom: 400,
  friends: 200,
  roomPassMax: 24,
  tradeItems: 12,
};

// Bir karoyu yürüme süresi (ms)
const STEP_MS = 390;
const DIAG_MS = 540;

const ROOM_CATS = ['Sohbet', 'Kafe ve parti', 'Ev ve dekor', 'Takas', 'Oyun', 'Rol yapma', 'Diğer'];

// Kapı ayarı: açık, zil (sahibi onaylar), şifre, gizli (listede görünmez)
const ACCESS = { open: 'Herkese açık', bell: 'Zil çalarak', pass: 'Şifreli', hidden: 'Gizli' };

const LIGHTS = [
  { id: 0, name: 'Gündüz', amb: '#ffffff', a: 0 },
  { id: 1, name: 'İkindi', amb: '#ffd9a8', a: 0.28 },
  { id: 2, name: 'Akşam', amb: '#7f6aa8', a: 0.55 },
  { id: 3, name: 'Gece', amb: '#2e3a78', a: 0.64 },
];

// yön (0-7) -> karo farkı. 0 = -y (sağ-yukarı), 2 = +x (sağ-aşağı), 4 = +y (sol-aşağı), 6 = -x
const DIRS = [[0, -1], [1, -1], [1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1]];
const dirOf = (dx, dy) => {
  const x = Math.sign(dx);
  const y = Math.sign(dy);
  for (let i = 0; i < 8; i++) if (DIRS[i][0] === x && DIRS[i][1] === y) return i;
  return 4;
};
/** Mobilya yönü (0-3) -> oturan karakterin baktığı yön. */
const ROT_DIR = [4, 6, 0, 2];

const DANCES = [
  { id: 'dn1', name: 'Halay adımı' },
  { id: 'dn2', name: 'Robot' },
  { id: 'dn3', name: 'Dalga' },
];
const EMOTES = [
  { id: 'wav', name: 'El salla', ms: 2400 },
  { id: 'clp', name: 'Alkışla', ms: 2600 },
  { id: 'lol', name: 'Kahkaha', ms: 2400 },
  { id: 'jmp', name: 'Zıpla', ms: 1100 },
  { id: 'cry', name: 'Ağla', ms: 3200 },
];

const ECONOMY = {
  start: 400, // yeni hesabın jetonu
  onlineEvery: 10 * 60 * 1000, // çevrimiçi kalma ödülü aralığı
  onlineCoins: 5,
  onlineDailyMax: 60,
  resale: 0.4,
  daily: [25, 30, 35, 40, 50, 60, 100],
};

/** Türkçe'ye duyarlı küçük harf anahtarı (isim karşılaştırması için). */
const keyOf = (s) => String(s).trim().toLocaleLowerCase('tr-TR').normalize('NFC');
return { GAME, LIMITS, STEP_MS, DIAG_MS, ROOM_CATS, ACCESS, LIGHTS, DIRS, dirOf, ROT_DIR, DANCES, EMOTES, ECONOMY, keyOf };
})();

// ──────── shared/looks.js
const $shared_looks = (() => {
// Karakter görünümü: parça listeleri, renk paletleri, doğrulama ve sıkıştırma.
// Hem sunucu (doğrulama, mağaza) hem istemci (çizim, editör) kullanır.

const SKINS = ['#f6dcc4', '#edc5a3', '#e0b08a', '#cf9a72', '#b98259', '#9a6845', '#7b4f36', '#5d3a2a', '#e8bfae', '#cfa687'];

const HAIR_COLORS = [
  '#2b2630', '#46302a', '#674230', '#8a5a35', '#ab7744', '#cfa45f', '#e3cd96', '#96412f',
  '#cfcdd2', '#7d8390', '#c9667f', '#74609f', '#4a7d9f', '#558a6c',
];

const EYE_COLORS = ['#33262c', '#5c3d28', '#3f6c9b', '#4c7a56', '#6f7684', '#7d6a45'];

const CLOTH_COLORS = [
  '#f1ece1', '#b4b6bd', '#71737f', '#3b3a46', '#c2503f', '#8e3341', '#d98090', '#ecbcc0',
  '#d7813f', '#dfae45', '#ead897', '#9aae62', '#5e8a55', '#37594a', '#3c8885', '#9cc7c0',
  '#5a87bd', '#34528c', '#263150', '#8a74b0', '#5b4479', '#ad8560', '#77523b', '#dccbaa',
];

// Her parça: [ad, ücretsiz mi, ikinci renk var mı, fiyat]
const P = (name, price = 0, two = 0) => ({ name, price, two: !!two });

const HAIRS = [
  P('Kel'), P('Kısa'), P('Dağınık'), P('Yana tarak'), P('Kıvırcık'), P('Afro'), P('Küt'), P('Uzun düz'),
  P('At kuyruğu'), P('Topuz'), P('Çift örgü'), P('Mohikan', 90), P('Uzun dalgalı'), P('İkiz topuz'), P('Asker tıraşı'), P('Perçemli'),
];
const EYES = [P('Yuvarlak'), P('Badem'), P('Uykulu'), P('Kirpikli'), P('Gülen'), P('Keskin')];
const MOUTHS = [P('Gülümseme'), P('Sakin'), P('Kahkaha'), P('Yan gülüş'), P('Şaşkın'), P('Ruj')];
const BEARDS = [P('Yok'), P('Bıyık'), P('Kirli sakal'), P('Sakal'), P('Keçi sakalı'), P('Pos bıyık')];

const TOPS = [
  P('Tişört'), P('Çizgili tişört', 0, 1), P('Gömlek'), P('Kapüşonlu', 0, 1), P('Kazak', 0, 1), P('Ceket', 0, 1),
  P('Yelek', 60, 1), P('Askılı'), P('Elbise', 0, 1), P('Takım elbise', 140, 1), P('Spor forma', 80, 1), P('Deri ceket', 160, 1),
  P('Salopet', 90, 1), P('Tunik', 0, 1), P('Uzun hırka', 70, 1), P('Ekose gömlek', 50, 1),
];
const BOTTOMS = [P('Kot'), P('Kumaş pantolon'), P('Şort'), P('Eşofman'), P('Etek'), P('Uzun etek'), P('Kargo pantolon', 50), P('Şalvar', 70)];
const SHOES = [P('Spor ayakkabı'), P('Bot'), P('Terlik'), P('Klasik'), P('Bilekli ayakkabı', 40), P('Çizme', 60), P('Sandalet')];
const HATS = [
  P('Yok'), P('Kasket', 60), P('Ponponlu bere', 50), P('Beyzbol şapkası'), P('Başörtüsü'), P('Fötr', 90, 0), P('Kulaklık', 110),
  P('Taç', 600), P('Kedi kulağı', 120), P('Hasır şapka', 70), P('Aşçı şapkası', 80), P('Parti şapkası', 40), P('Çiçek tacı', 95), P('Bandana', 45),
];
const GLASSES = [P('Yok'), P('Yuvarlak'), P('Kemik çerçeve', 40), P('Güneş gözlüğü', 65), P('Kalp gözlük', 85)];
const EXTRAS = [P('Yok'), P('Atkı', 45), P('Sırt çantası', 75), P('Kolye', 55), P('Papyon', 35), P('Kelebek kanadı', 420), P('Pelerin', 260), P('Çapraz çanta', 60)];

// Görünüm 21 tamsayılık bir dizidir. Sıra değişmemeli (kayıtlı veriler buna bağlı).
const SLOTS = [
  { key: 'body', name: 'Beden', n: 2 },
  { key: 'skin', name: 'Ten', n: SKINS.length, colors: SKINS },
  { key: 'hair', name: 'Saç', n: HAIRS.length, parts: HAIRS },
  { key: 'hairC', name: 'Saç rengi', n: HAIR_COLORS.length, colors: HAIR_COLORS },
  { key: 'eyes', name: 'Göz', n: EYES.length, parts: EYES },
  { key: 'eyeC', name: 'Göz rengi', n: EYE_COLORS.length, colors: EYE_COLORS },
  { key: 'mouth', name: 'Ağız', n: MOUTHS.length, parts: MOUTHS },
  { key: 'beard', name: 'Sakal', n: BEARDS.length, parts: BEARDS },
  { key: 'top', name: 'Üst', n: TOPS.length, parts: TOPS },
  { key: 'topC', name: 'Üst rengi', n: CLOTH_COLORS.length, colors: CLOTH_COLORS },
  { key: 'topC2', name: 'İkinci renk', n: CLOTH_COLORS.length, colors: CLOTH_COLORS },
  { key: 'bottom', name: 'Alt', n: BOTTOMS.length, parts: BOTTOMS },
  { key: 'bottomC', name: 'Alt rengi', n: CLOTH_COLORS.length, colors: CLOTH_COLORS },
  { key: 'shoes', name: 'Ayakkabı', n: SHOES.length, parts: SHOES },
  { key: 'shoesC', name: 'Ayakkabı rengi', n: CLOTH_COLORS.length, colors: CLOTH_COLORS },
  { key: 'hat', name: 'Şapka', n: HATS.length, parts: HATS },
  { key: 'hatC', name: 'Şapka rengi', n: CLOTH_COLORS.length, colors: CLOTH_COLORS },
  { key: 'glasses', name: 'Gözlük', n: GLASSES.length, parts: GLASSES },
  { key: 'glassesC', name: 'Gözlük rengi', n: CLOTH_COLORS.length, colors: CLOTH_COLORS },
  { key: 'extra', name: 'Aksesuar', n: EXTRAS.length, parts: EXTRAS },
  { key: 'extraC', name: 'Aksesuar rengi', n: CLOTH_COLORS.length, colors: CLOTH_COLORS },
];
const SLOT = Object.fromEntries(SLOTS.map((s, i) => [s.key, i]));

/** Satın alınabilen kozmetik parçalar: "hat:7" gibi kimlikler. */
const COSMETICS = Object.create(null);
for (const s of SLOTS) {
  if (!s.parts) continue;
  s.parts.forEach((p, i) => {
    if (p.price) COSMETICS[`${s.key}:${i}`] = { id: `${s.key}:${i}`, slot: s.key, index: i, name: p.name, price: p.price };
  });
}

const encodeLook = (a) => a.join('.');

/** Metni/diziyi güvenli görünüme çevirir; sınır dışı değerler 0 olur. */
function decodeLook(v) {
  const a = Array.isArray(v) ? v : String(v || '').split('.').map(Number);
  return SLOTS.map((s, i) => {
    const n = a[i];
    return Number.isInteger(n) && n >= 0 && n < s.n ? n : 0;
  });
}

/** Sahip olunmayan ücretli parçaları ayıklar. owned: Set<string> | null (null = hepsi serbest) */
function sanitizeLook(v, owned) {
  const look = decodeLook(v);
  if (!owned) return look;
  SLOTS.forEach((s, i) => {
    if (!s.parts) return;
    const id = `${s.key}:${look[i]}`;
    if (COSMETICS[id] && !owned.has(id)) look[i] = 0;
  });
  return look;
}

function randomLook(rnd = Math.random) {
  const pick = (n) => Math.floor(rnd() * n);
  const free = (parts) => {
    const c = parts.map((p, i) => i).filter((i) => !parts[i].price);
    return c[pick(c.length)];
  };
  const body = pick(2);
  const look = SLOTS.map((s) => (s.parts ? free(s.parts) : pick(s.n)));
  look[SLOT.body] = body;
  const masc = body === 0;
  const hairs = masc ? [1, 2, 3, 4, 5, 14, 15, 1, 2, 3] : [5, 6, 7, 8, 9, 10, 12, 13, 6, 7, 8, 12];
  look[SLOT.hair] = hairs[pick(hairs.length)];
  look[SLOT.hairC] = pick(10);
  look[SLOT.eyes] = masc ? [0, 1, 5, 2][pick(4)] : [0, 1, 3, 3][pick(4)];
  look[SLOT.mouth] = [0, 0, 1, 2, 3][pick(5)];
  look[SLOT.beard] = masc && rnd() < 0.3 ? 1 + pick(4) : 0;
  look[SLOT.top] = masc ? [0, 1, 2, 3, 4, 5][pick(6)] : [0, 1, 3, 4, 5, 7, 8, 13][pick(8)];
  look[SLOT.bottom] = masc ? [0, 1, 2, 3][pick(4)] : [0, 1, 4, 5, 2][pick(5)];
  look[SLOT.bottomC] = [17, 18, 3, 2, 22, 21, 0, 16][pick(8)];
  look[SLOT.hat] = rnd() < 0.12 ? 3 : 0;
  look[SLOT.glasses] = rnd() < 0.14 ? 1 : 0;
  look[SLOT.glassesC] = 3;
  look[SLOT.extra] = 0;
  return look;
}

const DEFAULT_LOOK = [0, 1, 1, 1, 0, 0, 0, 0, 0, 14, 0, 0, 17, 0, 0, 0, 4, 0, 3, 0, 4];
return { SKINS, HAIR_COLORS, EYE_COLORS, CLOTH_COLORS, HAIRS, EYES, MOUTHS, BEARDS, TOPS, BOTTOMS, SHOES, HATS, GLASSES, EXTRAS, SLOTS, SLOT, COSMETICS, encodeLook, decodeLook, sanitizeLook, randomLook, DEFAULT_LOOK };
})();

// ──────── shared/catalog.js
const $shared_catalog = (() => {
// Eşya kataloğu: ölçüler, davranışlar, fiyatlar. Çizimler client/art/furni.js içinde.
// w: x genişliği, d: y derinliği (r=0 iken), h: üstüne konulabilen / oturulan yükseklik.
const { COUNTRIES } = $shared_ulkeler;

const FABRIC = [
  ['#b9503f', 'Kiremit'], ['#3f8080', 'Petrol'], ['#41619c', 'Çivit'], ['#d2a147', 'Hardal'], ['#7d6791', 'Mürdüm'],
  ['#e4d8c2', 'Krem'], ['#5a5964', 'Antrasit'], ['#cf9196', 'Gül kurusu'], ['#7f8c58', 'Zeytin'],
];
const WOOD = [['#b98556', 'Meşe'], ['#80553c', 'Ceviz'], ['#e7dfd0', 'Beyaz lake'], ['#4d4046', 'Abanoz']];
const POT = [['#bf6348', 'Kiremit'], ['#e9e4d8', 'Beyaz'], ['#41619c', 'Çivit'], ['#45434f', 'Siyah']];
const METAL = [['#bcc0c8', 'Çelik'], ['#c79a4c', 'Pirinç'], ['#4d4b58', 'Siyah'], ['#b9503f', 'Kırmızı']];

const CATS = [
  { id: 'oturma', name: 'Oturma' },
  { id: 'masa', name: 'Masa' },
  { id: 'yatak', name: 'Yatak odası' },
  { id: 'isik', name: 'Aydınlatma' },
  { id: 'dolap', name: 'Dolap ve raf' },
  { id: 'elektro', name: 'Elektronik' },
  { id: 'hali', name: 'Halı' },
  { id: 'bitki', name: 'Bitki' },
  { id: 'dekor', name: 'Dekor' },
  { id: 'duvar', name: 'Duvar süsü' },
  { id: 'dis', name: 'Dış mekân' },
  { id: 'koleksiyon', name: 'Koleksiyon' },
];

const F = Object.create(null); // prototipsiz: istemciden gelen adla güvenle aranır
const add = (id, name, cat, w, d, h, price, o = {}) => {
  F[id] = { id, name, cat, w, d, h, price, colors: null, ...o };
};

// ---- oturma
add('sandalye', 'Ahşap sandalye', 'oturma', 1, 1, 0.46, 25, { seat: 1, colors: FABRIC });
add('plastik', 'Bahçe sandalyesi', 'oturma', 1, 1, 0.45, 15, { seat: 1, colors: [['#f6f5f0', 'Beyaz'], ['#b9503f', 'Kırmızı'], ['#41619c', 'Mavi'], ['#5f8a57', 'Yeşil']] });
add('tabure', 'Hasır tabure', 'oturma', 1, 1, 0.38, 15, { seat: 1, colors: WOOD });
add('puf', 'Puf', 'oturma', 1, 1, 0.4, 30, { seat: 1, colors: FABRIC });
add('koltuk', 'Tekli koltuk', 'oturma', 1, 1, 0.46, 60, { seat: 1, colors: FABRIC });
add('berjer', 'Berjer', 'oturma', 1, 1, 0.48, 95, { seat: 1, colors: FABRIC });
add('kanepe', 'İkili kanepe', 'oturma', 2, 1, 0.46, 110, { seat: 1, colors: FABRIC });
add('kanepe3', 'Üçlü kanepe', 'oturma', 3, 1, 0.46, 150, { seat: 1, colors: FABRIC });
add('ofis', 'Ofis koltuğu', 'oturma', 1, 1, 0.5, 70, { seat: 1, colors: FABRIC });
add('bartabure', 'Bar taburesi', 'oturma', 1, 1, 0.68, 35, { seat: 1, colors: FABRIC });
add('minder', 'Yer minderi', 'oturma', 1, 1, 0.16, 20, { seat: 1, colors: FABRIC });
add('sedir', 'Sedir', 'oturma', 2, 1, 0.42, 130, { seat: 1, colors: [['#9c3a3c', 'Nar'], ['#41619c', 'Kobalt'], ['#3f8080', 'Turkuaz']] });
add('bank', 'Park bankı', 'oturma', 2, 1, 0.45, 55, { seat: 1, colors: WOOD });

// ---- masa
add('masa', 'Yemek masası', 'masa', 2, 1, 0.76, 60, { stack: 1, colors: WOOD });
add('masakare', 'Kare masa', 'masa', 1, 1, 0.76, 35, { stack: 1, colors: WOOD });
add('kafe', 'Kafe masası', 'masa', 1, 1, 0.76, 45, { stack: 1, colors: [['#f7f4ec', 'Mermer'], ['#b9503f', 'Mercan'], ['#3f8080', 'Turkuaz'], ['#45434f', 'Siyah']] });
add('sehpa', 'Orta sehpa', 'masa', 2, 1, 0.42, 50, { stack: 1, colors: WOOD });
add('camsehpa', 'Cam sehpa', 'masa', 1, 1, 0.42, 65, { stack: 1 });
add('calisma', 'Çalışma masası', 'masa', 2, 1, 0.76, 85, { stack: 1, colors: WOOD });
add('tezgah', 'Tezgâh', 'masa', 1, 1, 0.92, 55, { stack: 1, colors: [['#3f8080', 'Turkuaz'], ['#b9503f', 'Mercan'], ['#e7dfd0', 'Krem'], ['#80553c', 'Ceviz']] });
add('okey', 'Okey masası', 'masa', 1, 1, 0.76, 90, { stack: 1 });
add('piknik', 'Kareli örtülü masa', 'masa', 1, 1, 0.76, 40, { stack: 1, colors: [['#b9503f', 'Kırmızı'], ['#41619c', 'Mavi'], ['#5f8a57', 'Yeşil']] });

// ---- yatak odası
add('yatak', 'Tek kişilik yatak', 'yatak', 1, 2, 0.5, 90, { bed: 1, colors: FABRIC });
add('yatakc', 'Çift kişilik yatak', 'yatak', 2, 2, 0.5, 160, { bed: 1, colors: FABRIC });
add('komodin', 'Komodin', 'yatak', 1, 1, 0.55, 35, { stack: 1, colors: WOOD });
add('sifonyer', 'Şifonyer', 'yatak', 2, 1, 0.86, 80, { stack: 1, colors: WOOD });
add('gardirop', 'Gardırop', 'yatak', 2, 1, 2.05, 130, { colors: WOOD });

// ---- aydınlatma
add('lambader', 'Lambader', 'isik', 1, 1, 0, 45, { states: 2, on: 1, light: [[0.5, 0.5, 1.45, 2.6, '#ffd9a0', 1]], colors: [['#ffe6b3', 'Krem'], ['#ff9d86', 'Mercan'], ['#8ee0dc', 'Turkuaz']] });
add('masalamba', 'Masa lambası', 'isik', 1, 1, 0, 30, { states: 2, on: 1, light: [[0.5, 0.5, 0.45, 1.7, '#ffdca8', 0.9]], colors: FABRIC });
add('mum', 'Mumlar', 'isik', 1, 1, 0, 20, { states: 2, on: 1, light: [[0.5, 0.5, 0.35, 1.4, '#ffb861', 0.9]], anim: 4, ms: 140 });
add('lav', 'Lav lambası', 'isik', 1, 1, 0, 65, { states: 2, on: 1, light: [[0.5, 0.5, 0.4, 1.6, '#ff8bb0', 0.9]], anim: 6, ms: 260, colors: [['#ff5f8a', 'Pembe'], ['#6bd36f', 'Yeşil'], ['#5aa8ff', 'Mavi']] });
add('disko', 'Disko topu', 'isik', 1, 1, 0, 180, { states: 2, on: 1, light: [[0.5, 0.5, 1.7, 3.6, '#c9b6ff', 0.8]], anim: 6, ms: 120, disco: 1 });
add('fener', 'Kâğıt fener', 'isik', 1, 1, 0, 40, { states: 2, on: 1, light: [[0.5, 0.5, 0.5, 2, '#ffc27a', 0.95]], colors: [['#fff0cf', 'Krem'], ['#ff7d63', 'Kırmızı'], ['#9fe0c0', 'Nane']] });

// ---- dolap ve raf
add('kitaplik', 'Kitaplık', 'dolap', 1, 1, 1.9, 75, { colors: WOOD });
add('kitaplik2', 'Geniş kitaplık', 'dolap', 2, 1, 1.9, 120, { colors: WOOD });
add('konsol', 'Konsol dolap', 'dolap', 2, 1, 0.62, 70, { stack: 1, colors: WOOD });
add('vitrin', 'Vitrin', 'dolap', 1, 1, 1.75, 110, { colors: WOOD, light: [[0.5, 0.7, 1.2, 1.1, '#fff0c8', 0.6]] });
add('posta', 'Posta kutuları', 'dolap', 2, 1, 1.55, 95, {});
add('paravan', 'Paravan', 'dolap', 2, 1, 1.6, 60, { colors: FABRIC });

// ---- elektronik
add('tv', 'Tüplü televizyon', 'elektro', 1, 1, 0, 85, { states: 2, on: 1, light: [[0.5, 1, 0.4, 1.5, '#9fd4ff', 0.7]], anim: 4, ms: 240 });
add('ekran', 'Geniş ekran', 'elektro', 2, 1, 0, 190, { states: 2, on: 1, light: [[1, 1, 0.7, 2.2, '#9fd4ff', 0.8]], anim: 6, ms: 300 });
add('pikap', 'Pikap', 'elektro', 1, 1, 0, 95, { states: 2, on: 1, anim: 4, ms: 130, music: 1, colors: WOOD });
add('atari', 'Atari makinesi', 'elektro', 1, 1, 1.75, 220, { states: 2, on: 1, light: [[0.5, 1, 1, 1.6, '#8df0ff', 0.8]], anim: 6, ms: 180, colors: [['#7d6791', 'Mor'], ['#b9503f', 'Kırmızı'], ['#41619c', 'Mavi']] });
add('buzdolabi', 'Buzdolabı', 'elektro', 1, 1, 1.7, 120, { states: 2, light: [[0.5, 1, 0.9, 1.2, '#eaf6ff', 0.7]], colors: [['#f4f3ee', 'Beyaz'], ['#9cc4bc', 'Nane'], ['#b9503f', 'Kırmızı'], ['#d2a147', 'Sarı']], give: 'limonata' });
add('ocak', 'Fırınlı ocak', 'elektro', 1, 1, 0.92, 110, { states: 2, anim: 3, ms: 160, light: [[0.5, 0.9, 0.9, 1, '#ff9a4d', 0.6]] });
add('bilgisayar', 'Bilgisayar', 'elektro', 1, 1, 0, 140, { states: 2, on: 1, light: [[0.5, 0.8, 0.4, 1.2, '#a6e3ff', 0.7]], anim: 4, ms: 420 });
add('hoparlor', 'Hoparlör', 'elektro', 1, 1, 1.15, 80, { anim: 2, ms: 200, states: 2, on: 1 });
add('dj', 'DJ kabini', 'elektro', 2, 1, 1.0, 320, { states: 2, on: 1, anim: 6, ms: 120, light: [[1, 1, 0.8, 2, '#ff6fae', 0.8]], music: 2 });

// ---- halı (üstünde yürünür)
add('kilim', 'Kilim', 'hali', 2, 3, 0, 70, { rug: 1, colors: [['#9c3a3c', 'Nar'], ['#41619c', 'Kobalt'], ['#3f8080', 'Turkuaz']] });
add('hali3', 'Geniş halı', 'hali', 3, 3, 0, 95, { rug: 1, colors: [['#9c3a3c', 'Nar'], ['#33497e', 'Lacivert'], ['#3c6350', 'Yeşil']] });
add('yuvarlak', 'Yuvarlak halı', 'hali', 2, 2, 0, 55, { rug: 1, colors: FABRIC });
add('paspas', 'Kapı paspası', 'hali', 1, 1, 0, 15, { rug: 1, colors: [['#a98560', 'Hasır'], ['#b9503f', 'Mercan'], ['#7f8c58', 'Yeşil']] });
add('post', 'Peluş halı', 'hali', 2, 2, 0, 80, { rug: 1, colors: [['#f6f1e6', 'Beyaz'], ['#e3b3b6', 'Pembe'], ['#9aa2b1', 'Gri']] });

// ---- bitki
add('kaktus', 'Kaktüs', 'bitki', 1, 1, 0, 20, { colors: POT });
add('devetabani', 'Deve tabanı', 'bitki', 1, 1, 0, 45, { colors: POT });
add('sardunya', 'Sardunya', 'bitki', 1, 1, 0, 25, { colors: [['#b9503f', 'Kırmızı'], ['#d17f8f', 'Pembe'], ['#f6f3ec', 'Beyaz'], ['#7d6791', 'Mor']] });
add('palmiye', 'Salon palmiyesi', 'bitki', 1, 1, 0, 60, { colors: POT });
add('bonsai', 'Bonsai', 'bitki', 1, 1, 0, 75, {});
add('lale', 'Lale vazosu', 'bitki', 1, 1, 0, 35, { colors: [['#b9503f', 'Kırmızı'], ['#d2a147', 'Sarı'], ['#7d6791', 'Mor'], ['#f6f3ec', 'Beyaz']] });

// ---- dekor
add('semaver', 'Semaver', 'dekor', 1, 1, 0, 120, { states: 2, on: 1, anim: 4, ms: 260, give: 'cay' });
add('caytepsi', 'Çay tepsisi', 'dekor', 1, 1, 0, 30, { give: 'cay', anim: 4, ms: 300 });
add('kahvemak', 'Kahve makinesi', 'dekor', 1, 1, 0, 90, { give: 'kahve', colors: METAL });
add('kitaplar', 'Kitap yığını', 'dekor', 1, 1, 0.24, 12, { stack: 1 });
add('akvaryum', 'Akvaryum', 'dekor', 2, 1, 0, 170, { anim: 8, ms: 220, light: [[1, 0.7, 0.9, 1.6, '#8fe3ff', 0.6]] });
add('somine', 'Şömine', 'dekor', 2, 1, 1.25, 190, { stack: 1, states: 2, on: 1, anim: 4, ms: 130, light: [[1, 1, 0.4, 3, '#ff9a4d', 1]] });
add('kedi', 'Uyuyan kedi', 'dekor', 1, 1, 0, 160, { anim: 4, ms: 420, colors: [['#e8964a', 'Sarman'], ['#4b4754', 'Kara'], ['#d8d4cc', 'Kır'], ['#f6f0e4', 'Beyaz']] });
add('kedikule', 'Kedi kulesi', 'dekor', 1, 1, 1.4, 70, {});
add('heykel', 'Mermer büst', 'dekor', 1, 1, 0, 130, {});
add('kure', 'Dünya küresi', 'dekor', 1, 1, 0, 55, {});
add('gitar', 'Gitar', 'dekor', 1, 1, 0, 85, { colors: [['#c0834a', 'Doğal'], ['#b9503f', 'Kırmızı'], ['#45434f', 'Siyah']] });
add('saatli', 'Ayaklı saat', 'dekor', 1, 1, 1.9, 140, { anim: 4, ms: 400 });
add('oyuncak', 'Peluş ayı', 'dekor', 1, 1, 0, 50, { colors: [['#a98560', 'Kahve'], ['#e3b3b6', 'Pembe'], ['#9cc4bc', 'Nane']] });

// ---- duvar süsü (duvara asılır)
const wall = (id, name, w, h, price, o = {}) => add(id, name, 'duvar', w, 1, h, price, { wall: 1, ...o });
wall('pencere', 'Pencere', 1.25, 1.35, 60, { colors: [['#f7f4ec', 'Beyaz'], ['#80553c', 'Ceviz'], ['#3f8080', 'Turkuaz']] });
wall('tablo1', 'Boğaz tablosu', 1.1, 0.75, 55);
wall('tablo2', 'Balon tablosu', 0.8, 1, 55);
wall('tablo3', 'Kedi portresi', 0.7, 0.85, 45);
wall('nazar', 'Nazar boncuğu', 0.5, 0.5, 20);
wall('duvarsaat', 'Duvar saati', 0.55, 0.55, 30, { colors: FABRIC });
wall('duvarraf', 'Duvar rafı', 1, 0.62, 40, { colors: WOOD });
wall('bayrak', 'Flama ipi', 1.9, 0.5, 25);
wall('ulke', 'Ülke bayrağı', 1.25, 0.72, 35, { flags: 1, colors: COUNTRIES.map((c) => [c.hex, c.name, c.id]) });
wall('peri', 'Peri ışıkları', 1.9, 0.55, 45, { light: [[0.95, 0.15, 0.2, 1.7, '#ffd28a', 0.7]], anim: 2, ms: 600 });
wall('neon', 'Neon yazı', 1.65, 0.7, 150, { light: [[0.75, 0.2, 0.35, 2.4, '#ff7ab8', 0.9]], colors: [['#ff5fa2', 'Pembe'], ['#3fe0d0', 'Turkuaz'], ['#ffd23c', 'Sarı']] });
wall('ayna', 'Boy aynası', 0.75, 1.5, 70, { colors: WOOD });
wall('cini', 'Çini pano', 1, 1, 110);
wall('afis', 'Konser afişi', 0.7, 1, 18, { colors: [['#b9503f', 'Mercan'], ['#41619c', 'Kobalt'], ['#d2a147', 'Hardal']] });

// ---- dış mekân
add('fiskiye', 'Fıskiye', 'dis', 2, 2, 0, 260, { anim: 4, ms: 130 });
add('sokaklamba', 'Sokak lambası', 'dis', 1, 1, 0, 90, { states: 2, on: 1, light: [[0.5, 0.5, 2.1, 3.4, '#ffd58a', 1]] });
add('semsiye', 'Güneş şemsiyesi', 'dis', 1, 1, 0, 60, { colors: FABRIC });
add('sezlong', 'Şezlong', 'dis', 1, 2, 0.34, 65, { bed: 1, colors: FABRIC });
add('mangal', 'Mangal', 'dis', 1, 1, 0, 70, { states: 2, on: 1, anim: 4, ms: 150, light: [[0.5, 0.5, 0.8, 1.4, '#ff8d42', 0.9]] });
add('agac', 'Ağaç', 'dis', 1, 1, 0, 80, { colors: [['#4f9d55', 'Çınar'], ['#f4a6bf', 'Kiraz'], ['#e08a3c', 'Güz']] });
add('cali', 'Şimşir çit', 'dis', 1, 1, 0.75, 25, {});
add('cit', 'Bahçe çiti', 'dis', 1, 1, 0.6, 12, { colors: WOOD });
add('kopek', 'Köpek kulübesi', 'dis', 1, 1, 1, 65, { colors: FABRIC });
add('simitci', 'Simitçi arabası', 'dis', 2, 1, 0, 240, { give: 'simit' });
add('dondurmaci', 'Dondurma tezgâhı', 'dis', 2, 1, 0.95, 230, { give: 'dondurma', stack: 1 });
add('oyunkum', 'Kum havuzu', 'dis', 2, 2, 0, 55, { rug: 1 });

// ---- koleksiyon: "Mahallenin Kedileri" serisi (heykelcik) + numaralı sınırlı üretimler
const CAT_SERIES = [
  ['kd1', 'Sarman'], ['kd2', 'Tekir'], ['kd3', 'Karabaş'], ['kd4', 'Pamuk'],
  ['kd5', 'Kaptan'], ['kd6', 'Aşçı Fıstık'], ['kd7', 'Süpürgeci'], ['kd8', 'Yıldız'],
];
CAT_SERIES.forEach(([id, name], i) => add(id, `${name} heykelciği`, 'koleksiyon', 1, 1, 0, 45 + i * 10, { set: 'kediler', model: 'kedifigur', cat: 'koleksiyon', mi: i }));
add('altinsemaver', 'Altın semaver', 'koleksiyon', 1, 1, 0, 1500, { limited: 100, states: 2, on: 1, anim: 4, ms: 260, give: 'cay' });
add('gramofon', 'Antika gramofon', 'koleksiyon', 1, 1, 0, 900, { limited: 250, states: 2, on: 1, anim: 4, ms: 200, music: 3 });
add('ejder', 'Kristal zümrüdüanka', 'koleksiyon', 1, 1, 0, 2400, { limited: 50, anim: 6, ms: 180, light: [[0.5, 0.5, 0.8, 1.8, '#8df0e0', 0.9]] });
add('kupa1', 'İlk ev kupası', 'koleksiyon', 1, 1, 0, 0, { gift: 1 });
add('pasta', 'Hoş geldin pastası', 'koleksiyon', 1, 1, 0, 0, { gift: 1 });

const FURNI = F;

// ---- duvar kâğıtları ve zeminler (odaya uygulanır; envanterde "kaplama" olarak durur)
const WALLS = [
  { id: 0, name: 'Badana, krem', price: 0, hex: '#f3e3c3', kind: 'plain' },
  { id: 1, name: 'Badana, turkuaz', price: 20, hex: '#8fd1c8', kind: 'plain' },
  { id: 2, name: 'Badana, mercan', price: 20, hex: '#f2997f', kind: 'plain' },
  { id: 3, name: 'Çizgili, mavi', price: 30, hex: '#a9c9ea', kind: 'stripe', hex2: '#d8e8f6' },
  { id: 4, name: 'Çizgili, hardal', price: 30, hex: '#f0c765', kind: 'stripe', hex2: '#f8e2a4' },
  { id: 5, name: 'Lambri, ceviz', price: 45, hex: '#efe0c4', kind: 'panel', hex2: '#9c6644' },
  { id: 6, name: 'Lambri, yeşil', price: 45, hex: '#f0ead8', kind: 'panel', hex2: '#3f7f6c' },
  { id: 7, name: 'Tuğla', price: 50, hex: '#c96b4f', kind: 'brick' },
  { id: 8, name: 'Beyaz tuğla', price: 50, hex: '#ece8e0', kind: 'brick' },
  { id: 9, name: 'Çini kuşak', price: 90, hex: '#f7f7f2', kind: 'cini', hex2: '#2257b8' },
  { id: 10, name: 'Damask, mor', price: 60, hex: '#8a6cb8', kind: 'damask', hex2: '#a78ad0' },
  { id: 11, name: 'Yıldızlı gece', price: 80, hex: '#2c3a78', kind: 'stars', hex2: '#ffe28a' },
  { id: 12, name: 'Puantiye, pembe', price: 35, hex: '#f6c3cd', kind: 'dots', hex2: '#fff3f1' },
  { id: 13, name: 'Yaprak desenli', price: 60, hex: '#dcebd2', kind: 'leaf', hex2: '#6fa86d' },
  { id: 14, name: 'Beton', price: 40, hex: '#aeb3bb', kind: 'concrete' },
];
const FLOORS = [
  { id: 0, name: 'Meşe parke', price: 0, hex: '#d39a5c', kind: 'parquet' },
  { id: 1, name: 'Ceviz parke', price: 25, hex: '#99643f', kind: 'parquet' },
  { id: 2, name: 'Balıksırtı', price: 45, hex: '#c98f55', kind: 'herring' },
  { id: 3, name: 'Damalı karo', price: 30, hex: '#f2efe6', kind: 'checker', hex2: '#4a5a78' },
  { id: 4, name: 'Damalı, mercan', price: 30, hex: '#f8ead8', kind: 'checker', hex2: '#e5735a' },
  { id: 5, name: 'Halıfleks, kobalt', price: 25, hex: '#4a6fc0', kind: 'carpet' },
  { id: 6, name: 'Halıfleks, bordo', price: 25, hex: '#a83e4c', kind: 'carpet' },
  { id: 7, name: 'Mermer', price: 70, hex: '#e9e6e2', kind: 'marble' },
  { id: 8, name: 'Karo siman', price: 85, hex: '#f3ecdc', kind: 'cement', hex2: '#2f7f8f' },
  { id: 9, name: 'Çim', price: 40, hex: '#7cb85a', kind: 'grass' },
  { id: 10, name: 'Beton', price: 20, hex: '#b4b8bd', kind: 'concrete' },
  { id: 11, name: 'Ahşap güverte', price: 40, hex: '#a98560', kind: 'deck' },
  { id: 12, name: 'Kum', price: 40, hex: '#f0d9a0', kind: 'sand' },
  { id: 13, name: 'Arnavut kaldırımı', price: 45, hex: '#9b9aa6', kind: 'cobble' },
  { id: 14, name: 'Dans pisti', price: 160, hex: '#7d6791', kind: 'dance', hex2: '#ff7ab8' },
];

const defOf = (t) => F[t] || null;
const variantCount = (def) => (def.colors ? def.colors.length : 1);

/** r yönüne göre ayak izi. */
const footprint = (def, r) => (r & 1 ? [def.d, def.w] : [def.w, def.d]);

/** Geri dönüşüm (satış) bedeli: fiyatın %40'ı. Hediyeler satılamaz. */
const resaleOf = (def) => (def.gift || def.limited ? 0 : Math.floor(def.price * 0.4));
return { FABRIC, WOOD, POT, CATS, CAT_SERIES, FURNI, WALLS, FLOORS, defOf, variantCount, footprint, resaleOf };
})();

// ──────── shared/quests.js
const $shared_quests = (() => {
// Görevler. ev: sayılan olay, n: hedef, coins: ödül, item: hediye eşya
const STARTER = [
  { id: 's_look', name: 'Aynaya bak', desc: 'Karakterinin görünüşünü değiştir.', ev: 'look', n: 1, coins: 20 },
  { id: 's_room', name: 'Anahtar teslim', desc: 'İlk daireni oluştur.', ev: 'room', n: 1, coins: 50, item: 'kupa1' },
  { id: 's_place', name: 'Yerleşme günü', desc: 'Dairene 5 eşya yerleştir.', ev: 'place', n: 5, coins: 40 },
  { id: 's_visit', name: 'Mahalle turu', desc: '4 ortak mekânı gez.', ev: 'pub', n: 4, coins: 40, uniq: 1 },
  { id: 's_buy', name: 'İlk alışveriş', desc: 'Mağazadan bir eşya al.', ev: 'buy', n: 1, coins: 25 },
  { id: 's_friend', name: 'Yeni komşu', desc: 'Bir arkadaş edin.', ev: 'friend', n: 1, coins: 50 },
  { id: 's_trade', name: 'El sıkışma', desc: 'Bir takası tamamla.', ev: 'trade', n: 1, coins: 40 },
  { id: 's_ulke', name: 'Pasaportunu al', desc: '3 farklı ülke sunucusunu gez.', ev: 'ulke', n: 3, coins: 50, uniq: 1 },
  { id: 's_paint', name: 'Usta eli', desc: 'Odanın duvarını ya da zeminini değiştir.', ev: 'paint', n: 1, coins: 30 },
];

const DAILY_POOL = [
  { id: 'd_chat', name: 'Laf lafı açar', desc: 'Odalarda 10 mesaj yaz.', ev: 'chat', n: 10, coins: 20 },
  { id: 'd_visit', name: 'Kapı kapı', desc: '3 farklı oda ziyaret et.', ev: 'visit', n: 3, coins: 25, uniq: 1 },
  { id: 'd_dance', name: 'Kıpır kıpır', desc: 'Bir odada dans et.', ev: 'dance', n: 1, coins: 15 },
  { id: 'd_tea', name: 'Çay molası', desc: 'Bir içecek ya da atıştırmalık al.', ev: 'give', n: 1, coins: 15 },
  { id: 'd_wave', name: 'Selam sabah', desc: 'Birine el salla.', ev: 'wave', n: 1, coins: 15 },
  { id: 'd_place', name: 'Düzen kur', desc: '3 eşya yerleştir ya da yerini değiştir.', ev: 'place', n: 3, coins: 20 },
  { id: 'd_sit', name: 'Bir soluk', desc: '2 kez bir yere otur.', ev: 'sit', n: 2, coins: 15 },
  { id: 'd_dm', name: 'Halini hatırını sor', desc: 'Bir arkadaşına mesaj gönder.', ev: 'dm', n: 1, coins: 20 },
  { id: 'd_walk', name: 'Adım adım', desc: '100 karo yürü.', ev: 'step', n: 100, coins: 25 },
];

/** Başka bir oyuncu gerektiren olaylar: tek kişilik sürümde bu görevler verilmez. */
const SOCIAL = ['friend', 'trade', 'dm'];
const alone = (l) => l.filter((q) => !SOCIAL.includes(q.ev));
const starterQuests = (solo) => (solo ? alone(STARTER) : STARTER);

/** Gün anahtarına göre herkese aynı 3 görev. day: 'YYYY-MM-DD' */
function dailyQuests(day, solo = false) {
  let h = 2166136261;
  for (const c of day) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  const pool = solo ? alone(DAILY_POOL) : DAILY_POOL.slice();
  const out = [];
  for (let i = 0; i < 3; i++) {
    h = Math.imul(h ^ (h >>> 15), 2246822519);
    out.push(pool.splice((h >>> 0) % pool.length, 1)[0]);
  }
  return out;
}

const BADGES = {
  ilkev: { name: 'Ev sahibi', desc: 'İlk dairesini açtı.' },
  dost: { name: 'Can dostu', desc: '10 arkadaşı oldu.' },
  gezgin: { name: 'Mahallenin gezgini', desc: '50 farklı oda gezdi.' },
  dunya: { name: 'Dünya vatandaşı', desc: '12 ülke sunucusunun hepsini gezdi.' },
  tuccar: { name: 'Tüccar', desc: '10 takas tamamladı.' },
  kediler: { name: 'Kedi dostu', desc: 'Mahallenin Kedileri serisini tamamladı.' },
  hafta: { name: 'Müdavim', desc: '7 gün üst üste uğradı.' },
  yonetici: { name: 'Apartman yöneticisi', desc: 'Komşu Apartmanı yönetim ekibinden.' },
};
return { STARTER, DAILY_POOL, starterQuests, dailyQuests, BADGES };
})();

// ──────── shared/text.js
const $shared_text = (() => {
// Metin temizliği ve basit küfür süzgeci.
const { LIMITS } = $shared_constants;

// Görünmez/kontrol/yön değiştirme karakterleri
const BAD = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]/g;

function clean(s, max) {
  if (typeof s !== 'string') return '';
  const t = s.normalize('NFC').replace(BAD, ' ').replace(/\s+/g, ' ').trim();
  return [...t].slice(0, max).join('');
}

const NAME = /^[A-Za-zÇĞİÖŞÜçğıöşüÂâÎîÛû0-9_.-]+$/;
/** Hata metni ya da null döner. */
function nameError(n) {
  if (typeof n !== 'string') return 'Bir isim yaz.';
  const len = [...n].length;
  if (len < LIMITS.nameMin) return `İsim en az ${LIMITS.nameMin} harf olmalı.`;
  if (len > LIMITS.nameMax) return `İsim en çok ${LIMITS.nameMax} harf olabilir.`;
  if (!NAME.test(n)) return 'İsimde yalnızca harf, rakam, nokta, tire ve alt çizgi olabilir.';
  if (!/[A-Za-zÇĞİÖŞÜçğıöşü]/.test(n)) return 'İsimde en az bir harf olmalı.';
  if (filter(n) !== n) return 'Bu isim kullanılamaz.';
  if (/^(yonetici|yönetici|admin|moderator|moderatör|destek|komsu|komşu)$/i.test(n)) return 'Bu isim ayrılmış.';
  return null;
}

// Süzgeç listesi düz metin görünmesin diye base64. Genişletmek için: btoa(encodeURIComponent('kelime,kelime'))
const LIST = 'YW1rLGFtJUM0JUIxbmEsYW1pbmEsb3Jvc3B1LHBpJUMzJUE3LHNpa2ltLHNpa2VyLHNpa3RpcixzaWtleWltLHNpa3RpLHlhcnJhayxnJUMzJUI2dHZlcmVuLGlibmUsa2FocGUscHUlQzUlOUZ0LHBlemV2ZW5r';
const decode = (b) => (typeof atob === 'function' ? atob(b) : Buffer.from(b, 'base64').toString('latin1'));
let words = decodeURIComponent(decode(LIST)).split(',').map((w) => w.trim()).filter(Boolean);
function setFilter(list) {
  words = list.map((w) => String(w).trim().toLocaleLowerCase('tr-TR')).filter(Boolean);
}
const SUB = { 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't', $: 's', '@': 'a' };
function filter(s) {
  const src = [...s];
  const low = src.map((c) => SUB[c] || c.toLocaleLowerCase('tr-TR')[0] || c);
  const joined = low.join('');
  let hit = null;
  for (const w of words) {
    let i = joined.indexOf(w);
    while (i >= 0) {
      const before = i === 0 || !/\p{L}/u.test(joined[i - 1]);
      if (before) {
        hit = hit || new Set();
        for (let k = 0; k < w.length; k++) hit.add(i + k);
      }
      i = joined.indexOf(w, i + 1);
    }
  }
  if (!hit || low.length !== joined.length) return s;
  return src.map((c, i) => (hit.has(i) ? '•' : c)).join('');
}
return { clean, nameError, setFilter, filter };
})();

// ──────── game/base.js
const $game_base = (() => {
// Çekirdeğin küçük ortak parçaları: kural hatası ve gün hesabı.
class GameError extends Error {
  constructor(m, code = 'no') {
    super(m);
    this.code = code;
  }
}
const fail = (m, code) => {
  throw new GameError(m, code);
};

/** Türkiye gününe göre 'YYYY-MM-DD'. */
const dayKey = (ts) => new Date(ts + 3 * 3600000).toISOString().slice(0, 10);
return { GameError, fail, dayKey };
})();

// ──────── shared/models.js
const $shared_models = (() => {
// Oda planları. Satır = y, sütun = x. 'x' boşluk, rakam = zemin kademesi (her kademe 0.25 birim).
// door: girişin içerideki karosu ve hangi duvarda olduğu ('l' = sol duvar x=0, 'r' = sağ duvar y=0).

const STEP = 0.25;

const P = (id, name, cap, price, door, rows, extra = {}) => ({ id, name, cap, price, door, rows, w: Math.max(...rows.map((r) => r.length)), h: rows.length, ...extra });
const box = (w, h) => Array.from({ length: h }, () => '0'.repeat(w));

/** Oyuncuların seçebildiği daire planları. */
const PLANS = [
  P('oda', 'Tek göz oda', 10, 0, { x: 0, y: 4, side: 'l' }, box(7, 7)),
  P('salon', 'Salon', 16, 0, { x: 0, y: 6, side: 'l' }, box(10, 9)),
  P('koridor', 'Uzun daire', 15, 0, { x: 0, y: 2, side: 'l' }, box(14, 6)),
  P('lsekli', 'L daire', 18, 50, { x: 0, y: 8, side: 'l' }, [
    'xxxx000000', 'xxxx000000', 'xxxx000000', 'xxxx000000', '0000000000', '0000000000', '0000000000', '0000000000', '0000000000', '0000000000',
  ]),
  P('sahneli', 'Sahneli salon', 25, 100, { x: 0, y: 8, side: 'l' }, [
    '222222222222', '222222222222', '222222222222', '111111111111', '000000000000', '000000000000', '000000000000', '000000000000', '000000000000', '000000000000', '000000000000',
  ]),
  P('asmakat', 'Asma katlı loft', 25, 150, { x: 0, y: 10, side: 'l' }, [
    '444433210000', '444433210000', '444433210000', '444433210000', '333333210000', '333333210000', '222222210000', '111111110000', '000000000000', '000000000000', '000000000000', '000000000000',
  ]),
  P('avlulu', 'İç avlulu ev', 30, 150, { x: 0, y: 10, side: 'l' }, [
    '00000000000000', '00000000000000', '00000000000000', '0000xxxxxx0000', '0000xxxxxx0000', '0000xxxxxx0000', '0000xxxxxx0000', '00000000000000', '00000000000000', '00000000000000', '00000000000000', '00000000000000',
  ]),
  P('buyuk', 'Büyük salon', 40, 250, { x: 0, y: 9, side: 'l' }, box(16, 14)),
];

/** Herkese açık mekânların planları (game/seed.js içinde döşenir). zones: farklı zemin döşenen bölgeler. */
const PUBLIC_PLANS = [
  P('hol', 'Giriş holü', 50, 0, { x: 0, y: 9, side: 'l' }, [
    '11111111111111', '11111111111111', '11111111111111', '00000000000000', '00000000000000', '00000000000000', '00000000000000', '00000000000000', '00000000000000', '00000000000000', '00000000000000', '00000000000000', '00000000000000',
  ], { zones: [{ x: 0, y: 0, w: 14, h: 3, f: 0 }] }),
  P('kafe', 'Köşe kafe', 40, 0, { x: 0, y: 8, side: 'l' }, box(13, 11), { zones: [{ x: 0, y: 0, w: 8, h: 3, f: 3 }] }),
  P('teras', 'Çatı terası', 50, 0, { x: 12, y: 0, side: 'r' }, box(14, 13), { open: 'gece', zones: [{ x: 4, y: 3, w: 6, h: 5, f: 14 }] }),
  P('avlu', 'Mahalle avlusu', 50, 0, { x: 0, y: 7, side: 'l' }, box(15, 14), {
    zones: [{ x: 0, y: 6, w: 15, h: 3, f: 13 }, { x: 6, y: 0, w: 3, h: 14, f: 13 }, { x: 5, y: 5, w: 5, h: 5, f: 13 }],
  }),
  P('atari', 'Atari salonu', 40, 0, { x: 0, y: 6, side: 'l' }, box(13, 10), { zones: [{ x: 5, y: 5, w: 4, h: 3, f: 14 }] }),
  P('sahil', 'Sahil', 50, 0, { x: 5, y: 0, side: 'r' }, box(16, 12), { open: 'sahil', zones: [{ x: 0, y: 0, w: 16, h: 2, f: 11 }] }),
];

const MODELS = Object.fromEntries([...PLANS, ...PUBLIC_PLANS].map((m) => [m.id, m]));

/** Karo kademesi; oda dışı -1. */
function levelAt(m, x, y) {
  const r = m.rows[y];
  if (!r || x < 0 || x >= r.length) return -1;
  const c = r.charCodeAt(x);
  return c === 120 ? -1 : c - 48;
}
const floorZ = (m, x, y) => Math.max(0, levelAt(m, x, y)) * STEP;

/** Sıradaki ilk dolu karo: sol duvarın x düzlemi / sağ duvarın y düzlemi. */
function wallX(m, y) {
  for (let x = 0; x < m.w; x++) if (levelAt(m, x, y) >= 0) return x;
  return -1;
}
function wallY(m, x) {
  for (let y = 0; y < m.h; y++) if (levelAt(m, x, y) >= 0) return y;
  return -1;
}
return { STEP, PLANS, PUBLIC_PLANS, MODELS, levelAt, floorZ, wallX, wallY };
})();

// ──────── shared/grid.js
const $shared_grid = (() => {
// Oda ızgarası: hangi karo dolu, nereye oturulur, üst üste koyma yüksekliği.
// Sunucu son sözü söyler; istemci aynı hesabı yerleştirme önizlemesi için kullanır.
const { FURNI, footprint } = $shared_catalog;
const { levelAt, STEP, wallX, wallY } = $shared_models;

class Grid {
  constructor(model) {
    this.m = model;
    this.w = model.w;
    this.h = model.h;
    this.items = new Map();
    this.cells = Array.from({ length: this.w * this.h }, () => []);
  }

  cellsOf(it) {
    const d = FURNI[it.t];
    if (!d || d.wall) return [];
    const [w, h] = footprint(d, it.d);
    const out = [];
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) out.push([it.x + x, it.y + y]);
    return out;
  }

  add(it) {
    this.items.set(it.id, it);
    for (const [x, y] of this.cellsOf(it)) if (this.in(x, y)) this.cells[y * this.w + x].push(it);
  }

  remove(id) {
    const it = this.items.get(id);
    if (!it) return null;
    this.items.delete(id);
    for (const [x, y] of this.cellsOf(it)) {
      if (!this.in(x, y)) continue;
      const c = this.cells[y * this.w + x];
      const i = c.indexOf(it);
      if (i >= 0) c.splice(i, 1);
    }
    return it;
  }

  in(x, y) {
    return x >= 0 && y >= 0 && x < this.w && y < this.h;
  }
  level(x, y) {
    return levelAt(this.m, x, y);
  }
  floor(x, y) {
    return Math.max(0, this.level(x, y)) * STEP;
  }
  at(x, y) {
    return this.in(x, y) ? this.cells[y * this.w + x] : [];
  }

  /** Karodaki en üst (halı olmayan) eşya. */
  top(x, y, ignore) {
    let best = null;
    for (const it of this.at(x, y)) {
      if (it.id === ignore) continue;
      if (FURNI[it.t].rug) continue;
      if (!best || it.z >= best.z) best = it;
    }
    return best;
  }

  /** Oturulabilir / yatılabilir eşya. */
  seat(x, y) {
    const t = this.top(x, y);
    if (!t) return null;
    const d = FURNI[t.t];
    return d.seat || d.bed ? t : null;
  }

  /** Yürürken geçilebilir mi? goal=true ise oturma yerleri de olur. */
  walkable(x, y, goal) {
    if (!this.in(x, y) || this.level(x, y) < 0) return false;
    const t = this.top(x, y);
    if (!t) return true;
    if (!goal) return false;
    const d = FURNI[t.t];
    return !!(d.seat || d.bed);
  }
  hop(ax, ay, bx, by) {
    return Math.abs(this.level(ax, ay) - this.level(bx, by)) <= 1;
  }

  /**
   * Eşya buraya konabilir mi? Dönen: { z } ya da { err }
   * busy(x,y): karoda karakter var mı
   */
  place(t, x, y, d, ignore, busy) {
    const def = FURNI[t];
    if (!def) return { err: 'Bilinmeyen eşya.' };
    const [w, h] = footprint(def, d);
    let z = null;
    const door = this.m.door;
    for (let j = 0; j < h; j++) {
      for (let i = 0; i < w; i++) {
        const X = x + i;
        const Y = y + j;
        if (!this.in(X, Y) || this.level(X, Y) < 0) return { err: 'Oda dışına konamaz.' };
        if (!def.rug && X === door.x && Y === door.y) return { err: 'Kapının önü boş kalmalı.' };
        let cz = this.floor(X, Y);
        if (!def.rug) {
          if (busy && busy(X, Y) && !def.seat) return { err: 'Orada biri duruyor.' };
          const top = this.top(X, Y, ignore);
          if (top) {
            const td = FURNI[top.t];
            if (!td.stack) return { err: 'Bu eşyanın üstüne konamaz.' };
            if (def.seat || def.bed) return { err: 'Buna sığmaz.' };
            cz = top.z + td.h;
          }
        }
        if (z === null) z = cz;
        else if (Math.abs(z - cz) > 0.001) return { err: 'Zemin düz değil.' };
      }
    }
    if (z > 2.6) return { err: 'Çok yüksek oldu.' };
    return { z };
  }

  /** Bu eşyanın üstünde başka eşya duruyor mu? */
  covered(it) {
    const d = FURNI[it.t];
    if (!d.stack) return false;
    for (const [x, y] of this.cellsOf(it)) for (const o of this.at(x, y)) if (o !== it && !FURNI[o.t].rug && o.z > it.z + 0.01) return true;
    return false;
  }

  /**
   * Duvar eşyası konumu. side 'l'|'r'; u: duvar boyunca (sol duvarda y, sağda x), z: alt yükseklik.
   * Dönen { u, z } (yuvarlanmış) ya da { err }
   */
  placeWall(t, side, u, z) {
    const def = FURNI[t];
    if (!def || !def.wall) return { err: 'Bu bir duvar süsü değil.' };
    if (this.m.open) return { err: 'Burada duvar yok.' };
    u = Math.round(u * 32) / 32;
    z = Math.round(z * 40) / 40;
    if (!(z >= 0.15) || z + def.h > 3.0) return { err: 'Duvara sığmıyor.' };
    const a = Math.floor(u + 0.001);
    const b = Math.ceil(u + def.w - 0.001) - 1;
    const len = side === 'l' ? this.h : this.w;
    if (a < 0 || b >= len) return { err: 'Duvara sığmıyor.' };
    const f = side === 'l' ? wallX : wallY;
    const p = f(this.m, a);
    if (p < 0) return { err: 'Orada duvar yok.' };
    for (let i = a; i <= b; i++) if (f(this.m, i) !== p) return { err: 'Duvar burada köşe yapıyor.' };
    const dr = this.m.door;
    if (dr.side === side) {
      const k = side === 'l' ? dr.y : dr.x;
      if (u < k + 1 && u + def.w > k && z < 2.2) return { err: 'Kapının üstüne gelmez.' };
    }
    return { u, z };
  }
}
return { Grid };
})();

// ──────── shared/path.js
const $shared_path = (() => {
// A* yol bulma (8 yön, köşe kesmeden).
const { STEP_MS, DIAG_MS } = $shared_constants;

/**
 * @param w,h   ızgara
 * @param free  (x,y,isGoal) => boolean  girilebilir mi
 * @param hop   (ax,ay,bx,by) => boolean yükseklik farkı uygun mu
 * @returns [[x,y],…] başlangıç dâhil, ya da null
 */
function findPath(w, h, sx, sy, gx, gy, free, hop, limit = 4000) {
  if (sx === gx && sy === gy) return [[sx, sy]];
  if (gx < 0 || gy < 0 || gx >= w || gy >= h || !free(gx, gy, true)) return null;
  const N = w * h;
  const g = new Float32Array(N).fill(Infinity);
  const from = new Int32Array(N).fill(-1);
  const done = new Uint8Array(N);
  const H = (x, y) => {
    const dx = Math.abs(x - gx);
    const dy = Math.abs(y - gy);
    return Math.max(dx, dy) + 0.414 * Math.min(dx, dy);
  };
  // ikili yığın
  const heap = [];
  const push = (i, f) => {
    let k = heap.length;
    heap.push([i, f]);
    while (k > 0) {
      const p = (k - 1) >> 1;
      if (heap[p][1] <= heap[k][1]) break;
      [heap[p], heap[k]] = [heap[k], heap[p]];
      k = p;
    }
  };
  const pop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length) {
      heap[0] = last;
      let k = 0;
      for (;;) {
        const l = 2 * k + 1;
        const r = l + 1;
        let m = k;
        if (l < heap.length && heap[l][1] < heap[m][1]) m = l;
        if (r < heap.length && heap[r][1] < heap[m][1]) m = r;
        if (m === k) break;
        [heap[m], heap[k]] = [heap[k], heap[m]];
        k = m;
      }
    }
    return top[0];
  };
  const S = sy * w + sx;
  const G = gy * w + gx;
  g[S] = 0;
  push(S, H(sx, sy));
  let n = 0;
  while (heap.length && n++ < limit) {
    const i = pop();
    if (i === G) break;
    if (done[i]) continue;
    done[i] = 1;
    const x = i % w;
    const y = (i / w) | 0;
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        if (!dx && !dy) continue;
        const X = x + dx;
        const Y = y + dy;
        if (X < 0 || Y < 0 || X >= w || Y >= h) continue;
        const j = Y * w + X;
        if (done[j]) continue;
        const goal = j === G;
        if (!free(X, Y, goal) || !hop(x, y, X, Y)) continue;
        if (dx && dy && (!free(X, y, false) || !free(x, Y, false) || !hop(x, y, X, y) || !hop(x, y, x, Y))) continue;
        const c = g[i] + (dx && dy ? 1.414 : 1);
        if (c < g[j]) {
          g[j] = c;
          from[j] = i;
          push(j, c + H(X, Y));
        }
      }
    }
  }
  if (from[G] < 0) return null;
  const out = [];
  for (let i = G; i !== -1; i = from[i]) out.push([i % w, (i / w) | 0]);
  return out.reverse();
}

/** Yolun her noktasına varış süreleri (ms, birikimli). */
function pathTimes(p) {
  const t = [0];
  for (let i = 1; i < p.length; i++) t.push(t[i - 1] + (p[i][0] !== p[i - 1][0] && p[i][1] !== p[i - 1][1] ? DIAG_MS : STEP_MS));
  return t;
}
return { findPath, pathTimes };
})();

// ──────── game/room.js
const $game_room = (() => {
// Çalışan bir oda: karakterler, eşyalar, yürüyüş, yayın. Ağdan ve veritabanından habersizdir.
const { FURNI } = $shared_catalog;
const { MODELS } = $shared_models;
const { Grid } = $shared_grid;
const { findPath, pathTimes } = $shared_path;
const { ROT_DIR, DIRS, dirOf } = $shared_constants;
const { srvOf } = $shared_ulkeler;

const itemRow = (i) => [i.id, i.t, i.c | 0, i.x, i.y, i.z, i.d | 0, i.s | 0, i.w || 0, i.n || 0];

class Room {
  constructor(game, rec, items) {
    this.game = game;
    this.rec = rec;
    this.id = rec.id;
    this.model = MODELS[rec.model];
    this.grid = new Grid(this.model);
    for (const i of items) this.grid.add(i);
    this.ents = new Map();
    this.nextE = 1;
    this.walkers = new Set();
    this.emptySince = game.now();
    this.bells = new Map(); // uid -> ts (kapıda bekleyenler)
    this.bots = [];
  }

  get users() {
    let n = 0;
    for (const e of this.ents.values()) if (e.k === 'u') n++;
    return n;
  }
  canEdit(p) {
    return !this.rec.pub && (this.rec.owner === p.uid || p.user.role === 'admin' || (this.rec.rights || []).includes(p.uid));
  }
  isOwner(p) {
    return !this.rec.pub && (this.rec.owner === p.uid || p.user.role === 'admin');
  }

  // ---------------------------------------------------------------- yayın
  cast(msg, except = null) {
    const s = JSON.stringify(msg);
    for (const e of this.ents.values()) if (e.pl && e.pl !== except) e.pl.sendRaw(s);
  }

  json(e) {
    const o = { e: e.e, k: e.k, n: e.n, l: e.l, x: e.x, y: e.y, z: e.z, d: e.d, p: e.p };
    if (e.u) o.u = e.u;
    if (e.mt) o.mt = e.mt;
    if (e.dn) o.dn = e.dn;
    if (e.c) o.c = e.c;
    if (e.aw) o.aw = 1;
    if (e.rl) o.rl = e.rl;
    if (e.bd) o.bd = e.bd;
    if (e.ty) o.ty = 1;
    if (e.bot && e.bot.ask) o.q = this.game.opts.solo ? e.bot.ask.filter((q) => !/takas/i.test(q)) : e.bot.ask;
    if (e.walk) o.wk = { p: e.walk.p, s: e.walk.t, f: e.walk.f };
    return o;
  }

  snapshot(p) {
    const r = this.rec;
    return {
      id: r.id,
      name: r.name,
      desc: r.desc || '',
      srv: srvOf(r),
      pub: !!r.pub,
      owner: r.owner || null,
      ownerName: r.ownerName || '',
      model: r.model,
      wall: r.wall | 0,
      floor: r.floor | 0,
      light: r.light | 0,
      access: r.access,
      cap: r.cap,
      cat: r.cat | 0,
      edit: this.canEdit(p),
      own: this.isOwner(p),
      ev: this.game.eventOf(r.id),
      items: [...this.grid.items.values()].map(itemRow),
      ents: [...this.ents.values()].map((e) => this.json(e)),
      me: p.ent.e,
      now: this.game.now(),
    };
  }

  // ---------------------------------------------------------------- giriş / çıkış
  addUser(p) {
    const dr = this.model.door;
    const u = p.user;
    const e = {
      e: this.nextE++, k: 'u', u: u.id, n: u.name, l: u.look, mt: u.motto || '', bd: u.badge || '', rl: u.role === 'user' ? '' : u.role,
      x: dr.x, y: dr.y, z: this.grid.floor(dr.x, dr.y), d: dr.side === 'l' ? 2 : 4, p: 'std', dn: 0, c: null, aw: false, ty: false, walk: null, pl: p, steps: 0,
    };
    p.ent = e;
    p.room = this;
    this.ents.set(e.e, e);
    this.emptySince = 0;
    this.cast({ t: 'en', e: this.json(e) }, p);
    // girişte bir adım içeri
    const f = DIRS[e.d];
    const tx = dr.x + f[0];
    const ty = dr.y + f[1];
    if (this.grid.walkable(tx, ty, false) && !this.taken(tx, ty, e)) this.walk(e, tx, ty);
    return e;
  }

  removeUser(p) {
    const e = p.ent;
    if (!e) return;
    this.ents.delete(e.e);
    this.walkers.delete(e);
    p.ent = null;
    p.room = null;
    this.cast({ t: 'lv', e: e.e });
    if (!this.users) this.emptySince = this.game.now();
  }

  addBot(b) {
    const e = {
      e: this.nextE++, k: 'b', u: null, n: b.name, l: b.look, mt: b.motto || '', bd: '', rl: 'gorevli',
      x: b.x, y: b.y, z: this.grid.floor(b.x, b.y), d: b.d ?? 4, p: 'std', dn: b.dance || 0, c: b.carry || null, aw: false, ty: false, walk: null, pl: null, bot: b, steps: 0,
    };
    this.ents.set(e.e, e);
    this.bots.push(e);
    b.nextMove = this.game.now() + 4000 + this.game.rnd() * 8000;
    b.nextSay = this.game.now() + 6000 + this.game.rnd() * 15000;
    return e;
  }

  // ---------------------------------------------------------------- hareket
  /** Karonun son sahibi (yürüyenler için hedefi). */
  taken(x, y, except) {
    for (const e of this.ents.values()) {
      if (e === except) continue;
      const q = e.walk ? e.walk.p[e.walk.p.length - 1] : [e.x, e.y];
      if (q[0] === x && q[1] === y) return e;
    }
    return null;
  }

  /** Karakterin şu an bastığı karo (yürürken de doğru). */
  posOf(e) {
    if (!e.walk) return [e.x, e.y];
    const el = this.game.now() - e.walk.t;
    let i = 0;
    while (i < e.walk.p.length - 1 && e.walk.tm[i + 1] <= el) i++;
    return e.walk.p[i];
  }

  /** Yatakta baş ucunun karosu. */
  bedHead(it, x, y) {
    const d = it.d | 0;
    if (d === 0) return [x, it.y];
    if (d === 1) return [it.x + 1, y];
    if (d === 2) return [x, it.y + 1];
    return [it.x, y];
  }

  /** Hedefte alınacak duruş. */
  finish(x, y, dir) {
    const s = this.grid.seat(x, y);
    if (!s) return { p: 'std', z: this.restZ(x, y), d: dir };
    const d = FURNI[s.t];
    return { p: d.bed ? 'lay' : 'sit', z: s.z + d.h, d: ROT_DIR[s.d | 0] };
  }
  restZ(x, y) {
    return this.grid.floor(x, y);
  }

  walk(e, gx, gy) {
    const now = this.game.now();
    e.then = null;
    let sx = e.x;
    let sy = e.y;
    let t0 = now;
    let head = null;
    if (e.walk) {
      const w = e.walk;
      const el = now - w.t;
      let i = 0;
      while (i < w.p.length - 1 && w.tm[i + 1] <= el) i++;
      if (i < w.p.length - 1) {
        head = w.p[i];
        [sx, sy] = w.p[i + 1];
        t0 = w.t + w.tm[i];
        e.steps += i;
      } else [sx, sy] = w.p[i];
    }
    const g = this.grid;
    const bed = g.seat(gx, gy);
    if (bed && FURNI[bed.t].bed) [gx, gy] = this.bedHead(bed, gx, gy);
    const free = (x, y, goal) => g.walkable(x, y, goal);
    const hop = (a, b, c, d) => g.hop(a, b, c, d);
    const ok = (x, y) => g.walkable(x, y, true) && !this.taken(x, y, e);
    let list = [];
    if (ok(gx, gy)) list = [[gx, gy]];
    else {
      // dolu bir yere tıklandı: en yakın boş komşuya git
      for (let y = -1; y <= 1; y++) for (let x = -1; x <= 1; x++) if ((x || y) && g.walkable(gx + x, gy + y, false) && ok(gx + x, gy + y)) list.push([gx + x, gy + y]);
      list.sort((a, b) => Math.hypot(a[0] - sx, a[1] - sy) - Math.hypot(b[0] - sx, b[1] - sy));
    }
    let path = null;
    for (const [x, y] of list.slice(0, 5)) {
      path = findPath(g.w, g.h, sx, sy, x, y, free, hop);
      if (path) break;
    }
    if (!path) return false;
    if (head) path.unshift(head);
    if (path.length < 2) return false;
    const n = path.length;
    const dir = dirOf(path[n - 1][0] - path[n - 2][0], path[n - 1][1] - path[n - 2][1]);
    const f = this.finish(path[n - 1][0], path[n - 1][1], dir);
    e.walk = { p: path, t: t0, tm: pathTimes(path), f };
    e.p = 'std';
    if (e.dn && f.p !== 'std') e.dn = 0;
    this.walkers.add(e);
    this.cast({ t: 'wk', e: e.e, p: path, s: t0, f });
    return true;
  }

  arrive(e) {
    const w = e.walk;
    const [x, y] = w.p[w.p.length - 1];
    e.steps += w.p.length - 1;
    e.walk = null;
    this.walkers.delete(e);
    e.x = x;
    e.y = y;
    const f = this.finish(x, y, w.f.d);
    e.p = f.p;
    e.z = f.z;
    e.d = f.d;
    if (f.p !== w.f.p || f.z !== w.f.z) this.state(e, { p: e.p, z: e.z, d: e.d, x, y });
    if (e.pl) {
      if (e.p === 'sit' || e.p === 'lay') this.game.quest(e.pl, 'sit', 1);
      if (e.steps) this.game.quest(e.pl, 'step', e.steps);
    }
    e.steps = 0;
    const then = e.then; // varınca yapılacak iş (ör. çay almak)
    e.then = null;
    if (then) then();
  }

  state(e, o) {
    this.cast({ t: 'st', e: e.e, ...o });
  }

  /** Oturduğu/bastığı zemin değişenleri düzelt; yolu kapananları yeniden yönlendir. */
  settle() {
    for (const e of this.ents.values()) {
      if (e.walk) {
        const w = e.walk;
        const el = this.game.now() - w.t;
        const bad = w.p.some(([x, y], i) => w.tm[i] > el && !this.grid.walkable(x, y, i === w.p.length - 1));
        if (bad) {
          const [gx, gy] = w.p[w.p.length - 1];
          if (!this.walk(e, gx, gy)) this.stop(e);
        }
        continue;
      }
      const f = this.finish(e.x, e.y, e.d);
      if (f.p !== e.p || f.z !== e.z || (f.p !== 'std' && f.d !== e.d)) {
        e.p = f.p;
        e.z = f.z;
        e.d = f.d;
        this.state(e, { p: e.p, z: e.z, d: e.d, x: e.x, y: e.y });
      }
    }
  }

  stop(e) {
    const w = e.walk;
    if (!w) return;
    const el = this.game.now() - w.t;
    let i = 0;
    while (i < w.p.length - 1 && w.tm[i + 1] <= el) i++;
    [e.x, e.y] = w.p[i];
    e.walk = null;
    this.walkers.delete(e);
    const f = this.finish(e.x, e.y, w.f.d);
    e.p = f.p;
    e.z = f.z;
    e.d = f.d;
    this.state(e, { x: e.x, y: e.y, z: e.z, p: e.p, d: e.d, stop: 1 });
  }

  // ---------------------------------------------------------------- tur
  tick(now) {
    for (const e of [...this.walkers]) if (now >= e.walk.t + e.walk.tm[e.walk.tm.length - 1]) this.arrive(e);
    if (!this.bots.length || !this.users) return;
    for (const e of this.bots) this.game.bots.think(this, e, now);
  }
}
return { itemRow, Room };
})();

// ──────── game/handlers.js
const $game_handlers = (() => {
// İstemciden gelen her komutun işlendiği yer. Tüm kurallar burada, sunucu tarafında uygulanır.
const { LIMITS, ACCESS, LIGHTS, DANCES, EMOTES, ECONOMY, ROOM_CATS, keyOf } = $shared_constants;
const { FURNI, WALLS, FLOORS, variantCount, resaleOf } = $shared_catalog;
const { PLANS, MODELS } = $shared_models;
const { COSMETICS, sanitizeLook, encodeLook } = $shared_looks;
const { BADGES } = $shared_quests;
const { COUNTRIES, isCountry, srvOf } = $shared_ulkeler;
const { clean, filter } = $shared_text;
const { fail, dayKey } = $game_base;
const { itemRow } = $game_room;

const str = (v, n) => clean(v, n);
const int = (v, a, b, d = a) => (Number.isInteger(v) && v >= a && v <= b ? v : d);
const id = (v) => (typeof v === 'string' && v.length > 0 && v.length <= 64 ? v : '');

function registerHandlers(g) {
  const S = g.store;
  const need = (p) => p.room || fail('Önce bir odaya gir.');
  const edit = (p) => {
    const r = need(p);
    if (!r.canEdit(p)) fail('Bu odada düzenleme yetkin yok.');
    return r;
  };
  const own = (p) => {
    const r = need(p);
    if (!r.isOwner(p)) fail('Bunu yalnızca oda sahibi yapabilir.');
    return r;
  };
  const target = (p, uid) => {
    const r = need(p);
    for (const e of r.ents.values()) if (e.u === uid && e.pl) return e.pl;
    return fail('Bu kişi odada değil.');
  };

  // ================================================================ ben
  g.on('me.look', (p, m) => {
    const look = encodeLook(sanitizeLook(m.look, new Set(p.user.cloth)));
    if (look !== p.user.look) {
      p.user.look = look;
      S.putUser(p.user);
      if (p.ent) {
        p.ent.l = look;
        p.room.state(p.ent, { l: look });
      }
      g.quest(p, 'look');
      g.tellFriends(p);
    }
    return { look };
  });
  g.on('me.motto', (p, m) => {
    p.user.motto = filter(str(m.m, LIMITS.motto));
    S.putUser(p.user);
    if (p.ent) {
      p.ent.mt = p.user.motto;
      p.room.state(p.ent, { mt: p.user.motto });
    }
    return { motto: p.user.motto };
  });
  g.on('me.set', (p, m) => {
    for (const k of ['req', 'dm', 'follow', 'show']) if (k in (m.set || {})) p.user.set[k] = m.set[k] ? 1 : 0;
    S.putUser(p.user);
    g.tellFriends(p);
    return p.user.set;
  });
  g.on('me.badge', (p, m) => {
    const b = m.b === '' ? '' : p.user.badges.includes(m.b) && Object.hasOwn(BADGES, m.b) ? m.b : p.user.badge;
    p.user.badge = b;
    S.putUser(p.user);
    if (p.ent) {
      p.ent.bd = b;
      p.room.state(p.ent, { bd: b });
    }
    return { badge: b };
  });
  g.on('me.pass', async (p, m) => {
    const h = S.getAuth(p.uid);
    if (!h) fail('Bu hesap şifresiz.');
    if (!(await g.plat.verifyPass(String(m.old || ''), h))) fail('Eski şifren yanlış.');
    if (typeof m.pw !== 'string' || m.pw.length < LIMITS.passMin || m.pw.length > LIMITS.passMax) fail(`Yeni şifre en az ${LIMITS.passMin} karakter olmalı.`);
    S.putAuth(p.uid, await g.plat.hashPass(m.pw));
    return { ok: 1 };
  });

  // ================================================================ oda listeleri
  g.on('room.list', (p, m) => {
    const card = (r) => g.roomCard(r);
    const tab = m.tab;
    // listeler bulunulan ülkeninkidir; dairelerim, dostlarım ve arama bütün ülkelere bakar
    const { srv } = p;
    if (tab === 'pub') return [...g.pubRecs.values()].filter((r) => r.srv === srv).map(card);
    if (tab === 'mine') return S.roomsOf(p.uid).map(card);
    if (tab === 'events') return [...g.events.keys()].map((k) => (g.eventOf(k) ? S.getRoom(k) || g.pubRecs.get(k) : null)).filter((r) => r && r.access !== 'hidden' && srvOf(r) === srv).map(card);
    if (tab === 'friends') {
      const out = new Map();
      for (const f of S.friendsOf(p.uid)) {
        const o = g.online.get(f);
        if (o && o.room && o.user.set.show && o.room.rec.access !== 'hidden') out.set(o.room.id, { ...card(o.room.rec), with: [...(out.get(o.room.id)?.with || []), o.user.name] });
      }
      return [...out.values()];
    }
    if (tab === 'search') {
      const q = keyOf(str(m.q, 30));
      if (q.length < 2) return [];
      const l = S.listRooms({ q, limit: 30 });
      const u = S.findUser(q);
      if (u) for (const r of S.roomsOf(u.id)) if (r.access !== 'hidden' && !l.some((x) => x.id === r.id)) l.unshift(r);
      return l.sort((a, b) => (srvOf(b) === srv) - (srvOf(a) === srv)).map(card);
    }
    const cat = Number.isInteger(m.cat) && ROOM_CATS[m.cat] ? m.cat : null;
    if (tab === 'new') return S.listRooms({ srv, cat, sort: 'new', limit: 40 }).map(card);
    // kalabalık: önce içinde insan olanlar
    const live = [...g.rooms.values()].filter((r) => !r.rec.pub && r.users && r.rec.access !== 'hidden' && srvOf(r.rec) === srv && (cat === null || r.rec.cat === cat)).map((r) => r.rec);
    live.sort((a, b) => g.countIn(b.id) - g.countIn(a.id));
    const rest = S.listRooms({ srv, cat, sort: 'pop', limit: 40 }).filter((r) => !live.includes(r));
    return live.concat(rest).slice(0, 40).map(card);
  });

  g.on('srv.list', () => g.counts());

  // ================================================================ oda oluşturma / ayar
  const access = (v) => (typeof v === 'string' && Object.hasOwn(ACCESS, v) ? v : 'open');
  g.on('room.create', async (p, m) => {
    const name = filter(str(m.name, LIMITS.roomName));
    if (name.length < 3) fail('Oda adı en az 3 harf olmalı.');
    const plan = PLANS.find((x) => x.id === m.model) || fail('Bir plan seç.');
    const mine = S.roomsOf(p.uid);
    if (mine.length >= LIMITS.roomsPerUser) fail(`En çok ${LIMITS.roomsPerUser} dairen olabilir.`);
    const acc = access(m.access);
    const pw = str(m.pw, LIMITS.roomPassMax);
    if (acc === 'pass' && pw.length < 3) fail('Oda şifresi en az 3 karakter olmalı.');
    const hash = acc === 'pass' ? await g.plat.hashPass(pw) : null;
    const cost = plan.price + (mine.length >= 3 ? 50 : 0);
    if (cost) g.pay(p, -cost, 'daire:' + plan.id);
    const rec = {
      id: g.plat.id(), srv: p.srv, owner: p.uid, ownerName: p.user.name, name, key: keyOf(name), desc: filter(str(m.desc, LIMITS.roomDesc)), model: plan.id,
      wall: 0, floor: 0, light: 0, access: acc, pass: hash, cap: int(m.cap, 2, plan.cap, plan.cap), cat: int(m.cat, 0, ROOM_CATS.length - 1, 0), rights: [], bans: {}, mutes: {}, visits: 0, created: g.now(),
    };
    S.putRoom(rec);
    if (!p.user.home) {
      p.user.home = rec.id;
      S.putUser(p.user);
    }
    g.quest(p, 'room');
    g.badge(p, 'ilkev');
    return g.roomCard(rec);
  });

  g.on('room.edit', async (p, m) => {
    const r = own(p);
    const rec = r.rec;
    const name = filter(str(m.name, LIMITS.roomName));
    if (name.length < 3) fail('Oda adı en az 3 harf olmalı.');
    const acc = access(m.access);
    if (acc === 'pass') {
      const pw = str(m.pw, LIMITS.roomPassMax);
      if (pw) {
        if (pw.length < 3) fail('Oda şifresi en az 3 karakter olmalı.');
        rec.pass = await g.plat.hashPass(pw);
      } else if (!rec.pass) fail('Bir oda şifresi yaz.');
    }
    rec.name = name;
    rec.key = keyOf(name);
    rec.desc = filter(str(m.desc, LIMITS.roomDesc));
    rec.access = acc;
    rec.cat = int(m.cat, 0, ROOM_CATS.length - 1, 0);
    rec.cap = int(m.cap, 2, MODELS[rec.model].cap, rec.cap);
    S.putRoom(rec);
    r.cast({ t: 'rm', name: rec.name, desc: rec.desc, access: rec.access, cap: rec.cap, cat: rec.cat });
    return g.roomCard(rec);
  });

  g.on('room.delete', (p, m) => {
    const rec = S.getRoom(id(m.id)) || fail('Oda bulunamadı.');
    if (rec.owner !== p.uid) fail('Bu oda senin değil.');
    const r = g.loadRoom(rec.id);
    for (const e of [...r.ents.values()]) if (e.pl) {
      const q = e.pl;
      g.exitRoom(q);
      q.send({ t: 'out', m: 'Oda sahibi bu daireyi kapattı.' });
    }
    S.tx(() => {
      for (const it of S.roomItems(rec.id)) {
        it.r = null;
        it.w = null;
        S.putItem(it);
        const o = g.online.get(it.o);
        if (o) o.send({ t: 'inv+', i: [itemRow(it)] });
      }
      S.delRoom(rec.id);
    });
    g.rooms.delete(rec.id);
    g.events.delete(rec.id);
    if (p.user.home === rec.id) {
      p.user.home = S.roomsOf(p.uid)[0]?.id || null;
      S.putUser(p.user);
    }
    return { home: p.user.home };
  });
  g.on('room.home', (p, m) => {
    const rec = S.getRoom(id(m.id));
    if (!rec || rec.owner !== p.uid) fail('Bu oda senin değil.');
    p.user.home = rec.id;
    S.putUser(p.user);
    return { home: rec.id };
  });

  // ================================================================ giriş
  const letIn = (p, r) => {
    if (p.room) g.exitRoom(p, false);
    const rec = r.rec;
    p.srv = srvOf(rec);
    r.addUser(p);
    if (!rec.pub) {
      rec.visits = (rec.visits | 0) + 1;
      S.putRoom(rec);
    }
    if (rec.owner !== p.uid) g.quest(p, 'visit', 1, r.id);
    if (rec.pub) g.quest(p, 'pub', 1, r.id);
    const st = p.user.st;
    if (!st.rooms.includes(r.id) && st.rooms.length < 50) {
      st.rooms.push(r.id);
      if (st.rooms.length >= 50) g.badge(p, 'gezgin', 100);
    }
    const seen = (st.srv = st.srv || []);
    if (!seen.includes(p.srv)) {
      seen.push(p.srv);
      S.putUser(p.user);
      if (seen.filter(isCountry).length >= COUNTRIES.length) g.badge(p, 'dunya', 200);
    }
    g.quest(p, 'ulke', 1, p.srv);
    g.bots.onEnter(r, p);
    g.tellFriends(p);
    return r.snapshot(p);
  };
  g.letIn = letIn;

  g.on('room.enter', async (p, m) => {
    const r = g.loadRoom(id(m.id)) || fail('Oda bulunamadı. Kapatılmış olabilir.', 'gone');
    const rec = r.rec;
    if (p.room === r) return r.snapshot(p);
    const boss = r.isOwner(p) || p.user.role !== 'user';
    if (!boss) {
      const b = rec.bans && rec.bans[p.uid];
      if (b && b > g.now()) fail('Bu odaya girişin geçici olarak kapatılmış.', 'ban');
      if (rec.owner && S.isBlocked(rec.owner, p.uid)) fail('Bu odaya giremezsin.', 'ban');
      if (r.users >= rec.cap) fail('Oda şu an dolu.', 'full');
      if (rec.access === 'pass') {
        const pw = str(m.pw, LIMITS.roomPassMax);
        if (!pw) fail('Bu oda şifreli.', 'pass');
        const bump = g._rate(`rp:${rec.id}:${p.uid}`, 8, 5 * 60000);
        if (!(await g.plat.verifyPass(pw, rec.pass))) {
          bump();
          fail('Oda şifresi yanlış.', 'pass');
        }
      } else if (rec.access === 'bell' && !(rec.rights || []).includes(p.uid)) {
        const list = [...r.ents.values()].filter((e) => e.pl && r.canEdit(e.pl)).map((e) => e.pl);
        if (!list.length) fail('Zili çaldın ama evde kimse yok.', 'nobody');
        r.bells.set(p.uid, g.now());
        for (const q of list) q.send({ t: 'bell', uid: p.uid, name: p.user.name, look: p.user.look });
        return { wait: 1, name: rec.name };
      } else if (rec.access === 'hidden' && !S.isFriend(rec.owner, p.uid) && !(rec.rights || []).includes(p.uid)) {
        fail('Bu oda gizli.', 'gone');
      }
    }
    return letIn(p, r);
  });
  g.on('room.bell', (p, m) => {
    const r = edit(p);
    const uid = id(m.uid);
    if (!r.bells.delete(uid)) return;
    const q = g.online.get(uid);
    if (!q || !q.conn) fail('Kapıdaki kişi gitmiş.');
    if (!m.ok) {
      q.send({ t: 'bellno', m: 'Kapı açılmadı.' });
      return;
    }
    q.send({ t: 'go', d: letIn(q, r) });
  });
  g.on('room.leave', (p) => {
    g.exitRoom(p);
    g.tellFriends(p);
  });
  g.on('room.sync', (p) => (p.room ? p.room.snapshot(p) : null));

  // ================================================================ ziyaretçi yönetimi
  const guard = (p, q, r) => {
    if (q === p) fail('Bunu kendine yapamazsın.');
    if (r.isOwner(q) || q.user.role !== 'user') fail('Bu kişiye uygulanamaz.');
  };
  const boot = (q, m) => {
    if (!q.ent) return;
    g.exitRoom(q);
    q.send({ t: 'out', m });
  };
  g.on('room.kick', (p, m) => {
    const r = edit(p);
    const q = target(p, id(m.uid));
    guard(p, q, r);
    boot(q, 'Odadan çıkarıldın.');
  });
  g.on('room.ban', (p, m) => {
    const r = own(p);
    const q = target(p, id(m.uid));
    guard(p, q, r);
    const min = int(m.min, 1, 60 * 24 * 30, 60);
    r.rec.bans = Object.fromEntries(Object.entries(r.rec.bans || {}).filter(([, t]) => t > g.now()));
    r.rec.bans[q.uid] = g.now() + min * 60000;
    S.putRoom(r.rec);
    boot(q, 'Bu odaya girişin geçici olarak kapatıldı.');
  });
  g.on('room.bans', (p) => {
    const r = own(p);
    return Object.entries(r.rec.bans || {}).filter(([, t]) => t > g.now()).map(([u, t]) => ({ ...g.card(u), until: t })).filter((x) => x.id);
  });
  g.on('room.unban', (p, m) => {
    const r = own(p);
    delete r.rec.bans[id(m.uid)];
    S.putRoom(r.rec);
  });
  g.on('room.mute', (p, m) => {
    const r = edit(p);
    const q = target(p, id(m.uid));
    guard(p, q, r);
    r.rec.mutes = r.rec.mutes || {};
    const on = (r.rec.mutes[q.uid] || 0) > g.now();
    if (on) delete r.rec.mutes[q.uid];
    else r.rec.mutes[q.uid] = g.now() + 10 * 60000;
    q.toast(on ? 'Bu odada tekrar yazabilirsin.' : 'Bu odada 10 dakika susturuldun.', on ? 'ok' : 'err');
    return { on: on ? 0 : 1 };
  });
  g.on('room.right', (p, m) => {
    const r = own(p);
    const uid = id(m.uid);
    const l = (r.rec.rights = r.rec.rights || []);
    const i = l.indexOf(uid);
    if (m.on && i < 0) {
      if (!S.getUser(uid)) fail('Oyuncu bulunamadı.');
      if (l.length >= 30) fail('Daha fazla kişiye yetki verilemez.');
      l.push(uid);
    } else if (!m.on && i >= 0) l.splice(i, 1);
    S.putRoom(r.rec);
    const q = g.online.get(uid);
    if (q && q.room === r) {
      q.send({ t: 'rm', edit: r.canEdit(q) });
      q.toast(m.on ? 'Bu odada eşya düzenleme yetkisi aldın.' : 'Düzenleme yetkin kaldırıldı.', 'info');
    }
    return l.map((x) => g.card(x)).filter(Boolean);
  });
  g.on('room.rights', (p) => (own(p).rec.rights || []).map((x) => g.card(x)).filter(Boolean));

  // ================================================================ hareket ve ifade
  g.on('walk', (p, m) => {
    const r = need(p);
    if (!Number.isInteger(m.x) || !Number.isInteger(m.y)) return;
    r.walk(p.ent, m.x, m.y);
  });
  g.on('face', (p, m) => {
    const r = need(p);
    const e = p.ent;
    if (e.walk || e.p !== 'std') return;
    const d = int(m.d, 0, 7, e.d);
    if (d !== e.d) {
      e.d = d;
      r.state(e, { d });
    }
  });
  g.on('dance', (p, m) => {
    const r = need(p);
    const e = p.ent;
    if (e.p !== 'std' && m.d) fail('Dans etmek için ayağa kalk.');
    const d = int(m.d, 0, DANCES.length, 0);
    e.dn = d;
    r.state(e, { dn: d });
    if (d) g.quest(p, 'dance');
  });
  g.on('act', (p, m) => {
    const r = need(p);
    const a = EMOTES.find((x) => x.id === m.a);
    if (!a) return;
    const e = p.ent;
    if (e.p === 'lay') return;
    if (a.id === 'jmp' && e.p !== 'std') return;
    r.cast({ t: 'ac', e: e.e, a: a.id });
    if (a.id === 'wav' && r.users > 1) g.quest(p, 'wave');
    else if (a.id === 'wav' && r.bots.length) g.quest(p, 'wave');
    if (a.id === 'wav') g.bots.onWave(r, e);
  });
  g.on('typing', (p, m) => {
    if (!p.room) return;
    const on = !!m.on;
    if (p.ent.ty === on) return;
    p.ent.ty = on;
    p.room.cast({ t: 'ty', e: p.ent.e, on: on ? 1 : 0 }, p);
  });
  g.on('carry', (p) => {
    if (!p.room || !p.ent.c) return;
    p.ent.c = null;
    p.room.state(p.ent, { c: null });
  });

  g.on('chat', (p, m) => {
    const r = need(p);
    const now = g.now();
    const text = filter(str(m.m, LIMITS.chat));
    if (!text) return;
    if (p.muteUntil > now) fail(`Çok hızlı yazdın. ${Math.ceil((p.muteUntil - now) / 1000)} saniye bekle.`);
    if ((r.rec.mutes || {})[p.uid] > now) fail('Bu odada geçici olarak susturuldun.');
    p.chatT = p.chatT.filter((t) => now - t < 5000);
    p.chatT.push(now);
    if (p.chatT.length > 6) {
      p.muteUntil = now + 10000;
      fail('Çok hızlı yazıyorsun. 10 saniye bekle.');
    }
    const k = m.k === 'b' || m.k === 'w' ? m.k : 's';
    p.ent.ty = false;
    const out = { t: 'ch', e: p.ent.e, m: text, k };
    if (k === 'w') {
      const q = target(p, id(m.to));
      if (S.isBlocked(q.uid, p.uid)) fail('Bu kişiye fısıldayamazsın.');
      out.to = q.ent.e;
      const s = JSON.stringify(out);
      p.sendRaw(s);
      q.sendRaw(s);
      return;
    }
    const s = JSON.stringify(out);
    for (const e of r.ents.values()) if (e.pl && !S.isBlocked(e.pl.uid, p.uid)) e.pl.sendRaw(s);
    g.quest(p, 'chat');
    g.bots.onChat(r, p.ent, text);
  });

  // ================================================================ eşyalar
  const mineItem = (p, iid) => {
    const it = S.getItem(id(iid));
    if (!it || it.o !== p.uid || it.r) fail('Bu eşya envanterinde değil.');
    if (p.trade && p.trade.has(it.id)) fail('Bu eşya şu an takasta.');
    return it;
  };
  g.on('inv.list', (p) => S.userItems(p.uid).map(itemRow));

  g.on('item.place', (p, m) => {
    const r = edit(p);
    const it = mineItem(p, m.id);
    const def = FURNI[it.t];
    if (r.grid.items.size >= LIMITS.itemsPerRoom) fail('Bu odaya daha fazla eşya sığmaz.');
    if (def.wall) {
      const w = m.w === 'l' ? 'l' : 'r';
      const q = r.grid.placeWall(it.t, w, Number(m.u), Number(m.z));
      if (q.err) fail(q.err);
      Object.assign(it, { r: r.id, w, x: w === 'r' ? q.u : 0, y: w === 'l' ? q.u : 0, z: q.z, d: w === 'l' ? 3 : 0 });
    } else {
      const d = int(m.d, 0, 3, 0);
      const x = int(m.x, 0, 99, -1);
      const y = int(m.y, 0, 99, -1);
      const q = r.grid.place(it.t, x, y, d, null, (a, b) => !!r.taken(a, b, null));
      if (q.err) fail(q.err);
      Object.assign(it, { r: r.id, w: null, x, y, z: q.z, d });
    }
    S.putItem(it);
    r.grid.add(it);
    p.send({ t: 'inv-', i: [it.id] });
    r.cast({ t: 'it', i: itemRow(it), nw: 1 });
    r.settle();
    g.quest(p, 'place');
  });

  g.on('item.move', (p, m) => {
    const r = edit(p);
    const it = r.grid.items.get(id(m.id)) || fail('Eşya bulunamadı.');
    if (it.st) fail('Bu eşya yerinden oynamaz.');
    const def = FURNI[it.t];
    if (def.wall) {
      const w = m.w === 'l' ? 'l' : 'r';
      const q = r.grid.placeWall(it.t, w, Number(m.u), Number(m.z));
      if (q.err) fail(q.err);
      r.grid.remove(it.id);
      Object.assign(it, { w, x: w === 'r' ? q.u : 0, y: w === 'l' ? q.u : 0, z: q.z, d: w === 'l' ? 3 : 0 });
    } else {
      const d = int(m.d, 0, 3, it.d);
      const x = int(m.x, 0, 99, -1);
      const y = int(m.y, 0, 99, -1);
      if (r.grid.covered(it)) fail('Önce üstündekileri kaldır.');
      const q = r.grid.place(it.t, x, y, d, it.id, (a, b) => {
        const e = r.taken(a, b, null);
        return !!e && !r.grid.cellsOf(it).some(([cx, cy]) => cx === a && cy === b && (def.seat || def.bed));
      });
      if (q.err) fail(q.err);
      r.grid.remove(it.id);
      Object.assign(it, { x, y, z: q.z, d });
    }
    r.grid.add(it);
    S.putItem(it);
    r.cast({ t: 'it', i: itemRow(it) });
    r.settle();
    g.quest(p, 'place');
  });

  g.on('item.pick', (p, m) => {
    const r = edit(p);
    const it = r.grid.items.get(id(m.id)) || fail('Eşya bulunamadı.');
    if (it.st) fail('Bu eşya yerinden oynamaz.');
    if (r.grid.covered(it)) fail('Önce üstündekileri kaldır.');
    if (it.o !== p.uid && !r.isOwner(p)) fail('Bu eşya sana ait değil.');
    r.grid.remove(it.id);
    it.r = null;
    it.w = null;
    S.putItem(it);
    r.cast({ t: 'ir', id: it.id });
    r.settle();
    const o = g.online.get(it.o);
    if (o) o.send({ t: 'inv+', i: [itemRow(it)] });
  });

  g.on('item.use', (p, m) => {
    const r = need(p);
    const it = r.grid.items.get(id(m.id)) || fail('Eşya bulunamadı.');
    const def = FURNI[it.t];
    const e = p.ent;
    if (def.give && (!def.states || it.s)) {
      const take = () => {
        e.c = def.give;
        e.dn = 0;
        r.state(e, { c: e.c, dn: 0 });
        g.quest(p, 'give');
      };
      const [ex, ey] = r.posOf(e);
      const cells = r.grid.cellsOf(it);
      if (def.wall || cells.some(([x, y]) => Math.max(Math.abs(x - ex), Math.abs(y - ey)) <= 1)) return void take();
      // uzaktaysa yanına yürü, varınca al
      cells.sort((a, b) => Math.hypot(a[0] - ex, a[1] - ey) - Math.hypot(b[0] - ex, b[1] - ey));
      if (!r.walk(e, ...cells[0])) fail('Oraya ulaşılamıyor.');
      e.then = () => p.ent === e && r.grid.items.get(it.id) === it && take();
      return;
    }
    if (!def.states) return;
    if (!r.canEdit(p) && !r.rec.pub) fail('Bu odada eşya kullanma yetkin yok.');
    it.s = ((it.s | 0) + 1) % def.states;
    if (!it.st) S.putItem(it);
    r.cast({ t: 'is', id: it.id, s: it.s });
  });

  g.on('item.sell', (p, m) => {
    const ids = [...new Set(Array.isArray(m.ids) ? m.ids.slice(0, 100) : [])];
    if (!ids.length) return;
    const list = ids.map((x) => mineItem(p, x));
    let sum = 0;
    for (const it of list) {
      const v = resaleOf(FURNI[it.t]);
      if (!v) fail(`${FURNI[it.t].name} geri dönüştürülemez.`);
      sum += v;
    }
    S.tx(() => {
      for (const it of list) S.delItem(it.id);
      g.pay(p, sum, 'geridonusum');
    });
    p.send({ t: 'inv-', i: list.map((i) => i.id) });
    return { coins: sum, n: list.length };
  });

  g.on('room.paint', (p, m) => {
    const r = edit(p);
    const kind = m.k === 'f' ? 'f' : 'w';
    const def = (kind === 'f' ? FLOORS : WALLS).find((x) => x.id === m.id) || fail('Kaplama bulunamadı.');
    if (def.price && !p.user.cov.includes(`${kind}:${def.id}`)) fail('Önce bu kaplamayı mağazadan al.');
    r.rec[kind === 'f' ? 'floor' : 'wall'] = def.id;
    S.putRoom(r.rec);
    r.cast({ t: 'rm', [kind === 'f' ? 'floor' : 'wall']: def.id });
    g.quest(p, 'paint');
  });
  g.on('room.light', (p, m) => {
    const r = edit(p);
    r.rec.light = int(m.v, 0, LIGHTS.length - 1, 0);
    S.putRoom(r.rec);
    r.cast({ t: 'rm', light: r.rec.light });
  });

  // ================================================================ mağaza
  g.on('shop.buy', (p, m) => {
    const def = FURNI[String(m.i)] || fail('Ürün bulunamadı.');
    if (def.gift) fail('Bu ürün satılmıyor.');
    const c = int(m.c, 0, variantCount(def) - 1, 0);
    const n = def.limited ? 1 : int(m.n, 1, 20, 1);
    if (S.userItems(p.uid).length + n > 2000) fail('Envanterin dolu.');
    let serial = 0;
    if (def.limited) {
      const sold = S.get('lim:' + def.id) || 0;
      if (sold >= def.limited) fail('Bu sınırlı üretim tükendi.');
      serial = sold + 1;
    }
    S.tx(() => {
      g.pay(p, -def.price * n, 'magaza:' + def.id);
      if (serial) S.set('lim:' + def.id, serial);
      for (let k = 0; k < n; k++) g.giveItem(p.uid, def.id, c, { n: serial });
    });
    g.quest(p, 'buy');
    if (def.set) g.checkSet(p);
    return { n, serial };
  });
  g.on('shop.stock', () => Object.fromEntries(Object.values(FURNI).filter((d) => d.limited).map((d) => [d.id, d.limited - (S.get('lim:' + d.id) || 0)])));
  g.on('shop.cover', (p, m) => {
    const kind = m.k === 'f' ? 'f' : 'w';
    const def = (kind === 'f' ? FLOORS : WALLS).find((x) => x.id === m.id) || fail('Kaplama bulunamadı.');
    const key = `${kind}:${def.id}`;
    if (p.user.cov.includes(key)) fail('Bu kaplama zaten sende var.');
    g.pay(p, -def.price, 'kaplama:' + key);
    p.user.cov.push(key);
    S.putUser(p.user);
    p.send({ t: 'me', cov: p.user.cov });
    g.quest(p, 'buy');
  });
  g.on('shop.cloth', (p, m) => {
    const def = COSMETICS[String(m.id)] || fail('Ürün bulunamadı.');
    if (p.user.cloth.includes(def.id)) fail('Bu parça zaten dolabında.');
    g.pay(p, -def.price, 'kiyafet:' + def.id);
    p.user.cloth.push(def.id);
    S.putUser(p.user);
    p.send({ t: 'me', cloth: p.user.cloth });
    g.quest(p, 'buy');
  });

  // ================================================================ ödül
  g.on('daily.claim', (p) => {
    const d = p.user.daily;
    const now = g.now();
    const today = dayKey(now);
    if (d.last === today) fail('Bugünün ödülünü aldın. Yarın yine gel.');
    d.streak = d.last === dayKey(now - 86400000) ? d.streak + 1 : 1;
    d.last = today;
    const c = ECONOMY.daily[(d.streak - 1) % 7];
    g.pay(p, c, 'gunluk');
    if (d.streak >= 7) g.badge(p, 'hafta');
    return { coins: c, daily: g.dailyState(p) };
  });

  // ================================================================ arkadaşlık
  const befriend = (p, q) => {
    S.addFriend(p.uid, q, g.now());
    for (const [a, b] of [[p.uid, q], [q, p.uid]]) {
      const o = g.online.get(a);
      if (!o) continue;
      o.send({ t: 'fr', u: g.card(b), nw: 1 });
      g.quest(o, 'friend');
      if (S.friendsOf(a).length >= 10) g.badge(o, 'dost', 100);
    }
  };
  g.on('friend.add', (p, m) => {
    const u = (m.id ? S.getUser(id(m.id)) : S.findUser(keyOf(str(m.name, LIMITS.nameMax)))) || fail('Bu isimde bir oyuncu yok.');
    if (u.id === p.uid) fail('Kendini ekleyemezsin.');
    if (S.isFriend(p.uid, u.id)) fail('Zaten arkadaşsınız.');
    if (S.isBlocked(p.uid, u.id)) fail('Önce engeli kaldır.');
    if (S.friendsOf(p.uid).length >= LIMITS.friends) fail('Arkadaş listen dolu.');
    if (S.hasReq(u.id, p.uid)) {
      S.delReq(u.id, p.uid);
      befriend(p, u.id);
      return { ok: 1, m: `${u.name} artık arkadaşın.` };
    }
    if (S.isBlocked(u.id, p.uid) || !u.set.req) fail('Bu oyuncu arkadaşlık isteği almıyor.');
    if (S.hasReq(p.uid, u.id)) fail('İsteğin zaten gönderilmiş.');
    S.addReq(p.uid, u.id, g.now());
    const o = g.online.get(u.id);
    if (o) o.send({ t: 'req', u: g.card(p.uid) });
    return { ok: 1, m: `${u.name} adlı oyuncuya istek gönderildi.` };
  });
  g.on('friend.reply', (p, m) => {
    const f = id(m.id);
    if (!S.hasReq(f, p.uid)) fail('Bu istek artık geçerli değil.');
    S.delReq(f, p.uid);
    if (m.ok) {
      if (S.friendsOf(p.uid).length >= LIMITS.friends) fail('Arkadaş listen dolu.');
      befriend(p, f);
    }
  });
  g.on('friend.del', (p, m) => {
    const f = id(m.id);
    S.delFriend(p.uid, f);
    p.send({ t: 'frx', id: f });
    const o = g.online.get(f);
    if (o) o.send({ t: 'frx', id: p.uid });
  });
  g.on('friend.where', (p, m) => {
    const o = g.online.get(id(m.id));
    if (!o || !o.room || !S.isFriend(p.uid, o.uid) || !o.user.set.follow || !o.user.set.show) fail('Arkadaşının yanına şu an gidilemiyor.');
    return { id: o.room.id, name: o.room.rec.name };
  });
  g.on('friend.invite', (p, m) => {
    const r = need(p);
    const o = g.online.get(id(m.id));
    if (!o || !o.conn || !S.isFriend(p.uid, o.uid)) fail('Arkadaşın çevrimiçi değil.');
    if (S.isBlocked(o.uid, p.uid)) return;
    o.send({ t: 'invite', name: p.user.name, room: { id: r.id, name: r.rec.name } });
  });

  // ---------------------------------------------------------------- özel mesaj
  g.on('dm.send', (p, m) => {
    const to = id(m.to);
    const u = S.getUser(to) || fail('Oyuncu bulunamadı.');
    const text = filter(str(m.m, LIMITS.dm));
    if (!text) return;
    if (!S.isFriend(p.uid, to)) fail('Özel mesaj için önce arkadaş olun.');
    if (S.isBlocked(to, p.uid) || !u.set.dm) fail('Bu oyuncu mesaj almıyor.');
    if (S.isBlocked(p.uid, to)) fail('Önce engeli kaldır.');
    const ts = g.now();
    p.dmT = (p.dmT || []).filter((t) => ts - t < 10000);
    if (p.dmT.length >= 8) fail('Çok hızlı yazıyorsun. Biraz bekle.');
    p.dmT.push(ts);
    S.addDm(p.uid, to, text, ts);
    const o = g.online.get(to);
    if (o) o.send({ t: 'dm', f: p.uid, m: text, ts });
    g.quest(p, 'dm');
    return { ts, m: text };
  });
  g.on('dm.list', (p, m) => {
    const o = id(m.with);
    S.markRead(p.uid, o);
    return S.listDm(p.uid, o, 50);
  });
  g.on('dm.read', (p, m) => S.markRead(p.uid, id(m.with)));

  // ---------------------------------------------------------------- profil, arama, engel, rapor
  g.on('user.get', (p, m) => {
    const u = S.getUser(id(m.id)) || fail('Oyuncu bulunamadı.');
    const c = g.card(u.id);
    const rooms = S.roomsOf(u.id).filter((r) => r.access !== 'hidden' || u.id === p.uid).map((r) => g.roomCard(r));
    return { ...c, badges: u.badges, created: u.created, friends: S.friendsOf(u.id).length, rooms, isFriend: S.isFriend(p.uid, u.id), asked: S.hasReq(p.uid, u.id), wants: S.hasReq(u.id, p.uid), blocked: S.isBlocked(p.uid, u.id), role: u.role };
  });
  g.on('user.search', (p, m) => {
    const q = keyOf(str(m.q, LIMITS.nameMax));
    if (q.length < 2) return [];
    return S.searchUsers(q, 25).map((u) => g.card(u.id));
  });
  g.on('user.online', (p) => {
    const all = [...g.online.values()].filter((o) => o !== p && o.conn && o.user.set.show);
    all.sort((a, b) => (b.srv === p.srv) - (a.srv === p.srv)); // önce aynı ülkedekiler
    return { n: g.online.size, list: all.slice(0, 60).map((o) => g.card(o.uid)) };
  });
  g.on('block.set', (p, m) => {
    const u = S.getUser(id(m.id)) || fail('Oyuncu bulunamadı.');
    if (u.id === p.uid) fail('Kendini engelleyemezsin.');
    if (m.on) {
      if (u.role !== 'user') fail('Görevliler engellenemez.');
      S.addBlock(p.uid, u.id);
      if (S.isFriend(p.uid, u.id)) {
        S.delFriend(p.uid, u.id);
        p.send({ t: 'frx', id: u.id });
        const o = g.online.get(u.id);
        if (o) o.send({ t: 'frx', id: p.uid });
      }
      S.delReq(u.id, p.uid);
    } else S.delBlock(p.uid, u.id);
    p.send({ t: 'blocks', l: S.blocksOf(p.uid) });
  });
  g.on('block.list', (p) => S.blocksOf(p.uid).map((x) => g.card(x)).filter(Boolean));
  g.on('report', (p, m) => {
    const u = S.getUser(id(m.id)) || fail('Oyuncu bulunamadı.');
    if (u.id === p.uid) fail('Kendini bildiremezsin.');
    const now = g.now();
    p.repT = (p.repT || []).filter((t) => now - t < 3600000);
    if (p.repT.length >= 5) fail('Bir saatte en çok 5 bildirim gönderebilirsin.');
    p.repT.push(now);
    S.addReport({ id: g.plat.id(), by: p.uid, uid: u.id, why: str(m.why, 40), text: str(m.text, 300), room: p.room ? p.room.id : null, ts: now, done: 0 });
    for (const o of g.online.values()) if (o.user.role !== 'user') o.toast(`Yeni bildirim: ${u.name}`, 'info');
  });

  // ================================================================ takas
  class Trade {
    constructor(a, b) {
      this.a = a;
      this.b = b;
      this.o = new Map([[a, { i: [], c: 0, l: 0, k: 0 }], [b, { i: [], c: 0, l: 0, k: 0 }]]);
    }
    has(iid) {
      return this.o.get(this.a).i.includes(iid) || this.o.get(this.b).i.includes(iid);
    }
    other(p) {
      return p === this.a ? this.b : this.a;
    }
    push() {
      for (const p of [this.a, this.b]) {
        const q = this.other(p);
        const v = (x) => {
          const o = this.o.get(x);
          return { i: o.i.map((iid) => itemRow(S.getItem(iid))), c: o.c, l: o.l, k: o.k };
        };
        p.send({ t: 'tr', with: { id: q.uid, name: q.user.name, look: q.user.look }, me: v(p), you: v(q) });
      }
    }
    touch() {
      for (const o of this.o.values()) o.l = o.k = 0;
      this.push();
    }
  }
  const tr = (p) => p.trade || fail('Açık bir takas yok.');
  g.on('trade.ask', (p, m) => {
    const q = target(p, id(m.id));
    if (q === p) fail('Kendinle takas yapamazsın.');
    if (p.trade) fail('Zaten bir takastasın.');
    if (q.trade) fail(`${q.user.name} şu an başka bir takasta.`);
    if (S.isBlocked(q.uid, p.uid)) fail('Bu kişiyle takas yapamazsın.');
    q.askT = { from: p.uid, ts: g.now() };
    q.send({ t: 'trask', id: p.uid, name: p.user.name, look: p.user.look });
  });
  g.on('trade.reply', (p, m) => {
    const a = p.askT;
    p.askT = null;
    if (!a || a.from !== m.id || g.now() - a.ts > 60000) fail('Takas isteğinin süresi doldu.');
    const q = g.online.get(a.from);
    if (!q || q.room !== p.room || !p.room) fail('Karşı taraf odadan ayrıldı.');
    if (!m.ok) {
      q.toast(`${p.user.name} takası kabul etmedi.`);
      return;
    }
    if (p.trade || q.trade) fail('Taraflardan biri başka bir takasta.');
    p.trade = q.trade = new Trade(q, p);
    p.trade.push();
  });
  g.on('trade.offer', (p, m) => {
    const T = tr(p);
    const ids = [...new Set(Array.isArray(m.i) ? m.i : [])];
    if (ids.length > LIMITS.tradeItems) fail(`En çok ${LIMITS.tradeItems} eşya koyabilirsin.`);
    for (const iid of ids) {
      const it = S.getItem(id(iid));
      if (!it || it.o !== p.uid || it.r) fail('Bu eşya envanterinde değil.');
    }
    const c = int(m.c, 0, 1000000, 0);
    if (c > p.user.coins) fail('O kadar jetonun yok.');
    const o = T.o.get(p);
    o.i = ids;
    o.c = c;
    T.touch(); // teklif değişince iki tarafın onayı da düşer
  });
  g.on('trade.lock', (p, m) => {
    const T = tr(p);
    const o = T.o.get(p);
    o.l = m.on ? 1 : 0;
    if (!o.l) for (const x of T.o.values()) x.k = 0;
    T.push();
  });
  g.on('trade.ok', (p) => {
    const T = tr(p);
    const A = T.o.get(T.a);
    const B = T.o.get(T.b);
    if (!A.l || !B.l) fail('Önce iki taraf da teklifini kilitlemeli.');
    T.o.get(p).k = 1;
    if (!A.k || !B.k) {
      T.push();
      return;
    }
    // son denetim + takas: tek işlemde
    const all = [[T.a, T.b, A], [T.b, T.a, B]];
    for (const [f, , o] of all) {
      if (o.c > f.user.coins) {
        g.cancelTrade(p, 'Jeton yetersiz, takas iptal edildi.');
        return;
      }
      for (const iid of o.i) {
        const it = S.getItem(iid);
        if (!it || it.o !== f.uid || it.r) {
          g.cancelTrade(p, 'Eşyalardan biri artık envanterde değil.');
          return;
        }
      }
    }
    if (!A.i.length && !B.i.length && !A.c && !B.c) fail('Masada hiçbir şey yok.');
    T.a.trade = T.b.trade = null;
    S.tx(() => {
      for (const [f, to, o] of all) {
        for (const iid of o.i) {
          const it = S.getItem(iid);
          it.o = to.uid;
          S.putItem(it);
        }
        if (o.c) {
          g.pay(f, -o.c, 'takas');
          g.pay(to, o.c, 'takas');
        }
      }
    });
    for (const [f, to, o] of all) {
      if (o.i.length) {
        f.send({ t: 'inv-', i: o.i });
        to.send({ t: 'inv+', i: o.i.map((iid) => itemRow(S.getItem(iid))) });
      }
    }
    for (const x of [T.a, T.b]) {
      x.send({ t: 'tr', x: 1, done: 1, m: 'Takas tamamlandı. Hayırlı olsun!' });
      x.user.st.trades = (x.user.st.trades | 0) + 1;
      g.quest(x, 'trade');
      g.checkSet(x);
      if (x.user.st.trades >= 10) g.badge(x, 'tuccar', 100);
      S.putUser(x.user);
    }
  });
  g.on('trade.stop', (p) => g.cancelTrade(p, 'Takas iptal edildi.'));

  // ================================================================ etkinlik
  g.on('event.set', (p, m) => {
    const r = own(p);
    if (m.off) {
      g.events.delete(r.id);
      g.saveEvents();
      r.cast({ t: 'rm', ev: null });
      return;
    }
    const title = filter(str(m.title, 40));
    if (title.length < 3) fail('Etkinlik adı en az 3 harf olmalı.');
    if (r.rec.access === 'hidden') fail('Gizli odada etkinlik duyurulamaz.');
    const h = int(m.h, 1, 6, 1);
    if (!g.events.has(r.id)) g.pay(p, -20, 'etkinlik');
    g.events.set(r.id, { room: r.id, title, desc: filter(str(m.desc, 100)), by: p.user.name, start: g.now(), end: g.now() + h * 3600000 });
    g.saveEvents();
    r.cast({ t: 'rm', ev: g.eventOf(r.id) });
    for (const f of S.friendsOf(p.uid)) {
      const o = g.online.get(f);
      if (o) o.send({ t: 'evnew', name: p.user.name, title, room: { id: r.id, name: r.rec.name } });
    }
  });

  // ================================================================ yönetim
  const staff = (p) => p.user.role !== 'user' || fail('Yetkin yok.');
  g.on('admin.reports', (p) => {
    staff(p);
    return S.listReports(true, 60).map((r) => ({ ...r, byName: S.getUser(r.by)?.name, name: S.getUser(r.uid)?.name, roomName: r.room ? (S.getRoom(r.room) || g.pubRecs.get(r.room))?.name : '' }));
  });
  g.on('admin.stats', (p) => {
    staff(p);
    return { online: g.online.size, srv: g.counts(), peak: g.stats.peak, users: S.countUsers(), rooms: g.rooms.size, up: g.now() - g.stats.started };
  });
  g.on('admin.act', (p, m) => {
    staff(p);
    const rep = m.rep ? S.getReport(id(m.rep)) : null;
    const u = S.getUser(id(m.uid)) || fail('Oyuncu bulunamadı.');
    const o = g.online.get(u.id);
    if (u.role !== 'user' && m.a !== 'done') fail('Bu kişiye uygulanamaz.');
    if (m.a === 'warn') {
      if (o) o.send({ t: 'alert', m: str(m.m, 200) || 'Lütfen mahalle kurallarına uy.' });
      else fail('Oyuncu çevrimiçi değil.');
    } else if (m.a === 'kick') {
      if (o && o.room) boot(o, 'Bir görevli seni odadan çıkardı.');
    } else if (m.a === 'ban') {
      if (p.user.role !== 'admin') fail('Yalnızca yönetici hesap kapatabilir.');
      u.ban = g.now() + int(m.days, 1, 365, 1) * 86400000;
      S.putUser(u);
      S.delSessionsOf(u.id);
      if (o) {
        o.send({ t: 'bye', why: 'ban' });
        g.leaveGame(o);
      }
    }
    if (rep) {
      rep.done = 1;
      rep.act = m.a;
      S.putReport(rep);
    }
  });
  g.on('admin.say', (p, m) => {
    if (p.user.role !== 'admin') fail('Yetkin yok.');
    const text = str(m.m, 200);
    if (!text) return;
    for (const o of g.online.values()) o.send({ t: 'alert', m: text, by: p.user.name });
  });
}
return { registerHandlers };
})();

// ──────── game/halls.js
const $game_halls = (() => {
// Ülkelerin giriş holleri. Hepsi aynı plandadır (14×13, arka üç sıra yükseltilmiş, kapı solda 9. sırada);
// renkleri, orta düzeni ve kapı görevlisi ülkeye göre değişir. Türkiye'nin holü seed.js içindedir.
const { country } = $shared_ulkeler;

/** Karşılıklı iki kanepe, ortada sehpa. k: kanepe, b: berjer, a: ahşap rengi */
const lounge = (I, { sofa = 'kanepe', k, b, a, rug, rugC }) => {
  I(rug, 6, 6, 0, { c: rugC });
  I(sofa, 6, 5, 0, { c: k });
  I(sofa, 6, 9, 2, { c: k });
  if (b !== undefined) I('berjer', 9, 7, 1, { c: b });
  I('sehpa', 6, 7, 0, { c: a });
};
/** Kafe masası ve iki sandalye. */
const table = (I, x, y, c, s, top = null, tc = 0) => {
  I('kafe', x, y, 0, { c });
  I('sandalye', x - 1, y, 3, { c: s });
  I('sandalye', x + 1, y, 1, { c: s });
  if (top) I(top, x, y, 0, { z: 0.76, c: tc });
};

const HALLS = {
  az: {
    wall: 5, floor: 2, desk: 3, wood: 1, lamp: 3, kafe: [10, 1],
    bot: { name: 'Elçin', look: '0.3.3.0.1.1.0.1.5.17.0.1.3.3.3.0.0.0.3.0.0', hello: 'Xoş gəldin, qonşu!' },
    items(I, W) {
      lounge(I, { sofa: 'sedir', k: 0, a: 1, rug: 'hali3', rugC: 0 });
      I('semaver', 6, 7, 0, { z: 0.42 });
      I('caytepsi', 7, 7, 0, { z: 0.42 });
      I('kilim', 11, 5, 0, { c: 0 });
      I('kilim', 11, 9, 0, { c: 1 });
      I('sedir', 13, 5, 1, { c: 2 });
      I('sedir', 13, 9, 1, { c: 1 });
      I('kilim', 1, 8, 1, { c: 0 });
      I('vitrin', 10, 0, 0, { c: 1 });
      I('vitrin', 11, 0, 0, { c: 1 });
      I('semaver', 8, 2, 0, { z: 0.92 });
      I('lambader', 4, 5, 0);
      I('lambader', 9, 9, 0);
      I('devetabani', 0, 3, 0, { c: 0 });
      I('sardunya', 0, 12, 0, { c: 0 });
      I('palmiye', 13, 0, 0, { c: 0 });
      I('sardunya', 13, 12, 0, { c: 1 });
      W('cini', 'l', 4.4, 1.15);
      W('duvarraf', 'l', 6.4, 1.5, { c: 1 });
      W('tablo3', 'l', 11.2, 1.3);
    },
  },
  de: {
    wall: 8, floor: 1, desk: 3, wood: 3, lamp: 0, kafe: [7, 10],
    bot: { name: 'Klaus', look: '0.0.1.9.0.4.1.3.2.10.0.1.2.3.22.0.0.1.3.0.0', hello: 'Herzlich willkommen!' },
    items(I, W) {
      lounge(I, { k: 6, b: 3, a: 3, rug: 'yuvarlak', rugC: 3 });
      I('kitaplar', 7, 7, 0, { z: 0.42 });
      I('kahvemak', 8, 2, 0, { z: 0.92, c: 2 });
      I('konsol', 10, 0, 0, { c: 3 });
      I('pikap', 10, 0, 0, { z: 0.62, c: 3, s: 0 });
      I('mum', 11, 0, 0, { z: 0.62 });
      I('saatli', 12, 0, 0);
      I('kitaplik2', 0, 4, 3, { c: 3 });
      I('puf', 11, 6, 0, { c: 0 });
      I('puf', 12, 7, 0, { c: 6 });
      I('puf', 11, 8, 0, { c: 3 });
      I('paspas', 1, 9, 1, { c: 0 });
      I('lambader', 5, 5, 0);
      I('lambader', 13, 9, 0);
      I('devetabani', 0, 3, 0, { c: 3 });
      I('kaktus', 0, 12, 0, { c: 1 });
      I('devetabani', 13, 12, 0, { c: 3 });
      I('kedi', 3, 5, 0, { c: 2 });
      W('afis', 'l', 6.3, 1.2, { c: 2 });
      W('afis', 'l', 7.2, 1.2, { c: 0 });
      W('duvarsaat', 'l', 8.2, 1.85, { c: 6 });
      W('tablo2', 'l', 11, 1.3);
    },
  },
  fr: {
    wall: 3, floor: 2, desk: 2, wood: 2, lamp: 7, kafe: [12, 3],
    bot: { name: 'Colette', look: '1.1.6.0.3.1.5.0.1.0.17.4.3.3.3.0.0.0.3.1.4', hello: 'Bienvenue !' },
    items(I, W) {
      table(I, 6, 5, 0, 7, 'lale', 0);
      table(I, 10, 6, 0, 7, 'mum');
      table(I, 6, 9, 0, 7, 'caytepsi');
      I('semsiye', 8, 7, 0, { c: 7 });
      I('sokaklamba', 3, 5, 0);
      I('sokaklamba', 12, 9, 0);
      I('pasta', 8, 2, 0, { z: 0.92 });
      I('lale', 6, 2, 0, { z: 0.92, c: 2 });
      I('vitrin', 10, 0, 0, { c: 2 });
      I('vitrin', 11, 0, 0, { c: 2 });
      I('sardunya', 13, 0, 0, { c: 1 });
      I('sardunya', 0, 3, 0, { c: 0 });
      I('sardunya', 0, 4, 0, { c: 1 });
      I('sardunya', 0, 12, 0, { c: 1 });
      I('sardunya', 13, 12, 0, { c: 0 });
      I('sardunya', 12, 12, 0, { c: 1 });
      I('kedi', 9, 11, 0, { c: 1 });
      I('paspas', 1, 9, 1, { c: 0 });
      W('ayna', 'l', 5, 0.7, { c: 2 });
      W('tablo2', 'l', 6.6, 1.3);
      W('duvarraf', 'l', 10.8, 1.5, { c: 2 });
    },
  },
  nl: {
    wall: 0, floor: 3, desk: 2, wood: 0, lamp: 3, kafe: [3, 0],
    bot: { name: 'Pieter', look: '0.0.2.5.0.2.0.0.4.8.0.0.17.0.0.0.0.0.3.0.0', hello: 'Welkom, buur!' },
    items(I, W) {
      lounge(I, { k: 2, b: 3, a: 0, rug: 'hali3', rugC: 1 });
      I('lale', 6, 7, 0, { z: 0.42, c: 1 });
      I('lale', 6, 2, 0, { z: 0.92, c: 0 });
      I('lale', 7, 2, 0, { z: 0.92, c: 1 });
      I('lale', 8, 2, 0, { z: 0.92, c: 2 });
      // çiçekçi köşesi
      for (const [y, c] of [[4, 0], [5, 1], [6, 2]]) {
        I('tezgah', 12, y, 1, { c: 2 });
        I('lale', 12, y, 0, { z: 0.92, c });
      }
      I('sardunya', 13, 7, 0, { c: 1 });
      I('sardunya', 13, 8, 0, { c: 0 });
      I('sardunya', 13, 9, 0, { c: 3 });
      I('konsol', 10, 0, 0, { c: 0 });
      I('kure', 10, 0, 0, { z: 0.62 });
      I('kitaplar', 11, 0, 0, { z: 0.62 });
      I('kedikule', 13, 0, 0);
      I('kedi', 3, 5, 0, { c: 0 });
      I('bank', 3, 12, 2, { c: 0 });
      I('paspas', 1, 9, 1, { c: 0 });
      I('lambader', 4, 5, 0);
      I('sardunya', 0, 3, 0, { c: 0 });
      I('sardunya', 0, 12, 0, { c: 1 });
      I('devetabani', 13, 12, 0, { c: 2 });
      W('cini', 'l', 4.2, 1.1);
      W('cini', 'l', 5.6, 1.1);
      W('pencere', 'l', 10.8, 1.0, { c: 0 });
    },
  },
  gb: {
    wall: 6, floor: 6, desk: 3, wood: 1, lamp: 0, kafe: [5, 1],
    bot: { name: 'Albert', look: '0.0.14.8.0.4.1.5.9.13.4.1.3.3.3.5.3.0.3.0.0', hello: 'Welcome, neighbour!' },
    items(I, W) {
      I('hali3', 6, 6, 0, { c: 2 });
      I('kanepe3', 6, 9, 2, { c: 0 });
      I('berjer', 6, 5, 0, { c: 0 });
      I('berjer', 8, 5, 0, { c: 0 });
      I('sehpa', 6, 7, 0, { c: 1 });
      I('caytepsi', 6, 7, 0, { z: 0.42 });
      I('kitaplar', 7, 7, 0, { z: 0.42 });
      I('somine', 10, 0, 0);
      I('saatli', 13, 0, 0);
      I('kitaplik2', 0, 4, 3, { c: 1 });
      I('kitaplik2', 0, 6, 3, { c: 1 });
      I('koltuk', 11, 5, 0, { c: 8 });
      I('masakare', 12, 5, 0, { c: 1 });
      I('kure', 12, 5, 0, { z: 0.76 });
      I('kopek', 11, 10, 0, { c: 0 });
      I('lale', 8, 2, 0, { z: 0.92, c: 0 });
      I('lambader', 5, 5, 0);
      I('lambader', 10, 9, 0);
      I('kilim', 1, 8, 1, { c: 0 });
      I('palmiye', 0, 3, 0, { c: 2 });
      I('palmiye', 0, 12, 0, { c: 2 });
      I('palmiye', 13, 12, 0, { c: 2 });
      W('duvarsaat', 'l', 8.2, 1.85, { c: 0 });
      W('tablo3', 'l', 11, 1.4);
    },
  },
  es: {
    wall: 2, floor: 8, desk: 1, wood: 0, lamp: 3, kafe: [4, 4],
    bot: { name: 'Carmen', look: '1.3.9.1.3.1.5.0.8.4.0.4.4.4.4.12.4.0.3.0.0', hello: '¡Hola! ¡Qué alegría verte!' },
    items(I, W) {
      I('fiskiye', 6, 6, 0);
      I('bank', 6, 4, 0, { c: 0 });
      I('bank', 6, 9, 2, { c: 0 });
      I('bank', 9, 6, 1, { c: 0 });
      I('sardunya', 5, 4, 0, { c: 0 });
      I('sardunya', 8, 4, 0, { c: 1 });
      I('sardunya', 5, 9, 0, { c: 1 });
      I('sardunya', 8, 9, 0, { c: 0 });
      I('agac', 12, 5, 0, { c: 2 });
      I('agac', 12, 10, 0, { c: 2 });
      I('gitar', 3, 4, 0, { c: 0 });
      I('tabure', 2, 4, 0, { c: 0 });
      I('konsol', 10, 0, 0, { c: 0 });
      I('fener', 10, 0, 0, { z: 0.62, c: 0 });
      I('fener', 11, 0, 0, { z: 0.62, c: 1 });
      I('lale', 8, 2, 0, { z: 0.92, c: 0 });
      I('palmiye', 13, 0, 0, { c: 0 });
      I('sardunya', 0, 3, 0, { c: 0 });
      I('sardunya', 0, 12, 0, { c: 1 });
      I('sardunya', 1, 12, 0, { c: 0 });
      I('kedi', 10, 9, 0, { c: 1 });
      I('kilim', 1, 8, 1, { c: 0 });
      W('cini', 'l', 4.4, 1.1);
      W('ayna', 'l', 6.2, 0.7, { c: 0 });
      W('peri', 'l', 10.6, 2.2);
    },
  },
  it: {
    wall: 4, floor: 7, desk: 2, wood: 1, lamp: 5, kafe: [2, 7],
    bot: { name: 'Lucia', look: '1.2.12.2.3.1.0.0.13.12.0.5.22.3.22.0.0.3.3.3.9', hello: 'Ciao! Che bello vederti!' },
    items(I, W) {
      // uzun yemek masası
      for (let x = 5; x < 9; x++) {
        I('piknik', x, 7, 0, { c: 0 });
        I('sandalye', x, 6, 0, { c: 8 });
        I('sandalye', x, 8, 2, { c: 8 });
      }
      I('mum', 5, 7, 0, { z: 0.76 });
      I('caytepsi', 6, 7, 0, { z: 0.76 });
      I('lale', 7, 7, 0, { z: 0.76, c: 0 });
      I('mum', 8, 7, 0, { z: 0.76 });
      for (const [x, y] of [[3, 5], [11, 5], [3, 11], [11, 11]]) I('heykel', x, y, 0);
      I('ocak', 10, 0, 0);
      I('konsol', 11, 0, 0, { c: 1 });
      I('pasta', 11, 0, 0, { z: 0.62 });
      I('kahvemak', 8, 2, 0, { z: 0.92, c: 1 });
      I('palmiye', 13, 0, 0, { c: 0 });
      I('palmiye', 0, 3, 0, { c: 0 });
      I('palmiye', 0, 12, 0, { c: 0 });
      I('palmiye', 13, 12, 0, { c: 0 });
      I('sardunya', 13, 7, 0, { c: 0 });
      I('sardunya', 13, 8, 0, { c: 2 });
      I('kedi', 10, 9, 0, { c: 0 });
      I('hali3', 1, 8, 0, { c: 2 });
      W('tablo2', 'l', 4.4, 1.3);
      W('tablo1', 'l', 5.7, 1.4);
      W('ayna', 'l', 11, 0.7, { c: 1 });
    },
  },
  se: {
    wall: 1, floor: 0, desk: 2, wood: 2, lamp: 2, kafe: [8, 0],
    bot: { name: 'Astrid', look: '1.0.10.6.0.2.0.0.4.17.10.1.21.1.22.2.17.0.3.0.0', hello: 'Hej och välkommen!' },
    items(I, W) {
      I('post', 6, 6, 0, { c: 0 });
      I('kanepe', 6, 5, 0, { c: 2 });
      I('kanepe', 5, 6, 3, { c: 2 });
      I('berjer', 8, 7, 1, { c: 3 });
      I('kafe', 6, 7, 0, { c: 0 });
      I('mum', 6, 7, 0, { z: 0.76 });
      I('somine', 10, 0, 0);
      I('post', 10, 4, 0, { c: 2 });
      I('minder', 10, 4, 0, { c: 3 });
      I('minder', 11, 4, 0, { c: 2 });
      I('kitaplik2', 0, 4, 3, { c: 2 });
      I('camsehpa', 11, 8, 0);
      I('tabure', 11, 7, 0, { c: 2 });
      I('tabure', 11, 9, 2, { c: 2 });
      I('kaktus', 11, 8, 0, { z: 0.42, c: 1 });
      I('kitaplar', 8, 2, 0, { z: 0.92 });
      I('lambader', 4, 5, 0);
      I('lambader', 13, 9, 0);
      I('kedi', 8, 9, 0, { c: 3 });
      I('paspas', 1, 9, 1, { c: 0 });
      I('devetabani', 13, 0, 0, { c: 1 });
      I('devetabani', 0, 3, 0, { c: 1 });
      I('devetabani', 0, 12, 0, { c: 1 });
      I('kaktus', 13, 12, 0, { c: 1 });
      W('pencere', 'l', 6.2, 1.0, { c: 0 });
      W('pencere', 'l', 7.6, 1.0, { c: 0 });
      W('duvarraf', 'l', 10.8, 1.5, { c: 2 });
    },
  },
  us: {
    wall: 7, floor: 1, desk: 1, wood: 1, lamp: 2, kafe: [14, 3],
    bot: { name: 'Hank', look: '0.6.5.0.0.1.2.0.10.17.0.0.17.0.0.3.4.0.3.0.0', hello: 'Hey neighbor, welcome!' },
    items(I, W) {
      I('hali3', 5, 6, 0, { c: 1 });
      I('kanepe3', 5, 5, 0, { c: 2 });
      I('koltuk', 8, 7, 1, { c: 0 });
      I('sehpa', 5, 7, 0, { c: 1 });
      I('kitaplar', 5, 7, 0, { z: 0.42 });
      I('ekran', 3, 6, 3, { s: 1 });
      I('atari', 10, 0, 0, { c: 1 });
      I('atari', 11, 0, 0, { c: 2 });
      I('atari', 12, 0, 0, { c: 0 });
      I('buzdolabi', 13, 0, 0, { c: 2 });
      // tezgâh bar
      for (let y = 5; y < 9; y++) {
        I('tezgah', 11, y, 3, { c: 1 });
        I('bartabure', 10, y, 3, { c: 0 });
      }
      I('kahvemak', 11, 5, 3, { z: 0.92, c: 3 });
      I('pikap', 8, 2, 0, { z: 0.92, c: 1, s: 0 });
      I('lambader', 9, 10, 0);
      I('paspas', 1, 9, 1, { c: 1 });
      I('kaktus', 0, 3, 0, { c: 0 });
      I('palmiye', 0, 12, 0, { c: 3 });
      I('palmiye', 13, 12, 0, { c: 3 });
      W('afis', 'l', 4.3, 1.2, { c: 1 });
      W('afis', 'l', 5.3, 1.2, { c: 0 });
      W('peri', 'l', 10.6, 2.2);
    },
  },
  br: {
    wall: 13, floor: 11, desk: 0, wood: 0, lamp: 3, kafe: [1, 4],
    bot: { name: 'Rafael', look: '0.5.4.0.4.1.2.0.0.9.0.2.12.2.0.0.0.0.3.0.0', hello: 'Oi! Que bom te ver aqui!' },
    items(I, W) {
      I('hali3', 6, 6, 0, { c: 2 });
      for (const [x, y, d, c] of [[6, 5, 0, 3], [7, 5, 0, 8], [8, 5, 0, 3], [5, 7, 3, 8], [9, 7, 1, 8], [6, 9, 2, 8], [7, 9, 2, 3], [8, 9, 2, 8]]) I('minder', x, y, d, { c });
      I('gitar', 7, 7, 0, { c: 0 });
      I('hoparlor', 5, 4, 0, { s: 1 });
      I('hoparlor', 9, 4, 0, { s: 1 });
      I('sezlong', 11, 7, 0, { c: 3 });
      I('semsiye', 12, 7, 0, { c: 3 });
      I('sezlong', 13, 7, 0, { c: 8 });
      I('dondurmaci', 10, 0, 0);
      I('fener', 3, 4, 0, { c: 2 });
      I('fener', 11, 11, 0, { c: 0 });
      I('lale', 8, 2, 0, { z: 0.92, c: 1 });
      for (const [x, y] of [[13, 0], [0, 3], [0, 12], [13, 12], [13, 4]]) I('palmiye', x, y, 0, { c: 0 });
      for (const [x, y] of [[1, 12], [12, 12], [0, 5]]) I('devetabani', x, y, 0, { c: 0 });
      I('paspas', 1, 9, 1, { c: 0 });
      W('peri', 'l', 4.4, 2.2);
      W('tablo2', 'l', 6.6, 1.2);
      W('pencere', 'l', 11, 1.0, { c: 2 });
    },
  },
  jp: {
    wall: 12, floor: 0, desk: 2, wood: 3, lamp: 7, kafe: [0, 2],
    bot: { name: 'Haruko', look: '1.8.7.0.1.0.0.0.14.6.0.1.18.3.3.0.0.1.3.0.0', hello: 'ようこそ! Yōkoso!' },
    items(I, W) {
      I('post', 5, 6, 0, { c: 1 });
      I('sehpa', 5, 7, 0, { c: 3 });
      I('caytepsi', 5, 7, 0, { z: 0.42 });
      I('bonsai', 6, 7, 0, { z: 0.42 });
      for (const [x, y, d, c] of [[5, 6, 0, 7], [6, 6, 0, 5], [5, 8, 2, 5], [6, 8, 2, 7]]) I('minder', x, y, d, { c });
      I('agac', 10, 6, 0, { c: 1 });
      I('bank', 10, 8, 2, { c: 0 });
      I('agac', 13, 3, 0, { c: 1 });
      I('agac', 3, 12, 0, { c: 1 });
      for (const [x, y, c] of [[3, 5, 1], [8, 5, 0], [8, 10, 1], [12, 9, 0]]) I('fener', x, y, 0, { c });
      I('paravan', 10, 0, 0, { c: 5 });
      I('bonsai', 12, 0, 0);
      I('bonsai', 8, 2, 0, { z: 0.92 });
      I('paravan', 5, 11, 2, { c: 7 });
      I('kedi', 11, 10, 0, { c: 3 });
      I('paspas', 1, 9, 1, { c: 0 });
      I('bonsai', 0, 3, 0);
      I('sardunya', 0, 12, 0, { c: 2 });
      I('sardunya', 13, 12, 0, { c: 1 });
      W('duvarraf', 'l', 4.4, 1.5, { c: 3 });
      W('tablo3', 'l', 6, 1.3);
      W('peri', 'l', 10.6, 2.2);
    },
  },
};

const HELP = [
  [/ülke|sunucu/i, 'Odalar penceresini aç, üstteki bayrağa dokun. 12 ülkeden birini seç, hesabın seninle gelir.'],
  [/oda|daire|ev/i, 'Alt menüden Odalar’a dokun, Daire aç de. İlk üç daire ücretsiz planlarla açılır.'],
  [/jeton|para/i, 'Her gün uğra, günlük ödülünü al. Görevler de iyi jeton getirir.'],
  [/teşekkür|sağ ?ol/i, 'Ne demek!'],
];

/** Bir ülkenin giriş holü: seed.js içindeki ortak mekân biçiminde. */
function hall(id) {
  const q = HALLS[id];
  const c = country(id);
  const { name, look, hello } = q.bot;
  return {
    name: 'Giriş holü', desc: `Komşu Apartmanı’nın ${c.city} şubesi. Kapıda ${name} karşılar.`, wall: q.wall, floor: q.floor, light: 0,
    items({ I, W }) {
      for (let x = 4; x < 9; x++) I('tezgah', x, 2, 0, { c: q.desk });
      I('masalamba', 4, 2, 0, { c: q.lamp, z: 0.92 });
      I('posta', 1, 0, 0);
      I('kitaplik', 4, 0, 0, { c: q.wood });
      I('kitaplik', 7, 0, 0, { c: q.wood });
      W('ulke', 'r', 5.375, 1.75, { c: c.i });
      q.items(I, W);
    },
    bots: [
      {
        name, look, gir: hello, motto: `${c.name} sunucusunun görevlisi`, x: 6, y: 1, d: 4, spots: [[6, 1], [5, 1], [7, 1], [6, 1]],
        ask: ['Başka ülkeye nasıl giderim?', 'Nasıl oda açarım?', 'Nasıl jeton kazanırım?'],
        say: [hello, `${c.name} sunucusundasın. Burada açılan daireler bu ülkenin listesinde görünür.`, 'Başka ülkeleri de gezebilirsin, hesabın seninle gelir.'],
        hi: [hello], re: HELP,
      },
    ],
  };
}
return { HALLS, HELP, hall };
})();

// ──────── game/seed.js
const $game_seed = (() => {
// Ortak mekânlar: döşeme ve görevli karakterler. Veritabanına yazılmaz, koddan kurulur.
const { MODELS, floorZ } = $shared_models;
const { FURNI } = $shared_catalog;
const { COUNTRIES, HOME, pubId } = $shared_ulkeler;
const { HALLS, HELP, hall } = $game_halls;

function builder(rid, model) {
  const m = MODELS[model];
  const out = [];
  const add = (o) => out.push({ id: `${rid}#${out.length}`, c: 0, o: null, r: rid, x: 0, y: 0, z: 0, d: 0, s: 0, w: null, n: 0, st: 1, ...o });
  return {
    out,
    I: (t, x, y, d = 0, o = {}) => {
      const def = FURNI[t];
      add({ t, x, y, d, s: def.on ? 1 : 0, ...o, z: floorZ(m, x, y) + (o.z || 0) });
    },
    W: (t, w, u, z, o = {}) => add({ t, w, x: w === 'r' ? u : 0, y: w === 'l' ? u : 0, z, d: w === 'l' ? 3 : 0, ...o }),
  };
}

// görünüm: beden.ten.saç.saçR.göz.gözR.ağız.sakal.üst.üstR.üstR2.alt.altR.ayak.ayakR.şapka.şapkaR.gözlük.gözlükR.aks.aksR
const LOOK = {
  riza: '0.2.14.8.0.1.0.5.6.13.0.1.3.3.3.1.13.0.3.0.0',
  nermin: '1.1.9.2.3.3.0.0.2.0.0.4.3.3.3.0.0.0.3.4.4',
  cemal: '0.3.1.1.4.0.2.1.15.4.0.0.17.1.22.1.21.0.3.0.0',
  halil: '0.4.0.8.0.0.0.3.12.12.23.0.12.1.22.9.12.0.0.0.0',
  jale: '1.5.13.0.5.0.3.0.5.3.8.3.3.4.4.6.14.0.3.0.0',
  deniz: '1.3.8.5.0.2.2.0.7.4.0.2.4.6.4.3.4.3.3.0.0',
  tekin: '0.6.5.0.2.0.0.4.3.19.9.3.3.0.0.6.9.3.3.0.0',
  ayten: '1.2.0.0.0.1.0.0.13.7.17.5.17.3.22.4.17.1.3.0.0',
};

const ROOMS = {
  hol: {
    name: 'Giriş holü', desc: 'Apartmana hoş geldin. Rıza Efendi yolu gösterir.', wall: 9, floor: 7, light: 0,
    items({ I, W }) {
      for (let x = 4; x < 9; x++) I('tezgah', x, 2, 0, { c: 3 });
      I('masalamba', 4, 2, 0, { c: 1, z: 0.92 });
      I('lale', 8, 2, 0, { c: 0, z: 0.92 });
      I('posta', 1, 0, 0);
      I('posta', 9, 0, 0);
      I('saatli', 12, 0, 0);
      I('palmiye', 13, 0, 0, { c: 1 });
      I('kitaplik', 4, 0, 0, { c: 1 });
      I('kitaplik', 7, 0, 0, { c: 1 });
      I('hali3', 6, 6, 0, { c: 1 });
      I('kanepe', 6, 5, 0, { c: 1 });
      I('kanepe', 6, 9, 2, { c: 1 });
      I('berjer', 9, 7, 1, { c: 3 });
      I('sehpa', 6, 7, 0, { c: 1 });
      I('caytepsi', 6, 7, 0, { z: 0.42 });
      I('kitaplar', 7, 7, 0, { z: 0.42 });
      I('kilim', 1, 8, 1, { c: 0 });
      I('devetabani', 0, 3, 0, { c: 2 });
      I('palmiye', 0, 12, 0, { c: 2 });
      I('lambader', 5, 5, 0);
      I('lambader', 9, 9, 0);
      I('heykel', 12, 5, 0);
      I('heykel', 12, 10, 0);
      I('bank', 13, 7, 1, { c: 1 });
      I('kedi', 3, 5, 0, { c: 0 });
      I('devetabani', 13, 12, 0, { c: 2 });
      W('ulke', 'r', 5.375, 1.75, { c: 0 });
      W('duvarsaat', 'r', 9.75, 2.0, { c: 2 });
      W('tablo1', 'l', 3.4, 1.4);
      W('ayna', 'l', 5, 0.7, { c: 1 });
      W('nazar', 'l', 6.6, 1.5);
      W('tablo2', 'l', 11, 1.3);
    },
    bots: [
      {
        name: 'Rıza Efendi', gir: 'Hoş geldin komşum!', ask: ['Nasıl oda açarım?', 'Nasıl jeton kazanırım?', 'Takas nasıl yapılır?', 'Başka ülkeye nasıl giderim?'], look: LOOK.riza, motto: 'Apartman görevlisi', x: 6, y: 1, d: 4, spots: [[6, 1], [5, 1], [7, 1], [6, 1]],
        say: ['Hoş geldin komşum, asansör sağda!', 'Haritadan istediğin mekâna geçebilirsin.', 'Kendi daireni kurdun mu? Alt menüden Odalar, sonra Daire aç.', 'Ayakkabıları paspasa silelim lütfen.', 'Bugünün ödülünü aldın mı? Görev sayfasında duruyor.'],
        hi: ['Buyur komşum, hoş geldin!', 'Aleykümselam, hoş geldin!', 'Merhaba, nasıl yardımcı olayım?'],
        re: [
          HELP[0],
          HELP[1],
          HELP[2],
          [/takas/i, 'Takas için odadaki bir komşuya dokun, Takas yap’ı seç. İki taraf da onaylamadan hiçbir şey el değiştirmez.'],
          [/eşya|mobilya|mağaza/i, 'Mağazada yok yok! Aldığın eşya envanterine düşer, kendi dairene yerleştirirsin.'],
          [/çay/i, 'Çay sehpanın üstünde, buyur al.'],
          [/teşekkür|sağ ?ol/i, 'Ne demek, vazifemiz.'],
        ],
      },
    ],
  },
  kafe: {
    name: 'Köşe kafe', desc: 'Çay demli, okey masası boş. Otur iki laf edelim.', wall: 6, floor: 0, light: 1,
    items({ I, W }) {
      for (let x = 2; x < 7; x++) I('tezgah', x, 2, 0, { c: 0 });
      I('tezgah', 7, 2, 0, { c: 0 });
      I('tezgah', 7, 1, 3, { c: 0 });
      I('semaver', 2, 2, 0, { z: 0.92 });
      I('kahvemak', 4, 2, 0, { z: 0.92, c: 1 });
      I('pasta', 6, 2, 0, { z: 0.92 });
      I('caytepsi', 7, 2, 0, { z: 0.92 });
      I('vitrin', 1, 0, 0, { c: 1 });
      I('vitrin', 2, 0, 0, { c: 1 });
      I('buzdolabi', 3, 0, 0, { c: 1 });
      I('ocak', 4, 0, 0);
      I('kitaplik', 6, 0, 0, { c: 1 });
      I('bartabure', 3, 3, 2, { c: 3 });
      I('bartabure', 5, 3, 2, { c: 3 });
      // masalar
      const set = (x, y, c) => {
        I('kafe', x, y, 0, { c: 0 });
        I('sandalye', x - 1, y, 3, { c });
        I('sandalye', x + 1, y, 1, { c });
      };
      set(3, 6, 1);
      I('mum', 3, 6, 0, { z: 0.76 });
      set(3, 9, 0);
      I('lale', 3, 9, 0, { z: 0.76, c: 1 });
      I('okey', 7, 6, 0);
      I('tabure', 6, 6, 3, { c: 1 });
      I('tabure', 8, 6, 1, { c: 1 });
      I('tabure', 7, 5, 0, { c: 1 });
      I('tabure', 7, 7, 2, { c: 1 });
      I('piknik', 11, 4, 0, { c: 0 });
      I('sandalye', 11, 3, 0, { c: 8 });
      I('sandalye', 11, 5, 2, { c: 8 });
      I('caytepsi', 11, 4, 0, { z: 0.76 });
      I('sedir', 9, 9, 2, { c: 0 });
      I('kilim', 8, 7, 1, { c: 2 });
      I('gramofon', 12, 7, 1);
      I('devetabani', 12, 0, 0);
      I('lambader', 0, 4, 0);
      I('palmiye', 12, 10, 0, { c: 2 });
      I('kedi', 10, 1, 0, { c: 1 });
      W('neon', 'r', 4.6, 2.0, { c: 0 });
      W('pencere', 'r', 8.5, 1.0, { c: 1 });
      W('pencere', 'r', 10.4, 1.0, { c: 1 });
      W('duvarraf', 'l', 1.2, 1.7, { c: 1 });
      W('tablo3', 'l', 4.6, 1.4);
      W('afis', 'l', 6.2, 1.35, { c: 1 });
      W('duvarsaat', 'l', 10, 1.8, { c: 0 });
    },
    bots: [
      {
        name: 'Nermin', ask: ['Bir çay alabilir miyim?', 'Kahve var mı?', 'Limonata lütfen.'], look: LOOK.nermin, motto: 'Çaylar taze', x: 4, y: 1, d: 4, spots: [[4, 1], [2, 1], [5, 1], [6, 1]],
        say: ['Çaylar taze, isteyen var mı?', 'Okey masasında bir kişi eksik!', 'Semaverden kendin de alabilirsin.', 'Bugün limonlu kek var.'],
        hi: ['Hoş geldin! Çay mı, kahve mi?', 'Merhaba, buyur geç otur.'],
        re: [
          [/çay/i, 'Geliyor, tavşan kanı!', 'cay'],
          [/kahve/i, 'Köpüklü mü olsun? Al bakalım.', 'kahve'],
          [/limonata/i, 'Buz gibi limonata, afiyet olsun.', 'limonata'],
          [/hesap|kaç|ücret/i, 'Komşudan para mı alınır? İkramımız.'],
          [/teşekkür|sağ ?ol|eline/i, 'Afiyet olsun!'],
        ],
      },
      { name: 'Ayten Teyze', ask: ['Nasılsın Ayten Teyze?', 'Kedinin adı ne?'], look: LOOK.ayten, motto: 'Mahallenin büyüğü', x: 9, y: 9, d: 0, sit: 1, spots: [], say: ['Eskiden bu köşede bakkal vardı.', 'Komşuluk ölmedi çocuğum, bak buradayız.', 'Kedi yine mama istiyor.'], hi: ['Hoş geldin evladım.'], re: [[/nasıls/i, 'İyiyim yavrum, sen nasılsın?'], [/kedi/i, 'Tekir o, mahallenin kedisi. Nazlıdır.']] },
    ],
  },
  teras: {
    name: 'Çatı terası', desc: 'Şehir ışıkları, müzik ve dans pisti.', wall: 0, floor: 11, light: 3,
    items({ I }) {
      I('dj', 6, 1, 0);
      I('hoparlor', 5, 1, 0);
      I('hoparlor', 8, 1, 0);
      I('disko', 3, 2, 0);
      I('disko', 10, 2, 0);
      for (const [x, y] of [[0, 0], [2, 0], [4, 0], [9, 0]]) I('cali', x, y, 0);
      I('fener', 1, 0, 0, { c: 0 });
      I('fener', 3, 0, 0, { c: 1 });
      I('fener', 10, 0, 0, { c: 0 });
      for (const [x, y, c] of [[0, 3, 2], [0, 7, 0], [0, 11, 1]]) I('fener', x, y, 0, { c });
      I('sedir', 0, 4, 3, { c: 1 });
      I('sehpa', 1, 4, 1, { c: 1 });
      I('caytepsi', 1, 4, 0, { z: 0.42 });
      I('sedir', 0, 8, 3, { c: 0 });
      I('sehpa', 1, 8, 1, { c: 1 });
      I('mum', 1, 9, 0, { z: 0.42 });
      I('mangal', 12, 4, 1);
      I('piknik', 11, 7, 0, { c: 1 });
      I('sandalye', 11, 6, 0, { c: 5 });
      I('sandalye', 11, 8, 2, { c: 5 });
      I('sandalye', 12, 7, 1, { c: 5 });
      I('tezgah', 4, 10, 0, { c: 0 });
      I('tezgah', 5, 10, 0, { c: 0 });
      I('tezgah', 6, 10, 0, { c: 0 });
      I('kahvemak', 4, 10, 0, { z: 0.92, c: 2 });
      I('lav', 6, 10, 0, { z: 0.92, c: 2 });
      I('bartabure', 4, 9, 0, { c: 4 });
      I('bartabure', 6, 9, 0, { c: 4 });
      I('palmiye', 13, 0, 0, { c: 2 });
      I('palmiye', 13, 12, 0, { c: 2 });
      I('palmiye', 0, 12, 0, { c: 2 });
      I('sezlong', 9, 10, 0, { c: 1 });
      I('sezlong', 11, 10, 0, { c: 1 });
      I('bank', 13, 9, 1, { c: 0 });
    },
    bots: [
      { name: 'DJ Tekin', ask: ['Bir şarkı çalar mısın?', 'Nasıl dans ederim?'], look: LOOK.tekin, motto: 'Pist senin', x: 6, y: 0, d: 4, dance: 3, spots: [[6, 0], [7, 0]], say: ['Pisti boş bırakmayın!', 'Bu parça apartmana gelsin!', 'Ellerinizi göreyim komşular!'], hi: ['Selam! Dans pisti orada.', 'Hoş geldin, ritmi yakala!'], re: [[/müzik|şarkı|parça/i, 'İsteğini aldım, sıraya koyuyorum.'], [/dans/i, 'Gülen yüze dokun, üç farklı dans var.']] },
    ],
  },
  avlu: {
    name: 'Mahalle avlusu', desc: 'Fıskiye, çınar gölgesi ve taze simit.', wall: 7, floor: 9, light: 0,
    items({ I, W }) {
      I('fiskiye', 6, 6, 0);
      I('bank', 6, 4, 0, { c: 0 });
      I('bank', 6, 9, 2, { c: 0 });
      I('bank', 4, 6, 3, { c: 0 });
      I('bank', 9, 6, 1, { c: 0 });
      for (const [x, y, c] of [[2, 2, 0], [11, 2, 1], [2, 11, 1], [14, 12, 0], [13, 4, 2]]) I('agac', x, y, 0, { c });
      for (const [x, y] of [[5, 4], [9, 4], [5, 10], [9, 10]]) I('sokaklamba', x, y, 0);
      I('simitci', 10, 10, 2);
      I('dondurmaci', 3, 9, 3);
      for (let x = 0; x < 5; x++) I('cali', x, 0, 0);
      for (let x = 10; x < 15; x++) I('cali', x, 0, 0);
      for (const y of [1, 2, 3, 4, 10, 11, 12, 13]) I('cali', 0, y, 0);
      I('sardunya', 5, 0, 0, { c: 0 });
      I('sardunya', 9, 0, 0, { c: 1 });
      I('kopek', 13, 1, 0, { c: 0 });
      I('kedi', 4, 12, 0, { c: 0 });
      I('kedi', 11, 5, 0, { c: 2 });
      I('kafe', 12, 7, 0, { c: 2 });
      I('plastik', 12, 6, 0, { c: 0 });
      I('plastik', 12, 8, 2, { c: 0 });
      I('caytepsi', 12, 7, 0, { z: 0.76 });
      I('oyunkum', 10, 12, 0);
      I('heykel', 14, 9, 0);
      for (const u of [1.2, 3.6, 9.6, 12.2]) W('pencere', 'r', u, 1.25, { c: u > 6 ? 2 : 0 });
      for (const u of [1.4, 4, 9.6, 12]) W('pencere', 'l', u, 1.25, { c: u > 6 ? 0 : 2 });
      W('bayrak', 'r', 6.5, 2.3);
      W('nazar', 'l', 6.2, 1.7);
    },
    bots: [
      { name: 'Simitçi Cemal', ask: ['Bir simit alabilir miyim?', 'Dondurma nerede?'], look: LOOK.cemal, motto: 'Gevrek simit', x: 10, y: 9, d: 4, spots: [[10, 9], [11, 9]], say: ['Simitçiii! Gevrek, taze simit!', 'Tablanın yanına gel, simit ikram.', 'Hava ne güzel bugün.'], hi: ['Günaydın! Bir simit?', 'Hoş geldin komşum.'], re: [[/simit/i, 'Al sana çıtır çıtır!', 'simit'], [/dondurma/i, 'Dondurma tezgâhı karşıda, vişneliyi dene.', 'dondurma']] },
      { name: 'Bahçıvan Halil', ask: ['Hangi çiçeği alayım?'], look: LOOK.halil, motto: 'Çiçeklere basmayalım', x: 3, y: 4, d: 2, spots: [[3, 4], [2, 5], [10, 3], [12, 3], [3, 12], [8, 11], [5, 5]], say: ['Çimlere dikkat edelim.', 'Çınar bu yıl iyi gölge yaptı.', 'Kedilerin suyunu tazeledim.'], hi: ['Kolay gelsin, hoş geldin.'], re: [[/çiçek|ağaç|bitki/i, 'Mağazadaki Bitki rafına bak, sardunya çok dayanır.']] },
    ],
  },
  atari: {
    name: 'Atari salonu', desc: 'Neon ışıklar altında eski usul oyunlar.', wall: 11, floor: 5, light: 2,
    items({ I, W }) {
      for (let x = 1; x < 12; x++) I('atari', x, 0, 0, { c: (x * 2) % 3 });
      for (const y of [1, 2, 3, 8]) I('atari', 0, y, 3, { c: y % 3 });
      I('disko', 4, 4, 0);
      I('disko', 9, 4, 0);
      I('hoparlor', 12, 0, 0);
      I('hoparlor', 0, 9, 3);
      I('tezgah', 11, 6, 1, { c: 2 });
      I('tezgah', 11, 7, 1, { c: 2 });
      I('tezgah', 11, 8, 1, { c: 2 });
      I('buzdolabi', 12, 9, 2, { c: 2, s: 1 });
      I('lav', 11, 6, 0, { z: 0.92, c: 0 });
      I('kahvemak', 11, 8, 1, { z: 0.92, c: 3 });
      I('bartabure', 10, 6, 3, { c: 2 });
      I('bartabure', 10, 7, 3, { c: 2 });
      I('bartabure', 10, 8, 3, { c: 2 });
      I('kanepe', 2, 9, 2, { c: 4 });
      I('kanepe', 5, 9, 2, { c: 4 });
      I('puf', 2, 7, 0, { c: 3 });
      I('puf', 3, 5, 0, { c: 0 });
      I('kafe', 4, 7, 0, { c: 3 });
      I('mum', 4, 7, 0, { z: 0.76 });
      I('paspas', 1, 6, 1, { c: 1 });
      W('neon', 'l', 4, 1.9, { c: 1 });
      W('afis', 'l', 7.1, 1.4, { c: 2 });
      W('peri', 'r', 2, 2.35);
      W('peri', 'r', 5.4, 2.35);
      W('peri', 'r', 8.8, 2.35);
    },
    bots: [
      { name: 'Jale', ask: ['Rekorun kaç?', 'Soğuk bir limonata var mı?'], look: LOOK.jale, motto: 'Rekor bende', x: 12, y: 7, d: 6, spots: [[12, 7], [12, 6], [12, 8]], say: ['En yüksek skor hâlâ benim!', 'Makineler çalışıyor, keyfine bak.', 'Dans pisti ortada, çekinme.'], hi: ['Selam! Sıra sende.', 'Hoş geldin, kolu ben tamir ettim.'], re: [[/skor|rekor/i, '99.990! Geçebilirsen helal olsun.'], [/içecek|limonata|su/i, 'Dolaptan soğuk bir şey kap.', 'limonata']] },
    ],
  },
  sahil: {
    name: 'Sahil', desc: 'Kum, güneş ve dondurma. Denize karşı otur.', wall: 0, floor: 12, light: 0,
    items({ I }) {
      const spot = (x, y, c) => {
        I('sezlong', x, y, 0, { c });
        I('semsiye', x + 1, y, 0, { c });
        I('sezlong', x + 2, y, 0, { c });
      };
      spot(1, 7, 1);
      spot(6, 8, 3);
      spot(11, 7, 0);
      I('dondurmaci', 1, 1, 0);
      I('tezgah', 9, 1, 0, { c: 0 });
      I('tezgah', 10, 1, 0, { c: 0 });
      I('tezgah', 11, 1, 0, { c: 0 });
      I('caytepsi', 10, 1, 0, { z: 0.92 });
      I('bartabure', 9, 2, 2, { c: 1 });
      I('bartabure', 11, 2, 2, { c: 1 });
      I('palmiye', 0, 0, 0, { c: 0 });
      I('palmiye', 15, 0, 0, { c: 0 });
      I('palmiye', 0, 11, 0, { c: 0 });
      I('palmiye', 15, 11, 0, { c: 0 });
      I('oyunkum', 4, 4, 0);
      I('mangal', 13, 3, 1);
      I('piknik', 11, 4, 0, { c: 1 });
      I('plastik', 10, 4, 3, { c: 2 });
      I('plastik', 12, 4, 1, { c: 2 });
      I('gitar', 7, 3, 0, { c: 0 });
      I('minder', 7, 4, 0, { c: 0 });
      I('minder', 9, 5, 1, { c: 1 });
      I('minder', 7, 6, 2, { c: 3 });
      I('bank', 15, 5, 1, { c: 2 });
      I('kedi', 14, 9, 0, { c: 3 });
    },
    bots: [
      { name: 'Cankurtaran Deniz', ask: ['Dondurma var mı?', 'Bugün denize girilir mi?'], look: LOOK.deniz, motto: 'Gözüm üstünüzde', x: 9, y: 10, d: 4, spots: [[9, 10], [5, 10], [3, 5], [13, 6], [10, 6]], say: ['Güneş kremini unutma!', 'Dalgalar bugün sakin.', 'Kumdan kale yarışması var, hadi!'], hi: ['Selam, denize hoş geldin!'], re: [[/dondurma/i, 'Tezgâh iskelenin başında, al bakalım.', 'dondurma'], [/yüz|deniz/i, 'Bugün yalnızca ayaklar suya, anlaştık mı?']] },
    ],
  },
};

/** Bütün ülkelerin ortak mekânları. Hol ülkeye özeldir, kafenin renkleri değişir, ötekiler her ülkede aynıdır. */
function publicRooms() {
  return COUNTRIES.flatMap(({ id: srv }) =>
    Object.entries(ROOMS).map(([k, base]) => {
      const own = srv === HOME ? null : HALLS[srv];
      const r = own && k === 'hol' ? hall(srv) : own && k === 'kafe' ? { ...base, wall: own.kafe[0], floor: own.kafe[1] } : base;
      const id = pubId(srv, k);
      return {
        id, srv, pub: true, owner: null, ownerName: '', name: r.name, desc: r.desc, model: k, wall: r.wall, floor: r.floor, light: r.light, access: 'open', cap: MODELS[k].cap, cat: 0, mutes: {},
        items() {
          const b = builder(id, k);
          r.items(b);
          return b.out;
        },
        bots: () => r.bots.map((b) => ({ ...b })),
      };
    }),
  );
}
return { publicRooms };
})();

// ──────── game/bots.js
const $game_bots = (() => {
// Ortak mekânlardaki görevli karakterler: gezinir, selam verir, anahtar sözcüklere yanıt verir.
class Bots {
  constructor(g) {
    this.g = g;
  }
  say(r, e, m) {
    r.cast({ t: 'ch', e: e.e, m, k: 's' });
  }
  think(r, e, now) {
    const b = e.bot;
    const rnd = this.g.rnd;
    if (b.queue && now >= b.queue.at) {
      const q = b.queue;
      b.queue = null;
      if (q.face !== undefined && !e.walk && e.p === 'std' && q.face !== e.d) {
        e.d = q.face;
        r.state(e, { d: e.d });
      }
      if (q.act) r.cast({ t: 'ac', e: e.e, a: q.act });
      if (q.m) this.say(r, e, q.m);
      if (q.give) {
        const t = r.ents.get(q.to);
        if (t) {
          t.c = q.give;
          t.dn = 0;
          r.state(t, { c: t.c, dn: 0 });
          if (t.pl) this.g.quest(t.pl, 'give');
        }
      }
      return;
    }
    if (now >= b.nextSay) {
      b.nextSay = now + 45000 + rnd() * 60000;
      if (b.say.length) this.say(r, e, b.say[Math.floor(rnd() * b.say.length)]);
    }
    if (now >= b.nextMove && b.spots.length && !e.walk) {
      b.nextMove = now + 9000 + rnd() * 16000;
      const [x, y] = b.spots[Math.floor(rnd() * b.spots.length)];
      if (x !== e.x || y !== e.y) r.walk(e, x, y);
      else if (b.d !== undefined && e.d !== b.d) {
        e.d = b.d;
        r.state(e, { d: e.d });
      }
    }
  }
  faceTo(e, [ox, oy]) {
    const x = Math.sign(ox - e.x);
    const y = Math.sign(oy - e.y);
    const D = { '0,-1': 0, '1,-1': 1, '1,0': 2, '1,1': 3, '0,1': 4, '-1,1': 5, '-1,0': 6, '-1,-1': 7 };
    return D[`${x},${y}`] ?? e.d;
  }
  /** Oyuncu girdi: kapı görevlisi onu bu gelişinde bir kez karşılar. */
  onEnter(r, p) {
    const now = this.g.now();
    const e = r.bots.find((x) => x.bot.gir);
    if (!e || p.met?.has(r.id) || e.bot.queue || now < (e.bot.girT || 0)) return;
    (p.met = p.met || new Set()).add(r.id);
    e.bot.girT = now + 20000;
    e.bot.queue = { at: now + 1500, m: e.bot.gir, act: 'wav' };
  }
  /** Bir oyuncu yazdı: yakındaki görevli yanıt verebilir. */
  onChat(r, ent, text) {
    const now = this.g.now();
    const low = text.toLocaleLowerCase('tr-TR');
    const [px, py] = r.posOf(ent);
    const near = r.bots.map((e) => [e, Math.hypot(e.x - px, e.y - py)]).sort((a, b) => a[1] - b[1]);
    for (const [e, d] of near) {
      const b = e.bot;
      const named = low.includes(b.name.toLocaleLowerCase('tr-TR').split(' ').pop()) || low.includes(b.name.toLocaleLowerCase('tr-TR').split(' ')[0]);
      if (d > 7 && !named) continue;
      if (b.queue || now < (b.cool || 0)) continue;
      const rule = b.re.find(([re]) => re.test(text));
      const hi = /^(selam|merhaba|mrb|slm|sa\b|naber|günaydın|iyi (günler|akşamlar|geceler)|hey)/i.test(low);
      if (!rule && !hi) continue;
      b.cool = now + 3500;
      b.queue = { at: now + 900 + this.g.rnd() * 700, face: this.faceTo(e, [px, py]), m: rule ? rule[1] : b.hi[Math.floor(this.g.rnd() * b.hi.length)], give: rule && rule[2], to: ent.e };
      return;
    }
  }
  onWave(r, ent) {
    const now = this.g.now();
    const [px, py] = r.posOf(ent);
    for (const e of r.bots) {
      if (Math.hypot(e.x - px, e.y - py) > 8 || e.bot.queue || e.p !== 'std') continue;
      e.bot.queue = { at: now + 700, face: this.faceTo(e, [px, py]), act: 'wav', m: null };
      return;
    }
  }
}
return { Bots };
})();

// ──────── game/core.js
const $game_core = (() => {
// Oyun çekirdeği: oturumlar, hesaplar, mesaj yönlendirme, görevler, ekonomi.
// Platformdan bağımsızdır: aynı kod Node sunucusunda ve tarayıcı içi önizlemede çalışır.
const { LIMITS, ECONOMY, keyOf } = $shared_constants;
const { decodeLook, sanitizeLook, encodeLook, COSMETICS } = $shared_looks;
const { FURNI, WALLS, FLOORS, CAT_SERIES } = $shared_catalog;
const { starterQuests, dailyQuests } = $shared_quests;
const { nameError } = $shared_text;
const { HOME, srvOf } = $shared_ulkeler;
const { GameError, fail, dayKey } = $game_base;
const { Room, itemRow } = $game_room;
const { registerHandlers } = $game_handlers;
const { publicRooms } = $game_seed;
const { Bots } = $game_bots;

const GRACE = 25000; // bağlantısı kopan oyuncu bu kadar süre odada tutulur
const ROOM_IDLE = 60000; // boş oda bu süre sonunda bellekten atılır
const SESSION = 30 * 86400000;

class Player {
  constructor(user, conn, now) {
    this.user = user;
    this.uid = user.id;
    this.conn = conn;
    this.room = null;
    this.ent = null;
    this.trade = null;
    this.tok = 40;
    this.tokT = now;
    this.chatT = [];
    this.muteUntil = 0;
    this.grace = 0;
    this.lastOnlinePay = now;
    this.lastCmd = now;
    this.srv = HOME; // bulunduğu ülke sunucusu: girdiği odanınki
  }
  sendRaw(s) {
    if (this.conn) this.conn.send(s);
  }
  send(o) {
    if (this.conn) this.conn.send(JSON.stringify(o));
  }
  toast(m, k = 'info') {
    this.send({ t: 'toast', m, k });
  }
}

class Game {
  constructor({ store, plat, now = Date.now, rnd = Math.random, log = () => {}, opts = {} }) {
    this.store = store;
    this.plat = plat;
    this.now = now;
    this.rnd = rnd;
    this.log = log;
    this.opts = { bots: true, ...opts };
    this.online = new Map();
    this.rooms = new Map();
    this.h = new Map();
    this.loginFails = new Map();
    this.events = new Map((store.get('events') || []).map((e) => [e.room, e]));
    this.pubRecs = new Map(publicRooms().map((r) => [r.id, r]));
    this.bots = new Bots(this);
    this.stats = { msgs: 0, peak: 0, started: now() };
    registerHandlers(this);
  }

  on(type, fn) {
    this.h.set(type, fn);
  }

  // ================================================================ hesaplar
  _rate(key, max = 8, win = 10 * 60000) {
    const now = this.now();
    const f = this.loginFails.get(key);
    if (f && now - f.t < win && f.n >= max) fail('Çok fazla deneme yaptın. Birkaç dakika sonra tekrar dene.', 'rate');
    return () => {
      const c = this.loginFails.get(key);
      if (!c || now - c.t >= win) this.loginFails.set(key, { n: 1, t: now });
      else c.n++;
    };
  }

  _newUser(name, look, extra = {}) {
    const now = this.now();
    const first = this.store.countUsers() === 0 && this.opts.firstIsAdmin !== false;
    const u = {
      id: this.plat.id(), name, key: keyOf(name), role: first ? 'admin' : 'user',
      look: encodeLook(sanitizeLook(look, new Set())), motto: '', coins: ECONOMY.start, created: now, seen: now, home: null,
      cloth: [], cov: ['w:0', 'f:0'], badge: '', badges: [], set: { req: 1, dm: 1, follow: 1, show: 1 },
      st: { rooms: [], trades: 0, days: 0 }, daily: { last: '', streak: 0 }, q: { s: {}, done: [], day: '', d: {}, dd: [] }, on: { day: '', c: 0 }, ...extra,
    };
    if (first) u.badges.push('yonetici');
    this.store.tx(() => {
      this.store.putUser(u);
      // hoş geldin paketi
      for (const [t, c] of [['sandalye', 1], ['sandalye', 1], ['masakare', 0], ['lambader', 0], ['yuvarlak', 3], ['kaktus', 0], ['pasta', 0]]) this.giveItem(u.id, t, c);
      this.ledger(u.id, ECONOMY.start, 'hosgeldin');
    });
    return u;
  }

  async register(name, pass, look, ip = '') {
    const e = nameError(name);
    if (e) fail(e, 'name');
    if (typeof pass !== 'string' || pass.length < LIMITS.passMin) fail(`Şifre en az ${LIMITS.passMin} karakter olmalı.`, 'pass');
    if (pass.length > LIMITS.passMax) fail('Şifre çok uzun.', 'pass');
    if (keyOf(pass) === keyOf(name)) fail('Şifren isminle aynı olamaz.', 'pass');
    const bump = this._rate('reg:' + ip, this.opts.regPerIp || 10, 3600000);
    if (this.store.findUser(keyOf(name))) fail('Bu isim alınmış. Başka bir isim dene.', 'name');
    const hash = await this.plat.hashPass(pass);
    if (this.store.findUser(keyOf(name))) fail('Bu isim alınmış. Başka bir isim dene.', 'name');
    const u = this._newUser(name, look);
    this.store.putAuth(u.id, hash);
    if (ip) bump();
    return { user: u, token: this.openSession(u.id) };
  }

  async login(name, pass, ip = '') {
    const k = keyOf(name || '');
    const b1 = this._rate('ip:' + ip, 25);
    const b2 = this._rate('nm:' + k, 8);
    const u = this.store.findUser(k);
    const hash = u && this.store.getAuth(u.id);
    // Kullanıcı yoksa da aynı sürede yanıt ver (isim taramasını zorlaştırır).
    const ok = await this.plat.verifyPass(typeof pass === 'string' ? pass : '', hash || null);
    if (!u || !ok) {
      b1();
      b2();
      fail('İsim ya da şifre yanlış.', 'auth');
    }
    if (u.ban && u.ban > this.now()) fail(`Hesabın ${new Date(u.ban).toLocaleDateString('tr-TR')} tarihine kadar kapalı.`, 'ban');
    this.loginFails.delete('nm:' + k);
    return { user: u, token: this.openSession(u.id) };
  }

  openSession(uid) {
    const tok = this.plat.token();
    this.store.putSession(this.plat.hashToken(tok), { uid, exp: this.now() + SESSION });
    return tok;
  }
  auth(token) {
    if (!token) return null;
    const h = this.plat.hashToken(token);
    const s = this.store.getSession(h);
    if (!s) return null;
    if (s.exp < this.now()) {
      this.store.delSession(h);
      return null;
    }
    const u = this.store.getUser(s.uid);
    return u && !(u.ban && u.ban > this.now()) ? u : null;
  }
  logout(token) {
    if (token) this.store.delSession(this.plat.hashToken(token));
  }

  /** Şifresiz sürüm (önizleme): kimlik platformdan gelir, yalnızca isim seçilir. */
  createLinked(name, look, link) {
    const e = nameError(name);
    if (e) fail(e, 'name');
    if (this.store.findUser(keyOf(name))) fail('Bu isim alınmış. Başka bir isim dene.', 'name');
    return this._newUser(name, look, { link });
  }

  // ================================================================ bağlantı
  attach(conn, user) {
    const now = this.now();
    let p = this.online.get(user.id);
    if (p) {
      // aynı hesap yeniden bağlandı: eski bağlantıyı kapat, oyuncuyu sürdür
      const old = p.conn;
      p.conn = conn;
      p.grace = 0;
      if (old && old !== conn) {
        try {
          old.send(JSON.stringify({ t: 'bye', why: 'dup' }));
          old.close();
        } catch {
          /* kapanmış olabilir */
        }
      }
      if (p.ent && p.ent.aw) {
        p.ent.aw = false;
        p.room.state(p.ent, { aw: 0 });
      }
    } else {
      p = new Player(user, conn, now);
      this.online.set(user.id, p);
      this.store.pin?.(user.id);
      this.stats.peak = Math.max(this.stats.peak, this.online.size);
      this.tellFriends(p, true);
    }
    user.seen = now;
    this.rollDay(p);
    p.send(this.hello(p));
    return p;
  }

  /** Bağlantı koptu: oyuncuyu kısa süre odada tut. */
  drop(p, conn) {
    if (p.conn !== conn) return;
    p.conn = null;
    p.grace = this.now() + GRACE;
    if (p.ent) {
      p.ent.aw = true;
      p.room.state(p.ent, { aw: 1 });
    }
  }

  /** Oyuncuyu tamamen çıkar. */
  leaveGame(p) {
    if (p.trade) this.cancelTrade(p, 'Karşı taraf oyundan çıktı.');
    this.exitRoom(p);
    p.user.seen = this.now();
    this.store.putUser(p.user);
    this.online.delete(p.uid);
    this.store.unpin?.(p.uid);
    this.tellFriends(p, false);
  }

  hello(p) {
    const u = p.user;
    return {
      t: 'hi',
      now: this.now(),
      me: this.selfJson(p),
      room: p.room ? p.room.id : null,
      srv: p.srv,
      home: u.home,
      online: this.online.size,
      friends: this.friendList(p),
      reqs: this.store.reqsFor(u.id).map((id) => this.card(id)).filter(Boolean),
      unread: this.store.unread(u.id),
      blocks: this.store.blocksOf(u.id),
      quests: this.questState(p),
      daily: this.dailyState(p),
      note: (u.role === 'admin' && this.opts.adminNote) || '',
    };
  }

  selfJson(p) {
    const u = p.user;
    return { id: u.id, name: u.name, look: u.look, motto: u.motto, coins: u.coins, role: u.role, cloth: u.cloth, cov: u.cov, set: u.set, badge: u.badge, badges: u.badges, created: u.created };
  }

  // ================================================================ mesajlar
  async recv(p, raw) {
    const now = this.now();
    this.stats.msgs++;
    // jeton kovası: saniyede 20, en çok 40 birikir
    p.tok = Math.min(40, p.tok + ((now - p.tokT) / 1000) * 20);
    p.tokT = now;
    if (p.tok < 1) return;
    p.tok--;
    let m = raw;
    if (typeof raw === 'string') {
      if (raw.length > 8192) return;
      try {
        m = JSON.parse(raw);
      } catch {
        return;
      }
    }
    if (!m || typeof m !== 'object' || typeof m.t !== 'string') return;
    if (m.t === 'ping') {
      p.send({ t: 'pong', c: m.c, now });
      return;
    }
    p.lastCmd = now;
    const fn = this.h.get(m.t);
    if (!fn) return;
    try {
      const d = await fn(p, m);
      if (m.r) p.send({ t: 'ok', r: m.r, d: d === undefined ? null : d });
    } catch (e) {
      if (e instanceof GameError) {
        if (m.r) p.send({ t: 'err', r: m.r, m: e.message, c: e.code });
        else p.toast(e.message, 'err');
      } else {
        this.log('error', m.t, e);
        if (m.r) p.send({ t: 'err', r: m.r, m: 'Bir şeyler ters gitti. Tekrar dene.', c: 'server' });
      }
    }
  }

  // ================================================================ odalar
  loadRoom(id) {
    let r = this.rooms.get(id);
    if (r) return r;
    const pub = this.pubRecs.get(id);
    if (pub) {
      r = new Room(this, pub, pub.items());
      if (this.opts.bots) for (const b of pub.bots()) r.addBot(b);
    } else {
      const rec = this.store.getRoom(id);
      if (!rec) return null;
      r = new Room(this, rec, this.store.roomItems(id));
    }
    this.rooms.set(id, r);
    this.store.pin?.(id);
    return r;
  }
  exitRoom(p, tell = true) {
    if (!p.room) return;
    if (p.trade) this.cancelTrade(p, tell ? 'Takas iptal edildi.' : '');
    p.room.removeUser(p);
  }
  countIn(id) {
    const r = this.rooms.get(id);
    return r ? r.users : 0;
  }
  /** Ülke sunucularındaki kişi sayıları; boş olanlar yazılmaz. */
  counts() {
    const n = {};
    for (const p of this.online.values()) if (p.room) n[p.srv] = (n[p.srv] || 0) + 1;
    return n;
  }
  roomCard(rec) {
    return {
      id: rec.id, name: rec.name, desc: rec.desc || '', owner: rec.owner || null, ownerName: rec.ownerName || '', access: rec.access, cap: rec.cap, cat: rec.cat | 0,
      n: this.countIn(rec.id), srv: srvOf(rec), pub: rec.pub ? 1 : 0, model: rec.model, ev: this.eventOf(rec.id), visits: rec.visits | 0,
    };
  }
  eventOf(id) {
    const e = this.events.get(id);
    if (!e) return null;
    if (e.end < this.now()) {
      this.events.delete(id);
      this.saveEvents();
      return null;
    }
    return { title: e.title, desc: e.desc, end: e.end, by: e.by };
  }
  saveEvents() {
    this.store.set('events', [...this.events.values()]);
  }

  // ================================================================ ekonomi
  ledger(uid, amt, why) {
    this.store.addLedger({ uid, amt, why, ts: this.now() });
  }
  /** Jeton ekle/çıkar. Yetersizse hata. */
  pay(p, amt, why) {
    const u = p.user;
    if (amt < 0 && u.coins + amt < 0) fail(`Bunun için ${-amt - u.coins} jetonun daha olmalı.`, 'coins');
    u.coins += amt;
    this.store.putUser(u);
    this.ledger(u.id, amt, why);
    p.send({ t: 'me', coins: u.coins, dc: amt });
  }
  giveItem(uid, t, c = 0, extra = {}) {
    const def = FURNI[t];
    const it = { id: this.plat.id(), t, c, o: uid, r: null, x: 0, y: 0, z: 0, d: 0, s: def.on ? 1 : 0, w: null, n: 0, ts: this.now(), ...extra };
    this.store.putItem(it);
    const p = this.online.get(uid);
    if (p) p.send({ t: 'inv+', i: [itemRow(it)] });
    return it;
  }
  checkSet(p) {
    const own = new Set([...this.store.userItems(p.uid), ...this.store.roomsOf(p.uid).flatMap((r) => (this.rooms.get(r.id) ? [...this.rooms.get(r.id).grid.items.values()] : this.store.roomItems(r.id))).filter((i) => i.o === p.uid)].map((i) => i.t));
    if (CAT_SERIES.every(([id]) => own.has(id))) this.badge(p, 'kediler', 250);
  }
  badge(p, id, coins = 0) {
    const u = p.user;
    if (u.badges.includes(id)) return;
    u.badges.push(id);
    if (!u.badge) u.badge = id;
    this.store.putUser(u);
    p.send({ t: 'me', badges: u.badges, badge: u.badge });
    p.send({ t: 'badge', id });
    if (coins) this.pay(p, coins, 'rozet:' + id);
  }

  // ================================================================ görevler
  rollDay(p) {
    const u = p.user;
    const day = dayKey(this.now());
    if (u.q.day !== day) {
      u.q.day = day;
      u.q.d = {};
      u.q.dd = [];
      this.store.putUser(u);
    }
  }
  questState(p) {
    this.rollDay(p);
    const q = p.user.q;
    const prog = (v, d) => (d.uniq ? (v || []).length : v || 0);
    return {
      s: starterQuests(this.opts.solo).map((d) => ({ id: d.id, v: Math.min(d.n, prog(q.s[d.id], d)), done: q.done.includes(d.id) ? 1 : 0 })),
      d: dailyQuests(q.day, this.opts.solo).map((d) => ({ id: d.id, v: Math.min(d.n, prog(q.d[d.id], d)), done: q.dd.includes(d.id) ? 1 : 0 })),
      day: q.day,
    };
  }
  /** Olay bildir: ilgili görevleri ilerlet. key: tekil sayılan olaylar için kimlik */
  quest(p, ev, n = 1, key = null) {
    this.rollDay(p);
    const u = p.user;
    const q = u.q;
    let ch = false;
    const run = (d, bag, done, kind) => {
      if (d.ev !== ev || done.includes(d.id)) return;
      if (d.uniq) {
        const l = (bag[d.id] = bag[d.id] || []);
        if (l.includes(key)) return;
        l.push(key);
        if (l.length < d.n) {
          ch = true;
          return;
        }
      } else {
        bag[d.id] = (bag[d.id] || 0) + n;
        if (bag[d.id] < d.n) {
          ch = true;
          return;
        }
      }
      ch = true;
      done.push(d.id);
      this.pay(p, d.coins, 'gorev:' + d.id);
      if (d.item) this.giveItem(u.id, d.item);
      p.send({ t: 'quest', id: d.id, k: kind, coins: d.coins, item: d.item || null });
    };
    for (const d of starterQuests(this.opts.solo)) run(d, q.s, q.done, 's');
    for (const d of dailyQuests(q.day, this.opts.solo)) run(d, q.d, q.dd, 'd');
    if (ch) {
      this.store.putUser(u);
      p.send({ t: 'q', q: this.questState(p) });
    }
  }
  dailyState(p) {
    const d = p.user.daily;
    const today = dayKey(this.now());
    const yest = dayKey(this.now() - 86400000);
    const streak = d.last === today || d.last === yest ? d.streak : 0;
    return { can: d.last !== today ? 1 : 0, streak, next: ECONOMY.daily[(d.last === today ? streak - 1 : streak) % 7], table: ECONOMY.daily };
  }

  // ================================================================ sosyal yardımcılar
  card(id) {
    const u = this.store.getUser(id);
    if (!u) return null;
    const o = this.online.get(id);
    const vis = o && o.conn && u.set.show;
    return { id: u.id, name: u.name, look: u.look, motto: u.motto, on: vis ? 1 : 0, room: vis && o.room ? { id: o.room.id, name: o.room.rec.name, srv: o.srv } : null, seen: u.seen, badge: u.badge };
  }
  friendList(p) {
    return this.store.friendsOf(p.uid).map((id) => this.card(id)).filter(Boolean);
  }
  tellFriends(p) {
    const c = this.card(p.uid);
    if (p.conn === null && !this.online.has(p.uid)) c.on = 0;
    for (const id of this.store.friendsOf(p.uid)) {
      const f = this.online.get(id);
      if (f) f.send({ t: 'fr', u: c });
    }
  }
  cancelTrade(p, why) {
    const tr = p.trade;
    if (!tr) return;
    for (const q of [tr.a, tr.b]) {
      q.trade = null;
      q.send({ t: 'tr', x: 1, m: why || '' });
    }
  }

  // ================================================================ zamanlayıcı
  tick() {
    const now = this.now();
    for (const r of this.rooms.values()) r.tick(now);
    if (now - (this._slow || 0) < 1000) return;
    this._slow = now;
    for (const p of [...this.online.values()]) {
      if (!p.conn && now > p.grace) {
        this.leaveGame(p);
        continue;
      }
      // uzun süre kıpırdamayan çıkarılır: boş duran sayfa sunucuyu ve odayı meşgul etmesin
      if (this.opts.idle && p.conn && now - p.lastCmd > this.opts.idle) {
        const c = p.conn;
        p.send({ t: 'bye', why: 'bos' });
        this.leaveGame(p);
        p.conn = null;
        c.close();
        continue;
      }
      // çevrimiçi kalma ödülü (yalnızca bir odada ve etkinken)
      if (p.conn && p.room && now - p.lastOnlinePay > ECONOMY.onlineEvery) {
        p.lastOnlinePay = now;
        if (now - p.lastCmd < ECONOMY.onlineEvery) {
          const u = p.user;
          const day = dayKey(now);
          if (!u.on || u.on.day !== day) u.on = { day, c: 0 };
          if (u.on.c < ECONOMY.onlineDailyMax) {
            u.on.c += ECONOMY.onlineCoins;
            this.pay(p, ECONOMY.onlineCoins, 'cevrimici');
          }
        }
      }
    }
    for (const [id, r] of this.rooms) if (!r.users && r.emptySince && now - r.emptySince > ROOM_IDLE) {
      this.rooms.delete(id);
      this.store.unpin?.(id);
    }
    if (this.loginFails.size > 5000) this.loginFails.clear();
  }

  closeAll(why = 'restart') {
    for (const p of [...this.online.values()]) {
      p.send({ t: 'bye', why });
      this.leaveGame(p);
    }
  }
}
return { GameError, decodeLook, COSMETICS, WALLS, FLOORS, Player, Game };
})();

// ──────── server/index.js
const $server_index = (() => {
// Komşu sunucusu: HTTP (istemci dosyaları + hesap uçları) + WebSocket (oyun).
// Çalıştır: node server/run.js      Ayarlar ortam değişkenleriyle verilir (README'ye bak).
const http = $node_http.default;
const { readFile, stat, mkdir } = $node_fs_promises;
const { createHash } = $node_crypto;
const { gzipSync } = $node_zlib;
const path = $node_path.default;
const { fileURLToPath } = $node_url;
const { SqliteStore } = $server_sqlite_store;
const { accept, protocolKey } = $server_websocket;
const { plat } = $server_crypto;
const { Game, GameError } = $game_core;

const env = process.env;
// Railway kendini ortam değişkenleriyle tanıtır; bağlanan kalıcı diskin yerini de böyle bildirir.
const RAILWAY = !!(env.RAILWAY_PROJECT_ID || env.RAILWAY_ENVIRONMENT_NAME);
const DISK = env.RAILWAY_VOLUME_MOUNT_PATH || '';
const log = (...a) => console.log(new Date().toISOString(), ...a);

async function start({
  root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'),
  port = +(env.PORT || 3000),
  host = env.HOST || '0.0.0.0',
  db = env.DB_FILE || path.join(DISK || path.join(root, 'data'), 'komsu.db'),
  trustProxy = RAILWAY || env.TRUST_PROXY === '1',
  origins = (env.ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean),
  // mobil operatörlerde çok sayıda kişi aynı adresi paylaşır, sınır bu yüzden geniş
  maxPerIp = +(env.MAX_PER_IP || 60),
  quiet = false,
  opts = {},
} = {}) {
  const lost = RAILWAY && !DISK && !env.DB_FILE;
  opts = { regPerIp: 30, idle: 30 * 60000, adminNote: lost ? 'Sunucuya kalıcı disk (Volume) bağlı değil. Sunucu yeniden başlayınca bütün hesaplar silinir.' : '', ...opts };
  if (db !== ':memory:') await mkdir(path.dirname(db), { recursive: true });
  const store = new SqliteStore(db);
  const game = new Game({ store, plat, log: quiet ? () => {} : log, opts });

  const ipOf = (req) => {
    const f = trustProxy && ((RAILWAY && req.headers['x-real-ip']) || req.headers['x-forwarded-for']);
    return f ? String(f).split(',')[0].trim() : req.socket.remoteAddress || '';
  };
  const secure = (req) => (trustProxy && req.headers['x-forwarded-proto'] === 'https') || !!req.socket.encrypted;
  const sameOrigin = (req) => {
    const o = req.headers.origin;
    if (!o) return true; // tarayıcı dışı istemci
    try {
      return origins.length ? origins.includes(o) : new URL(o).host === req.headers.host;
    } catch {
      return false;
    }
  };
  const cookie = (req, k) => {
    for (const c of (req.headers.cookie || '').split(';')) {
      const i = c.indexOf('=');
      if (c.slice(0, i).trim() === k) return c.slice(i + 1).trim();
    }
    return '';
  };
  /** Başka adresteki sayfa (ör. GitHub Pages) çerez taşıyamaz: oturum anahtarını kendi saklar, her istekte açıkça gönderir. */
  const bearer = (req) => /^Bearer ([\w-]{20,100})$/.exec(req.headers.authorization || '')?.[1] || '';
  const setCookie = (req, v, age) => `komsu_sid=${v}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${age}${secure(req) ? '; Secure' : ''}`;

  // ------------------------------------------------------------------ dosyalar
  const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.woff': 'font/woff', '.png': 'image/png', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json' };
  const cache = new Map();
  const HEAD = {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'same-origin',
    'X-Frame-Options': 'SAMEORIGIN',
    'Content-Security-Policy': policy(),
  };
  /** Tek dosyalık sayfanın betiği HTML'in içindedir: yalnızca o betiğin özetine izin verilir. */
  function policy(html = '') {
    const own = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => ` 'sha256-${createHash('sha256').update(m[1]).digest('base64')}'`).join('');
    return `default-src 'self'; script-src 'self'${own}; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' ws: wss:; frame-ancestors 'self'; base-uri 'none'; form-action 'self'`;
  }
  async function asset(req, res, url) {
    let p = decodeURIComponent(url.pathname);
    if (p === '/') p = '/index.html';
    const ok = p === '/index.html' || p === '/manifest.webmanifest' || /^\/(client|shared)\/[\w./-]+$/.test(p);
    const file = path.join(root, p);
    if (!ok || p.includes('..') || !file.startsWith(root + path.sep)) return send(res, 404, 'Bulunamadı');
    let st;
    try {
      st = await stat(file);
    } catch {
      return send(res, 404, 'Bulunamadı');
    }
    if (!st.isFile()) return send(res, 404, 'Bulunamadı');
    const key = file + st.mtimeMs;
    let c = cache.get(key);
    if (!c) {
      const raw = await readFile(file);
      const ext = path.extname(file);
      c = { raw, gz: /\.(html|js|css|svg|webmanifest)$/.test(ext) ? gzipSync(raw) : null, type: TYPES[ext] || 'application/octet-stream', tag: `"${createHash('sha1').update(raw).digest('base64url').slice(0, 16)}"`, csp: ext === '.html' ? { 'Content-Security-Policy': policy(raw.toString('utf8')) } : null };
      if (cache.size > 300) cache.clear();
      cache.set(key, c);
    }
    const h = { ...HEAD, ...c.csp, 'Content-Type': c.type, ETag: c.tag, 'Cache-Control': 'no-cache', Vary: 'Accept-Encoding' };
    if (req.headers['if-none-match'] === c.tag) {
      res.writeHead(304, h);
      return res.end();
    }
    const gz = c.gz && /\bgzip\b/.test(req.headers['accept-encoding'] || '');
    if (gz) h['Content-Encoding'] = 'gzip';
    res.writeHead(200, h);
    return res.end(req.method === 'HEAD' ? undefined : gz ? c.gz : c.raw);
  }

  const send = (res, code, body, h = {}) => {
    const j = typeof body !== 'string';
    res.writeHead(code, { ...HEAD, 'Content-Type': j ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', ...h });
    res.end(j ? JSON.stringify(body) : body);
  };
  const readJson = (req) =>
    new Promise((ok, no) => {
      let n = 0;
      const parts = [];
      req.on('data', (d) => {
        n += d.length;
        if (n > 4096) {
          no(new GameError('İstek çok büyük.'));
          req.destroy();
        } else parts.push(d);
      });
      req.on('end', () => {
        try {
          ok(JSON.parse(Buffer.concat(parts).toString('utf8') || '{}'));
        } catch {
          no(new GameError('Geçersiz istek.'));
        }
      });
      req.on('error', no);
    });

  const AGE = 30 * 86400;
  async function api(req, res, url) {
    // Hesap uçları her adresteki sayfadan kullanılabilir. '*' ile tarayıcı çerez göndermez: başka bir site,
    // oyuncunun buradaki oturumunu kullanamaz. Öyle sayfalar oturumu Authorization başlığıyla taşır.
    res.setHeader('Access-Control-Allow-Origin', '*');
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'Access-Control-Allow-Headers': 'content-type, authorization', 'Access-Control-Allow-Methods': 'GET, POST', 'Access-Control-Max-Age': '86400' });
      return res.end();
    }
    if (url.pathname === '/api/health') return send(res, 200, { ok: 1, online: game.online.size, rooms: game.rooms.size, up: Math.round(process.uptime()) });
    const far = !sameOrigin(req);
    const key = bearer(req) || (far ? '' : cookie(req, 'komsu_sid'));
    if (url.pathname === '/api/me') {
      const u = game.auth(key);
      return send(res, 200, { user: u ? { name: u.name, look: u.look } : null, n: game.online.size, srv: game.counts(), users: store.countUsers() });
    }
    if (req.method !== 'POST') return send(res, 403, { err: 'İzin yok.' });
    if (!/^application\/json/.test(req.headers['content-type'] || '')) return send(res, 415, { err: 'Geçersiz istek.' });
    const b = await readJson(req);
    if (url.pathname === '/api/register' || url.pathname === '/api/login') {
      const r = url.pathname === '/api/register' ? await game.register(b.name, b.pass, b.look, ipOf(req)) : await game.login(b.name, b.pass, ipOf(req));
      return far ? send(res, 200, { ok: 1, name: r.user.name, key: r.token }) : send(res, 200, { ok: 1, name: r.user.name }, { 'Set-Cookie': setCookie(req, r.token, AGE) });
    }
    if (url.pathname === '/api/logout') {
      game.logout(key);
      return send(res, 200, { ok: 1 }, far ? {} : { 'Set-Cookie': setCookie(req, '', 0) });
    }
    return send(res, 404, { err: 'Bulunamadı.' });
  }

  const srv = http.createServer((req, res) => {
    let url;
    try {
      url = new URL(req.url, 'http://x');
    } catch {
      return send(res, 400, 'Geçersiz adres');
    }
    const run = url.pathname.startsWith('/api/') ? api(req, res, url) : req.method === 'GET' || req.method === 'HEAD' ? asset(req, res, url) : send(res, 405, 'İzin yok');
    return Promise.resolve(run).catch((e) => {
      if (e instanceof GameError) send(res, e.code === 'rate' ? 429 : 400, { err: e.message, code: e.code });
      else {
        log('http', e);
        if (!res.headersSent) send(res, 500, { err: 'Sunucu hatası.' });
      }
    });
  });
  srv.headersTimeout = 15000;
  srv.requestTimeout = 20000;
  srv.keepAliveTimeout = 75000; // öndeki vekil sunucu boştaki bağlantıyı bizden önce kapatsın

  // ------------------------------------------------------------------ oyun bağlantısı
  const perIp = new Map();
  const conns = new Set();
  srv.on('upgrade', (req, socket) => {
    socket.on('error', () => {});
    const ip = ipOf(req);
    const refuse = (c, m) => socket.end(`HTTP/1.1 ${c}\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${m}`);
    if (!req.url.startsWith('/ws')) return refuse('404 Not Found', '');
    const key = protocolKey(req);
    if (!key && !sameOrigin(req)) return refuse('403 Forbidden', 'origin');
    const user = game.auth(key || cookie(req, 'komsu_sid'));
    if (!user) return refuse('401 Unauthorized', 'giris');
    if ((perIp.get(ip) || 0) >= maxPerIp) return refuse('429 Too Many Requests', 'cok');
    const c = accept(req, socket, ip);
    if (!c) return undefined;
    perIp.set(ip, (perIp.get(ip) || 0) + 1);
    conns.add(c);
    const p = game.attach(c, user);
    c.onmessage = (m) => {
      if (p.conn === c) game.recv(p, m);
    };
    c.onclose = () => {
      conns.delete(c);
      const n = (perIp.get(ip) || 1) - 1;
      if (n) perIp.set(ip, n);
      else perIp.delete(ip);
      game.drop(p, c);
    };
    return undefined;
  });

  const t1 = setInterval(() => game.tick(), 100);
  const t2 = setInterval(() => {
    for (const c of conns) {
      if (!c.alive) c.terminate();
      else {
        c.alive = false;
        c.ping();
      }
    }
  }, 25000);
  const t3 = setInterval(() => store.maintain(Date.now()), 6 * 3600000);
  for (const t of [t1, t2, t3]) t.unref?.();

  await new Promise((ok, no) => {
    srv.once('error', no);
    srv.listen(port, host, ok);
  });
  const addr = srv.address();
  if (!quiet) log(`Komşu açıldı: http://localhost:${addr.port}  (veritabanı: ${db})`);

  const stop = async () => {
    clearInterval(t1);
    clearInterval(t2);
    clearInterval(t3);
    game.closeAll('restart');
    for (const c of conns) c.close(1001);
    await new Promise((ok) => {
      srv.close(ok);
      srv.closeAllConnections?.();
    });
    store.close();
  };
  return { port: addr.port, game, store, stop };
}

/** Sunucuyu açar, kapanma isteğinde oyuncuları kaydedip kapatır. */
async function run(o = {}) {
  const s = await start(o);
  let ending = false;
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, async () => {
    if (ending) return;
    ending = true;
    log('Kapanıyor, oyuncular kaydediliyor…');
    await s.stop();
    process.exit(0);
  });
  return s;
}
return { start, run };
})();

// ──────── server/tek.js
const $server_tek = (() => {
// Tek dosyalık sunucunun başlangıcı (tools/yayin.mjs toplar): sunulan sayfa, dosyanın yanındaki index.html'dir.
const path = $node_path.default;
const { fileURLToPath } = $node_url;
const { run } = $server_index;

run({ root: path.dirname(fileURLToPath(import.meta.url)) });
return {  };
})();
