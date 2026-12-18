// Чарка поруч — сервер: роздає сторінку, тримає WebSocket, рахує хто поруч, пересилає повідомлення.
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const MAX_KM = 5;                 // далі 5 км нікого не показуємо
const KINDS = ['Горілка', 'Пиво', 'Вино', 'Коньяк', 'Самогон', 'Інше'];

const app = express();
app.use(express.static(path.join(__dirname, 'public')));
app.get('/health', (_, res) => res.json({ ok: true, online: users.size }));
const server = http.createServer(app);
const wss = new WebSocketServer({ server, maxPayload: 4096 });

/** id -> {id, token, name, ws, lat, lng, offer, blocked:Set, msgTimes:[]} */
const users = new Map();
const byToken = new Map();

const clean = (s, n) => String(s ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n);
const send = (ws, o) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(o)); };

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
  return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360; // 0 = північ
}
// Зсуваємо точку випадково на 60–150 м, щоб ніхто не вирахував точну адресу.
function fuzz(lat, lng, seed) {
  const ang = seed.a * 2 * Math.PI, dist = 60 + seed.d * 90;
  return { lat: lat + (dist * Math.cos(ang)) / 111320, lng: lng + (dist * Math.sin(ang)) / (111320 * Math.cos(lat * Math.PI / 180)) };
}

function nearbyFor(me) {
  if (me.lat == null) return [];
  const out = [];
  for (const u of users.values()) {
    if (u === me || u.lat == null || !u.ws || me.blocked.has(u.id) || u.blocked.has(me.id)) continue;
    const d = haversine(me, u);
    if (d > MAX_KM * 1000) continue;
    out.push({ id: u.id, name: u.name, d: Math.max(50, Math.round(d / 50) * 50), a: Math.round(bearing(me, u) / 10) * 10, offer: u.offer });
  }
  return out.sort((x, y) => x.d - y.d);
}

let pending = false;
function broadcast() {
  if (pending) return; pending = true;
  setTimeout(() => { pending = false; for (const u of users.values()) if (u.ws) send(u.ws, { type: 'nearby', list: nearbyFor(u) }); }, 300);
}

wss.on('connection', ws => {
  let me = null;
  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (m.type === 'hello') {
      // Повернення за токеном
      if (m.token && byToken.has(m.token)) {
        me = byToken.get(m.token);
        if (me.ws && me.ws !== ws) try { me.ws.close(); } catch {}
        me.ws = ws; clearTimeout(me.gone);
      } else {
        const name = clean(m.name, 20), year = Number(m.year), now = new Date().getFullYear();
        if (name.length < 2) return send(ws, { type: 'error', text: 'Імʼя має бути хоча б з 2 літер' });
        if (!(year > 1900 && now - year >= 18)) return send(ws, { type: 'error', text: 'Сервіс тільки для повнолітніх (18+)' });
        me = { id: crypto.randomUUID().slice(0, 8), token: crypto.randomBytes(16).toString('hex'), name, ws, lat: null, lng: null, offer: null, blocked: new Set(), msgTimes: [], seed: { a: Math.random(), d: Math.random() } };
        users.set(me.id, me); byToken.set(me.token, me);
      }
      send(ws, { type: 'welcome', id: me.id, token: me.token, name: me.name, offer: me.offer, kinds: KINDS });
      return broadcast();
    }
    if (!me) return;
    if (m.type === 'loc') {
      const lat = Number(m.lat), lng = Number(m.lng);
      if (!(Math.abs(lat) <= 90 && Math.abs(lng) <= 180)) return;
      Object.assign(me, fuzz(lat, lng, me.seed));
      return broadcast();
    }
    if (m.type === 'offer') {
      if (m.offer === null) { me.offer = null; return broadcast(); }
      const k = KINDS.includes(m.k) ? m.k : 'Інше', v = Math.min(50, Math.max(0.05, Number(m.v) || 0));
      me.offer = { k, v: Math.round(v * 100) / 100, t: clean(m.t, 120) };
      return broadcast();
    }
    if (m.type === 'msg') {
      const to = users.get(m.to), text = clean(m.text, 500);
      if (!to || !text || to.blocked.has(me.id) || me.blocked.has(to.id)) return;
      const now = Date.now(); me.msgTimes = me.msgTimes.filter(t => now - t < 10000);
      if (me.msgTimes.length >= 8) return send(ws, { type: 'error', text: 'Повільніше, не так часто' });
      me.msgTimes.push(now);
      const payload = { type: 'msg', from: me.id, to: to.id, name: me.name, text, at: now };
      send(to.ws, payload); send(ws, payload);
      return;
    }
    if (m.type === 'block') { if (users.has(m.id)) { me.blocked.add(m.id); broadcast(); } return; }
    if (m.type === 'bye') { remove(me); me = null; }
  });
  ws.on('close', () => {
    if (!me || me.ws !== ws) return;
    me.ws = null; broadcast();
    me.gone = setTimeout(() => remove(me), 10 * 60 * 1000); // 10 хв на повернення
  });
});

function remove(u) { clearTimeout(u.gone); users.delete(u.id); byToken.delete(u.token); broadcast(); }

// Пінг, щоб Railway не рвав зʼєднання
setInterval(() => { for (const c of wss.clients) try { c.ping(); } catch {} }, 25000);

server.listen(PORT, () => console.log('Чарка поруч слухає порт', PORT));
