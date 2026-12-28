// Проверки сервера: подпись Meta, повторы, база, команды менеджера, панель.
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { beforeEach, test } from "node:test";
import { verify } from "../src/ai.ts";
import type { Env } from "../src/env.ts";
import app from "../src/index.ts";
import { SCHEMA, Store } from "../src/store.ts";
import { phone, sandboxKey, sandboxPath, secondBox, toWhatsApp } from "../src/whatsapp.ts";
import { fromVonage } from "../src/vonage.ts";
import { fakeD1 } from "./d1.ts";

const GUEST = "77010000001"; const BOSS = "77020000002";
let env: Env; let sent: any[]; let waits: Promise<unknown>[];
const ctx = { waitUntil: (p: Promise<unknown>) => { waits.push(p); }, passThroughOnException() {} } as unknown as ExecutionContext;

const db = fakeD1();                       // одна база на все тесты, гостей делаем разных
await new Store(db).init();
beforeEach(() => {
  sent = []; waits = [];
  env = { DB: db, APP_SECRET: "s3cret", VERIFY_TOKEN: "verify", WHATSAPP_TOKEN: "test", PHONE_NUMBER_ID: "111", MANAGER_PHONE: "8 702 000 00 02", PANEL_KEY: "panel-key-1" };
  globalThis.fetch = (async (_u: string, o: RequestInit) => { sent.push(JSON.parse(String(o.body))); return new Response("{}"); }) as typeof fetch;
});
const call = (path: string, o: RequestInit = {}) => app.fetch!(new Request("https://bot.test" + path, o) as any, env, ctx) as Promise<Response>;

