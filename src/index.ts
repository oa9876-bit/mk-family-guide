// Вход в приложение: сюда приходят все запросы из WhatsApp, веб-чата и панели.
import { resumeBot, talk, toGuest } from "./bot.ts";
import { CONFIG } from "./config.ts";
import type { Env } from "./env.ts";
import { managerCommand, stats } from "./manager.ts";
import { MENU, RESTAURANTS } from "./menu.ts";
import { UPDATED } from "./menu.data.ts";
import { Store } from "./store.ts";
import { t } from "./texts.ts";
import { localMidnight } from "./time.ts";
import type { OrderStatus } from "./types.ts";
import { fromVonage, vonage } from "./vonage.ts";
import { connectSandbox, failures, parseIncoming, phone, sandboxPath, secondBox, send, validSignature, verifyWebhook, type Incoming } from "./whatsapp.ts";

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" } });

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    try {
      const route = `${req.method} ${url.pathname.replace(/\/+$/, "")}`;
      if (route === "GET /webhook") return verifyWebhook(url, env);
      if (route === "POST /webhook") return await webhook(req, env, ctx);
      if (route.startsWith("POST /webhook/")) return await sandboxWebhook(req, env, ctx, url.pathname);
      if (route === "POST /api/chat") return await chat(req, env, ctx);
      if (route === "POST /api/poll") return await poll(req, env);
      if (route === "GET /api/panel") return await panel(req, env, url.origin);
      if (route === "POST /api/panel") return await panelAction(req, env);
      if (route === "GET /api/health") return await health(env, url.origin);
      return json({ error: "Такой страницы нет" }, 404);
    } catch (e) {
      console.error("Ошибка", req.method, url.pathname, (e as Error).message.slice(0, 200));
      return json({ error: "Временная ошибка, попробуйте ещё раз" }, 500);
    }
  },
} satisfies ExportedHandler<Env>;

// ─────────────────────────── WhatsApp ───────────────────────────

async function webhook(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const raw = await req.arrayBuffer();
  if (raw.byteLength > 1_000_000 || !(await validSignature(raw, req.headers.get("x-hub-signature-256"), env.APP_SECRET))) return new Response("Forbidden", { status: 403 });
  return accept(raw, env.PHONE_NUMBER_ID ?? "", env, ctx);
}

/** Запасной путь через песочницу 360dialog или Vonage: вместо подписи проверяем секретный адрес. */
async function sandboxWebhook(req: Request, env: Env, ctx: ExecutionContext, path: string): Promise<Response> {
  const raw = await req.arrayBuffer();
  if (raw.byteLength > 1_000_000) return new Response("Forbidden", { status: 403 });
  for (const e of [env, secondBox(env)]) {
    const secret = e && (await sandboxPath(e));
    if (secret && (await hash(path)) === (await hash(secret))) return accept(raw, undefined, e, ctx, secret.slice(-12));
  }
  return new Response("Forbidden", { status: 403 });
}

function accept(raw: ArrayBuffer, number: string | undefined, env: Env, ctx: ExecutionContext, box?: string): Response {
  let body: unknown;
  try { body = JSON.parse(new TextDecoder().decode(raw)); } catch { return new Response("Bad request", { status: 400 }); }
  const failed = failures(body);
  if (failed.length) console.error("WhatsApp не доставил сообщение, коды", failed.join(", "));
  const list = number === undefined && vonage(env) ? fromVonage(body) : parseIncoming(body, number);
  // Meta ждёт быстрый ответ 200, поэтому сообщения обрабатываем уже после него.
  ctx.waitUntil(note(env, list.length, failed[0], box));
  if (list.length) ctx.waitUntil(processAll(list, env));
  return new Response("OK");
}

/** Счётчики для /api/health: видно, на каком шаге застряло сообщение. Текстов и номеров здесь нет. */
async function note(env: Env, messages: number, failed?: number, box?: string): Promise<void> {
  const store = new Store(env.DB);
  await store.init();
  await store.count("wa-hook");
  await store.set("wa-last", Date.now());
  if (box) await store.set("last:" + box, Date.now());
  if (messages) await store.count("wa-in", messages);
  if (failed) await store.set("wa-fail", failed);
}

async function processAll(list: Incoming[], env: Env): Promise<void> {
  const store = new Store(env.DB);
  await store.init();
  for (const m of list) {
    try { await processOne(m, env, store); } catch (e) {
      console.error("Сообщение не обработано:", (e as Error).message.slice(0, 200));
      await send(env, store, m.from, { text: t("ru", "error") }, Date.now()).catch(() => false);
    }
  }
  if (Math.random() < 0.02) await store.cleanup(Date.now()).catch(() => undefined);
}

