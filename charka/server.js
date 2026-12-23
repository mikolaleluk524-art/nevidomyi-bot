// Бадьоро — сервер: сторінка, WebSocket, хто поруч, чати, друзі, скарги.
const http = require('http');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const { WebSocketServer } = require('ws');
const { DatabaseSync } = require('node:sqlite');

const PORT = process.env.PORT || 3000;
const MAX_KM = 5;                 // далі 5 км нікого не показуємо
const KINDS = ['Горілка', 'Пиво', 'Вино', 'Коньяк', 'Самогон', 'Інше'];
const WANTS = ['Компанію випити', 'Поговорити', 'Знайомства', 'Друзів', 'Подивитись футбол', 'Шашлики'];
const COLORS = ['#ff5c8a', '#ffd23f', '#9fe3b0', '#7cc4ff', '#f08c3a', '#b9a3ff'];
const REASONS = ['Спам', 'Образи чи погрози', 'Неповнолітній', 'Шахрайство', 'Інше'];

// ---------- База (SQLite у DATA_DIR або на томі Railway). Місцезнаходження НЕ зберігаємо.
const DATA_DIR = process.env.DATA_DIR || process.env.RAILWAY_VOLUME_MOUNT_PATH || path.join(__dirname, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(path.join(DATA_DIR, 'charka.sqlite'));
db.exec(`PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY, token TEXT UNIQUE, name TEXT, offer TEXT, blocked TEXT, created INTEGER);
CREATE TABLE IF NOT EXISTS msgs(id INTEGER PRIMARY KEY AUTOINCREMENT, sender TEXT, receiver TEXT, text TEXT, at INTEGER);
CREATE INDEX IF NOT EXISTS msgs_s ON msgs(sender); CREATE INDEX IF NOT EXISTS msgs_r ON msgs(receiver);
CREATE TABLE IF NOT EXISTS friends(a TEXT, b TEXT, status TEXT, at INTEGER, PRIMARY KEY(a,b));
CREATE TABLE IF NOT EXISTS reports(id INTEGER PRIMARY KEY AUTOINCREMENT, reporter TEXT, target TEXT, reason TEXT, note TEXT, at INTEGER);`);
const cols = (t) => db.prepare(`PRAGMA table_info(${t})`).all().map(c => c.name);
if (!cols('users').includes('bio')) db.exec("ALTER TABLE users ADD COLUMN bio TEXT DEFAULT ''");
if (!cols('users').includes('color')) db.exec("ALTER TABLE users ADD COLUMN color TEXT DEFAULT ''");
if (!cols('users').includes('banned')) db.exec('ALTER TABLE users ADD COLUMN banned INTEGER DEFAULT 0');
if (!cols('users').includes('last_seen')) db.exec('ALTER TABLE users ADD COLUMN last_seen INTEGER DEFAULT 0');
if (!cols('users').includes('photo')) db.exec('ALTER TABLE users ADD COLUMN photo INTEGER DEFAULT 0');
if (!cols('users').includes('photos')) db.exec("ALTER TABLE users ADD COLUMN photos TEXT DEFAULT '[]'");
if (!cols('users').includes('anketa')) db.exec("ALTER TABLE users ADD COLUMN anketa TEXT DEFAULT '{}'");
if (!cols('users').includes('year')) db.exec('ALTER TABLE users ADD COLUMN year INTEGER DEFAULT 0');
if (!cols('msgs').includes('read')) db.exec('ALTER TABLE msgs ADD COLUMN read INTEGER DEFAULT 0');

const q = {
  save: db.prepare(`INSERT INTO users(id,token,name,offer,blocked,created,bio,color,photos,anketa,year) VALUES(?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET name=excluded.name, offer=excluded.offer, blocked=excluded.blocked, bio=excluded.bio, color=excluded.color, photos=excluded.photos, anketa=excluded.anketa, year=excluded.year`),
  del: db.prepare('DELETE FROM users WHERE id=?'),
  delMsgs: db.prepare('DELETE FROM msgs WHERE sender=? OR receiver=?'),
  delFriends: db.prepare('DELETE FROM friends WHERE a=? OR b=?'),
  msg: db.prepare('INSERT INTO msgs(sender,receiver,text,at) VALUES(?,?,?,?)'),
  hist: db.prepare('SELECT id,sender,receiver,text,at,read FROM msgs WHERE sender=? OR receiver=? ORDER BY id DESC LIMIT 500'),
  partners: db.prepare('SELECT DISTINCT CASE WHEN sender=? THEN receiver ELSE sender END AS p FROM msgs WHERE sender=? OR receiver=?'),
  markRead: db.prepare('UPDATE msgs SET read=1 WHERE sender=? AND receiver=? AND read=0'),
  prune: db.prepare('DELETE FROM msgs WHERE at < ?'),
  // friends: рядок (a,b) означає «a → b». status: 'req' (запит) або 'ok' (друзі, зберігається в обидва боки)
  fGet: db.prepare('SELECT status FROM friends WHERE a=? AND b=?'),
  fSet: db.prepare('INSERT INTO friends(a,b,status,at) VALUES(?,?,?,?) ON CONFLICT(a,b) DO UPDATE SET status=excluded.status'),
  fDel: db.prepare('DELETE FROM friends WHERE (a=? AND b=?) OR (a=? AND b=?)'),
  fOf: db.prepare('SELECT a,b,status FROM friends WHERE a=? OR b=?'),
  setBan: db.prepare('UPDATE users SET banned=? WHERE id=?'),
  seen: db.prepare('UPDATE users SET last_seen=? WHERE id=?'),
  stats: db.prepare('SELECT (SELECT COUNT(*) FROM msgs) AS msgs, (SELECT COUNT(*) FROM msgs WHERE at>?) AS msgsDay, (SELECT COUNT(*) FROM reports) AS reports'),
  msgCount: db.prepare('SELECT sender AS id, COUNT(*) AS n FROM msgs GROUP BY sender'),
  fCount: db.prepare("SELECT a AS id, COUNT(*) AS n FROM friends WHERE status='ok' GROUP BY a"),
  report: db.prepare('INSERT INTO reports(reporter,target,reason,note,at) VALUES(?,?,?,?,?)'),
  reports: db.prepare('SELECT r.id, r.reason, r.note, r.at, r.target, t.name AS tname, r.reporter, f.name AS rname FROM reports r LEFT JOIN users t ON t.id=r.target LEFT JOIN users f ON f.id=r.reporter ORDER BY r.id DESC LIMIT 200'),
};

/** id -> {id, token, name, bio, color, ws, lat, lng, offer, blocked:Set, msgTimes:[], seed} */
const users = new Map();
const byToken = new Map();
const persist = u => q.save.run(u.id, u.token, u.name, u.offer ? JSON.stringify(u.offer) : null, JSON.stringify([...u.blocked]), Date.now(), u.bio || '', u.color || '', JSON.stringify(u.photos || []), JSON.stringify(u.anketa || {}), u.year || 0);
for (const r of db.prepare('SELECT * FROM users').all()) {
  const u = { id: r.id, token: r.token, name: r.name, bio: r.bio || '', color: r.color || COLORS[0], ws: null, lat: null, lng: null,
    offer: r.offer ? JSON.parse(r.offer) : null, blocked: new Set(JSON.parse(r.blocked || '[]')), msgTimes: [], seed: { a: Math.random(), d: Math.random() }, banned: !!r.banned, created: r.created, lastSeen: r.last_seen || 0, photos: JSON.parse(r.photos || '[]'), anketa: JSON.parse(r.anketa || '{}'), year: r.year || 0 };
  users.set(u.id, u); byToken.set(u.token, u);
}
const prune = () => q.prune.run(Date.now() - 30 * 864e5);   // переписки старші 30 днів видаляються
prune(); setInterval(prune, 6 * 3600e3);

// ---------- HTTP
const app = express();
// Звʼязок сайту з Android-застосунком. Відбиток ключа Google Play додається через змінну PLAY_SHA256.
const FINGERPRINTS = ['9A:B4:1E:69:E3:E9:A5:74:DF:0B:7E:5A:B0:DC:13:0A:D9:ED:01:75:49:7C:C1:EB:2E:90:7E:39:3D:DD:90:19', ...String(process.env.PLAY_SHA256 || '').split(',').map(s => s.trim()).filter(Boolean)];
app.get('/.well-known/assetlinks.json', (_, res) => res.json(['ua.badoro.app', 'ua.badoro.admin'].map(pkg => ({ relation: ['delegate_permission/common.handle_all_urls'],
  target: { namespace: 'android_app', package_name: pkg, sha256_cert_fingerprints: FINGERPRINTS } }))));
app.use('/store', (req, res, next) => { res.set('Access-Control-Allow-Origin', '*'); next(); });
app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));
app.get('/health', (_, res) => res.json({ ok: true, users: users.size, online: [...users.values()].filter(u => u.ws).length }));
// ---------- Адмінка: /admin (пароль = змінна ADMIN_KEY на Railway)
const adminOk = req => process.env.ADMIN_KEY && (req.get('x-admin-key') === process.env.ADMIN_KEY || req.query.key === process.env.ADMIN_KEY);
app.use('/admin/api', express.json(), (req, res, next) => adminOk(req) ? next() : res.status(403).json({ error: 'Невірний пароль' }));
app.get('/admin/api/stats', (_, res) => {
  const all = [...users.values()], day = Date.now() - 864e5, st = q.stats.get(day);
  res.json({ users: all.length, online: all.filter(u => u.ws).length, onRadar: all.filter(u => u.ws && u.lat != null).length,
    newDay: all.filter(u => (u.created || 0) > day).length, activeDay: all.filter(u => u.ws || u.lastSeen > day).length,
    banned: all.filter(u => u.banned).length, offers: all.filter(u => u.offer).length, msgs: st.msgs, msgsDay: st.msgsDay, reports: st.reports });
});
app.get('/admin/api/users', (_, res) => {
  const mc = Object.fromEntries(q.msgCount.all().map(r => [r.id, r.n])), fc = Object.fromEntries(q.fCount.all().map(r => [r.id, r.n]));
  const rc = {}; for (const r of q.reports.all()) rc[r.target] = (rc[r.target] || 0) + 1;
  res.json([...users.values()].map(u => ({ id: u.id, name: u.name, bio: u.bio, color: u.color, offer: u.offer, online: !!u.ws, onRadar: !!(u.ws && u.lat != null),
    banned: !!u.banned, photos: urls(u), created: u.created || 0, lastSeen: u.ws ? Date.now() : u.lastSeen || 0, msgs: mc[u.id] || 0, friends: fc[u.id] || 0, reports: rc[u.id] || 0 }))
    .sort((a, b) => b.online - a.online || b.lastSeen - a.lastSeen));
});
app.get('/admin/api/reports', (_, res) => res.json(q.reports.all()));
app.post('/admin/api/ban', (req, res) => {
  const u = users.get(String(req.body.id)); if (!u) return res.status(404).json({ error: 'Немає такого' });
  u.banned = !!req.body.ban; q.setBan.run(u.banned ? 1 : 0, u.id);
  if (u.banned && u.ws) { send(u.ws, { type: 'banned' }); try { u.ws.close(); } catch {} }
  console.log('АДМІН', u.banned ? 'бан' : 'розбан', u.id); broadcast(); res.json({ ok: true });
});
app.post('/admin/api/delete', (req, res) => {
  const u = users.get(String(req.body.id)); if (!u) return res.status(404).json({ error: 'Немає такого' });
  if (u.ws) { send(u.ws, { type: 'banned' }); try { u.ws.close(); } catch {} }
  console.log('АДМІН видалив', u.id); remove(u); res.json({ ok: true });
});
// ---------- Фото: до 6 штук, JPEG до 300 КБ. Телефон сам стискає до 800 px і прибирає дані про місце зйомки.
const PHOTO_DIR = path.join(DATA_DIR, 'photos');
fs.mkdirSync(PHOTO_DIR, { recursive: true });
const safeKey = k => String(k).replace(/[^a-z0-9]/gi, '').slice(0, 20);
const photoFile = (id, k) => path.join(PHOTO_DIR, `${safeKey(id)}_${safeKey(k)}.jpg`);
const delPhoto = (u, k) => { try { fs.unlinkSync(photoFile(u.id, k)); } catch {} u.photos = (u.photos || []).filter(x => x !== k); };
const delAllPhotos = u => { for (const k of [...(u.photos || [])]) delPhoto(u, k); };
const changed = u => { persist(u); send(u.ws, { type: 'me', me: mine(u) }); pushSocialAround(u); broadcast(); };
const authed = req => { const u = byToken.get(String(req.get('x-token') || '')); return u && !u.banned ? u : null; };
app.use('/photos', express.static(PHOTO_DIR, { maxAge: '365d', immutable: true, fallthrough: false }));
app.post('/api/photo', express.raw({ type: 'image/jpeg', limit: '400kb' }), (req, res) => {
  const u = authed(req); if (!u) return res.status(403).json({ error: 'Увійди заново' });
  if ((u.photos || []).length >= 6) return res.status(400).json({ error: 'Максимум 6 фото' });
  const b = req.body;
  if (!Buffer.isBuffer(b) || b.length < 500 || b[0] !== 0xFF || b[1] !== 0xD8) return res.status(400).json({ error: 'Це не фото' });
  const k = Date.now().toString(36); fs.writeFileSync(photoFile(u.id, k), b);
  u.photos = [...(u.photos || []), k]; changed(u); res.json({ ok: true });
});
app.post('/api/photo/:k/main', (req, res) => {
  const u = authed(req); if (!u) return res.status(403).json({ error: 'Увійди заново' });
  const k = safeKey(req.params.k); if (!u.photos.includes(k)) return res.status(404).json({ error: 'Немає' });
  u.photos = [k, ...u.photos.filter(x => x !== k)]; changed(u); res.json({ ok: true });
});
app.delete('/api/photo/:k', (req, res) => {
  const u = authed(req); if (!u) return res.status(403).json({ error: 'Увійди заново' });
  delPhoto(u, safeKey(req.params.k)); changed(u); res.json({ ok: true });
});
app.post('/admin/api/delphoto', (req, res) => {
  const u = users.get(String(req.body.id)); if (!u) return res.status(404).json({ error: 'Немає такого' });
  const k = req.body.url ? safeKey(String(req.body.url).split('_').pop().replace('.jpg', '')) : null;
  if (k) delPhoto(u, k); else delAllPhotos(u);
  console.log('АДМІН прибрав фото', u.id, k || 'усі');
  send(u.ws, { type: 'info', text: 'Адміністратор прибрав твоє фото за порушення правил' }); changed(u); res.json({ ok: true });
});
app.get('/admin', (_, res) => res.sendFile(path.join(__dirname, 'admin.html')));
const server = http.createServer(app);
const wss = new WebSocketServer({ server, maxPayload: 4096 });