let n = 0;
async function wa(from: string, text: string, o: { id?: string; secret?: string; button?: string; ts?: number; number?: string } = {}) {
  const message = { id: o.id ?? "wamid." + ++n, from, timestamp: String(Math.floor((o.ts ?? Date.now()) / 1000)), ...(o.button ? { type: "interactive", interactive: { type: "button_reply", button_reply: { id: o.button, title: text } } } : { type: "text", text: { body: text } }) };
  const body = JSON.stringify({ object: "whatsapp_business_account", entry: [{ changes: [{ field: "messages", value: { metadata: { phone_number_id: o.number ?? "111" }, messages: [message] } }] }] });
  const sig = createHmac("sha256", o.secret ?? "s3cret").update(body).digest("hex");
  const res = await call("/webhook", { method: "POST", body, headers: { "x-hub-signature-256": "sha256=" + sig } });
  await Promise.all(waits.splice(0));
  return res;
}
const texts = (to = GUEST) => sent.filter((x) => x.to === to).map((x) => x.text?.body ?? x.interactive.body.text);
const web = async (sid: string, body: object) => (await call("/api/chat", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sid, ...body }) })).json() as Promise<any>;
const panel = async (body?: object, key?: string) => { const r = await call("/api/panel", { method: body ? "POST" : "GET", headers: { "content-type": "application/json", ...(key ? { "x-panel-key": key } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) }); return { status: r.status, data: await r.json() as any }; };

test("schema.sql совпадает с таблицами в коде", () => {
  const clean = (s: string) => s.replace(/--.*$/gm, "").replace(/\s+/g, " ").replace(/\( /g, "(").replace(/ \)/g, ")").trim();
  assert.equal(clean(readFileSync("schema.sql", "utf8")), clean(SCHEMA.join(";\n") + ";"));
});

test("проверка webhook: верный токен возвращает число, неверный получает 403", async () => {
  assert.equal(await (await call("/webhook?hub.mode=subscribe&hub.verify_token=verify&hub.challenge=42")).text(), "42");
  assert.equal((await call("/webhook?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=42")).status, 403);
  env.VERIFY_TOKEN = undefined;
  assert.equal((await call("/webhook?hub.mode=subscribe&hub.challenge=42")).status, 403);
});

test("чужая подпись, её отсутствие или пустой секрет: 403 и никакого ответа", async () => {
  assert.equal((await wa(GUEST, "плов", { secret: "other" })).status, 403);
  assert.equal((await call("/webhook", { method: "POST", body: "{}" })).status, 403);
  env.APP_SECRET = undefined; assert.equal((await wa(GUEST, "плов")).status, 403);
  assert.equal(sent.length, 0);
});

test("одно сообщение: один ответ, даже если Meta прислала его трижды", async () => {
  for (let i = 0; i < 3; i++) assert.equal((await wa(GUEST, "плов на двоих", { id: "wamid.same" })).status, 200);
  assert.equal(texts().length, 1); assert.match(texts()[0], /Плов чайханский ×2/);
});

test("старые сообщения и чужой номер пропускаем", async () => {
  await wa(GUEST, "плов", { ts: Date.now() - 7_200_000 }); await wa(GUEST, "плов", { number: "999" });
  assert.equal(sent.length, 0);
});

test("заказ из WhatsApp приходит менеджеру один раз", async () => {
  const from = "77010000011";
  for (const x of ["плов на одного", "да", "нет", "самовывоз", "завтра в 15:00", "каспи"]) await wa(from, x);
  await wa(from, "Подтвердить", { button: "confirm" }); await wa(from, "Подтвердить", { button: "confirm" });
  const toBoss = texts(BOSS).filter((x) => /^Заказ №\d+, AFSONA \(WhatsApp\)/.test(x));
  assert.equal(toBoss.length, 1); assert.match(toBoss[0], /Плов чайханский, 3 390 ₸/);
});

test("команды менеджера работают только с его номера", async () => {
  await wa(BOSS, "заявки"); assert.match(texts(BOSS)[0], /Заказы за сегодня|заказов пока нет/);
  await wa(BOSS, "статистика"); assert.match(texts(BOSS)[1], /средний чек/);
  await wa("77010000012", "бот выкл"); assert.equal(await new Store(db).get("bot_off"), 0);
  await wa(BOSS, "бот выкл"); sent = []; await wa("77010000012", "плов"); assert.equal(texts("77010000012").length, 0);
  await wa(BOSS, "бот вкл"); await wa("77010000012", "плов"); assert.equal(texts("77010000012").length, 1);
});

test("вызов менеджера: ответ доходит гостю, бот возвращается", async () => {
  const from = "77010000013";
  await wa(from, "позовите менеджера");
  const code = texts(BOSS).join().match(/код (\d+)/)![1];
  sent = []; await wa(from, "вы тут?"); assert.equal(texts(from).length, 0); assert.match(texts(BOSS)[0], /вы тут/);
  await wa(BOSS, `ответ ${code} Здравствуйте, слушаю`); assert.deepEqual(texts(from), ["Здравствуйте, слушаю"]);
  await wa(BOSS, `вернуть ${code}`); sent = []; await wa(from, "плов"); assert.equal(texts(from).length, 1);
});

test("веб-чат отвечает так же и видит ответы менеджера", async () => {
  const sid = randomUUID();
  assert.match((await web(sid, { text: "плов на двоих" })).replies[0].text, /Плов чайханский ×2/);
  await web(sid, { button: "manager" });
  const { data } = await panel(undefined, "panel-key-1");
  const c = data.calls.find((x: any) => x.open && x.channel === "веб-чат");
  assert.equal((await panel({ action: "reply", id: c.id, text: "Привет из панели" }, "panel-key-1")).data.ok, true);
  const poll = async () => (await (await call("/api/poll", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sid }) })).json() as any).messages;
  assert.deepEqual(await poll(), ["Привет из панели"]); assert.deepEqual(await poll(), []);
});

