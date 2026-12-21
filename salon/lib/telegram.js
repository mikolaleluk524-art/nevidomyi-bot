// Telegram-бот «Зошит записів»: сторінка записів на день, нові записи, щоденна копія бази.
// Потрібна лише змінна TG_BOT_TOKEN. Власниця підключає свій Telegram кнопкою в кабінеті
// (одноразове посилання t.me/<бот>?start=<код>) — chat_id вводити не треба.
import { randomBytes } from "node:crypto";
import { all, getSecret, one, run, setSecret } from "./db.js";
import { addDays, hm, humanDate, kyivNow } from "./time.js";

const token = () => process.env.TG_BOT_TOKEN?.trim();
export const telegramOn = () => Boolean(token());

// Зв'язок Railway → Telegram іноді на мить зникає («fetch failed», 502). Повідомлення не губимо:
// до 4 спроб з паузою 2 → 6 → 15 с (getUpdates не повторюємо — він і так крутиться в циклі).
async function tg(method, body, isForm = false) {
  const waits = method === "getUpdates" ? [] : [2000, 6000, 15000];
  for (let attempt = 0; ; attempt++) {
    let res, data;
    try {
      res = await fetch(`https://api.telegram.org/bot${token()}/${method}`, {
        method: "POST",
        ...(isForm ? { body } : { headers: { "content-type": "application/json" }, body: JSON.stringify(body || {}) }),
        signal: AbortSignal.timeout(method === "getUpdates" ? 60_000 : 30_000),
      });
      data = await res.json().catch(() => ({}));
    } catch (e) {
      if (attempt < waits.length) {
        await new Promise((r) => setTimeout(r, waits[attempt]));
        continue;
      }
      throw new Error(`tg ${method}: ${e.message}`);
    }
    if (data.ok) return data.result;
    const retryable = res.status >= 500 || res.status === 429;
    if (retryable && attempt < waits.length) {
      await new Promise((r) => setTimeout(r, (data.parameters?.retry_after || 0) * 1000 || waits[attempt]));
      continue;
    }
    throw new Error(`tg ${method}: ${data.description || res.status}`);
  }
}

// ---------- кому писати ----------
export function ownerChats() {
  const list = JSON.parse(getSecret("tg_chats") || "[]");
  const env = process.env.TG_CHAT_ID?.trim();
  if (env && !list.some((c) => String(c.id) === env)) list.push({ id: env, name: "TG_CHAT_ID" });
  return list;
}
// Зошит — лише для одного Telegram (Марини Олександрівни): нове підключення замінює попереднє.
function addChat(id, name) {
  const shared = JSON.parse(getSecret("tg_chats") || "[]").filter((c) => c.shared && String(c.id) !== String(id));
  setSecret("tg_chats", JSON.stringify([{ id, name }, ...shared]));
}
export function removeChat(id) {
  setSecret("tg_chats", JSON.stringify(JSON.parse(getSecret("tg_chats") || "[]").filter((c) => String(c.id) !== String(id))));
}
const isOwner = (id) => ownerChats().some((c) => String(c.id) === String(id));

export function linkCode() {
  let c = getSecret("tg_link_code");
  if (!c) {
    c = randomBytes(9).toString("base64url");
    setSecret("tg_link_code", c);
  }
  return c;
}

let me = null;
export async function botInfo() {
  if (!telegramOn()) return null;
  if (!me) me = await tg("getMe").catch(() => null);
  return me;
}

// ---------- відправка ----------
const esc = (s) => String(s ?? "").replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);
const KEYBOARD = {
  keyboard: [[{ text: "📒 Сьогодні" }, { text: "📅 Завтра" }], [{ text: "🗓 Тиждень" }, { text: "🗄 Копія бази" }]],
  resize_keyboard: true,
  is_persistent: true,
};

export async function sendTo(chatId, html, extra = {}) {
  return tg("sendMessage", { chat_id: chatId, text: html, parse_mode: "HTML", disable_web_page_preview: true, reply_markup: KEYBOARD, ...extra });
}

