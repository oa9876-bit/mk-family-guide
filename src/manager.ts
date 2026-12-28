// Команды менеджера в WhatsApp. Работают только с номера MANAGER_PHONE.
import { resumeBot, toGuest } from "./bot.ts";
import { CONFIG } from "./config.ts";
import type { Env } from "./env.ts";
import { money } from "./menu.ts";
import type { Store } from "./store.ts";
import { localMidnight, localMonth, when } from "./time.ts";
import type { SavedOrder } from "./types.ts";

const STATUS = { new: "новый", accepted: "принят", done: "выполнен", cancelled: "отменён" } as const;
const HELP = `Команды менеджера:
заявки: заказы за сегодня
статистика: итоги за месяц
принять 5: принять заказ №5
готово 5: заказ №5 выполнен
ответ 3 текст: написать гостю с кодом 3
вернуть 3: вернуть бота гостю с кодом 3
бот выкл / бот вкл: остановить или включить бота в WhatsApp`;

/** Итоги для панели и команды «статистика». */
export function stats(orders: SavedOrder[]) {
  const good = orders.filter((o) => o.status !== "cancelled");
  const sum = good.reduce((x, o) => x + o.subtotal, 0);
  const by = (key: (o: SavedOrder) => string[]) => {
    const m = new Map<string, number>();
    for (const o of good) for (const k of key(o)) m.set(k, (m.get(k) ?? 0) + 1);
    return [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([value, n]) => ({ value, n }));
  };
  return { count: good.length, cancelled: orders.length - good.length, sum, average: good.length ? Math.round(sum / good.length) : 0, places: by((o) => [o.restaurant]), dishes: by((o) => o.lines.map((l) => l.name)) };
}

/** Возвращает ответ менеджеру или undefined, если это не команда: тогда номер работает как обычный гость. */
export async function managerCommand(env: Env, store: Store, raw: string, now: number): Promise<string | undefined> {
  const text = raw.trim();
  const low = text.toLowerCase().replace(/^\//, "");
  if (/^(команды|менеджер помощь|админ)$/.test(low)) return HELP;

  if (/^(заявки|заказы|заказы сегодня|заявки на сегодня)$/.test(low)) {
    const list = await store.ordersSince(localMidnight(now));
    if (!list.length) return "Сегодня заказов пока нет.";
    const lines = list.slice(0, 15).map((o) => `№${o.id} ${when(o.order.time!, now, "ru")}, ${o.restaurant}, ${money(o.subtotal)}, ${STATUS[o.status]}`);
    return `Заказы за сегодня: ${list.length}\n${lines.join("\n")}${list.length > 15 ? "\nОстальные смотрите в панели." : ""}`;
  }
  if (/^(статистика|стат)$/.test(low)) {
    const from = Date.parse(`${localMonth(now)}-01T00:00:00Z`) - CONFIG.utcOffsetHours * 3_600_000;
    const s = stats(await store.ordersSince(from, 1000));
    const [sent, asks, miss] = await Promise.all([store.get(store.monthKey(now)), store.top("ask", from, 3), store.top("miss", from, 3)]);
    const list = (x: { value: string; n: number }[]) => x.map((y) => `${y.value} (${y.n})`).join(", ") || "пока пусто";
    return `С начала месяца\nЗаказов: ${s.count}, отменено: ${s.cancelled}\nСумма: ${money(s.sum)}, средний чек: ${money(s.average)}\nЧаще просят: ${list(asks)}\nНе нашли: ${list(miss)}\nСообщений WhatsApp: ${sent} из ${CONFIG.limits.whatsappMonthlyFree} бесплатных`;
  }
  if (/^бот (выкл|выключить|стоп)$/.test(low)) { await store.set("bot_off", 1); return "Бот в WhatsApp выключен. Включить: бот вкл"; }
  if (/^бот (вкл|включить|старт)$/.test(low)) { await store.set("bot_off", 0); return "Бот снова отвечает."; }

  let m = low.match(/^(принять|готово)\s*№?\s*(\d{1,9})$/);
  if (m) {
    const id = Number(m[2]);
    const ok = m[1] === "принять" ? await store.setStatus(id, "accepted", ["new"]) : await store.setStatus(id, "done", ["new", "accepted"]);
    return ok ? `Заказ №${id}: ${m[1] === "принять" ? "принят" : "выполнен"}.` : `Заказ №${id} не найден или уже закрыт.`;
  }
  m = low.match(/^вернуть\s*(\d{1,9})$/);
  if (m) {
    const c = await store.call(Number(m[1]));
    if (!c) return `Кода ${m[1]} нет.`;
    await store.closeCall(c.id); await resumeBot(store, c.user_id, now);
    return `Бот снова отвечает гостю с кодом ${c.id}.`;
  }
  const a = text.match(/^\/?ответ\s*(\d{1,9})\s+([\s\S]+)$/i);
  if (a) {
    const c = await store.call(Number(a[1]));
    if (!c) return `Кода ${a[1]} нет.`;
    return (await toGuest(env, store, c.user_id, a[2].slice(0, 1000), now)) ? "Отправил." : "Не доставлено: возможно, гость писал больше 24 часов назад.";
  }
  return undefined;
}