async function processOne(m: Incoming, env: Env, store: Store): Promise<void> {
  const now = Date.now();
  if (m.at && now - m.at > 3_600_000) return;                  // старое сообщение после сбоя: отвечать поздно
  if (!(await store.firstTime(m.id, now))) return;             // повтор от Meta
  const user = "wa:" + m.from;
  if (env.MANAGER_PHONE && phone(m.from) === phone(env.MANAGER_PHONE) && !m.button && !m.media) {
    const answer = await managerCommand(env, store, m.text, now);
    if (answer) { await send(env, store, m.from, { text: answer }, now); return; }
  }
  if (!(await store.allowed(user, CONFIG.limits.messagesPerMinute, now))) return;      // спам: молчим, чтобы не тратить лимит
  if (await store.get("bot_off")) return;
  if (env.SECOND) await store.set("box2:" + user, 1);          // чтобы ответ менеджера ушёл через тот же ключ
  for (const r of await talk(env, store, user, { text: m.text.slice(0, 2000), button: m.button, media: m.media }, now)) await send(env, store, m.from, r, now);
}

// ─────────────────────────── Веб-чат ───────────────────────────

const SID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

async function readBody(req: Request): Promise<Record<string, unknown> | undefined> {
  if (!req.headers.get("content-type")?.includes("application/json")) return undefined;
  const raw = await req.text();
  if (raw.length > 8000) return undefined;
  try { const j = JSON.parse(raw); return j && typeof j === "object" ? j : undefined; } catch { return undefined; }
}

async function chat(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const b = await readBody(req);
  if (!b || typeof b.sid !== "string" || !SID.test(b.sid)) return json({ error: "Неверный запрос" }, 400);
  const store = new Store(env.DB);
  await store.init();
  const now = Date.now();
  const user = "web:" + b.sid;
  const ip = await hash((req.headers.get("cf-connecting-ip") ?? "") + (env.PANEL_KEY ?? ""));      // сам адрес не храним
  if (!(await store.allowed(user, CONFIG.limits.messagesPerMinute, now)) || !(await store.allowed("ip" + ip, CONFIG.limits.ipPerMinute, now))) {
    return json({ replies: [{ text: "Слишком много сообщений подряд. Подождите минуту, пожалуйста." }] }, 429);
  }
  const text = typeof b.text === "string" ? b.text.slice(0, 2000) : "";
  const button = typeof b.button === "string" ? b.button.slice(0, 60) : undefined;
  const replies = await talk(env, store, user, { text, button }, now);
  if (Math.random() < 0.01) ctx.waitUntil(store.cleanup(now).catch(() => undefined));
  return json({ replies, paused: replies.length === 0 });
}

/** Веб-чат забирает ответы живого менеджера. */
async function poll(req: Request, env: Env): Promise<Response> {
  const b = await readBody(req);
  if (!b || typeof b.sid !== "string" || !SID.test(b.sid)) return json({ error: "Неверный запрос" }, 400);
  const store = new Store(env.DB);
  await store.init();
  return json({ messages: await store.takeOut("web:" + b.sid) });
}