test("панель без пароля и с неверным паролем не отдаёт ничего", async () => {
  const sid = randomUUID();
  for (const text of ["плов на одного", "да", "нет", "доставка", "в городе", "Секретная 77", "завтра в 15:00", "каспи", "да"]) await web(sid, { text });
  const open = await panel(); assert.equal(open.status, 401); assert.deepEqual(Object.keys(open.data), ["error"]);
  const full = await panel(undefined, "panel-key-1"); assert.match(JSON.stringify(full.data), /Секретная 77/);
  assert.equal((await panel(undefined, "wrong-key-1")).status, 401);
  const id = full.data.orders[0].id;
  assert.equal((await panel({ action: "status", id, status: "accepted" })).status, 401);
  assert.equal((await panel({ action: "status", id, status: "accepted" }, "panel-key-1")).data.ok, true);
  assert.match((await web(sid, { text: "где мой заказ" })).replies[0].text, /принят/);
  assert.match((await web(sid, { text: "отмени заказ" })).replies[0].text, /уже/);
});

test("удаление данных стирает переписку и адрес", async () => {
  const sid = randomUUID();
  for (const text of ["плов на одного", "да", "нет", "доставка", "в городе", "Стёртая 5", "завтра в 15:00", "каспи", "да", "удалить мои данные"]) await web(sid, { text });
  const left = await db.prepare("SELECT (SELECT COUNT(*) FROM sessions WHERE user_id = ?1) + (SELECT COUNT(*) FROM orders WHERE user_id = ?1 OR details LIKE '%Стёртая%') AS n").bind("web:" + sid).first<{ n: number }>();
  assert.equal(left!.n, 0);
});

test("параллельные сообщения не теряются и не дают двойной заказ", async () => {
  const sid = randomUUID();
  for (const text of ["плов на одного", "да", "нет", "самовывоз", "завтра в 15:00", "каспи"]) await web(sid, { text });
  await Promise.all([1, 2, 3].map(() => web(sid, { button: "confirm" })));
  const r = await db.prepare("SELECT COUNT(*) AS n FROM orders WHERE user_id = ?").bind("web:" + sid).first<{ n: number }>();
  assert.equal(r!.n, 1);
});

test("плохие запросы веб-чата и лимит частоты", async () => {
  assert.equal((await call("/api/chat", { method: "POST", headers: { "content-type": "application/json" }, body: "{" })).status, 400);
  assert.equal((await call("/api/chat", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sid: "wa:7701" }) })).status, 400);
  const sid = randomUUID(); let last: any;
  for (let i = 0; i < 40; i++) last = await web(sid, { text: "привет" });
  assert.match(last.replies[0].text, /Слишком много/);
});

test("предупреждение менеджеру на 800-м сообщении", async () => {
  const s = new Store(db); await s.set(s.monthKey(Date.now()), 799);
  await wa("77010000014", "плов"); assert.match(texts(BOSS).join(), /800 сообщений/);
});

test("длинный ответ с кнопками делится, номер приводится к виду Meta", () => {
  const long = Array.from({ length: 40 }, (_, i) => `• Блюдо номер ${i}, 1 000 ₸`).join("\n") + "\nОформляем?";
  const out = toWhatsApp(GUEST, { text: long, buttons: [{ id: "a", title: "Да" }] }) as any[];
  assert.equal(out.length, 2); assert.ok(out[1].interactive.body.text.length <= 1024);
  assert.equal(phone("+7 701 000 00 01"), GUEST); assert.equal(phone("8 701 000 00 01"), GUEST);
});

test("ответ ИИ проверяется: выдуманное отбрасываем", () => {
  const v = verify({ intent: "order", cuisine: "asian", people: 7, budget: 9999, dish: "лобстер", restaurant: "Friday", spicy: false }, "хочу что-то восточное на 3000");
  assert.deepEqual(v, { intent: "order", req: { cuisine: "asian" }, dish: undefined });
});

