// Официальный WhatsApp Cloud API от Meta: проверка подписи, разбор входящих, отправка ответов.
import { CONFIG } from "./config.ts";
import type { Env } from "./env.ts";
import type { Store } from "./store.ts";
import type { Reply } from "./types.ts";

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

/** Достаёт сообщения гостей. Статусы доставки, реакции и чужие номера пропускает. */
export function parseIncoming(body: unknown, phoneNumberId: string | undefined): Incoming[] {
  const out: Incoming[] = [];
  for (const entry of (body as any)?.entry ?? []) {
    for (const change of entry?.changes ?? []) {
      const v = change?.value;
      if (change?.field !== "messages" || !Array.isArray(v?.messages)) continue;
      if (phoneNumberId && v.metadata?.phone_number_id !== phoneNumberId) continue;
      for (const m of v.messages) {
        if (typeof m?.id !== "string" || typeof m?.from !== "string" || !/^\d{6,20}$/.test(m.from)) continue;
        const base = { id: m.id, from: m.from, at: Number(m.timestamp) * 1000 || 0 };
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
  const base = { messaging_product: "whatsapp", recipient_type: "individual", to };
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
  const res = await fetch(`https://graph.facebook.com/${CONFIG.graphVersion}/${env.PHONE_NUMBER_ID}/messages`, {
    method: "POST", headers: { authorization: `Bearer ${env.WHATSAPP_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify(payload), signal: AbortSignal.timeout(8000),
  });
  if (res.ok) return { ok: true, code: 0 };
  const code = ((await res.json().catch(() => ({}))) as { error?: { code?: number } }).error?.code ?? res.status;
  return { ok: false, code };
}

/** Отправляет ответ и считает сообщения за месяц. Возвращает false, если Meta не приняла. */
export async function send(env: Env, store: Store, to: string, r: Reply, now: number): Promise<boolean> {
  if (!env.WHATSAPP_TOKEN || !env.PHONE_NUMBER_ID) { console.warn("WhatsApp не настроен: нет токена или номера"); return false; }
  for (const payload of toWhatsApp(to, r)) {
    let res = await post(env, payload).catch(() => ({ ok: false, code: -1 }));
    // У тестового номера казахстанские получатели иногда записаны в формате 787… вместо 77…
    if (res.code === 131030 && /^77\d{9}$/.test(to)) res = await post(env, { ...payload, to: "78" + to.slice(1) }).catch(() => res);
    // Временный сбой Meta: одна повторная попытка.
    if (!res.ok && [-1, 1, 2, 500, 502, 503, 130429, 131000, 131016, 131056].includes(res.code)) { await new Promise((ok) => setTimeout(ok, 1500)); res = await post(env, payload).catch(() => res); }
    if (!res.ok) { console.error("WhatsApp отклонил сообщение, код", res.code); return false; }      // без номера и текста
    const n = await store.count(store.monthKey(now));
    if (n === CONFIG.limits.whatsappMonthlyWarn && env.MANAGER_PHONE && to !== phone(env.MANAGER_PHONE)) {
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