async function hash(s: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s + ":mk"));
  return [...new Uint8Array(d).slice(0, 8)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

// ─────────────────────────── Панель менеджера ───────────────────────────

/** Пароль сравниваем через хеши, чтобы время ответа не выдавало, сколько символов угадано. */
async function isManager(req: Request, env: Env): Promise<boolean> {
  const key = req.headers.get("x-panel-key");
  if (!key || !env.PANEL_KEY || env.PANEL_KEY.length < 8) return false;
  return (await hash(key)) === (await hash(env.PANEL_KEY));
}

async function guard(req: Request, env: Env, store: Store): Promise<Response | undefined> {
  const ip = await hash((req.headers.get("cf-connecting-ip") ?? "") + (env.PANEL_KEY ?? ""));
  return (await store.allowed("panel" + ip, 60, Date.now())) ? undefined : json({ error: "Слишком много запросов, подождите минуту" }, 429);
}

async function panel(req: Request, env: Env, origin: string): Promise<Response> {
  const store = new Store(env.DB);
  await store.init();
  const stop = await guard(req, env, store);
  if (stop) return stop;
  if (!(await isManager(req, env))) {
    if (!env.PANEL_KEY || env.PANEL_KEY.length < 8) return json({ error: "Панель закрыта: в Cloudflare не задан секрет PANEL_KEY (не короче 8 знаков)" }, 401);
    if (!req.headers.get("x-panel-key")) return json({ error: "Панель доступна только менеджеру. Введите пароль." }, 401);
    // Подбор пароля: не больше 10 ошибок в минуту на всех.
    if (!(await store.allowed("panelfail", 10, Date.now()))) return json({ error: "Слишком много неверных попыток, подождите минуту" }, 429);
    return json({ error: "Неверный пароль" }, 401);
  }
  const now = Date.now();
  const from = localMidnight(now) - 6 * 86_400_000;
  const [orders, asks, misses, calls, sent] = await Promise.all([store.ordersSince(from), store.top("ask", from), store.top("miss", from), store.calls(from), store.get(store.monthKey(now))]);
  return json({
    now, ...(vonage(env) ? { webhook: origin + (await sandboxPath(env)) } : {}),      // секретный адрес только после входа
    today: stats(orders.filter((o) => o.createdAt >= localMidnight(now))), week: stats(orders), asks, misses,
    whatsapp: { sent, free: CONFIG.limits.whatsappMonthlyFree },
    calls: calls.map((c) => ({ id: c.id, note: c.note, open: !!c.open, at: c.at, channel: c.user_id.startsWith("wa:") ? "WhatsApp" : "веб-чат" })),
    orders: orders.slice(0, 50).map((o) => ({
      id: o.id, restaurant: o.restaurant, channel: o.channel, lines: o.lines, subtotal: o.subtotal, status: o.status, createdAt: o.createdAt, time: o.order.time, type: o.order.type, zone: o.order.zone,
      address: o.order.address, pay: o.order.pay, courier: o.courier, notes: o.notes,
    })),
  });
}

async function panelAction(req: Request, env: Env): Promise<Response> {
  const store = new Store(env.DB);
  await store.init();
  const stop = await guard(req, env, store);
  if (stop) return stop;
  if (!(await isManager(req, env))) return json({ error: "Нужен пароль менеджера" }, 401);
  const b = await readBody(req);
  const id = Number(b?.id);
  if (!b || !Number.isInteger(id)) return json({ error: "Неверный запрос" }, 400);
  const now = Date.now();
  if (b.action === "status") {
    const from: Partial<Record<string, OrderStatus[]>> = { accepted: ["new"], done: ["new", "accepted"], cancelled: ["new", "accepted"] };
    const allowed = from[String(b.status)];
    if (!allowed) return json({ error: "Неизвестный статус" }, 400);
    return json({ ok: await store.setStatus(id, b.status as OrderStatus, allowed) });
  }
  const call = await store.call(id);
  if (!call) return json({ error: "Обращение не найдено" }, 404);
  if (b.action === "reply" && typeof b.text === "string" && b.text.trim()) return json({ ok: await toGuest(env, store, call.user_id, b.text.trim().slice(0, 1000), now) });
  if (b.action === "resume") { await store.closeCall(id); await resumeBot(store, call.user_id, now); return json({ ok: true }); }
  return json({ error: "Неизвестное действие" }, 400);
}

/** Проверка для новичка: что уже настроено. Значения секретов не показываем, только есть или нет. */
async function health(env: Env, origin: string): Promise<Response> {
  let db = false; let box = "неизвестно"; let box2 = "не используется"; let log = {};
  try { const s = new Store(env.DB); await s.init(); await s.get("bot_off"); db = true; box = await connectSandbox(env, s, origin, Date.now());
    const second = secondBox(env); if (second) box2 = await connectSandbox(second, s, origin, Date.now());
    const [last, hooks, got, sent, fail] = await Promise.all([s.get("wa-last"), s.get("wa-hook"), s.get("wa-in"), s.get(s.monthKey(Date.now())), s.get("wa-fail")]);
    log = { "последнее событие": last ? `${Math.round((Date.now() - Number(last)) / 60_000)} мин назад` : "неизвестно", "пришло событий": hooks, "сообщений гостей": got, "ответов за месяц": sent, "код последней ошибки": fail || "нет" };
  } catch (e) { console.error("База недоступна:", (e as Error).message.slice(0, 100)); }
  const has = (x?: string) => !!x?.trim();
  return json({
    "меню": `${MENU.length} блюд, ${RESTAURANTS.length} ресторанов, обновлено ${UPDATED}`, "база D1": db, "ИИ": !!env.AI, "песочница 360dialog": box, "второй телефон": box2, "песочница Vonage": vonage(env) ? "ключи добавлены" : "не используется",
    "WhatsApp": log,
    "секреты": { WHATSAPP_TOKEN: has(env.WHATSAPP_TOKEN), APP_SECRET: has(env.APP_SECRET), VERIFY_TOKEN: has(env.VERIFY_TOKEN), PHONE_NUMBER_ID: has(env.PHONE_NUMBER_ID), MANAGER_PHONE: has(env.MANAGER_PHONE), D360_API_KEY: has(env.D360_API_KEY), D360_API_KEY_2: has(env.D360_API_KEY_2), VONAGE_API_KEY: has(env.VONAGE_API_KEY), VONAGE_API_SECRET: has(env.VONAGE_API_SECRET), PANEL_KEY: has(env.PANEL_KEY) },
  });
}