/** Повідомлення всім підключеним (власниці). title — жирним, body — звичайним текстом. */
export async function sendToOwners(title, body = "") {
  if (!telegramOn()) return;
  const text = `<b>${esc(title)}</b>${body ? "\n" + esc(body) : ""}`;
  for (const c of ownerChats()) await sendTo(c.id, text).catch((e) => console.error("[tg]", e.message));
}

export async function sendDocumentToOwners(buf, filename, caption, silent = false) {
  if (!telegramOn()) return false;
  let sent = false;
  for (const c of ownerChats()) {
    const form = new FormData();
    form.append("chat_id", String(c.id));
    form.append("caption", caption);
    if (silent) form.append("disable_notification", "true");
    form.append("document", new Blob([buf]), filename);
    await tg("sendDocument", form, true)
      .then(() => (sent = true))
      .catch((e) => console.error("[tg doc]", e.message));
  }
  return sent;
}

// ---------- сторінка зошита ----------
const STATUS_MARK = { request: "📩", pending: "💳", confirmed: "•", done: "✓", no_show: "✗" };
const LINE = "┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈";

function dayPage(date) {
  const rows = all(
    `SELECT b.*, c.name, c.phone, c.note FROM bookings b JOIN clients c ON c.id = b.client_id
     WHERE b.date = ? AND b.status IN ('request','pending','confirmed','done','no_show') ORDER BY b.start`,
    date
  );
  const blocks = all("SELECT * FROM blocks WHERE date = ? ORDER BY start", date);
  const head = `📒 <b>${esc(humanDate(date))}</b>`;
  if (!rows.length && !blocks.length) return `${head}\n${LINE}\n<i>Сторінка порожня — записів немає</i> ☕`;
  const items = [
    ...rows.map((b) => ({
      t: b.start,
      text:
        `<code>${hm(b.start)}</code> ${STATUS_MARK[b.status] || "•"} <b>${esc(b.name)}</b>\n` +
        `<code>     </code> ${esc(b.service_name)}${b.price ? ` · ${b.price - b.discount - b.bonus_used} грн` : ""}\n` +
        `<code>     </code> ☎ ${esc(String(b.phone).split(" #")[0])}` +
        (b.comment ? `\n<code>     </code> 💬 ${esc(b.comment)}` : "") +
        (b.note ? `\n<code>     </code> 📝 ${esc(b.note)}` : ""),
    })),
    ...blocks.map((k) => ({ t: k.start, text: `<code>${hm(k.start)}</code> ⛔ <i>закрито${k.end >= 1440 ? " весь день" : ` до ${hm(k.end)}`}${k.note ? " — " + esc(k.note) : ""}</i>` })),
  ].sort((a, b) => a.t - b.t);
  const active = rows.filter((b) => b.status !== "no_show");
  const sum = active.reduce((s, b) => s + b.price - b.discount - b.bonus_used, 0);
  return `${head}\n${LINE}\n${items.map((i) => i.text).join(`\n${LINE}\n`)}\n${LINE}\nРазом: <b>${active.length}</b> ${plural(active.length)} · <b>${sum} грн</b>`;
}

function weekPage() {
  const today = kyivNow().date;
  const lines = [];
  for (let i = 0; i < 7; i++) {
    const d = addDays(today, i);
    const n = one("SELECT COUNT(*) n, COALESCE(SUM(price - discount - bonus_used),0) s FROM bookings WHERE date = ? AND status IN ('request','pending','confirmed','done')", d);
    lines.push(`${i === 0 ? "▸" : " "} <b>${esc(humanDate(d))}</b>\n<code>   </code>${n.n ? `${n.n} ${plural(n.n)} · ${n.s} грн` : "<i>вільно</i>"}`);
  }
  return `🗓 <b>Тиждень наперед</b>\n${LINE}\n${lines.join("\n")}`;
}

const plural = (n) => (n % 10 === 1 && n % 100 !== 11 ? "запис" : [2, 3, 4].includes(n % 10) && ![12, 13, 14].includes(n % 100) ? "записи" : "записів");

