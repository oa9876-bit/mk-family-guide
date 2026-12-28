// Соединяет мозг бота с базой: загрузить память гостя → ответить → сохранить.
import { askAi } from "./ai.ts";
import { CONFIG } from "./config.ts";
import { handle, newSession, type Ctx, type Input } from "./dialog.ts";
import type { Env } from "./env.ts";
import { money } from "./menu.ts";
import { Store } from "./store.ts";
import { t } from "./texts.ts";
import { when } from "./time.ts";
import type { Reply, SavedOrder } from "./types.ts";
import { phone, sandbox, secondBox, send } from "./whatsapp.ts";

export const channelOf = (user: string) => (user.startsWith("wa:") ? "WhatsApp" : "веб-чат");

/** Сообщение менеджеру в WhatsApp. Если его номер не задан, всё равно видно в панели.
 *  Песочница пишет только одному гостю и считает каждую попытку, поэтому там менеджер работает через панель. */
export async function notify(env: Env, store: Store, text: string, now: number): Promise<void> {
  if (env.MANAGER_PHONE && !sandbox(env)) await send(env, store, phone(env.MANAGER_PHONE), { text }, now);
}

export function orderText(o: SavedOrder, now: number): string {
  const d = o.order;
  return [
    `Заказ №${o.id}, ${o.restaurant} (${channelOf(o.user)})`,
    ...o.lines.map((l) => `• ${l.name}${l.qty > 1 ? ` ×${l.qty}` : ""}, ${money(l.price * l.qty)}`),
    `Блюда: ${money(o.subtotal)}`,
    d.type === "delivery" ? `Доставка: ${d.address ?? "адрес удалён"}${d.zone === "suburb" ? " (за городом)" : ""}` : "Самовывоз",
    o.courier, `Время: ${when(d.time!, now, "ru")}`, `Оплата: ${CONFIG.payments.find((x) => x.id === d.pay)?.ru ?? ""}`,
    o.notes.length ? `Важно: ${o.notes.join("; ")}` : "",
  ].filter(Boolean).join("\n");
}

export async function talk(env: Env, store: Store, user: string, input: Input, now: number): Promise<Reply[]> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const { state, version } = await store.loadSession(user, now);
    const s = state ?? newSession();
    const later: (() => Promise<unknown>)[] = [];      // действия, которые выполняем после сохранения
    let deleted = false;
    const ctx: Ctx = {
      now,
      lastOrder: () => store.lastOrder(user),
      activeOrder: () => store.activeOrder(user, now),
      createOrder: async (o) => {
        const { order, created } = await store.createOrder(user, channelOf(user), o, now);
        if (created) await notify(env, store, orderText(order, now), now);
        return order;
      },
      cancelOrder: async (id) => {
        const ok = await store.setStatus(id, "cancelled", ["new"]);
        if (ok) later.push(() => notify(env, store, `Гость отменил заказ №${id}.`, now));
        return ok;
      },
      moveOrder: async (id, time) => {
        const ok = await store.moveOrder(id, time);
        if (ok) later.push(() => notify(env, store, `Заказ №${id}: гость изменил время на ${when(time, now, "ru")}.`, now));
        return ok;
      },
      deleteUser: async () => { deleted = true; await store.deleteUser(user); },
      callManager: async (note) => { later.push(async () => {
        const id = await store.callManager(user, note, now);
        await notify(env, store, `Гость зовёт менеджера, код ${id} (${channelOf(user)}).\n${note}\n\nОтветить: ответ ${id} ваш текст\nВернуть бота: вернуть ${id}`, now);
      }); },
      forward: async (text) => { later.push(async () => {
        const c = await store.openCall(user);
        if (!c || !text) return;
        await store.addToCall(c.id, text);
        await notify(env, store, `Код ${c.id}: ${text.slice(0, 300)}`, now);
      }); },
      event: async (kind, value, place) => { later.push(() => store.event(kind, value, place ?? "", now)); },
      ai: env.AI ? async (text) => ((await store.count(store.aiKey(now))) <= CONFIG.limits.aiCallsPerDay ? askAi(env.AI, text) : undefined) : undefined,
    };
    const replies = await handle(s, input, ctx);
    if (!deleted && !(await store.saveSession(user, s, version, now))) continue;      // параллельное сообщение успело раньше
    for (const f of later) await f().catch((e) => console.error("Не выполнено действие после ответа:", (e as Error).message.slice(0, 100)));
    return replies;
  }
  return [{ text: t("ru", "error") }];
}

/** Ответ менеджера гостю: в WhatsApp сразу, в веб-чат через базу. */
export async function toGuest(env: Env, store: Store, user: string, text: string, now: number): Promise<boolean> {
  // Гостю со второго телефона песочницы отвечаем его ключом.
  if (user.startsWith("wa:")) return send(((await store.get("box2:" + user)) && secondBox(env)) || env, store, user.slice(3), { text }, now);
  await store.pushOut(user, text, now);
  return true;
}

/** Возвращает бота в разговор. */
export async function resumeBot(store: Store, user: string, now: number): Promise<void> {
  for (let i = 0; i < 4; i++) {
    const { state, version } = await store.loadSession(user, now);
    if (!state?.pausedUntil) return;
    delete state.pausedUntil;
    if (await store.saveSession(user, state, version, now)) return;
  }
}

