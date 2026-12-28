// Официальный WhatsApp Cloud API от Meta: проверка подписи, разбор входящих, отправка ответов.
import { CONFIG } from "./config.ts";
import type { Env } from "./env.ts";
import type { Store } from "./store.ts";
import type { Reply } from "./types.ts";
import { toVonage, vonage, vonageAuth, VONAGE_URL } from "./vonage.ts";

export interface Incoming { id: string; from: string; at: number; text: string; button?: string; media?: boolean }

/** Meta один раз проверяет адрес webhook: присылает наш же секретный токен и число, число надо вернуть. */
export function verifyWebhook(url: URL, env: Env): Response {
  const q = url.searchParams;
  const ok = !!env.VERIFY_TOKEN && q.get("hub.mode") === "subscribe" && q.get("hub.verify_token") === env.VERIFY_TOKEN;
  return ok ? new Response(q.get("hub.challenge") ?? "") : new Response("Forbidden", { status: 403 });
}

/** Подпись X-Hub-Signature-256 доказывает, что сообщение прислала Meta, а не посторонний. */
export async function validSignature(raw: ArrayBuffer, header: string | null, secret: string | undefined): Promise<boolean> {
  const hex = header?.match(/^sha256=([0-9a-f]{64})$/i)?.[1];
  if (!hex || !secret) return false;
  const sig = Uint8Array.from(hex.match(/../g)!, (x) => parseInt(x, 16));
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  return crypto.subtle.verify("HMAC", key, sig, raw);      // сравнение за постоянное время
}

// ── Запасной путь: песочница 360dialog. Формат сообщений тот же, что у Meta, отличаются адрес и ключ. ──
const D360 = "https://waba-sandbox.360dialog.io/v1";
/** Ключ приходит внутри фразы «Your new api-key is: "…"», поэтому достаём его, даже если вставлено всё сообщение или кавычки. */
export const sandboxKey = (env: Env) => env.D360_API_KEY?.match(/[\w+/=-]{10,}/)?.[0] ?? env.D360_API_KEY?.trim() ?? "";
/** Работаем через песочницу (Vonage или 360dialog), а не через номер Meta. */
export const sandbox = (env: Env) => vonage(env) || !!sandboxKey(env);

/** Настройки для второго телефона: всё то же, но ключ другой. */
export const secondBox = (env: Env): Env | undefined => (env.D360_API_KEY_2?.trim() && !vonage(env) ? { ...env, D360_API_KEY: env.D360_API_KEY_2, SECOND: true } : undefined);