// ---------- обробка повідомлень ----------
async function handle(update) {
  const msg = update.message;
  if (!msg?.text) return;
  const chat = msg.chat.id;
  const text = msg.text.trim();
  const site = process.env.PUBLIC_URL || (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : "");

  if (text.startsWith("/start")) {
    const code = text.split(" ")[1];
    // Спільний доступ до зошита (чоловік Марини): додається поруч, Марину не відключає
    const share = process.env.TG_SHARE_CODE?.trim();
    if (share && code === `share_${share}`) {
      const list = JSON.parse(getSecret("tg_chats") || "[]").filter((c) => String(c.id) !== String(chat));
      list.push({ id: chat, name: [msg.from?.first_name, msg.from?.last_name].filter(Boolean).join(" ") || "Спільний доступ", shared: true });
      setSecret("tg_chats", JSON.stringify(list));
      await sendTo(chat, `✨ <b>Вам відкрито спільний доступ до зошита записів!</b>\n\nСюди приходитимуть ті самі повідомлення, що й Марині:\n• 📝 кожен новий запис і зміна\n• ☀️ о 7:00 — записи на сьогодні\n• 🌙 о 20:00 — записи на завтра\n• 🗄 копії бази\n\nКнопки внизу відкривають потрібну сторінку.`);
      return sendTo(chat, dayPage(kyivNow().date));
    }
    // Окремий чат для заявок на сайти (не зошит салону)
    const studio = process.env.TG_STUDIO_CODE?.trim();
    if (studio && code === `studio_${studio}`) {
      setSecret("tg_studio_chat", String(chat));
      await tg("sendMessage", { chat_id: chat, parse_mode: "HTML", text: "💻 <b>Заявки на сайти підключено!</b>\n\nСюди приходитимуть заявки зі сторінки «Зробимо такий застосунок для вашого бізнесу». Записи салону сюди не надходять.", reply_markup: { remove_keyboard: true } });
      return sendLeads();
    }
    // Код із кабінету або постійний код зі змінної TG_LINK_CODE (пряме посилання для власниці).
    // Працює, лише поки ніхто не підключений — потім зошит закріплено за одним Telegram.
    const validCode = code && (code === getSecret("tg_link_code") || code === process.env.TG_LINK_CODE?.trim());
    if (validCode && !ownerChats().some((c) => !c.shared)) {
      addChat(chat, [msg.from?.first_name, msg.from?.last_name].filter(Boolean).join(" ") || "Власниця");
      setSecret("tg_link_code", ""); // код одноразовий
      // Журнал починаємо з цього моменту (старі записи є в копії бази)
      setSecret("tg_journal_last", String(one("SELECT COALESCE(MAX(id),0) n FROM booking_log").n));
      await sendTo(chat, `✨ <b>Зошит записів підключено!</b>\n\nСюди приходитимуть:\n• 📝 кожен запис одразу, як тільки його створено чи змінено\n• ☀️ щоранку о 7:00 — записи на сьогодні\n• 🌙 щовечора о 20:00 — записи на завтра\n• 🗄 кожні 2 години — повна копія бази (тихо, без звуку)\n\nКнопки внизу відкривають потрібну сторінку.`);
      const { sendBackupNow } = await import("./backup.js");
      return sendBackupNow().catch(() => {});
    }
    if (isOwner(chat)) return sendTo(chat, dayPage(kyivNow().date));
    return tg("sendMessage", { chat_id: chat, text: `Це службовий зошит салону «Магія краси» 💅\n\nЗаписатися до майстра: ${site}`, reply_markup: { remove_keyboard: true } });
  }
  if (!isOwner(chat)) return; // чужим нічого не показуємо

  if (/сьогодні|^\/today/i.test(text)) return sendTo(chat, dayPage(kyivNow().date));
  if (/завтра|^\/tomorrow/i.test(text)) return sendTo(chat, dayPage(addDays(kyivNow().date, 1)));
  if (/тиждень|^\/week/i.test(text)) return sendTo(chat, weekPage());
  if (/копія|^\/backup/i.test(text)) {
    const { sendBackupNow } = await import("./backup.js");
    return (await sendBackupNow()) ? null : sendTo(chat, "Не вдалося зробити копію. Спробуйте пізніше.");
  }
  const m = text.match(/^\/?(\d{1,2})[./](\d{1,2})$/); // напр. «28.11» — сторінка на дату
  if (m) {
    const y = kyivNow().date.slice(0, 4);
    return sendTo(chat, dayPage(`${y}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`));
  }
  // Будь-який інший текст від майстрині — відповідь на питання: зберігаємо в журнал сервера
  console.log(`[tg inbox] ${new Date().toISOString()} ${text.replace(/\s+/g, " ").slice(0, 1000)}`);
  setSecret("tg_inbox", JSON.stringify([...JSON.parse(getSecret("tg_inbox") || "[]"), { at: Date.now(), text: text.slice(0, 2000) }].slice(-50)));
  return sendTo(chat, "Дякую! Відповідь отримано 💛 Внесу зміни найближчим часом.\n\n<i>Підказка: напишіть дату, напр. <code>28.11</code>, — покажу сторінку на цей день.</i>");
}

