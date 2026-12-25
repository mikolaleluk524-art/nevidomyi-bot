/**
 * 🏦 Спільна каса @kasa_zirok_ua_bot: усі зірки з ботів власника збираються на одному балансі.
 *
 * Поки ключа немає, бот приймає оплату сам, як і раніше. Ключ передає власник: у касі «👑 Адмінка» →
 * «Підключити Невідомий», посилання t.me/<бот>?start=kasa_<ключ>. Вимкнути: /kasa_off.
 * Ключ лежить лише в базі, у коді його немає.
 *
 * Рахунок → рядок у kasa_orders і підписане посилання в касу. Після оплати каса:
 *   1) одразу стукає на POST /kasa; 2) дає кнопку t.me/<бот>?start=kp_<замовлення>_<підпис> про запас.
 * Далі оплата йде звичайним шляхом, як successful_payment від Telegram.
 */
import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { DB_PATH, langOf, setKasaActive, setKasaHook, tg } from "./src/bot.js";
import { L } from "./src/i18n.js";
import { isOwner } from "./owner.js";

const KASA = "https://t.me/kasa_zirok_ua_bot?start=";
const BOT = "n";
let dispatch = async () => {};

function withDb(fn) {
  const db = new DatabaseSync(DB_PATH);
  try { db.exec("pragma busy_timeout = 5000"); return fn(db); } finally { db.close(); }
}

// Той самий підпис, що й у касі.
export function sign(...parts) {
  const h = (s) => {
    let a = 0xdeadbeef, b = 0x41c6ce57;
    for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); a = Math.imul(a ^ c, 2654435761); b = Math.imul(b ^ c, 1597334677); }
    a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
    b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
    return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36);
  };
  return h(parts.join(":"));
}

let secret = null, seq = 0;
export const kasaOn = () => Boolean(secret);
const setSecret = (value) => {
  withDb((db) => value ? db.prepare("insert into kasa_key (id, value) values (1, ?) on conflict (id) do update set value = excluded.value").run(value) : db.prepare("delete from kasa_key").run());
  secret = value;
};

function order(body) {
  const id = randomBytes(5).toString("hex");
  const stars = body.prices[0].amount;
  // Автопродовження через касу неможливе, тож підписка стає звичайним місяцем за ту саму ціну.
  const payload = body.payload === "prem:sub" ? "prem:month" : body.payload;
  withDb((db) => db.prepare("insert into kasa_orders (id, payload, stars, created_at) values (?, ?, ?, ?)").run(id, payload, stars, Math.floor(Date.now() / 1000)));
  return { stars, link: `${KASA}o${BOT}_${id}_${stars}_${sign(secret, "o", id, stars)}` };
}

// undefined — каса не стосується цього запиту, tg() працює як звичайно.
async function hook(method, body) {
  if (method === "refundStarPayment" && String(body.telegram_payment_charge_id).startsWith("kasa-")) {
    const id = body.telegram_payment_charge_id.slice(5);
    if (!secret) throw new Error("kasa off");
    const lang = langOf(body.user_id);
    // Трохи згодом, щоб ця кнопка стала останнім повідомленням, після пояснення причини.
    setTimeout(() => tg("sendMessage", { chat_id: body.user_id, text: L(lang, "↩️ Останній крок: натисни кнопку, і каса одразу поверне зірки."), reply_markup: { inline_keyboard: [[{ text: L(lang, "↩️ Повернути зірки"), url: `${KASA}r${BOT}_${id}_${sign(secret, "r", id)}` }]] } }).catch((err) => console.error("[kasa] refund", err.message)), 1500);
    return true;
  }
  if (!secret || body?.currency !== "XTR" || (method !== "sendInvoice" && method !== "createInvoiceLink")) return undefined;
  const { stars, link } = order(body);
  if (method === "createInvoiceLink") return link;
  const lang = langOf(body.chat_id);
  const about = body.subscription_period ? L(lang, "Чат знайомств на 30 днів. Саме не продовжується.") : body.description;
  return tg("sendMessage", { chat_id: body.chat_id, text: `${body.title}\n${about}`, reply_markup: { inline_keyboard: [[{ text: `${L(lang, "⭐ Оплатити в нашій касі")} · ${stars}⭐`, url: link }]] } });
}

// Підпис вірний і замовлення ще не видане → видаємо так, ніби оплата прийшла від Telegram.
export async function kasaPaid(uid, id, sig) {
  if (!secret || !/^\d{1,15}$/.test(String(uid)) || !/^[a-f0-9]{10}$/.test(String(id)) || sig !== sign(secret, "p", id, uid)) return "bad";
  const row = withDb((db) => db.prepare("update kasa_orders set user_id = ? where id = ? and user_id is null").run(String(uid), id).changes
    ? db.prepare("select payload, stars from kasa_orders where id = ?").get(id) : null);
  if (!row) return "done";
  await dispatch({
    update_id: -(Date.now() * 1000 + (seq = (seq + 1) % 1000)),
    message: {
      message_id: 0, date: Math.floor(Date.now() / 1000), chat: { id: Number(uid), type: "private" }, from: { id: Number(uid), is_bot: false },
      successful_payment: { currency: "XTR", total_amount: row.stars, invoice_payload: row.payload, telegram_payment_charge_id: `kasa-${id}`, provider_payment_charge_id: "" },
    },
  });
  return "ok";
}

export async function handleKasaUpdate(update) {
  const m = update.message;
  if (m?.chat?.type !== "private" || typeof m.text !== "string" || !m.from) return false;
  const uid = String(m.from.id);
  const say = (text) => tg("sendMessage", { chat_id: m.chat.id, text: L(langOf(uid), text) });
  const paid = m.text.match(/^\/start kp_([a-f0-9]{10})_([a-z0-9]+)$/);
  if (paid) {
    const r = await kasaPaid(uid, paid[1], paid[2]);
    if (r !== "ok") await say(r === "done" ? "✅ Цю покупку вже видано." : "Посилання не підійшло. Відкрий його з того акаунта, з якого платив(ла).");
    return true;
  }
  const key = m.text.match(/^\/start kasa_([a-z0-9]{16,40})$/);
  if (key || m.text === "/kasa_off") {
    if (!isOwner(uid)) return false;
    setSecret(key ? key[1] : null);
    await say(key ? "🏦 Касу підключено. Усі оплати тепер ідуть у @kasa_zirok_ua_bot.\nВимкнути: /kasa_off" : "🏦 Касу вимкнено. Бот знову приймає зірки сам.");
    return true;
  }
  return false;
}

// POST /kasa {"u": номер людини, "o": замовлення, "s": підпис}
export function kasaRoute(req, res) {
  let raw = "";
  req.on("data", (d) => { raw += d; if (raw.length > 500) req.destroy(); });
  req.on("end", async () => {
    let r = "bad";
    try { const b = JSON.parse(raw); r = await kasaPaid(b.u, b.o, b.s); } catch (err) { console.error("[kasa]", err.message); }
    res.writeHead(r === "bad" ? 403 : 200, { "content-type": "text/plain" });
    res.end(r);
  });
}

export function startKasa(fn) {
  dispatch = fn;
  withDb((db) => {
    db.exec("create table if not exists kasa_key (id integer primary key, value text not null)");
    db.exec("create table if not exists kasa_orders (id text primary key, user_id text, payload text not null, stars integer not null, created_at integer not null)");
    secret = db.prepare("select value from kasa_key where id = 1").get()?.value ?? null;
  });
  setKasaHook(hook);
  setKasaActive(kasaOn);
}