test("песочница 360dialog: подключается сама, отвечает гостю, менеджеру не пишет", async () => {
  env.D360_API_KEY = "sandbox-key"; env.WHATSAPP_TOKEN = undefined; env.PHONE_NUMBER_ID = undefined;
  const calls: { url: string; key: string | null; body: any }[] = [];
  globalThis.fetch = (async (u: string, o: RequestInit) => { calls.push({ url: String(u), key: new Headers(o.headers).get("d360-api-key"), body: JSON.parse(String(o.body)) }); return new Response("{}", { status: 201 }); }) as typeof fetch;
  const path = (await sandboxPath(env))!;
  for (let i = 0; i < 2; i++) assert.match(((await (await call("/api/health")).json()) as any)["песочница 360dialog"], /^подключена, адрес/);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], { url: "https://waba-sandbox.360dialog.io/v1/configs/webhook", key: "sandbox-key", body: { url: "https://bot.test" + path } });
  calls.length = 0;
  const post = async (to: string, who: object, text: string) => {
    const message = { id: "wamid.s" + ++n, ...who, timestamp: String(Math.floor(Date.now() / 1000)), type: "text", text: { body: text } };
    const r = await call(to, { method: "POST", body: JSON.stringify({ entry: [{ changes: [{ field: "messages", value: { messages: [message] } }] }] }) });
    await Promise.all(waits.splice(0)); return r.status;
  };
  assert.equal(await post("/webhook/" + "0".repeat(40), { from: "77010000021" }, "плов"), 403);
  assert.equal(await post("/webhook", { from: "77010000021" }, "плов"), 403);
  assert.equal(calls.length, 0);
  for (const x of ["плов на одного", "да", "нет", "самовывоз", "завтра в 15:00", "каспи", "да"]) assert.equal(await post(path, { from: "77010000021" }, x), 200);
  assert.equal(calls.length, 7); assert.ok(calls.every((c) => c.body.to === "77010000021" && c.url.endsWith("/v1/messages") && c.key === "sandbox-key"));
  await post(path, { from_user_id: "KZ.12345" }, "плов");
  assert.equal(calls.at(-1)!.body.recipient, "KZ.12345"); assert.equal(calls.at(-1)!.body.to, undefined);
  const old = await call(path, { method: "POST", body: JSON.stringify({ messages: [{ id: "wamid.old", from: "77010000022", timestamp: String(Math.floor(Date.now() / 1000)), type: "text", text: { body: "плов" } }] }) });
  await Promise.all(waits.splice(0)); assert.equal(old.status, 200); assert.equal(calls.at(-1)!.body.to, "77010000022");
  const before = calls.length; const health = (await (await call("/api/health")).json()) as any;
  assert.equal(calls.length, before); assert.ok(health.WhatsApp["сообщений гостей"] >= 9);
  env.D360_API_KEY = undefined; assert.equal(await post(path, { from: "77010000021" }, "плов"), 403);
});

test("второй телефон песочницы: свой адрес и свой ключ, ответ менеджера уходит туда же", async () => {
  Object.assign(env, { D360_API_KEY: "first-key-123", D360_API_KEY_2: "second-key-456" });
  const calls: { url: string; key: string | null; body: any }[] = [];
  globalThis.fetch = (async (u: string, o: RequestInit) => { calls.push({ url: String(u), key: new Headers(o.headers).get("d360-api-key"), body: JSON.parse(String(o.body)) }); return new Response("{}", { status: 201 }); }) as typeof fetch;
  assert.match(((await (await call("/api/health")).json()) as any)["второй телефон"], /^подключена/);
  assert.deepEqual(calls.map((c) => c.key), ["first-key-123", "second-key-456"]);
  const [one, two] = [(await sandboxPath(env))!, (await sandboxPath(secondBox(env)!))!]; assert.notEqual(one, two);
  const post = async (to: string, from: string, text: string) => {
    calls.length = 0;
    const r = await call(to, { method: "POST", body: JSON.stringify({ entry: [{ changes: [{ field: "messages", value: { messages: [{ id: "wamid.b" + ++n, from, timestamp: String(Math.floor(Date.now() / 1000)), type: "text", text: { body: text } }] } }] }] }) });
    await Promise.all(waits.splice(0)); return r.status;
  };
  assert.equal(await post(one, "77010000041", "плов"), 200); assert.deepEqual(calls.map((c) => [c.key, c.body.to]), [["first-key-123", "77010000041"]]);
  assert.equal(await post(two, "77010000042", "плов"), 200); assert.deepEqual(calls.map((c) => [c.key, c.body.to]), [["second-key-456", "77010000042"]]);
  await post(two, "77010000042", "позовите менеджера");
  const id = (await panel(undefined, "panel-key-1")).data.calls.find((x: any) => x.open && x.channel === "WhatsApp").id;
  calls.length = 0; await panel({ action: "reply", id, text: "Здравствуйте" }, "panel-key-1");
  assert.deepEqual(calls.map((c) => [c.key, c.body.to]), [["second-key-456", "77010000042"]]);
  await post(two, "77010000042", "удалить мои данные");
  assert.equal(await new Store(db).get("box2:wa:77010000042"), 0);
});