// ---------- заявки на сайти ----------
export async function sendStudio(html) {
  const chat = getSecret("tg_studio_chat");
  if (!telegramOn() || !chat) return;
  return tg("sendMessage", { chat_id: chat, parse_mode: "HTML", text: html, disable_notification: true });
}
let leadsBusy = false;
export async function sendLeads() {
  const chat = getSecret("tg_studio_chat");
  if (!telegramOn() || !chat || leadsBusy) return;
  leadsBusy = true;
  try {
    await sendLeadsNow(chat);
  } finally {
    leadsBusy = false;
  }
}
async function sendLeadsNow(chat) {
  for (const l of all("SELECT * FROM leads WHERE sent = 0 ORDER BY id")) {
    const d = new Date(l.created_at).toLocaleString("uk-UA", { timeZone: "Europe/Kyiv", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
    await tg("sendMessage", {
      chat_id: chat,
      parse_mode: "HTML",
      text: `💻 <b>Нова заявка на сайт · #${l.id}</b>\n<i>${d}</i>\n\n👤 ${esc(l.name)}\n📞 ${esc(l.phone)}${l.business ? `\n🏷 ${esc(l.business)}` : ""}${l.text ? `\n💬 ${esc(l.text)}` : ""}`,
    });
    run("UPDATE leads SET sent = 1 WHERE id = ?", l.id);
  }
}

// ---------- журнал: кожен запис і кожна зміна — одразу в Telegram ----------
const STATUS_UA = { request: "заявка", pending: "очікує оплати", confirmed: "підтверджено", done: "прийшла ✓", cancelled: "скасовано", no_show: "не прийшла", expired: "не оплачено / згоріло" };

function journalText(log, b) {
  const d = `${b.date.slice(8, 10)}.${b.date.slice(5, 7)}`;
  const body =
    `<code>${d} ${hm(b.start)}</code> <b>${esc(b.name)}</b> · ${esc(String(b.phone).split(" #")[0])}\n` +
    `${esc(b.service_name)}${b.price ? ` · ${b.price - b.discount - b.bonus_used} грн` : ""}` +
    (b.comment ? `\n💬 ${esc(b.comment)}` : "");
  if (!log.old_status) {
    const title = b.source === "admin" || b.source === "zoshyt" ? `📝 ${b.source === "zoshyt" ? "Із зошита" : "Записано вами"} · #${b.id}` : `💅 <b>Новий запис · #${b.id}</b>${b.status === "request" ? " (заявка)" : ""}`;
    return { text: `${title}\n${body}`, loud: b.source === "app" };
  }
  const loud = log.new_status === "cancelled";
  const icon = { cancelled: "❌", done: "✅", no_show: "🚫", confirmed: "✔️", expired: "⌛" }[log.new_status] || "✏️";
  return { text: `${icon} #${b.id} · ${STATUS_UA[log.old_status] || log.old_status} → <b>${STATUS_UA[log.new_status] || log.new_status}</b>\n${body}`, loud };
}

let journalBusy = false;
async function journalTick() {
  if (journalBusy || !ownerChats().length) return;
  journalBusy = true;
  try {
    let last = Number(getSecret("tg_journal_last"));
    if (!Number.isFinite(last) || getSecret("tg_journal_last") === null) {
      last = one("SELECT COALESCE(MAX(id),0) n FROM booking_log").n;
      setSecret("tg_journal_last", String(last));
    }
    const logs = all("SELECT * FROM booking_log WHERE id > ? ORDER BY id LIMIT 30", last);
    for (const log of logs) {
      const b = one("SELECT b.*, c.name, c.phone FROM bookings b JOIN clients c ON c.id = b.client_id WHERE b.id = ?", log.booking_id);
      if (b) {
        const { text, loud } = journalText(log, b);
        let ok = true;
        for (const c of ownerChats()) {
          await sendTo(c.id, text, { disable_notification: !loud }).catch((e) => {
            ok = false;
            console.error("[tg journal]", e.message);
          });
        }
        if (!ok) break; // повторимо цей рядок наступного разу — нічого не загубиться
      }
      setSecret("tg_journal_last", String(log.id));
    }
  } finally {
    journalBusy = false;
  }
}

// ---------- щоденні сторінки ----------
async function scheduled() {
  if (!ownerChats().length) return;
  const { telegramBackupTick } = await import("./backup.js");
  await telegramBackupTick().catch((e) => console.error("[tg backup]", e.message));
  const { date, minutes } = kyivNow();
  // Позначка «надіслано» — лише після успіху; якщо Telegram недоступний, повтор через хвилину (до кінця години)
  const page = async (key, from, text) => {
    if (minutes < from || minutes >= from + 60 || getSecret(key) === date) return;
    try {
      for (const c of ownerChats()) await sendTo(c.id, text());
      setSecret(key, date);
      console.log(`[tg] ${key === "tg_morning" ? "ранкова" : "вечірня"} сторінка надіслана`);
    } catch (e) {
      console.error(`[tg] ${key}:`, e.message);
    }
  };
  await page("tg_morning", 7 * 60, () => `☀️ Доброго ранку!\n\n${dayPage(date)}`);
  await page("tg_evening", 20 * 60, () => `🌙 Записи на завтра\n\n${dayPage(addDays(date, 1))}`);
}

// ---------- запуск ----------
export async function startTelegram() {
  if (!telegramOn()) return;
  try {
    await tg("deleteWebhook", {});
    await tg("setMyCommands", {
      commands: [
        { command: "today", description: "📒 Записи на сьогодні" },
        { command: "tomorrow", description: "📅 Записи на завтра" },
        { command: "week", description: "🗓 Тиждень наперед" },
        { command: "backup", description: "🗄 Резервна копія бази" },
      ],
    });
    await tg("setMyShortDescription", { short_description: "Зошит записів салону «Магія краси» 📒" }).catch(() => {});
    await tg("setMyDescription", {
      description: "📒 Службовий зошит записів салону «Магія краси».\n\nНові записи, сторінка на кожен день і щоденна резервна копія — все тут.",
    }).catch(() => {});
    // Одноразово: спільний доступ до зошита прибрано — власнику потрібні лише заявки на сайти
    if (!getSecret("tg_unshare_v1")) {
      setSecret("tg_chats", JSON.stringify(JSON.parse(getSecret("tg_chats") || "[]").filter((c) => !c.shared)));
      setSecret("tg_unshare_v1", "1");
    }
    console.log("[tg] бот:", (await botInfo())?.username);
    console.log("[tg] зошит отримують:", ownerChats().map((c) => `${c.name}${c.shared ? " (спільний)" : ""}`).join(", ") || "нікого", "| заявки на сайти:", getSecret("tg_studio_chat") ? "підключено" : "ні");
  } catch (e) {
    console.error("[tg] старт:", e.message);
    return;
  }
  setInterval(() => scheduled().catch((e) => console.error("[tg sched]", e.message)), 60_000).unref();
  setInterval(() => journalTick().catch((e) => console.error("[tg journal]", e.message)), 5_000).unref();
  let offset = Number(getSecret("tg_offset")) || 0;
  (async function poll() {
    for (;;) {
      try {
        const updates = await tg("getUpdates", { offset, timeout: 25, allowed_updates: ["message"] });
        for (const u of updates) {
          offset = u.update_id + 1;
          setSecret("tg_offset", String(offset));
          await handle(u).catch((e) => console.error("[tg handle]", e.message));
        }
      } catch (e) {
        console.error("[tg poll]", e.message);
        await new Promise((r) => setTimeout(r, 5000));
      }
    }
  })();
}
