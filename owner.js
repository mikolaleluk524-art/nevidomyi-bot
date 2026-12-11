/**
 * 👑 Власник бота користується всім платним безкоштовно.
 * Замість рахунку в Telegram ми одразу «проводимо» оплату: будуємо таке саме оновлення successful_payment,
 * як надсилає Telegram, і пускаємо його звичайним шляхом (gifts.js → bot.js). Зірки при цьому не списуються.
 * Власник — ADMIN_ID або людина з таблиці admin (команда /claim).
 */
import { DatabaseSync } from "node:sqlite";
import { randomBytes } from "node:crypto";
import { DB_PATH, ADMIN_ID } from "./src/bot.js";

let dispatch = null;
export function setOwnerDispatch(fn) { dispatch = fn; }

export function isOwner(id) {
  if (ADMIN_ID && String(ADMIN_ID) === String(id)) return true;
  const db = new DatabaseSync(DB_PATH, { readOnly: true });
  try { return Boolean(db.prepare("select id from admin where id = ?").get(String(id))); }
  catch { return false; }
  finally { db.close(); }
}

let seq = 0;
/** true — оплату проведено безкоштовно (власник), false — звичайний рахунок. */
export async function ownerPay(id, payload, stars) {
  if (!dispatch || !isOwner(id)) return false;
  seq = (seq + 1) % 1000;
  const charge = `owner-${randomBytes(8).toString("hex")}`;
  await dispatch({
    update_id: -(Date.now() * 1000 + seq),
    message: {
      message_id: 0, date: Math.floor(Date.now() / 1000), chat: { id: Number(id), type: "private" }, from: { id: Number(id), is_bot: false, first_name: "owner" },
      successful_payment: { currency: "XTR", total_amount: stars, invoice_payload: payload, telegram_payment_charge_id: charge, provider_payment_charge_id: "" },
    },
  });
  // Безкоштовне не рахуємо як дохід: прибираємо слід зі статистики оплат і подарунків.
  const db = new DatabaseSync(DB_PATH);
  try {
    db.prepare("delete from payments where charge_id = ?").run(charge);
    try { db.prepare("update gifts set stars = 0 where charge_id = ?").run(charge); } catch { /* таблиці ще немає */ }
  } finally { db.close(); }
  return true;
}