test("ключ песочницы достаётся из кавычек и целого сообщения", () => {
  const key = (v: string) => sandboxKey({ D360_API_KEY: v } as Env);
  for (const v of ["AbC123xyz_sandbox", ' "AbC123xyz_sandbox". ', 'Your new api-key is: "AbC123xyz_sandbox". Your business-scoped user id is: "KZ.123456789012".']) assert.equal(key(v), "AbC123xyz_sandbox");
  assert.equal(key(""), "");
});

test("песочница Vonage: секретный адрес виден только в панели, заказ проходит, кнопки работают", async () => {
  Object.assign(env, { VONAGE_API_KEY: "vk", VONAGE_API_SECRET: "vs", D360_API_KEY: "old-key-12345" });
  const calls: { url: string; auth: string | null; body: any }[] = [];
  globalThis.fetch = (async (u: string, o: RequestInit) => { calls.push({ url: String(u), auth: new Headers(o.headers).get("authorization"), body: JSON.parse(String(o.body)) }); return new Response("{}", { status: 202 }); }) as typeof fetch;
  assert.doesNotMatch(await (await call("/api/health")).text(), /webhook/); assert.equal(calls.length, 0);
  assert.equal((await panel()).data.webhook, undefined);
  const path = new URL((await panel(undefined, "panel-key-1")).data.webhook).pathname;
  const post = async (to: string, body: object) => {
    const r = await call(to, { method: "POST", body: JSON.stringify({ to: "14157386102", from: "77010000031", channel: "whatsapp", message_uuid: randomUUID(), timestamp: new Date().toISOString(), ...body }) });
    await Promise.all(waits.splice(0)); return r.status;
  };
  assert.equal(await post("/webhook/" + "0".repeat(40), { message_type: "text", text: "плов" }), 403);
  for (const text of ["плов на одного", "да", "нет", "самовывоз", "завтра в 15:00", "каспи"]) assert.equal(await post(path, { message_type: "text", text }), 200);
  await post(path, { message_type: "reply", reply: { id: "confirm", title: "Подтвердить" } });
  await post(path, { status: "delivered" });
  assert.equal(calls.length, 7); assert.match(JSON.stringify(calls.at(-1)!.body), /Заказ №|заказ/i);
  assert.ok(calls.every((c) => c.url === "https://messages-sandbox.nexmo.com/v1/messages" && c.auth === "Basic " + btoa("vk:vs") && c.body.from === "14157386102" && c.body.to === "77010000031"));
  const custom = calls.find((c) => c.body.message_type === "custom")!.body.custom; assert.equal(custom.type, "interactive"); assert.ok(custom.interactive.action);
  assert.equal(fromVonage({ message_uuid: "x", from: { type: "whatsapp", number: "77010000031" }, message: { content: { type: "text", text: "плов" } } })[0].text, "плов");
});