/** Подпись песочниц не проверяем, вместо неё адрес webhook содержит секретный хвост. Он получается из ключа. */
export async function sandboxPath(env: Env): Promise<string | undefined> {
  if (!sandbox(env)) return undefined;
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("mk-webhook:" + (vonage(env) ? "vonage:" + env.VONAGE_API_SECRET!.trim() : sandboxKey(env))));
  return "/webhook/" + [...new Uint8Array(d).slice(0, 20)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/** Сообщает песочнице адрес бота. Если сообщений давно нет, повторяет: песочница могла забыть адрес или сменить ключ. Возвращает понятный статус для /api/health. */
export async function connectSandbox(env: Env, store: Store, origin: string, now: number): Promise<string> {
  const path = await sandboxPath(env);
  if (!path || vonage(env)) return "не используется";
  if (now - Number((await store.get("last:" + path.slice(-12))) ?? 0) < 600_000) return "подключена";
  if (!(await store.allowed("sandbox", 6, now))) return "подождите минуту и обновите страницу";
  const res = await fetch(D360 + "/configs/webhook", {
    method: "POST", headers: { "D360-API-KEY": sandboxKey(env), "content-type": "application/json" },
    body: JSON.stringify({ url: origin + path }), signal: AbortSignal.timeout(8000),
  }).catch(() => undefined);
  if (!res?.ok) return res?.status === 401 ? `ключ D360_API_KEY${env.SECOND ? "_2" : ""} не подошёл, в нём ${sandboxKey(env).length} знаков` : `не подключилась, код ${res?.status ?? "нет связи"}`;
  return "подключена, адрес бота передан заново";
}

/** Meta принимает сообщение сразу, а об отказе сообщает позже. Возвращает коды таких отказов для журнала. */
export function failures(body: unknown): number[] {
  return ((body as any)?.entry ?? []).flatMap((e: any) => e?.changes ?? []).flatMap((c: any) => c?.value?.statuses ?? [])
    .filter((s: any) => s?.status === "failed").map((s: any) => Number(s.errors?.[0]?.code) || 0);
}

/** Номер телефона или id гостя, который скрыл свой номер (у Meta он вида KZ.123…). */
const PHONE = /^\d{6,20}$/;
const USER_ID = /^[A-Z]{2}\.[\w.]{1,128}$/;

/** Достаёт сообщения гостей. Статусы доставки, реакции и чужие номера пропускает. */
export function parseIncoming(body: unknown, phoneNumberId: string | undefined): Incoming[] {
  const out: Incoming[] = [];
  // Обычно сообщения лежат в entry → changes, а в старом формате 360dialog прямо в корне.
  const entries = (body as any)?.entry ?? (Array.isArray((body as any)?.messages) ? [{ changes: [{ field: "messages", value: body }] }] : []);
  for (const entry of entries) {
    for (const change of entry?.changes ?? []) {
      const v = change?.value;
      if (change?.field !== "messages" || !Array.isArray(v?.messages)) continue;
      if (phoneNumberId && v.metadata?.phone_number_id !== phoneNumberId) continue;
      for (const m of v.messages) {
        const from = m?.from ?? m?.from_user_id;
        if (typeof m?.id !== "string" || typeof from !== "string" || !(PHONE.test(from) || USER_ID.test(from))) continue;
        const base = { id: m.id, from, at: Number(m.timestamp) * 1000 || 0 };
        if (m.type === "text") out.push({ ...base, text: String(m.text?.body ?? "") });
        else if (m.type === "interactive") {
          const r = m.interactive?.button_reply ?? m.interactive?.list_reply;
          if (r?.id) out.push({ ...base, text: String(r.title ?? ""), button: String(r.id) });
        } else if (["audio", "image", "video", "document", "sticker", "location", "contacts"].includes(m.type)) out.push({ ...base, text: "", media: true });
      }
    }
  }
  return out;
}

const cut = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

/** Один ответ бота превращает в одно сообщение WhatsApp: текст вместе с кнопками, чтобы не тратить лимит. */
export function toWhatsApp(to: string, r: Reply): Record<string, unknown>[] {
  const base = { messaging_product: "whatsapp", recipient_type: "individual", ...(USER_ID.test(to) ? { recipient: to } : { to }) };
  const text = (body: string) => ({ ...base, type: "text", text: { body: cut(body, 4096), preview_url: false } });
  if (!r.buttons?.length) return [text(r.text)];
  // У сообщения с кнопками текст до 1024 знаков. Длинный список блюд отправляем отдельно.
  const out: Record<string, unknown>[] = [];
  let body = r.text;
  if (body.length > 1024) {
    const at = body.lastIndexOf("\n");
    out.push(text(body.slice(0, at)));
    body = cut(body.slice(at + 1), 1024);
  }
  if (r.list || r.buttons.length > 3) {
    out.push({ ...base, type: "interactive", interactive: {
      type: "list", body: { text: body },
      action: { button: cut(r.list ?? "Выбрать", 20), sections: [{ rows: r.buttons.slice(0, 10).map((b) => ({ id: b.id.slice(0, 200), title: cut(b.title, 24), ...(b.desc ? { description: cut(b.desc, 72) } : {}) })) }] },
    } });
  } else {
    out.push({ ...base, type: "interactive", interactive: {
      type: "button", body: { text: body },
      action: { buttons: r.buttons.map((b) => ({ type: "reply", reply: { id: b.id.slice(0, 256), title: cut(b.title, 20) } })) },
    } });
  }
  return out;
}

async function post(env: Env, payload: Record<string, unknown>): Promise<{ ok: boolean; code: number }> {
  const viaVonage = vonage(env);
  const [url, auth]: [string, Record<string, string>] = viaVonage ? [VONAGE_URL, { authorization: vonageAuth(env) }] : sandbox(env)
    ? [D360 + "/messages", { "D360-API-KEY": sandboxKey(env) }]
    : [`https://graph.facebook.com/${CONFIG.graphVersion}/${env.PHONE_NUMBER_ID}/messages`, { authorization: `Bearer ${env.WHATSAPP_TOKEN}` }];
  const res = await fetch(url, {
    method: "POST", headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify(viaVonage ? toVonage(payload, env) : payload), signal: AbortSignal.timeout(8000),
  });
  if (res.ok) return { ok: true, code: 0 };
  const code = ((await res.json().catch(() => ({}))) as { error?: { code?: number } }).error?.code ?? res.status;
  return { ok: false, code };
}

/** Отправляет ответ и считает сообщения за месяц. Возвращает false, если Meta не приняла. */
export async function send(env: Env, store: Store, to: string, r: Reply, now: number): Promise<boolean> {
  if (!sandbox(env) && (!env.WHATSAPP_TOKEN || !env.PHONE_NUMBER_ID)) { console.warn("WhatsApp не настроен: нет токена или номера"); return false; }
  for (const [i, payload] of toWhatsApp(to, r).entries()) {
    if (i && vonage(env)) await new Promise((ok) => setTimeout(ok, 1100));      // Vonage: не чаще одного сообщения в секунду
    let res = await post(env, payload).catch(() => ({ ok: false, code: -1 }));
    // У тестового номера казахстанские получатели иногда записаны в формате 787… вместо 77…
    if (res.code === 131030 && /^77\d{9}$/.test(to)) res = await post(env, { ...payload, to: "78" + to.slice(1) }).catch(() => res);
    // Временный сбой Meta: одна повторная попытка.
    if (!res.ok && [-1, 1, 2, 500, 502, 503, 130429, 131000, 131016, 131056].includes(res.code)) { await new Promise((ok) => setTimeout(ok, 1500)); res = await post(env, payload).catch(() => res); }
    if (!res.ok) { console.error("WhatsApp отклонил сообщение, код", res.code); await store.set("wa-fail", res.code); return false; }      // без номера и текста
    const n = await store.count(store.monthKey(now));
    if (n === CONFIG.limits.whatsappMonthlyWarn && !sandbox(env) && env.MANAGER_PHONE && to !== phone(env.MANAGER_PHONE)) {
      await send(env, store, phone(env.MANAGER_PHONE), { text: `Внимание: за месяц отправлено ${n} сообщений WhatsApp. Бесплатно ${CONFIG.limits.whatsappMonthlyFree}, дальше Meta берёт плату.` }, now);
    }
  }
  return true;
}

/** Приводит номер к виду Meta: только цифры, Казахстан с 7. */
export function phone(s: string): string {
  const d = s.replace(/\D/g, "");
  if (/^8\d{10}$/.test(d)) return "7" + d.slice(1);
  if (/^787\d{9}$/.test(d)) return "7" + d.slice(2);
  return d;
}
