// Второй запасной путь: песочница Vonage. Её формат отличается от Meta, здесь только перевод туда и обратно.
import type { Env } from "./env.ts";
import type { Incoming } from "./whatsapp.ts";

export const VONAGE_URL = "https://messages-sandbox.nexmo.com/v1/messages";
const SANDBOX_NUMBER = "14157386102";      // общий номер песочницы, его показывает кабинет Vonage

export const vonage = (env: Env) => !!(env.VONAGE_API_KEY?.trim() && env.VONAGE_API_SECRET?.trim());
export const vonageAuth = (env: Env) => "Basic " + btoa(`${env.VONAGE_API_KEY!.trim()}:${env.VONAGE_API_SECRET!.trim()}`);

/** Сообщение в формате Meta → в формат Vonage. */
export function toVonage(p: Record<string, unknown>, env: Env): Record<string, unknown> {
  const base = { from: env.VONAGE_NUMBER?.replace(/\D/g, "") || SANDBOX_NUMBER, to: p.to, channel: "whatsapp" };
  return p.type === "text"
    ? { ...base, message_type: "text", text: (p.text as { body: string }).body }
    : { ...base, message_type: "custom", custom: { type: "interactive", interactive: p.interactive } };
}

/** Входящее от Vonage. Статусы доставки, чужие каналы и мусор пропускаем. Понимаем и старый вид webhook (v0.1). */
export function fromVonage(body: unknown): Incoming[] {
  const b = body as any;
  const from = String(b?.from?.number ?? b?.from ?? "");
  const channel = b?.channel ?? b?.from?.type;
  const type = b?.message_type ?? b?.message?.content?.type;
  if (channel !== "whatsapp" || typeof b.message_uuid !== "string" || !/^\d{6,20}$/.test(from)) return [];
  const base = { id: b.message_uuid, from, at: Date.parse(b.timestamp) || 0 };
  if (type === "text") return [{ ...base, text: String(b.text ?? b.message?.content?.text ?? "") }];
  if (type === "reply" && b.reply?.id) return [{ ...base, text: String(b.reply.title ?? ""), button: String(b.reply.id) }];
  if (["audio", "image", "video", "file", "sticker", "location", "contact"].includes(type)) return [{ ...base, text: "", media: true }];
  return [];
}