// ---------- Допоміжне
const clean = (s, n) => String(s ?? '').replace(/[\u0000-\u0009\u000b-\u001f]/g, ' ').trim().slice(0, n);
const send = (ws, o) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(o)); };
const blockedEither = (a, b) => a.blocked.has(b.id) || b.blocked.has(a.id);
function haversine(a, b) {
  const R = 6371000, r = x => x * Math.PI / 180;
  const dLat = r(b.lat - a.lat), dLng = r(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
function bearing(a, b) {
  const r = x => x * Math.PI / 180;
  const y = Math.sin(r(b.lng - a.lng)) * Math.cos(r(b.lat));
  const x = Math.cos(r(a.lat)) * Math.sin(r(b.lat)) - Math.sin(r(a.lat)) * Math.cos(r(b.lat)) * Math.cos(r(b.lng - a.lng));
  return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
}
// Зсуваємо точку на 60–150 м, щоб ніхто не вирахував точне місце.
function fuzz(lat, lng, seed) {
  const ang = seed.a * 2 * Math.PI, dist = 60 + seed.d * 90;
  return { lat: lat + (dist * Math.cos(ang)) / 111320, lng: lng + (dist * Math.sin(ang)) / (111320 * Math.cos(lat * Math.PI / 180)) };
}
const urls = u => (u.photos || []).map(k => `/photos/${u.id}_${k}.jpg`);
const photoUrl = u => urls(u)[0] || '';
const ageOf = u => u.year && u.anketa?.showAge !== false ? new Date().getFullYear() - u.year : null;
const pub = u => ({ id: u.id, name: u.name, bio: u.bio, color: u.color, photo: photoUrl(u), photos: urls(u), age: ageOf(u),
  drinks: u.anketa?.drinks || [], want: u.anketa?.want || [], online: !!u.ws, offer: u.offer });
const mine = u => ({ ...pub(u), offer: u.offer, showAge: u.anketa?.showAge !== false, hasYear: !!u.year });

function nearbyFor(me) {
  if (me.lat == null) return [];
  const out = [];
  for (const u of users.values()) {
    if (u === me || u.lat == null || !u.ws || u.banned || blockedEither(me, u)) continue;
    const d = haversine(me, u);
    if (d > MAX_KM * 1000) continue;
    out.push({ ...pub(u), d: Math.max(50, Math.round(d / 50) * 50), a: Math.round(bearing(me, u) / 10) * 10 });
  }
  return out.sort((x, y) => x.d - y.d);
}
// Друзі й запити: [{id, rel:'friend'|'in'|'out'}]
function friendsOf(me) {
  const out = new Map();
  for (const r of q.fOf.all(me.id, me.id)) {
    const other = r.a === me.id ? r.b : r.a;
    if (!users.has(other)) continue;
    if (r.status === 'ok') out.set(other, 'friend');
    else if (!out.has(other)) out.set(other, r.a === me.id ? 'out' : 'in');
  }
  return [...out].map(([id, rel]) => ({ id, rel }));
}
// Усі, кого людина «знає»: друзі, запити, співрозмовники — щоб показати імена й онлайн
function related(me) {
  const ids = new Set(friendsOf(me).map(f => f.id));
  for (const r of q.partners.all(me.id, me.id, me.id)) ids.add(r.p);
  ids.delete(me.id);
  return [...ids].filter(id => users.has(id));
}
function socialFor(me) {
  const contacts = {};
  for (const id of related(me)) { const u = users.get(id); contacts[id] = { ...pub(u), blocked: me.blocked.has(id) }; }
  return { type: 'social', friends: friendsOf(me).filter(f => !me.blocked.has(f.id)), contacts };
}
const pushSocial = u => { if (u && u.ws) send(u.ws, socialFor(u)); };
const pushSocialAround = u => { pushSocial(u); for (const id of related(u)) pushSocial(users.get(id)); };

let pending = false;
function broadcast() {
  if (pending) return; pending = true;
  setTimeout(() => { pending = false; for (const u of users.values()) if (u.ws) send(u.ws, { type: 'nearby', list: nearbyFor(u) }); }, 300);
}

// ---------- WebSocket
wss.on('connection', ws => {
  let me = null;
  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (m.type === 'hello') {
      if (m.token && byToken.has(m.token)) {
        me = byToken.get(m.token);
        if (me.banned) { send(ws, { type: 'banned' }); me = null; return ws.close(); }
        if (me.ws && me.ws !== ws) try { me.ws.close(); } catch {}
        me.ws = ws;
      } else {
        const name = clean(m.name, 20), year = Number(m.year), now = new Date().getFullYear();
        if (name.length < 2) return send(ws, { type: 'error', text: 'Імʼя має бути хоча б з 2 літер' });
        if (!(year > 1900 && now - year >= 18)) return send(ws, { type: 'error', text: 'Сервіс тільки для повнолітніх (18+)' });
        me = { id: crypto.randomUUID().slice(0, 8), token: crypto.randomBytes(16).toString('hex'), name, bio: '', color: COLORS[Math.floor(Math.random() * COLORS.length)],
          ws, lat: null, lng: null, offer: null, blocked: new Set(), msgTimes: [], seed: { a: Math.random(), d: Math.random() }, created: Date.now(), lastSeen: Date.now(), photos: [], anketa: {}, year };
        users.set(me.id, me); byToken.set(me.token, me); persist(me);
      }
      const history = q.hist.all(me.id, me.id).reverse().map(r => ({ id: r.id, from: r.sender, to: r.receiver, text: r.text, at: r.at, read: !!r.read }));
      send(ws, { type: 'welcome', me: mine(me), token: me.token, kinds: KINDS, wants: WANTS, colors: COLORS, reasons: REASONS, history });
      pushSocialAround(me);
      return broadcast();
    }
    if (!me) return;
    switch (m.type) {
      case 'loc': {
        const lat = Number(m.lat), lng = Number(m.lng);
        if (!(Math.abs(lat) <= 90 && Math.abs(lng) <= 180)) return;
        Object.assign(me, fuzz(lat, lng, me.seed));
        return broadcast();
      }
      case 'offer': {
        if (m.offer === null) me.offer = null;
        else {
          const k = KINDS.includes(m.k) ? m.k : 'Інше', v = Math.min(50, Math.max(0.05, Number(m.v) || 0));
          me.offer = { k, v: Math.round(v * 100) / 100, t: clean(m.t, 120) };
        }
        persist(me); pushSocialAround(me); return broadcast();
      }
      case 'profile': {
        me.bio = clean(m.bio, 300);
        if (COLORS.includes(m.color)) me.color = m.color;
        me.anketa = { drinks: (Array.isArray(m.drinks) ? m.drinks : []).filter(x => KINDS.includes(x)).slice(0, 6),
          want: (Array.isArray(m.want) ? m.want : []).filter(x => WANTS.includes(x)).slice(0, 6), showAge: m.showAge !== false };
        if (!me.year && Number(m.year) > 1900 && new Date().getFullYear() - Number(m.year) >= 18 && Number(m.year) < 2100) me.year = Number(m.year);
        changed(me); return;
      }
      case 'msg': {
        const to = users.get(m.to), text = clean(m.text, 1000);
        if (!to || to === me || !text || blockedEither(me, to)) return;
        const now = Date.now(); me.msgTimes = me.msgTimes.filter(t => now - t < 10000);
        if (me.msgTimes.length >= 8) return send(ws, { type: 'error', text: 'Повільніше, не так часто' });
        me.msgTimes.push(now);
        const first = !q.partners.all(me.id, me.id, me.id).some(r => r.p === to.id);
        const id = Number(q.msg.run(me.id, to.id, text, now).lastInsertRowid);
        const payload = { type: 'msg', id, from: me.id, to: to.id, text, at: now, read: false };
        send(to.ws, payload); send(ws, payload);
        if (first) { pushSocial(me); pushSocial(to); }
        return;
      }
      case 'read': {
        const other = users.get(m.from); if (!other) return;
        q.markRead.run(other.id, me.id);
        return send(other.ws, { type: 'read', by: me.id });
      }
      case 'typing': {
        const to = users.get(m.to); if (!to || blockedEither(me, to)) return;
        return send(to.ws, { type: 'typing', from: me.id });
      }
      case 'friend': {
        const o = users.get(m.id); if (!o || o === me) return;
        if (m.action === 'add' || m.action === 'accept') {
          if (blockedEither(me, o)) return;
          const back = q.fGet.get(o.id, me.id);
          if (back && (back.status === 'req' || back.status === 'ok')) { q.fSet.run(me.id, o.id, 'ok', Date.now()); q.fSet.run(o.id, me.id, 'ok', Date.now()); }
          else if (m.action === 'add') q.fSet.run(me.id, o.id, 'req', Date.now());
        } else if (m.action === 'remove') q.fDel.run(me.id, o.id, o.id, me.id);
        pushSocial(me); pushSocial(o); return;
      }
      case 'block': {
        const o = users.get(m.id); if (!o) return;
        if (m.undo) me.blocked.delete(o.id); else { me.blocked.add(o.id); q.fDel.run(me.id, o.id, o.id, me.id); }
        persist(me); pushSocial(me); pushSocial(o); return broadcast();
      }
      case 'report': {
        const o = users.get(m.id); if (!o || o === me) return;
        q.report.run(me.id, o.id, REASONS.includes(m.reason) ? m.reason : 'Інше', clean(m.note, 300), Date.now());
        me.blocked.add(o.id); q.fDel.run(me.id, o.id, o.id, me.id); persist(me);
        console.log('СКАРГА', me.id, '→', o.id, m.reason);
        send(ws, { type: 'info', text: 'Скаргу надіслано. Цю людину заблоковано.' });
        pushSocial(me); pushSocial(o); return broadcast();
      }
      case 'bye': { const u = me; me = null; return remove(u); }
    }
  });
  ws.on('close', () => {
    if (!me || me.ws !== ws) return;
    me.ws = null; me.lat = me.lng = null;   // координати забуваємо одразу
    me.lastSeen = Date.now(); q.seen.run(me.lastSeen, me.id);
    pushSocialAround(me); broadcast();
  });
});

// «Видалити акаунт» = акаунт, переписки, друзі
function remove(u) {
  const rel = related(u);
  users.delete(u.id); byToken.delete(u.token);
  delAllPhotos(u); q.del.run(u.id); q.delMsgs.run(u.id, u.id); q.delFriends.run(u.id, u.id);
  for (const id of rel) pushSocial(users.get(id));
  broadcast();
}

setInterval(() => { for (const c of wss.clients) try { c.ping(); } catch {} }, 25000);
server.listen(PORT, () => console.log('Бадьоро слухає порт', PORT));
