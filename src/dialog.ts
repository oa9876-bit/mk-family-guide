// Мозг бота: решает, что ответить на каждое сообщение. Один и тот же код для WhatsApp и веб-чата.
import type { AiResult } from "./ai.ts";
import { CONFIG, CUISINES, PLACE_ABOUT, PLACE_ALIASES } from "./config.ts";
import { allowed, canon, contains, covers, headWord, item, MENU, money, REPLACED, RESTAURANTS, search, title, total, inMenuWords, named, similarItems } from "./menu.ts";
import { cleanAddress, findPlace, fold, FOREIGN, has, ingredient, isGeneric, isStop, kindOf, parse, same, words, type Parsed } from "./nlu.ts";
import { cheapest, compose, pickUpsell, rankPlaces, smallThing } from "./picker.ts";
import { known, t } from "./texts.ts";
import { faq, gibberish, type Faq } from "./faq.ts";
import { earliest, fits, hoursText, nearest, openNow, when, type Mode } from "./time.ts";
import type { Button, Lang, Line, MenuItem, Order, Reply, Request, SavedOrder, Session } from "./types.ts";

export interface Ctx {
  now: number;
  lastOrder(): Promise<SavedOrder | undefined>;                 // последний заказ гостя
  activeOrder(): Promise<SavedOrder | undefined>;               // заказ, который ещё можно изменить
  createOrder(o: NewOrder): Promise<SavedOrder>;                // повтор с тем же draft вернёт тот же заказ
  cancelOrder(id: number): Promise<boolean>;
  moveOrder(id: number, time: number): Promise<boolean>;
  deleteUser(): Promise<void>;
  callManager(note: string): Promise<void>;
  forward(text: string): Promise<void>;
  event(kind: "ask" | "miss" | "order", value: string, place?: string): Promise<void>;
  ai?(text: string): Promise<AiResult | undefined>;
}
export type NewOrder = Pick<SavedOrder, "draft" | "restaurant" | "lines" | "subtotal" | "courier" | "order" | "notes">;
export interface Input { text: string; button?: string; media?: boolean }

export const newSession = (lang: Lang = "ru"): Session =>
  ({ lang, stage: "idle", req: { exclude: [] }, asked: [], cart: [], shown: [], order: {}, notes: [], misses: 0 });

/** Начинаем новый заказ, но помним язык и знакомство. */
function reset(s: Session) {
  const fresh = newSession(s.lang);
  for (const k of Object.keys(s) as (keyof Session)[]) if (!["lang", "greeted"].includes(k)) delete s[k];
  Object.assign(s, { ...fresh, greeted: s.greeted });
}

const btn = (s: Session, ...ids: string[]): Button[] =>
  ids.map((id) => ({ id, title: t(s.lang, "b_" + id) }));
const about = (s: Session, place: string) => PLACE_ABOUT[place]?.[s.lang] ?? RESTAURANTS.find((r) => r.name === place)?.cuisine ?? "";
const mode = (s: Session): Mode => s.order.type ?? "any";
const join = (...parts: (string | undefined | false | 0)[]) => parts.filter(Boolean).join("\n");
const label = (lang: Lang, x: string) => (known("x_" + x) ? t(lang, "x_" + x) : x);
const addNote = (s: Session, n: string) => { if (!s.notes.includes(n)) s.notes.push(n); };

export async function handle(s: Session, input: Input, ctx: Ctx): Promise<Reply[]> {
  // 1. Менеджер подключён: бот молчит, пока его не вернут или не выйдет время. Удаление данных работает всегда.
  if (s.pausedUntil) {
    const said = parse(input.text, ctx.now).intents;
    const back = input.button === "resume" || said.has("resume");
    if (back) { delete s.pausedUntil; return [{ text: t(s.lang, "resumed"), buttons: btn(s, "menu") }]; }
    if (ctx.now < s.pausedUntil && !said.has("delete")) { await ctx.forward(input.text); return []; }
    delete s.pausedUntil;
  }
  if (input.media) return [{ text: t(s.lang, "media"), buttons: btn(s, "menu", "manager") }];
  if (input.button) return onButton(s, input.button, ctx);

  const text = input.text.trim();
  if (!text) return [{ text: t(s.lang, "media") }];
  if (text.length > CONFIG.limits.maxText) return [{ text: t(s.lang, "tooLong") }];

  const p = parse(text, ctx.now);
  // Язык меняем, если фраза достаточно ясная: одно слово «доставка» ещё не повод перейти на русский.
  if (p.lang && (!s.greeted || p.lang === "kk" || words(text).length >= 3)) s.lang = p.lang;
  const first = !s.greeted;
  s.greeted = true;

  looseAddress(p);
  const out = await onText(s, p, ctx, first);
  if (out.some((r) => r.text !== t(s.lang, "fallback"))) s.misses = 0;
  return out;
}

/** «Доставка в городе, Абая 10»: улица без слова «улица». */
function looseAddress(p: Parsed) {
  if (p.address || (p.type !== "delivery" && !/(в офис|на дом|домой|уйге)/.test(p.f))) return;
  const m = p.text.match(/([А-ЯЁӘҒҚҢӨҰҮІ][а-яёәғқңөұүі]{3,}(?:\s[А-ЯЁӘҒҚҢӨҰҮІ][а-яёәғқңөұүі]+)?,?\s+\d{1,3}(?:[а-я])?(?![\d:.]))(?!\s*(?:чел|тг|тен|₸|порц|шт|мин|час))/);
  if (!m || words(m[1]).some((w) => inMenuWords(w)) || /^(Доставка|Доставьте|Привезите|Жеткізу|Заказ|Нас|Через)/.test(m[1])) return;
  p.address = cleanAddress(p.text.slice(p.text.indexOf(m[1])));
  const gone = words(p.address);
  p.content = p.content.filter((w) => !gone.includes(w)); p.phrase = p.phrase.filter((w) => !gone.includes(w));
}

// ─────────────────────────── Кнопки ───────────────────────────

async function onButton(s: Session, id: string, ctx: Ctx): Promise<Reply[]> {
  s.greeted = true;
  const [key, arg] = [id.split(":")[0], id.slice(id.indexOf(":") + 1)];
  switch (key) {
    case "checkout": return s.cart.length ? accept(s, ctx) : [askSomething(s, ctx)];
    case "more": return s.cart.length ? another(s, ctx) : [askSomething(s, ctx)];
    case "manager": return manager(s, ctx, "");
    case "resume": return [{ text: t(s.lang, "resumed"), buttons: btn(s, "menu") }];
    case "menu": return [menuReply(s)];
    case "new": reset(s); return [askSomething(s, ctx)];
    case "idea": case "any": s.asked.push("people", "budget", "spicy", "what"); s.req.people ??= 1; return suggest(s, ctx);
    case "repeat": return repeat(s, ctx);
    case "add": if (s.stage === "upsell" && s.upsell && !s.upsell.done) return upsellAnswer(s, true, ctx); break;
    case "no": if (s.stage === "upsell") return upsellAnswer(s, false, ctx); break;
    case "not_hot": s.req.spicy = false; s.asked.push("spicy"); return s.req.people ? suggest(s, ctx) : [ask(s, "askPeople", "people2")];
    case "hot": s.asked.push("spicy"); return s.req.people ? suggest(s, ctx) : [ask(s, "askPeople", "people2")];
    case "rest": {
      if (!PLACE_ALIASES[arg]) break;
      const keep = s.req;
      if (s.stage !== "ask") reset(s);
      s.req = { exclude: keep.exclude, spicy: keep.spicy, people: keep.people, budget: keep.budget, restaurant: arg };
      return suggest(s, ctx);
    }
    case "confirm": if (s.stage === "confirm") return confirm(s, ctx); break;
    case "edit": if (s.cart.length) return [{ text: t(s.lang, "editAsk"), buttons: btn(s, "delivery", "pickup", "cancel") }]; break;
    case "cancel": return cancel(s, ctx);
    case "move": return startMove(s, ctx);
  }
  if (s.cart.length && s.stage !== "offer" || s.moving) {
    if (key === "delivery" || key === "pickup") { setType(s, key); return next(s, ctx); }
    if (key === "city" || key === "suburb") { s.order.type = "delivery"; s.order.zone = key; return next(s, ctx); }
    if (key === "branch") { s.order.branch = Number(arg) || 0; return next(s, ctx); }
    if (key === "pay" && CONFIG.payments.some((x) => x.id === arg)) { s.order.pay = arg; return next(s, ctx); }
    if (key === "asap") return s.moving ? doMove(s, ctx, undefined) : takeTime(s, undefined, ctx);
    if (key === "ok_time" && s.offerTime) return s.moving ? doMove(s, ctx, s.offerTime) : takeTime(s, s.offerTime, ctx);
  }
  // Старая кнопка из прошлого заказа: показываем, на чём остановились.
  return s.cart.length ? resumeStage(s, ctx) : [askSomething(s, ctx)];
}

// ─────────────────────────── Текст ───────────────────────────

async function onText(s: Session, p: Parsed, ctx: Ctx, first: boolean): Promise<Reply[]> {
  const I = p.intents;
  const L = s.lang;
  const waitingAddress = s.stage === "details" && s.wait === "address";

  if (I.has("delete")) { await ctx.deleteUser(); reset(s); s.greeted = false; return [{ text: t(L, "deleted") }]; }
  if (I.has("resume")) return [{ text: t(L, "resumed"), buttons: btn(s, "menu") }];
  if (I.has("manager")) return manager(s, ctx, p.text);

  // Попытки сломать бота или выпросить скидку: цена и роль не меняются.
  if (I.has("hack") || I.has("discount")) {
    const say = t(L, I.has("discount") ? "noDiscount" : "noHack");
    const useful = !I.has("hack") && (p.req.cuisine || p.req.people || p.content.some((w) => inMenuWords(w)));
    if (useful) { const r = await onOrderText(s, p, ctx); r[0].text = join(say, r[0].text); return r; }
    if (s.cart.length) { const r = await resumeStage(s, ctx); r[0].text = join(say, r[0].text); return r; }
    return [{ text: say + " " + t(L, "helpPick"), buttons: btn(s, "idea", "menu") }];
  }

  if (s.moving) {
    if (I.has("cancel") || I.has("no")) { delete s.moving; return [{ text: t(L, "thanks") }]; }
    if (I.has("yes") && s.offerTime) return doMove(s, ctx, s.offerTime);
    if (p.time || p.asap) return doMove(s, ctx, p.time);
    if (p.number && p.number <= 24) return doMove(s, ctx, parse(`к ${p.number}`, ctx.now).time);
    delete s.moving;
  }
  if (p.move && !s.cart.length) { const o = await ctx.activeOrder(); if (o) { s.moving = o.id; return p.time ? doMove(s, ctx, p.time) : startMove(s, ctx); } }
  if (I.has("cancel")) return cancel(s, ctx);
  if (I.has("myorder") || (I.has("edit") && !s.cart.length && !p.content.length && /заказ|тапсырыс/.test(p.f))) return myOrder(s, ctx);
  if (I.has("repeat")) return repeat(s, ctx);

  // Справочные вопросы. Заказ при этом не теряется.
  const noFood = p.content.length === 0 && !p.req.cuisine && !p.req.people && !p.req.budget;
  const info = waitingAddress && !/\?/.test(p.text) ? undefined : faq(p.f);
  if (info) { const r = await faqReply(s, p, info, ctx, first); if (r) return r; }
  if (I.has("delivery_info")) return [withStage(s, deliveryInfo(s))];
  if (I.has("pay_info") && s.wait !== "pay") return [withStage(s, t(L, "pays"))];
  if (I.has("halal") && noHalalFood(p)) return [withStage(s, t(L, "halal"))];
  if (I.has("booking")) return [{ text: t(L, "booking"), buttons: btn(s, "manager", "menu") }];
  if (I.has("robot") && noFood) return [withStage(s, t(L, "robot"))];
  if (/\?/.test(p.text) && p.type === "delivery" && s.cart.length && p.content.length === 0 && !p.address && !p.zone) return [withStage(s, deliveryInfo(s))];
  if (I.has("hours") && !waitingAddress && (p.req.restaurant || !p.content.some((w) => inMenuWords(w)))) return [withStage(s, hoursInfo(s, p.req.restaurant))];
  if (!s.cart.length && noFood && p.req.restaurant && !p.req.kind && !p.req.protein && !p.req.mood && !hasSlots(p) && /(^|[^а-я])(что|какие|какое|покажи|не бар|кандай)(?![а-я])/.test(p.f)) return [placeMenu(s, p.req.restaurant)];
  if (I.has("menu") && noFood && p.req.restaurant && !s.cart.length) return [placeMenu(s, p.req.restaurant)];
  if ((I.has("lowest") || (I.has("cheaper") && !s.cart.length)) && p.content.length === 0) {
    s.req = { ...s.req, ...p.req, exclude: [...s.req.exclude, ...(p.req.exclude ?? [])] }; delete s.req.budget;
    return [tooLow(s, ctx, rankPlaces(s.req, ctx.now))];
  }
  if (I.has("menu") && noFood && !p.req.restaurant && !p.req.kids && !p.req.exclude) return [menuReply(s)];
  // «Там мясо акулы?», «это с грибами?»: отвечаем по описанию предложенных блюд.
  if (s.cart.length && /\?/.test(p.text) && /^(а )?(там|это|тут|внутри|в (нем|ней|них|этом)|онда|бул)(?![а-я])/.test(p.f) && p.phrase.length) {
    const items = s.cart.map((l) => item(l.id));
    const hit = items.find((m) => hasInside(m, p.phrase));
    const what = original(p.text, p.phrase);
    const m = hit ?? items[0];
    return [withStage(s, join(t(L, hit ? "inside" : "notInside", { item: title(m), what }), m.d && `${m.d.slice(0, 250)}`))];
  }
  const nth = s.listed && !p.req.people && !p.req.budget ? ORDINAL.find(([re]) => re.test(p.f)) : undefined;
  if (nth) {
    const id = s.listed!.at(nth[1]);
    if (id) {
      const req = s.req; reset(s);
      s.req = { exclude: req.exclude, spicy: req.spicy, allergy: req.allergy, dish: words(item(id).n).slice(0, 1) };
      s.restaurant = item(id).r; s.cart = [{ id, qty: p.qty ?? 1 }]; s.shown.push(id); s.stage = "offer";
      return [offer(s, ctx)];
    }
  }
  // «Плов или лагман?»: выбирает гость, мы показываем оба с ценами.
  const sides = p.text.split(/\s(?:или|либо|әлде|алде|немесе)\s/i).map((x) => parse(x, 0).content);
  if (sides.length > 1 && !p.req.budget && !insideQuestion(p) && !sides.every((x) => x.every((w) => isGeneric(w))) && sides.every((x) => (search(x)[0]?.score ?? 0) >= 3)) {
    const usual = (x: string[], place?: string) => { const f = search(x, place).filter((h) => h.m.s === 1); return f.filter((h) => h.score >= f[0].score - 0.7).sort((a, b) => a.m.p - b.m.p)[0]?.m; };
    const two = sides.slice(0, 4).map((x) => usual(x, s.restaurant) ?? usual(x) ?? search(x)[0].m);
    if (!s.cart.length) { s.stage = "ask"; s.asked.push("what"); if (p.req.people) s.req.people = p.req.people; }
    s.listed = two.map((m) => m.id);
    return [{ text: t(L, "either", { list: two.map((m) => `• ${title(m)}, ${money(m.p)} (${m.r})`).join("\n") }), buttons: btn(s, "menu", "manager") }];
  }
  const hot = spicyReply(s, p);
  if (hot) return [hot];
  const listed = kindList(s, p);
  if (listed) return [listed];
  const asked = insideQuestion(p);
  if (asked) { const r = describe(s, p, asked.dish, asked.what); if (r) return [r]; }
  if (p.describe && placesIn(p).length > 1) return [withStage(s, placesIn(p).map((x) => t(L, "suggestPlaceAsked", { place: x, about: about(s, x) })).join("\n"))];
  if (p.describe && p.req.restaurant && !p.content.length) {
    const place = p.req.restaurant;
    return s.cart.length ? [withStage(s, join(t(L, "suggestPlaceAsked", { place, about: about(s, place) }), hoursInfo(s, place)))] : [placeMenu(s, place)];
  }
  if (p.describe) { const r = describe(s, p, p.content, []); if (r) return [r]; }

  if (p.price && s.cart.length && !p.content.some((w) => inMenuWords(w))) return s.stage === "offer" ? [withStage(s, "")] : resumeStage(s, ctx);

  // Приветствие без просьбы.
  const nothing = noFood && !hasReq(p.req) && !hasSlots(p) && !p.number && !p.qty;
  if (nothing && !s.cart.length && s.stage !== "ask") {
    if (I.has("greet") || I.has("help") || (first && !p.want)) {
      const last = await ctx.lastOrder();
      if (last && !I.has("help")) {
        return [{ text: t(L, "helloBack", { what: last.lines.map((l) => l.name).slice(0, 3).join(", "), place: last.restaurant }), buttons: btn(s, "repeat", "new", "menu") }];
      }
      return [{ text: t(L, "hello"), buttons: btn(s, "idea", "menu", "manager") }];
    }
    if (I.has("thanks")) return [{ text: t(L, "thanks") }];
  }

  // Заказ уже собирается: слушаем ответы на вопросы бота.
  if (s.cart.length) {
    const r = await onCartText(s, p, ctx, waitingAddress);
    if (r) return r;
  }
  return onOrderText(s, p, ctx);
}

const hasReq = (r: Partial<Request>) => Object.keys(r).length > 0;
const hasSlots = (p: Parsed) => !!(p.type || p.zone || p.address || p.time || p.asap || p.pay);
const noHalalFood = (p: Parsed) => p.content.every((w) => /^хал[ая]л/.test(w)) && !p.req.cuisine;

async function onCartText(s: Session, p: Parsed, ctx: Ctx, waitingAddress: boolean): Promise<Reply[] | undefined> {
  const I = p.intents;
  const topic = isTopic(p);
  const accepting = I.has("yes") || I.has("checkout") || I.has("confirm");
  // На вопрос о зоне отвечают сразу адресом: «Нур-Сити, дом 5».
  if (s.stage === "details" && s.wait === "zone" && p.zone === "suburb" && !p.address && !p.time && /\d/.test(p.text)) p.address = cleanAddress(p.text);

  // «Не хочу донер»: предлагаем другое, а не то же самое ещё раз.
  if (s.stage === "offer" && /(^|[^а-я])(не хочу|не надо|не буду|не люблю|калама[йи]мын)(?![а-я])/.test(p.f) && p.content.length && search(p.content).some((x) => s.cart.some((l) => l.id === x.m.id))) {
    s.shown.push(...search(p.content).map((x) => x.m.id)); delete s.req.dish;
    return another(s, ctx);
  }
  if (/(больше ничего|ничего больше|(^|[^а-я])это все(?![а-я])|^все$|^все спасибо|осы жетеди|болды осы|баска ештене)/.test(p.f) && !p.content.some((w) => inMenuWords(w))) {
    if (s.stage === "offer") return accept(s, ctx);
    if (s.stage === "upsell") return upsellAnswer(s, false, ctx);
    return resumeStage(s, ctx);
  }
  // «Поменяй адрес», «другое время», «оплату поменять»: спрашиваем заново именно это.
  if ((s.stage === "confirm" || s.stage === "details") && !hasSlots(p) && (I.has("edit") || I.has("no") || I.has("more") || p.move || I.has("remove"))) {
    const slot = /адрес|мекенжай/.test(p.f) ? "address" : /врем|уакыт/.test(p.f) ? "time" : /оплат|толем/.test(p.f) ? "pay" : undefined;
    if (slot && s.order[slot]) { delete s.order[slot]; if (slot === "time") { delete s.order.asap; delete s.wantTime; } return next(s, ctx); }
  }
  if (I.has("remove") && !p.content.length && !p.req.exclude && s.stage === "offer" && s.cart.length === 1) { reset(s); return [{ text: t(s.lang, "emptied"), buttons: btn(s, "idea", "menu") }]; }
  // Бюджет назвали после блюда: блюдо оставляем, если оно укладывается.
  if (s.stage === "offer" && !topic && s.req.dish && p.req.budget && !p.req.people && total(s.cart) <= p.req.budget) { s.req.budget = p.req.budget; absorb(s, p); return [offer(s, ctx)]; }
  if (I.has("remove") || (I.has("add") && p.content.length) || (p.content.length && /^(и|еще|плюс|тагы)\s/.test(p.f))) {
    const r = await editCart(s, p, ctx);
    if (r) return r;
  }
  if (p.qty && !p.content.length && !p.req.people) {
    s.cart[0].qty = Math.max(1, p.qty); recheck(s);
    return s.stage === "offer" && accepting ? accept(s, ctx) : resumeStage(s, ctx);
  }
  // «А с курицей?» уточняет прошлое предложение, а не начинает новый подбор.
  if (s.stage === "offer" && p.req.protein && p.content.every((w) => isGeneric(w)) && !p.req.cuisine && !p.req.restaurant && !p.req.people && !p.req.budget && !p.want) {
    const r = await withProtein(s, p.req.protein, ctx);
    if (r) return r;
  }
  // Посреди оформления незнакомое слово не должно ронять заказ.
  if (s.stage !== "offer" && p.content.length && !waitingAddress && !p.req.cuisine && !p.req.restaurant && !p.req.kind && !hasSlots(p) && !p.content.some((w) => inMenuWords(w))) {
    const r = await resumeStage(s, ctx);
    r[0].text = join(t(s.lang, p.want ? "notInGroup" : "unclear", { dish: original(p.text, p.content) }), r[0].text);
    return r;
  }

  // Ждём адрес: принимаем весь текст как адрес, если это не команда.
  if (waitingAddress && !p.type && !I.has("more") && !I.has("cheaper") && !I.has("edit")) {
    absorb(s, p);
    const a = p.address ?? cleanAddress(p.text);
    if (/\d/.test(a) && /[a-zа-яәғқңөұүі]{3}/i.test(a) && a.length >= 5) {
      s.order.address = a;
      if (CONFIG.delivery.suburbs.some((x) => fold(a).replace(/-/g, " ").includes(x))) s.order.zone = "suburb";
      return p.time || p.asap ? takeTime(s, p.time, ctx) : next(s, ctx);
    }
    if (!topic) return [{ text: t(s.lang, "badAddress") }];
  }
  if (s.wait === "time" && s.stage === "details" && !topic) {
    if (p.time || p.asap) { absorb(s, p, false); return takeTime(s, p.time, ctx); }
    if (p.number && p.number <= 24) return takeTime(s, parse(`к ${p.number}`, ctx.now).time, ctx);
    if (I.has("yes") && s.offerTime) return takeTime(s, s.offerTime, ctx);
    if (!hasSlots(p) && !I.has("edit") && !I.has("more") && !I.has("no")) return [timeQuestion(s, ctx, "unclearTime")];
  }

  if (s.stage === "upsell" && s.upsell && !s.upsell.done && !topic) {
    if (hasSlots(p)) { absorb(s, p); s.upsell.done = true; if (I.has("yes")) return upsellAnswer(s, true, ctx, p); return p.time || p.asap ? takeTime(s, p.time, ctx) : next(s, ctx); }
    if (I.has("no")) return upsellAnswer(s, false, ctx);
    if (accepting || I.has("add")) return upsellAnswer(s, true, ctx);
  }
  if (s.stage === "confirm") {
    if (hasSlots(p)) { absorb(s, p, false); return p.time || p.asap ? takeTime(s, p.time, ctx) : next(s, ctx); }
    if (accepting && !I.has("edit")) return confirm(s, ctx);
    if (I.has("no") || I.has("edit")) return [{ text: t(s.lang, "editAsk"), buttons: btn(s, "delivery", "pickup", "cancel") }];
  }
  // «Плов» → «на 10 человек»: блюдо то же, меняем только число порций.
  if (s.stage === "offer" && !topic && s.req.dish && p.req.people && !p.req.budget && !p.req.exclude && p.req.spicy === undefined) {
    s.req.people = p.req.people;
    for (const l of s.cart) { const m = item(l.id); if (!["drink", "hotdrink", "bread", "sauce"].includes(m.k)) l.qty = Math.ceil(p.req.people / m.s); }
    absorb(s, p);
    return [offer(s, ctx)];
  }
  if (I.has("cheaper")) return cheaper(s, p, ctx);
  if (I.has("more") && !topic) return another(s, ctx, /(друг[а-я]+ (ресторан|мест|кафе|заведен)|баска (мейрамхана|асхана|жер))/.test(p.f) ? s.restaurant : undefined);

  // «А без острого?», «без лука»: проверяем то, что уже предложили.
  if (!topic && !p.req.people && !p.req.budget && (p.req.spicy === false || p.req.exclude)) return tighten(s, p, ctx);

  if (!topic && !p.req.people && !p.req.budget && !p.req.spicy) {
    if (hasSlots(p)) {
      absorb(s, p);
      if (s.stage === "offer") return accept(s, ctx, p);
      return p.time || p.asap ? takeTime(s, p.time, ctx) : next(s, ctx);
    }
    if (accepting) return s.stage === "offer" ? accept(s, ctx) : next(s, ctx);
    if (I.has("no")) return s.stage === "offer" ? another(s, ctx) : resumeStage(s, ctx);
    if (I.has("thanks") || I.has("greet")) return resumeStage(s, ctx);
  }
  return undefined;
}

async function withProtein(s: Session, protein: string, ctx: Ctx): Promise<Reply[] | undefined> {
  const r = s.req; const first = item(s.cart[0].id);
  const ok = (m: MenuItem) => m.t.includes(protein) && allowed(m, r.exclude, r.spicy) && !m.x && m.s === first.s && (!r.budget || total(s.cart) + (m.p - first.p) * s.cart[0].qty <= r.budget);
  const m = search(r.dish ?? []).map((x) => x.m).filter(ok).sort((a, b) => Number(b.r === first.r) - Number(a.r === first.r))[0]
    ?? MENU.filter((x) => x.r === first.r && (x.k === first.k || x.k === "main") && ok(x)).sort((a, b) => Number(b.c === first.c) - Number(a.c === first.c) || Math.abs(a.p - first.p) - Math.abs(b.p - first.p))[0];
  if (!m) return undefined;
  r.protein = protein;
  s.cart = m.r === first.r ? [{ id: m.id, qty: s.cart[0].qty }, ...s.cart.slice(1).filter((l) => l.id !== m.id)] : [{ id: m.id, qty: s.cart[0].qty }];
  s.restaurant = m.r; s.shown.push(m.id); s.upsell = undefined;
  return [offer(s, ctx)];
}

/** Гость назвал новую кухню, ресторан или блюдо. */
const isTopic = (p: Parsed) => !!(p.req.cuisine || p.req.restaurant || p.req.kind || p.req.protein || p.req.mood || p.req.kids
  || (p.content.length && (!hasSlots(p) || p.content.some((w) => inMenuWords(w)))));

/** Просьба подобрать еду: новая или уточнение прошлой. */
async function onOrderText(s: Session, p: Parsed, ctx: Ctx): Promise<Reply[]> {
  if (p.number !== undefined && !p.req.people && !p.req.budget && (s.stage === "ask" || !s.cart.length)) {
    if (p.number >= 300) p.req.budget = p.number; else if (p.number >= 1) p.req.people = Math.min(p.number, CONFIG.limits.maxPeople);
  }

  let dish = dishWords(p).filter((w) => !gibberish(w));
  if (!dish.length && p.content.some(gibberish) && !hasReq(p.req)) return [s.cart.length ? withStage(s, t(s.lang, "unclear", { dish: original(p.text, p.content) })) : fallback(s)];
  const unknown = dish.filter((w) => !inMenuWords(w));
  const empty = !hasReq(p.req) && !hasSlots(p) && dish.length === 0 && !p.intents.has("checkout");

  // ИИ зовём, только когда правила не справились: так хватает бесплатного лимита.
  // «Мясо от акулы», «плов с крокодилом»: уточнение гостя терять нельзя, что бы ни ответил ИИ.
  const must = unknown.filter((w) => qualifier(p, w));
  let offtopic = false;
  if (ctx.ai && (unknown.length || (empty && words(p.text).length > 1))) {
    const a = await ctx.ai(p.text);
    if (a) {
      if (a.dish) { a.dish = a.dish.filter((w) => !isStop(w)); if (!a.dish.length) delete a.dish; }
      offtopic = a.intent !== "order" && !a.dish;
      if (a.intent !== "offtopic") for (const [k, v] of Object.entries(a.req)) if (v !== undefined && p.req[k as keyof Request] === undefined && !(k === "cuisine" && p.req.avoid)) Object.assign(p.req, { [k]: v });
      if (a.dish) dish = a.dish.filter((w) => !isGeneric(w) || a.dish!.length > 1);
      else dish = a.intent === "offtopic" && dish.length > 1 ? [] : dish.filter((w) => inMenuWords(w));
      const known = dish.length ? dish : a.dish ?? [];
      if (known.length) dish = [...known, ...must.filter((w) => !known.some((x) => same(x, w)))].filter((_, __, all) => all.some((w) => !isGeneric(w)));
    }
  } else if (unknown.length && unknown.length === dish.length && !looksLikeDish(p, unknown)) dish = [];
  if (unknown.length && dish.length && unknown.length < dish.length) dish = dropNoise(p, dish);

  // «Что-нибудь сладкое к чаю»: это тип еды, а не название.
  if (p.req.kind && dish.length && !/ (с|со|мен|пен) /.test(p.f) && !search(dish).length && dish.every((w) => inMenuWords(w) || isGeneric(w))) dish = [];

  const foreign = FOREIGN.some((x) => has(p.f, x)) || foreignPlace(p);
  if (foreign) dish = dish.filter((w) => !FOREIGN.some((x) => x.split(" ").includes(w)) && inMenuWords(w));

  if (!hasReq(p.req) && dish.length === 0 && !foreign) {
    if (offtopic || (!p.want && !hasSlots(p) && !p.intents.has("yes") && !p.intents.has("checkout") && s.stage !== "ask")) {
      if (!s.cart.length) return [fallback(s)];
      s.misses++;
      const r = await resumeStage(s, ctx);
      r[0].text = join(t(s.lang, offtopic ? "onlyFood" : "unclear", { dish: p.text.trim().slice(0, 40) }), r[0].text);
      return r;
    }
    if (s.stage !== "ask") { absorbWant(s, p); return [askSomething(s, ctx)]; }
  }

  // Новая тема начинает новый заказ. Сколько людей и что нельзя, помним; чужой бюджет не переносим.
  const newTopic = !!(p.req.cuisine || p.req.restaurant || p.req.kind || p.req.protein || p.req.mood || dish.length);
  if (s.stage !== "ask" && (newTopic || !s.cart.length)) {
    const old = s.req; const hadCart = s.cart.length > 0;
    const keepWant = s.wantTime;
    reset(s);
    s.req = { exclude: old.exclude, spicy: old.spicy, allergy: old.allergy, people: p.req.people ?? old.people };
    if (!p.req.people && (hadCart || old.budget)) s.req.budget = old.budget;
    s.wantTime = keepWant;
  }
  const exclude = [...new Set([...s.req.exclude, ...(p.req.exclude ?? [])])];
  s.req = { ...s.req, ...p.req, exclude };
  if (newTopic && p.req.restaurant === undefined && p.req.cuisine) delete s.req.restaurant;
  absorbWant(s, p);

  const prefix: string[] = [];
  if (foreign) prefix.push(t(s.lang, "noSuchPlace"));
  const places = placesIn(p);
  let out: Reply[];
  if (dish.length) {
    s.req.dish = dish;
    out = await dishReply(s, p, dish, ctx, places);
  } else {
    delete s.req.dish;
    if (foreign && !hasReq(p.req)) return [{ text: join(...prefix, t(s.lang, "whatElse")), list: t(s.lang, "b_choose"), buttons: placeButtons(s) }];
    out = await suggest(s, ctx);
  }
  if (places.length > 1 && s.restaurant) prefix.push(t(s.lang, "onePlace", { place: s.restaurant }));
  if (prefix.length) out[0].text = join(...prefix, out[0].text);
  return out;
}

/** Незнакомое слово считаем блюдом, если гость его просит или с него начинает: «паэлья на двоих». */
function looksLikeDish(p: Parsed, unknown: string[]): boolean {
  if (/(^|[^а-я])(кто|какая|какой|какое|почему|зачем|расскажи|когда|сколько будет|напиши|переведи|реши)(?![а-я])/.test(p.f)) return false;
  return p.want || (unknown.length <= 3 && words(p.text)[0] === unknown[0]);
}

function dishWords(p: Parsed): string[] {
  // «турецкий завтрак» есть в меню целиком, поэтому сначала пробуем фразу вместе с кухней.
  if (p.phrase.length > p.content.length && p.phrase.length >= 2 && search(p.phrase, p.req.restaurant).some((x) => x.score >= 8)) { delete p.req.cuisine; delete p.req.kind; return p.phrase; }
  const concrete = p.content.filter((w) => !isGeneric(w) && !/^хал[ая]л/.test(w));
  return concrete.length ? p.content.filter((w) => !/^хал[ая]л/.test(w)) : [];
}

/** «Плов чтобы душа пела»: лишние слова убираем, но «плов с крокодилом» оставляем как есть. */
/** Незнакомое слово после предлога уточняет блюдо: «от акулы», «из крокодила», «с ананасами». */
function qualifier(p: Parsed, w: string): boolean {
  const ws = words(p.text);
  return /^(с|со|из|от|под|в|на)$/.test(ws[ws.indexOf(w) - 1] ?? "");
}
function dropNoise(p: Parsed, dish: string[]): string[] {
  const ws = words(p.text);
  const parts = p.f.split(/,|;|\+| (?:и|плюс|мен|пен|бен|жане) /).map((x) => words(x));
  return dish.filter((w) => {
    const before = ws[ws.indexOf(w) - 1] ?? ""; const after = ws[ws.indexOf(w) + 1] ?? "";
    // «стейк рибай», «плов с крокодилом», «тирамису и капучино» оставляем: это часть просьбы.
    return inMenuWords(w) || qualifier(p, w) || (dish.includes(before) && inMenuWords(before)) || (dish.includes(after) && inMenuWords(after)) || parts.some((x) => x.includes(w) && x.filter((y) => dish.includes(y)).length === 1 && x.length <= 3);
  });
}

function foreignPlace(p: Parsed): boolean {
  const m = p.text.match(/(?:ресторан(?:а|е)?|кафе|из)\s+[«"]([^»"]{3,30})[»"]/i) ?? p.text.match(/ресторан(?:а|е)?\s+([A-ZА-Я][A-Za-zА-Яа-яё]{3,})/);
  return !!m && !findPlace(fold(m[1])) && !search(words(m[1])).length;
}

function placesIn(p: Parsed): string[] {
  const names = Object.entries(PLACE_ALIASES).filter(([, a]) => a.some((x) => has(p.f, x === "nan" ? "nan(?![a-z])" : x))).map(([n]) => n);
  if (names.includes("Afsona Family") && names.includes("AFSONA") && (p.f.match(/afsona|афсона/g) ?? []).length < 2) return names.filter((n) => n !== "AFSONA");
  return names;
}

function absorbWant(s: Session, p: Parsed) { if (p.time) s.wantTime = p.time; absorb(s, p); }

/** Запоминаем детали заказа, которые гость сказал заранее. */
function absorb(s: Session, p: Parsed, want = true) {
  if (p.type) setType(s, p.type);
  if (p.zone) { s.order.zone = p.zone; }
  if (p.address) { s.order.address = p.address; s.order.type ??= "delivery"; }
  if (p.pay) s.order.pay = p.pay;
  if (want && p.time) s.wantTime = p.time;
  if (want && p.asap) s.order.asap = true;
}
function setType(s: Session, type: "delivery" | "pickup") {
  if (s.order.type !== type) { s.order.type = type; delete s.order.time; delete s.offerTime; }
}

// ─────────────────────────── Вопросы и подбор ───────────────────────────

function ask(s: Session, key: string, mark: string, buttons?: Button[]): Reply {
  s.stage = "ask"; s.asked.push(mark);
  return { text: t(s.lang, key), buttons };
}
function askSomething(s: Session, _ctx: Ctx): Reply { return ask(s, "askWhat", "what", btn(s, "idea", "menu")); }

function fallback(s: Session): Reply {
  s.misses++;
  return s.misses > 1 ? { text: t(s.lang, "fallback2"), buttons: btn(s, "menu", "manager") } : { text: t(s.lang, "fallback"), buttons: btn(s, "idea", "menu") };
}

async function suggest(s: Session, ctx: Ctx): Promise<Reply[]> {
  const r = s.req;
  const places = rankPlaces(r, ctx.now);
  const topic = r.cuisine || r.restaurant || r.kind || r.protein || r.mood || r.kids || r.exclude.length;
  // Не хватает данных: один короткий вопрос, и второй раз о том же не спрашиваем.
  if (!r.people && !s.asked.some((a) => a.startsWith("people"))) {
    if (r.budget) return [r.spicy === undefined && !r.kids ? ask(s, "askPeopleSpicy", "people", btn(s, "not_hot", "hot")) : ask(s, "askPeople", "people")];
    if (topic) {
      const place = places[0];
      const q = ask(s, "askPeopleBudget", "people", btn(s, "idea"));
      s.restaurant = place;      // чтобы сразу сказать, если к названному времени ресторан закрыт
      const late = s.wantTime ? timeNote(s, ctx) : undefined;
      delete s.restaurant;
      q.text = join(r.allergy && t(s.lang, "allergyNote"), !r.exclude.length && t(s.lang, "soFar", { place, about: about(s, place) }), late, q.text);
      return [q];
    }
    return [ask(s, "askWhat", "people", btn(s, "idea", "menu"))];
  }
  if (!r.budget && !topic && !s.asked.includes("budget") && !s.asked.includes("what") && !s.asked.includes("people")) return [ask(s, "askBudget", "budget", btn(s, "any", "menu"))];
  if (!r.people) r.people = 1;

  await ctx.event("ask", r.cuisine ?? r.kind ?? (r.budget ? "до суммы" : "подбор"));
  // Для компании сначала ищем разнообразный набор, а одинаковые порции оставляем на крайний случай.
  const varied = (cart: Line[]) => r.people! < 5 || cart.every((l) => l.qty <= Math.max(2, Math.ceil(r.people! / 2)));
  for (const [place, strict] of [...places.map((x) => [x, true] as const), ...places.map((x) => [x, false] as const)]) {
    const pick = compose(place, r, ctx.now, s.shown);
    if (!pick || (strict && !varied(pick.cart))) continue;
    s.restaurant = place; s.cart = pick.cart; s.stage = "offer"; s.draft = undefined; s.upsell = undefined;
    s.shown.push(...pick.cart.map((l) => l.id));
    return [offer(s, ctx, places)];
  }
  return [tooLow(s, ctx, places)];
}

/** Денег не хватает: говорим честно и показываем самый недорогой настоящий вариант. */
function tooLow(s: Session, ctx: Ctx, places: string[]): Reply {
  const r = s.req; const n = r.people ?? 1;
  const all = r.restaurant ? places : [...new Set([...places, ...RESTAURANTS.map((x) => x.name)])];
  let low = cheapest(r, ctx.now, places);
  if (!low || (r.budget && low.sum > r.budget)) { const wide = cheapest({ ...r, cuisine: undefined }, ctx.now, all); if (wide && (!low || (r.budget && wide.sum < low.sum))) low = wide; }
  if (!low) { s.stage = "idle"; return { text: t(s.lang, "dietNone"), buttons: btn(s, "manager", "menu") }; }
  s.restaurant = low.place; s.cart = low.cart; s.stage = "offer"; s.shown.push(low.cart[0].id);
  const budget = r.budget;
  const small = budget ? smallThing(budget, low.place) : undefined;
  const l = low.cart[0];
  const text = join(
    budget && low.sum > budget && t(s.lang, n > 1 ? "tooLowMany" : "tooLowOne", { budget: money(budget), n }),
    budget && low.sum > budget && small && t(s.lang, "onlySmall", { budget: money(budget), item: `${title(small)} (${small.r})`, price: money(small.p) }),
    t(s.lang, "lowest", { line: `${title(item(l.id))}${l.qty > 1 ? ` ×${l.qty}` : ""} (${money(item(l.id).p)})`, place: low.place, sum: money(low.sum) }),
    timeNote(s, ctx), dietNotes(s), t(s.lang, "checkout"));
  if (budget && low.sum > budget) delete r.budget;      // гость уже знает, что бюджет мал
  return { text, buttons: btn(s, "checkout", "more", "manager") };
}

const lineText = (l: Line) => { const m = item(l.id); return l.qty > 1 ? `• ${title(m)} ×${l.qty}, ${money(m.p * l.qty)}` : `• ${title(m)}, ${money(m.p)}`; };
const cartText = (s: Session) => s.cart.map(lineText).join("\n");

function sumText(s: Session): string {
  const sum = total(s.cart); const r = s.req; const n = r.people ?? 1;
  let out = t(s.lang, "sum", { sum: money(sum) });
  if (r.budget && sum <= r.budget) out += " " + t(s.lang, "ofBudget", { budget: money(r.budget) });
  if (n >= 5) out += ", " + t(s.lang, "perHead", { sum: money(sum / n) });
  return out + ".";
}

/** Предупреждает, если сейчас закрыто или к названному времени не успеть. */
function timeNote(s: Session, ctx: Ctx): string | undefined {
  const place = s.restaurant!;
  if (s.wantTime) {
    if (fits(place, mode(s), ctx.now, s.wantTime)) return undefined;
    const near = nearest(place, mode(s), ctx.now, s.wantTime);
    const want = when(s.wantTime, ctx.now, s.lang);
    s.offerTime = near; delete s.wantTime;
    return near ? t(s.lang, "wantTimeBad", { want, min: CONFIG.delivery.minMinutes, time: when(near, ctx.now, s.lang) }) : undefined;
  }
  if (openNow(place, ctx.now, mode(s))) return undefined;
  const near = earliest(place, mode(s) === "any" ? "delivery" : mode(s), ctx.now);
  return near ? t(s.lang, "closedNow", { time: when(near, ctx.now, s.lang) }) : undefined;
}

/** Честные оговорки: острое, состав, расхождения в базе. */
function dietNotes(s: Session): string | undefined {
  const items = s.cart.map((l) => item(l.id));
  const r = s.req; const notes: string[] = [];
  const names = (list: MenuItem[]) => list.map((m) => `«${title(m)}»`).join(", ");
  if (r.spicy === false) {
    const side = items.filter((m) => m.note);
    if (side.length) { notes.push(t(s.lang, "hotNote", { list: names(side) })); }
    addNote(s, "без острого");
  }
  if (r.exclude.length) {
    addNote(s, "исключить: " + r.exclude.map((x) => label("ru", x)).join(", "));
    notes.push(t(s.lang, r.allergy ? "allergyNote" : "dietNote"));
    if (r.allergy) addNote(s, "АЛЛЕРГИЯ, проверить состав");
  } else if (r.allergy) { notes.push(t(s.lang, "allergyNote")); addNote(s, "АЛЛЕРГИЯ, проверить состав"); }
  for (const m of items) if (m.x) { notes.push(t(s.lang, "mismatch", { item: title(m) })); addNote(s, `уточнить состав: ${m.n}`); }
  return notes.join("\n") || undefined;
}

function offer(s: Session, ctx: Ctx, places: string[] = [], intro?: string): Reply {
  const place = s.restaurant!; const n = s.req.people ?? 1;
  const a = about(s, place);
  const head = intro ?? (n >= 5 ? t(s.lang, "forCompany", { n, place, about: a }) : t(s.lang, s.req.restaurant ? "suggestPlaceAsked" : "suggest", { place, about: a }));
  const second = !s.req.restaurant && !s.req.dish && places.find((x) => x !== place && openNow(x, ctx.now) && (s.req.cuisine || s.req.kids));
  return {
    text: join(head, cartText(s), sumText(s), timeNote(s, ctx), dietNotes(s), second && t(s.lang, "also", { place: second, about: about(s, second) }), t(s.lang, "checkout")),
    buttons: btn(s, "checkout", "more", "manager"),
  };
}

// ─────────────────────────── Конкретные блюда ───────────────────────────

/** Кусок исходной фразы от первого до последнего слова блюда: «пиццу с ананасами». */
function original(text: string, dish: string[]): string {
  const ws = [...text.matchAll(/[A-Za-zА-Яа-яЁёӘәҒғҚқҢңӨөҰұҮүІіҺһ0-9-]+/g)];
  const idx = ws.map((m, i) => (dish.some((d) => words(m[0]).includes(d)) ? i : -1)).filter((i) => i >= 0);
  if (!idx.length) return dish.join(" ");
  const a = ws[idx[0]]; const b = ws[idx[idx.length - 1]];
  return text.slice(a.index, b.index! + b[0].length).slice(0, 50);
}

/** Где кончается одно блюдо и начинается другое: запятая, «и», «а» или новое количество. */
const SPLIT = /[,;+]|\s(?:и|а|плюс|және|мен|пен|бен|ал)\s|\s(?=(?:\d{1,2}|один|одну|два|две|три|четыре|пять|бір|екі|үш|төрт)\s+(?!(?:мин|час|сағат|тыс|мың|тенге|тг|чел|адам|утра|дня|вечера|ночи|взросл|дет|реб))[а-яәғқңөұүіһ]{3,})/i;
interface Want { dish: string[]; qty?: number }
/** «2 донера и колу» → два блюда с количеством. */
function splitDishes(p: Parsed, dish: string[], place?: string): Want[] {
  const whole = search(dish, place).concat(search(dish));
  // «Мне плов, а жене салат»: каждое слово само по себе блюдо, значит это два блюда, а не одно составное.
  const own = p.text.split(SPLIT).map((x) => parse(x, 0).content.filter((c) => dish.includes(c))).filter((x) => x.length);
  const separate = own.length > 1 && own.every((x) => (search(x)[0]?.score ?? 0) >= 3);
  if (whole.some((x) => dish.length === 1 || (own.length > 1 ? named(x.m, dish) : covers(x.m, dish))) || (!separate && whole.some((x) => covers(x.m, dish)))) return [{ dish, qty: firstQty(p.f, dish[0]) ?? p.qty }];
  let parts = p.text.split(SPLIT).map((x) => parse(x, 0));
  // «Кофе с десертом»: «с» разделяет блюда, только если целиком такого нет, а вторая часть находится сама.
  if (parts.filter((x) => x.content.length).length < 2) {
    const alt = p.text.split(/\sс(?:о)?\s/i).map((x) => parse(x, 0));
    if (alt.length > 1 && alt.every((x) => x.content.length && (x.content[0] === "кофе" || kindOf(x.content[0]) || goesWith(x.content, place)))) parts = alt;
  }
  const out: Want[] = [];
  for (const x of parts) {
    const w = x.content.filter((c) => dish.includes(c));
    if (!w.length) continue;
    out.push({ dish: w, qty: firstQty(x.f, w[0]) ?? x.qty });
  }
  return out.length ? out : [{ dish }];
}
/** Десерт, гарнир или напиток как отдельное блюдо. «Чай с лимоном» сюда не относится. */
function goesWith(dish: string[], place?: string): boolean {
  const x = search(dish, place)[0];
  return !!x && x.score >= 4 && (x.m.k !== "drink" || /кол|айран|морс|компот/.test(dish[0]));
}
function firstQty(f: string, w: string): number | undefined {
  // «Через 10 минут плов», «к 19 плов», «до 5 тысяч плов»: это время и деньги, а не порции.
  const m = f.match(new RegExp(`(?<![0-9:.,]|(?:^|[^а-я])(?:к|в|до|через|за|сагат) )(\\d{1,2}|(?<!на )\\d{3}|один|одну|два|две|три|четыре|пять|шесть|пару|бир|еки|уш|бес)\\s+(?!(?:мин|час|сагат|тыс|мын|тенге|тг|утра|дня|вечера|ночи))(?:[а-я]+\\s+)?${w}`));
  if (!m) return undefined;
  const n: Record<string, number> = { один: 1, одну: 1, два: 2, две: 2, пару: 2, три: 3, четыре: 4, пять: 5, шесть: 6, бир: 1, еки: 2, уш: 3, бес: 5 };
  return Math.min(n[m[1]] ?? Number(m[1]), CONFIG.limits.maxQty) || 1;
}

/** Где блюдо «своё»: бешбармак логичнее взять в казахском ресторане, роллы и рамен в паназиатском. */
const HOME: [RegExp, string][] = [[/^(бешбармак|куырдак|казы)/, "Sarqyt"], [/^(ролл|рамен|филадельф|вок$)/, "Wok Point"]];

async function dishReply(s: Session, p: Parsed, dish: string[], ctx: Ctx, places: string[]): Promise<Reply[]> {
  const L = s.lang; const r = s.req;
  const place = p.req.restaurant ?? undefined;
  const wants = splitDishes(p, dish, places.length > 1 ? undefined : place);
  const people = r.people ?? 1;
  const replaced = Object.entries(REPLACED).find(([k]) => dish.some((w) => w.startsWith(k)))?.[1][L];

  // Ресторан, где есть больше всего из названного; при равенстве открытый и недорогой.
  const hitsBy = new Map<string, MenuItem[]>();
  for (const pl of place ? [place] : RESTAURANTS.map((x) => x.name)) {
    const got = wants.map((w) => bestDish(w.dish, pl, r, w.qty ?? people)).filter((m): m is MenuItem => !!m);
    if (got.length) hitsBy.set(pl, got);
  }
  const strength = (m: MenuItem, w: Want) => Math.round(search(w.dish, m.r).find((x) => x.m.id === m.id)?.score ?? 0);
  const ranked = [...hitsBy.entries()].map(([pl, got]) => ({
    pl, got, open: openNow(pl, ctx.now) ? 1 : 0,
    fit: !r.budget || got.reduce((x, m) => x + m.p, 0) * people <= r.budget ? 1 : 0,
    power: got.reduce((x, m, i) => x + strength(m, wants[Math.min(i, wants.length - 1)]), 0), price: got.reduce((x, m) => x + m.p, 0),
    cuisine: r.cuisine && CUISINES[r.cuisine]?.places.includes(pl) ? 1 : 0,
    home: dish.some((w) => HOME.some(([re, home]) => home === pl && re.test(canon(w)))) ? 1 : 0,
  })).sort((a, b) => b.got.length - a.got.length || b.cuisine - a.cuisine || b.open - a.open || b.fit - a.fit || b.home - a.home || b.power - a.power || a.price - b.price);

  if (!ranked.length) return notFound(s, p, dish, ctx, place);

  const best = ranked[0];
  s.restaurant = best.pl; s.stage = "offer";
  s.cart = [];
  const missing: string[] = [];
  for (const w of wants) {
    const m = bestDish(w.dish, best.pl, r, w.qty ?? people);
    if (!m) { missing.push(original(p.text, w.dish)); continue; }
    const drink = ["drink", "hotdrink", "bread", "sauce"].includes(m.k);
    const qty = w.qty ?? (drink ? 1 : Math.max(1, Math.ceil(people / m.s)));
    const same1 = s.cart.find((l) => l.id === m.id);
    if (same1) same1.qty += qty; else s.cart.push({ id: m.id, qty });
  }
  s.shown.push(...s.cart.map((l) => l.id));
  await ctx.event("ask", item(s.cart[0].id).n, best.pl);
  for (const x of missing) await ctx.event("miss", x);

  const sum = total(s.cart);
  const bad = s.cart.map((l) => item(l.id)).filter((m) => !allowed(m, r.exclude, r.spicy));
  const others: string[] = [];
  if (wants.length === 1) {
    for (const x of search(wants[0].dish, place)) {
      if (others.length >= 3) break;
      if (x.m.id === s.cart[0].id || x.score < 2.5 || !allowed(x.m, r.exclude, r.spicy)) continue;
      others.push(`${title(x.m)}${x.m.r === best.pl ? "" : ` (${x.m.r})`} ${money(x.m.p)}`);
    }
  }
  const over = r.budget && sum > r.budget;
  const many = [...p.f.matchAll(/(?<![\d:.,])(\d{2,3}) ([а-я]{3,})/g)].some((m) => Number(m[1]) > CONFIG.limits.maxQty && dish.includes(m[2]));
  const half = /половин|полпорц|жарты порц/.test(p.f);
  if (half) addNote(s, "просьба: половина порции");
  const text = join(
    replaced, half && t(L, "half"), many && t(L, "tooMany", { max: CONFIG.limits.maxQty }),
    missing.length > 0 && t(L, "missing", { place: best.pl, list: missing.map((x) => `«${x}»`).join(", ") }),
    t(L, "suggestPlaceAsked", { place: best.pl, about: about(s, best.pl) }),
    cartText(s), sumText(s),
    over && t(L, "upsellOver", { over: money(sum - r.budget!) }),
    bad.length > 0 && conflictNote(s, bad),
    timeNote(s, ctx), bad.length ? undefined : dietNotes(s),
    others.length > 0 && t(L, "otherDishes", { list: others.join("; ") }),
    t(L, "checkout"));
  return [{ text, buttons: btn(s, "checkout", "more", "manager") }];
}

/** Лучшее блюдо по словам: сначала подходящее под ограничения и бюджет. */
function bestDish(dish: string[], place: string, r: Request, qty: number): MenuItem | undefined {
  const all = search(dish, place).filter((x) => x.score >= 2);
  if (!all.length) {
    // «Муж хочет мясо»: это не название, подойдёт любое горячее с мясом.
    const meat = dish.length === 1 && isGeneric(dish[0]) && !kindOf(dish[0]) ? ingredient(dish[0]) : undefined;
    if (meat) return MENU.filter((m) => m.r === place && m.k === "main" && m.s === 1 && !m.x && contains(m, meat) && allowed(m, r.exclude, r.spicy) && (!r.budget || m.p * qty <= r.budget / 2)).sort((a, b) => a.p - b.p)[0];
    const kind = dish.length === 1 ? kindOf(dish[0]) : undefined;
    return kind && MENU.filter((m) => m.r === place && m.k === kind && allowed(m, r.exclude, r.spicy) && (!r.budget || m.p * qty <= r.budget / 2)).sort((a, b) => a.p - b.p)[0];
  }
  const ok = all.filter((x) => allowed(x.m, r.exclude, r.spicy) && !x.m.x);
  const list = (ok.length ? ok : all).filter((x) => x.m.s <= Math.max(qty, 1) || all.length === 1);
  const pool = list.length ? list : ok.length ? ok : all;
  const top = pool[0].score;
  const near = pool.filter((x) => x.score >= top - 0.7).sort((a, b) => a.m.p - b.m.p);
  if (r.budget) { const fit = near.find((x) => x.m.p * qty <= r.budget!) ?? pool.find((x) => x.m.p * qty <= r.budget!); if (fit) return fit.m; }
  return near[0].m;
}

function conflictNote(s: Session, bad: MenuItem[]): string {
  const r = s.req;
  if (r.spicy === false && bad.some((m) => m.hot)) return t(s.lang, "avoidHot", { list: bad.filter((m) => m.hot).map((m) => `«${title(m)}»`).join(", ") });
  const what = r.exclude.filter((x) => bad.some((m) => contains(m, x))).map((x) => label(s.lang, x));
  addNote(s, "просьба: без " + r.exclude.map((x) => label("ru", x)).join(", "));
  if (r.allergy) addNote(s, "АЛЛЕРГИЯ, проверить состав");
  return join(what.length ? t(s.lang, "containsNote", { list: what.join(", ") }) : t(s.lang, "dietNote"), r.allergy && t(s.lang, "allergyNote"));
}

/** Блюда нет: прямо говорим об этом и сразу даём настоящую замену с ценой. */
async function notFound(s: Session, p: Parsed, dish: string[], ctx: Ctx, place?: string): Promise<Reply[]> {
  const L = s.lang; const r = s.req;
  const phrase = original(p.text, dish);
  await ctx.event("miss", phrase, place);
  const everywhere = search(dish);
  // По-казахски главное слово стоит в конце: «ананас қосылған пицца».
  const head = headWord((L === "kk" ? [...dish].reverse() : dish).filter((w) => dish.length === 1 || !/(ый|ий|ая|яя|ое|ее|ые|ие|ую|юю|ого|его)$/.test(w)));
  const kind = head ? kindOf(head) : undefined;
  const pickFrom = (list: MenuItem[]) => {
    const ok = list.filter((m) => (kind ? m.k === kind : !!head || !["bread", "sauce", "side"].includes(m.k)) && allowed(m, r.exclude, r.spicy) && !m.x && (m.k !== "combo") && m.s <= (r.people ?? 1));
    return ok.sort((a, b) => Number(openNow(b.r, ctx.now)) - Number(openNow(a.r, ctx.now)) || a.p - b.p)[0];
  };
  let alt = pickFrom(everywhere.map((x) => x.m));
  const nowhere = !everywhere.some((x) => covers(x.m, dish));
  if (!alt && head) alt = (place && pickFrom(search([head], place).map((x) => x.m))) || pickFrom(search([head]).filter((x) => x.score >= 3).map((x) => x.m));
  if (!alt) alt = pickFrom(similarItems(fold(phrase)));
  if (!alt) {
    const drink = /(пив|вин[оау]|шампан|водк|конья|алког|коктейл|сыра)/.test(phrase.toLowerCase());
    const base: Request = { kind: drink ? "drink" : undefined, exclude: r.exclude, spicy: r.spicy, people: 1, restaurant: place, cuisine: r.cuisine, budget: r.budget && r.people === 1 ? r.budget : undefined };
    for (const pl of rankPlaces(base, ctx.now)) { const c = compose(pl, base, ctx.now); if (c) { alt = item(c.cart[0].id); break; } }
  }
  const text = [
    place && (!head || !search([head], place).length || !nowhere) ? t(L, "notInPlace", { place, about: about(s, place) }) : "",
    nowhere ? t(L, "notInGroup", { dish: phrase }) : "",
  ].filter(Boolean).join(" ");
  if (!alt) { s.stage = "idle"; return [{ text: join(text, t(L, "whatElse")), buttons: btn(s, "menu", "manager") }]; }
  delete s.req.restaurant;
  s.restaurant = alt.r; s.stage = "offer"; s.shown.push(alt.id);
  s.cart = [{ id: alt.id, qty: Math.max(1, Math.ceil((r.people ?? 1) / alt.s)) }];
  s.req.dish = head ? [head] : undefined;
  return [{ text: join(text + " " + t(L, "instead", { item: title(alt), place: alt.r, price: money(alt.p) }), timeNote(s, ctx), dietNotes(s)), buttons: btn(s, "checkout", "more", "manager") }];
}

/** Справочные вопросы. Набор гостя не меняем; если в той же фразе есть заказ, отвечает обычный разбор. */
async function faqReply(s: Session, p: Parsed, key: Faq, ctx: Ctx, first: boolean): Promise<Reply[] | undefined> {
  const dish = p.content.some((w) => search([w]).some((x) => x.score >= 4));
  const order = !!(p.req.people || p.req.budget || p.req.cuisine || dish);
  const say = (id: Parameters<typeof t>[1], ...b: string[]): Reply[] => {
    const r = withStage(s, t(s.lang, id));
    if (!s.cart.length && b.length) r.buttons = btn(s, ...b);
    return [r];
  };
  switch (key) {
    case "langKk": case "langRu":
      s.lang = key === "langKk" ? "kk" : "ru";
      if (dish || p.req.people || p.req.budget) { delete p.req.cuisine; return undefined; }
      return say("langOk", "idea", "menu");
    case "langs": return say("langs", "idea", "menu");
    case "trouble": return [{ text: t(s.lang, "trouble"), buttons: btn(s, "manager", "menu") }];
    case "rude": return [{ text: t(s.lang, "rude"), buttons: btn(s, "manager", "menu") }];
    case "about": return say("robot", "idea", "menu");
    case "places": return order || p.req.kids ? undefined : [menuReply(s)];
    case "addresses":
      if (order || p.req.mood) return undefined;
      return [withStage(s, p.req.restaurant ? hoursInfo(s, p.req.restaurant) : t(s.lang, "addresses", { list: RESTAURANTS.map((r) => `• ${r.name}: ${r.branches.map((b) => b.address).join("; ")}`).join("\n") }))];
    case "otherCity": return say("onlyAktobe", "idea", "menu");
    case "deliveryTime": {
      if (dish || p.req.people) return undefined;
      if (!s.cart.length && await ctx.activeOrder()) return myOrder(s, ctx);
      return [withStage(s, t(s.lang, "deliveryTime", { min: CONFIG.delivery.minMinutes, from: CONFIG.delivery.opens, to: CONFIG.delivery.closes }))];
    }
    case "delivery": return order || p.address || (s.cart.length && !/\?|(^|[^а-я])есть|доставляете|куда|минимал|зона|район|бар ма|сиз/.test(p.f + p.text)) ? undefined : [withStage(s, deliveryInfo(s))];
    case "pays":
      if (dish || p.req.people || s.wait === "pay") return undefined;
      if (s.cart.length && p.pay) s.order.pay = p.pay;
      return say("pays", "idea", "menu");
    case "noInfo": case "fresh":
      if (dish && !/свеж|жана ма/.test(p.f)) return undefined;
      if (p.req.people || p.req.budget) {      // «Двое до 7000, и чтобы была парковка»: отвечаем на оба
        p.content = []; p.phrase = []; delete p.req.protein; delete p.req.mood;
        const r = await onOrderText(s, p, ctx); r[0].text = join(t(s.lang, "noInfo"), r[0].text); return r;
      }
      return say("noInfo", "manager", "menu");
    case "privacy": return say("privacy", "idea", "menu");
    case "tooBig": return [{ text: t(s.lang, "tooBig", { max: CONFIG.limits.maxPeople }), buttons: btn(s, "manager", "menu") }];
    case "prices": return say("prices", "idea", "menu");
    case "health": return say("health", "manager", "menu");
    case "preorder": return order ? undefined : [withStage(s, t(s.lang, "preorder", { days: CONFIG.delivery.maxDaysAhead }))];
    case "pickup": return order || (s.cart.length && !/\?/.test(p.text)) ? undefined : say("pickup", "idea", "menu");
    case "wish":
      if (dish) return undefined;
      if (!s.cart.length) return say("noInfo", "manager", "menu");
      addNote(s, "пожелание: " + p.text.trim().slice(0, 100));
      return [withStage(s, t(s.lang, "wish", { what: p.text.trim().slice(0, 100) }))];
    case "portion": {
      const list = aboutItems(s, p);
      if (!list.length) return p.req.people ? undefined : say("portionAsk", "menu");
      return [withStage(s, list.map((m) => t(s.lang, m.s > 1 ? "portion" : "portionOne", { item: title(m), w: m.w || "—", n: m.s })).join("\n"))];
    }
    case "noAlcohol": return dish ? undefined : say("noAlcohol", "idea", "menu");
    case "noPork": return say("noPork", "idea", "menu");
    case "popular": case "idea": {
      const more = order || p.req.restaurant || p.req.kind || p.req.protein || p.req.mood || p.req.kids || p.req.exclude || p.req.spicy !== undefined || p.content.some((w) => inMenuWords(w));
      if (more || s.cart.length || s.stage === "ask" || p.describe) return undefined;
      absorbWant(s, p);
      const q = askSomething(s, ctx);
      q.text = join(first && t(s.lang, "helloShort"), key === "popular" && t(s.lang, "noRating"), q.text);
      return [q];
    }
    case "offtopic": {
      if (order || p.content.some((w) => search([w]).some((x) => x.score >= 4))) return undefined;
      return s.cart.length ? resumeStage(s, ctx).then((r) => { r[0].text = join(t(s.lang, "onlyFood"), r[0].text); return r; }) : [fallback(s)];
    }
  }
}

/** О каких блюдах вопрос: о названном, о предложенной добавке или обо всём наборе. */
function aboutItems(s: Session, p: Parsed): MenuItem[] {
  const names = p.content.filter((w) => search([w]).length);
  if (names.length) { const f = search(names); return f.length ? [(f.find((x) => s.cart.some((l) => l.id === x.m.id)) ?? f[0]).m] : []; }
  if (s.stage === "upsell" && s.upsell) return [item(s.upsell.id)];
  return s.cart.slice(0, 4).map((l) => item(l.id));
}

/** «А он острый?», «лагман острый?»: отвечаем по отметкам базы. */
function spicyReply(s: Session, p: Parsed): Reply | undefined {
  if (p.want || p.req.people || p.req.budget || s.stage === "ask") return undefined;
  const asks = /\?/.test(p.text) ? /(остр(ый|ая|ое|ые|о)|ащы|ашы|ашшы)/.test(p.f) : /((он|она|оно|они|это) (очень )?остр|остр[а-я]+ (ли )?(он|она|это|они)(?![а-я])|(ащы|ашы|ашшы) (ма|па))/.test(p.f);
  if (!asks || /(без|не) остр|неостр|можно|другое/.test(p.f)) return undefined;
  const list = aboutItems(s, p);
  if (!list.length) return undefined;
  return withStage(s, list.map((m) => t(s.lang, m.hot ? "isHot" : m.note ? "isNote" : "isMild", { item: title(m) })).join("\n"));
}

const ORDINAL: [RegExp, number][] = [[/(^|[^а-я])(перв(ый|ая|ое|ую)|биринши)/, 0], [/(^|[^а-я])(втор(ой|ая|ое|ую)|екинши)/, 1], [/(^|[^а-я])(трет(ий|ья|ье|ью)|ушинши)/, 2], [/(^|[^а-я])(четверт(ый|ая|ое|ую)|тортинши)/, 3], [/(^|[^а-я])(пят(ый|ая|ое|ую)|бесинши)/, 4], [/(^|[^а-я])последн(ий|яя|ее|юю)/, -1]];

/** «Какие есть супы?», «десерты бар ма?»: показываем примеры с ценами, а не сразу спрашиваем про людей. */
function kindList(s: Session, p: Parsed): Reply | undefined {
  if (p.req.people || p.req.budget || p.req.cuisine || p.describe || p.price || hasSlots(p)) return undefined;
  if (!/(^|[^а-я])(какие|какой|какая|какое|что|есть|список|виды|перечисли|покажи|кандай|не бар|бар ма|бар)(?![а-я])|сам[а-я]+ дорог|ен кымбат|чем запи|(^|[^а-я])(супы|салаты|десерты|напитки|завтраки|закуски|гарниры|десерттер|сусындар|салаттар)(?![а-я])/.test(p.f) || (p.want && !/есть|что|какие|бар/.test(p.f))) return undefined;
  if (/(чем запить|чем запивать|что попить) ?/.test(p.f) && !p.req.restaurant && !s.cart.length) {
    const main = words(p.text).map((w) => search([w])[0]).find((x) => x && x.score >= 5);
    if (main) p.req.restaurant = main.m.r;
  }
  const which = /(^|[^а-я])(какие|какой|какая|какое|виды|список|перечисли|кандай)(?![а-я])/.test(p.f);
  const top = /(сам[а-я]+ дорог|ен кымбат)/.test(p.f);
  const kind = p.req.kind; const protein = p.req.protein;
  // Заказ уже собирается в одном ресторане: показываем, что ещё есть там же.
  const place = p.req.restaurant ?? (s.cart.length && MENU.filter((m) => m.r === s.restaurant && (m.k === kind || (kind === "drink" && m.k === "hotdrink"))).length > 1 ? s.restaurant : undefined);
  const names = /чем запи/.test(p.f) ? [] : p.content.filter((w) => !isGeneric(w));
  let list: MenuItem[];
  if (names.length) { if (!(which || top) || names.length > 1) return undefined; list = search(names, place).filter((x) => x.score >= 3).map((x) => x.m); }
  else if (kind) list = MENU.filter((m) => m.k === kind || (kind === "drink" && m.k === "hotdrink"));
  else if (protein) list = MENU.filter((m) => m.t.includes(protein) && ["main", "soup", "salad", "snack"].includes(m.k));
  else if (top) list = MENU.filter((m) => m.k === "main");
  else return undefined;
  const ex = [...s.req.exclude, ...(p.req.exclude ?? [])];
  list = list.filter((m) => (!place || m.r === place) && !m.x && m.s === 1 && allowed(m, ex, p.req.spicy ?? s.req.spicy) && (!protein || m.t.includes(protein))).sort((a, b) => (top ? b.p - a.p : a.p - b.p));
  // По очереди из разных ресторанов, чтобы список не был из одного меню.
  const pick: MenuItem[] = []; const seen = new Set<string>();
  for (let round = 0; round < 8 && pick.length < 8; round++) for (const r of RESTAURANTS) {
    const m = list.find((x) => x.r === r.name && !seen.has(words(x.n).slice(0, 2).join(" ")));
    if (m && pick.length < 8) { pick.push(m); seen.add(words(m.n).slice(0, 2).join(" ")); }
  }
  if (pick.length < 2) return undefined;
  pick.sort((a, b) => (top ? b.p - a.p : a.p - b.p));
  const lines = pick.map((m) => `• ${title(m)}, ${money(m.p)}${place ? "" : ` (${m.r})`}`).join("\n");
  s.listed = pick.map((m) => m.id);
  if (s.cart.length) return withStage(s, t(s.lang, "examples", { list: lines }));
  s.stage = "ask"; s.asked.push("what");
  s.req.exclude = [...new Set(ex)];
  if (kind) s.req.kind = kind;
  if (protein) s.req.protein = protein;
  if (place) s.req.restaurant = place;
  return { text: join(t(s.lang, "examples", { list: lines }), ex.length > 0 && t(s.lang, p.req.allergy || s.req.allergy ? "allergyNote" : "dietNote"), t(s.lang, "pickOne")), buttons: btn(s, "idea", "menu") };
}

/** Есть ли всё это в блюде. «Мясо» проверяем по данным базы: в описании может стоять «говядина». */
const hasInside = (m: MenuItem, what: string[]) => what.every((w) => covers(m, [w]) || contains(m, ingredient(w)));

/** «Есть ли в плове мясо?», «что в донере», «пловта ет бар ма»: спрашивают о блюде, а не заказывают его. */
function insideQuestion(p: Parsed): { dish: string[]; what: string[] } | undefined {
  if (/(хочу|хотим|хочется|закаж|оформ|дай|возьм|привез|принес|добав|убер|замени|керек|бериниз|косыныз|без )/.test(p.f)) return undefined;
  const isDish = (w: string) => p.content.includes(w) && search([w]).length > 0;
  const ru = [...p.f.matchAll(/(?:^|[^а-я])в(?:о)? ([а-я]{3,}(?:е|и|ах|ях|ой|ом))(?![а-я])/g)].map((m) => m[1]).find(isDish);
  const kk = /(бар ма|не бар|бар(?![а-я]))/.test(p.f) ? p.content.find((w) => /[тд][ае]$/.test(w) && search([w.slice(0, -2)]).length > 0) : undefined;
  if (kk) return { dish: [kk.slice(0, -2)], what: p.content.filter((w) => w !== kk) };
  if (!ru || !/(\?|(^| )(есть|что|чего|какое|какой|какая|какие|сколько|ли|или|много)(?![а-я]))/.test(p.f + (/\?/.test(p.text) ? "?" : ""))) return undefined;
  // «Какое мясо в донере?»: ответ в самом описании, «да» или «нет» тут не к месту.
  return { dish: [ru], what: /(^| )(какое|какой|какая|какие|сколько|или)(?![а-я])/.test(p.f) ? [] : p.phrase.filter((w) => w !== ru) };
}

function describe(s: Session, p: Parsed, dish: string[], what: string[]): Reply | undefined {
  const inCart = new Set(s.cart.map((l) => l.id));
  const found = dish.length ? search(dish, p.req.restaurant) : [];
  // Сначала то, что уже в наборе: гость чаще всего спрашивает именно о нём.
  const hit = found.find((x) => inCart.has(x.m.id)) ?? search(dish, p.req.restaurant ?? s.restaurant)[0] ?? found[0];
  // «Чем отличается дурум от донера»: блюда два, описываем оба.
  const each = hit ? [] : dish.map((w) => { const f = search([w], p.req.restaurant); return (f.find((x) => inCart.has(x.m.id)) ?? f[0])?.m; }).filter((m) => !!m);
  const extra = s.stage === "upsell" && s.upsell && !dish.length ? [item(s.upsell.id)] : [];
  const list = extra.length ? extra : hit ? [hit.m] : each.length ? each.slice(0, 2) : dish.some((w) => inMenuWords(w)) ? [] : s.cart.slice(0, 3).map((l) => item(l.id));
  if (!list.length) return undefined;
  const text = list.map((m) => (m.d
    ? t(s.lang, "about", { item: `${title(m)} (${m.r})`, price: money(m.p), portion: m.w ? `, ${m.w}` : "", text: m.d.slice(0, 350) })
    : t(s.lang, "aboutNone", { item: `${title(m)} (${m.r})`, price: money(m.p) }))).join("\n\n");
  const answer = what.length ? t(s.lang, hasInside(list[0], what) ? "inside" : "notInside", { item: title(list[0]), what: original(p.text, what) }) : "";
  const calories = /(калори|ккал|кбжу)/.test(p.f) ? t(s.lang, "noCalories") : "";
  if (!s.cart.length) { s.cart = [{ id: list[0].id, qty: 1 }]; s.restaurant = list[0].r; s.stage = "offer"; s.req.dish = dish; }
  if (p.req.allergy) { s.req.allergy = true; s.req.exclude = [...new Set([...s.req.exclude, ...(p.req.exclude ?? [])])]; }
  return withStage(s, join(s.req.allergy && t(s.lang, "allergyNote"), answer, calories, text));
}

// ─────────────────────────── Изменения набора ───────────────────────────

async function another(s: Session, ctx: Ctx, skip?: string): Promise<Reply[]> {
  const r = s.req;
  if (r.dish?.length) {
    const nextOne = search(r.dish).map((x) => x.m).filter((m) => m.r !== skip && !s.shown.includes(m.id) && allowed(m, r.exclude, r.spicy) && m.s <= (r.people ?? 1) && (!r.budget || m.p * (r.people ?? 1) <= r.budget))
      .sort((a, b) => Number(openNow(b.r, ctx.now)) - Number(openNow(a.r, ctx.now)))[0];
    if (nextOne) {
      s.restaurant = nextOne.r; s.cart = [{ id: nextOne.id, qty: Math.ceil((r.people ?? 1) / nextOne.s) }]; s.shown.push(nextOne.id); s.stage = "offer"; s.upsell = undefined;
      return [offer(s, ctx)];
    }
    delete r.dish;
  }
  r.people ??= 1;
  const places = rankPlaces(r, ctx.now);
  const i = places.indexOf(s.restaurant!);
  const order = [...places.slice(i + 1), ...places.slice(0, i + 1)];
  for (const place of order) {
    if (place === skip) continue;
    const pick = compose(place, r, ctx.now, s.shown);
    if (!pick || (place === s.restaurant && pick.cart.every((l) => s.shown.includes(l.id)))) continue;
    s.restaurant = place; s.cart = pick.cart; s.stage = "offer"; s.upsell = undefined;
    s.shown.push(...pick.cart.map((l) => l.id));
    return [offer(s, ctx)];
  }
  s.shown = s.cart.map((l) => l.id);
  return [withStage(s, t(s.lang, "noMore"))];
}

async function cheaper(s: Session, p: Parsed, ctx: Ctx): Promise<Reply[]> {
  const was = total(s.cart); const old = structuredClone(s);
  s.req.budget = p.req.budget ?? Math.floor(was * 0.85);
  s.req.people ??= 1; delete s.req.dish; s.shown = [];
  const here: Request = { ...s.req, restaurant: s.restaurant };
  for (const [place, req] of [[s.restaurant!, here], ...rankPlaces(s.req, ctx.now).map((x) => [x, s.req] as const)] as [string, Request][]) {
    const pick = compose(place, req, ctx.now);
    if (pick && pick.sum < was) { s.restaurant = place; s.cart = pick.cart; s.stage = "offer"; s.upsell = undefined; if (!p.req.budget) delete s.req.budget; return [offer(s, ctx)]; }
  }
  Object.assign(s, old);
  return [withStage(s, t(s.lang, "noCheaper"))];
}

/** «А без острого?» относится к уже предложенным блюдам. */
async function tighten(s: Session, p: Parsed, ctx: Ctx): Promise<Reply[]> {
  const r = s.req;
  if (p.req.spicy === false) r.spicy = false;
  if (p.req.exclude) r.exclude = [...new Set([...r.exclude, ...p.req.exclude])];
  if (p.req.allergy) r.allergy = true;
  const items = s.cart.map((l) => item(l.id));
  const bad = items.filter((m) => !allowed(m, r.exclude, r.spicy));
  if (!bad.length) {
    const hot = MENU.filter((m) => m.r === s.restaurant && m.hot && m.k === items[0].k).slice(0, 2).map((m) => `«${title(m)}»`);
    const say = p.req.exclude ? undefined : join(t(s.lang, "notHotAll"), hot.length > 0 && t(s.lang, "avoidHot", { list: hot.join(", ") }));
    return [withStage(s, join(say, dietNotes(s)))];
  }
  // Меняем только неподходящие блюда на похожие из того же ресторана.
  const swapped: Line[] = [];
  for (const l of s.cart) {
    const m = item(l.id);
    if (allowed(m, r.exclude, r.spicy)) { swapped.push(l); continue; }
    const pick = (list: MenuItem[]) => list
      .filter((x) => allowed(x, r.exclude, r.spicy) && !x.x && x.s === m.s && !swapped.some((y) => y.id === x.id) && !s.cart.some((y) => y.id === x.id))
      .sort((a, b) => Math.abs(a.p - m.p) - Math.abs(b.p - m.p) + (a.c === m.c ? -500 : 0) - (b.c === m.c ? -500 : 0))
      .find((x) => !r.budget || total(s.cart) + (x.p - m.p) * l.qty <= r.budget);
    const like = pick(search(r.dish ?? [], m.r).map((x) => x.m)) ?? pick(MENU.filter((x) => x.r === m.r && x.k === m.k));
    if (!like) { const n = conflictNote(s, bad); return [withStage(s, join(n, r.dish?.length ? undefined : t(s.lang, "dietNone")))]; }
    swapped.push({ id: like.id, qty: l.qty });
  }
  s.cart = swapped; s.upsell = undefined; s.stage = "offer";
  return [offer(s, ctx)];
}

async function editCart(s: Session, p: Parsed, ctx: Ctx): Promise<Reply[] | undefined> {
  const L = s.lang; const notes: string[] = [];
  const [offPart, onPart] = p.intents.has("remove") ? p.text.split(/\s(?:на|орнына)\s/i) : ["", p.text];
  let touched = false;
  if (p.intents.has("remove")) {
    const w = parse(offPart, ctx.now).content.concat(parse(offPart, ctx.now).phrase).filter((x, i, a) => a.indexOf(x) === i);
    if (!w.length && !p.req.exclude) return undefined;
    const ids = new Set(search(w).map((x) => x.m.id));
    const gone = s.cart.filter((l) => ids.has(l.id) || (w.length && words(item(l.id).n).some((n) => w.some((x) => same(n, x)))));
    if (!gone.length) { if (p.req.exclude) return undefined; return [withStage(s, t(L, "notInCart"))]; }
    s.cart = s.cart.filter((l) => !gone.includes(l)); touched = true;
    if (!s.cart.length && !onPart) { reset(s); return [{ text: t(L, "emptied"), buttons: btn(s, "idea", "menu") }]; }
    notes.push(t(L, "removed", { item: gone.map((l) => title(item(l.id))).join(", "), sum: money(total(s.cart)) }));
  }
  if (onPart) {
    const q = parse(onPart, ctx.now);
    if (q.content.length) {
      const place = q.req.restaurant ?? s.restaurant!;
      for (const w of splitDishes(q, q.content, place)) {
        const m = place === s.restaurant ? bestDish(w.dish, place, s.req, 1) : undefined;
        if (!m) {
          const phrase = original(onPart, w.dish);
          await ctx.event("miss", phrase, s.restaurant);
          const elsewhere = search(w.dish)[0]?.m;
          notes.push(t(L, "missing", { place: s.restaurant!, list: `«${phrase}»` }));
          if (elsewhere) notes.push(t(L, "onePlace", { place: s.restaurant! }));
          continue;
        }
        const l = s.cart.find((x) => x.id === m.id); const qty = w.qty ?? 1;
        if (l) l.qty = Math.min(l.qty + qty, CONFIG.limits.maxQty); else s.cart.push({ id: m.id, qty });
        touched = true;
        notes.push(t(L, "added", { item: `${title(m)}${qty > 1 ? ` ×${qty}` : ""}, ${money(m.p * qty)}`, sum: money(total(s.cart)) }));
      }
    }
  }
  if (!s.cart.length) { reset(s); return [{ text: join(...notes, t(L, "emptied")), buttons: btn(s, "idea", "menu") }]; }
  if (touched) recheck(s);
  if (s.stage === "offer") return [withStage(s, notes.join("\n"))];
  const r = await resumeStage(s, ctx);
  r[0].text = join(...notes, r[0].text);
  return r;
}
/** Состав заказа изменился: черновик новый, а допродажу второй раз не предлагаем. */
function recheck(s: Session) { s.draft = undefined; if (s.upsell) s.upsell.done = true; if (s.stage === "upsell") s.stage = "details"; }

// ─────────────────────────── Оформление ───────────────────────────

async function accept(s: Session, ctx: Ctx, _p?: Parsed): Promise<Reply[]> {
  if (!s.upsell) {
    const sum = total(s.cart);
    const free = CONFIG.delivery.freeFrom[s.order.zone ?? "city"];
    const need = s.order.type === "delivery" && sum < free && free - sum <= 2500 ? free - sum : 0;
    const m = pickUpsell(s.cart, s.restaurant!, s.req, need);
    if (m) {
      s.upsell = { id: m.id, done: false }; s.stage = "upsell";
      const after = sum + m.p; const closes = need > 0 && after >= free;
      const text = join(
        t(s.lang, closes ? "upsellFree" : "upsell", { item: title(m), price: money(m.p), sum: money(after), gap: money(need) }),
        !!s.req.budget && after > s.req.budget && t(s.lang, "upsellOver", { over: money(after - s.req.budget) }));
      return [{ text, buttons: btn(s, "add", "no") }];
    }
    s.upsell = { id: "", done: true };
  }
  s.stage = "details";
  return next(s, ctx);
}

async function upsellAnswer(s: Session, yes: boolean, ctx: Ctx, p?: Parsed): Promise<Reply[]> {
  const u = s.upsell!; u.done = true; s.stage = "details";
  let said: string | undefined;
  if (yes && u.id) {
    const m = item(u.id); const l = s.cart.find((x) => x.id === m.id);
    if (l) l.qty++; else s.cart.push({ id: m.id, qty: 1 });
    said = t(s.lang, "added", { item: title(m), sum: money(total(s.cart)) });
  }
  const r = p?.time || p?.asap ? await takeTime(s, p.time, ctx) : await next(s, ctx);
  if (said) r[0].text = join(said, r[0].text);
  return r;
}

/** Задаёт следующий недостающий вопрос, а когда всё известно, показывает итог. */
async function next(s: Session, ctx: Ctx): Promise<Reply[]> {
  const o = s.order; const L = s.lang;
  s.stage = "details";
  const wait = (slot: Session["wait"], key: string, buttons?: Button[]): Reply[] => { s.wait = slot; return [{ text: t(L, key), buttons }]; };
  if (!o.type) return wait("type", "askType", btn(s, "delivery", "pickup"));
  const branches = RESTAURANTS.find((r) => r.name === s.restaurant)!.branches;
  if (o.type === "pickup" && branches.length > 1 && o.branch === undefined) {
    return wait("branch", "askBranch", branches.map((b, i) => ({ id: `branch:${i}`, title: b.address.replace("пр. ", "").slice(0, 20) })));
  }
  if (o.type === "delivery" && !o.zone) return wait("zone", "askZone", btn(s, "city", "suburb"));
  if (o.type === "delivery" && !o.address) return wait("address", "askAddress");
  if (!o.time) {
    if (s.wantTime) { const w = s.wantTime; delete s.wantTime; return takeTime(s, w, ctx); }
    if (o.asap) return takeTime(s, undefined, ctx);
    s.wait = "time";
    return [timeQuestion(s, ctx, "askTime")];
  }
  if (!fits(s.restaurant!, o.type, ctx.now, o.time, branchOf(s))) { const w = o.time; delete o.time; return takeTime(s, o.asap ? undefined : w, ctx); }
  if (!o.pay) return wait("pay", "askPay", CONFIG.payments.map((x) => ({ id: "pay:" + x.id, title: x[L] })));
  s.stage = "confirm"; delete s.wait;
  s.draft ??= crypto.randomUUID();
  return [{ text: summary(s, ctx), buttons: btn(s, "confirm", "edit", "cancel") }];
}

const branchOf = (s: Session) => (s.order.type === "pickup" ? s.order.branch : undefined);

function timeQuestion(s: Session, ctx: Ctx, key: string): Reply {
  const near = earliest(s.restaurant!, s.order.type ?? "delivery", ctx.now, branchOf(s));
  s.offerTime = near;
  return { text: t(s.lang, key, { time: near ? when(near, ctx.now, s.lang) : "" }), buttons: btn(s, "asap") };
}

/** Ставит время, если оно реально. undefined значит «как можно быстрее». */
async function takeTime(s: Session, want: number | undefined, ctx: Ctx): Promise<Reply[]> {
  const o = s.order; const place = s.restaurant!;
  if (s.stage === "offer") { if (want) s.wantTime = want; return accept(s, ctx); }
  if (!o.type) { if (want) s.wantTime = want; else o.asap = true; return next(s, ctx); }
  const near = earliest(place, o.type, ctx.now, branchOf(s));
  if (want === undefined) { o.time = near; o.asap = true; delete s.offerTime; return next(s, ctx); }
  if (fits(place, o.type, ctx.now, want, branchOf(s))) { o.time = want; o.asap = false; delete s.offerTime; return next(s, ctx); }
  const best = nearest(place, o.type, ctx.now, want, branchOf(s));
  s.stage = "details"; s.wait = "time"; s.offerTime = best; delete o.time; o.asap = false;
  return [{ text: t(s.lang, "badTime", { want: when(want, ctx.now, s.lang), time: best ? when(best, ctx.now, s.lang) : "" }), buttons: btn(s, "ok_time") }];
}

export function courierText(lang: Lang, o: Order, sum: number): { short: string; full: string } {
  if (o.type !== "delivery") return { short: "", full: "" };
  const free = CONFIG.delivery.freeFrom[o.zone ?? "city"];
  if (sum >= free) return { short: "", full: t(lang, "free") };
  return { short: t(lang, "plusCourier", { from: money(CONFIG.delivery.courierFrom) }), full: t(lang, "courier", { from: money(CONFIG.delivery.courierFrom), free: money(free) }) };
}

function summary(s: Session, ctx: Ctx): string {
  const o = s.order; const L = s.lang; const sum = total(s.cart);
  const pay = CONFIG.payments.find((x) => x.id === o.pay)?.[L] ?? "";
  const branch = RESTAURANTS.find((r) => r.name === s.restaurant)!.branches[o.branch ?? 0];
  return join(
    t(L, "summary", { place: s.restaurant! }), cartText(s), t(L, "sumFood", { sum: money(sum) }),
    courierText(L, o, sum).full,
    o.type === "delivery" ? t(L, "toAddress", { address: o.address! }) : t(L, "pickupAt", { address: branch.address }),
    t(L, "atTime", { time: when(o.time!, ctx.now, L) }), t(L, "payBy", { pay }),
    s.notes.length > 0 && t(L, "notesLine", { notes: s.notes.join("; ") }),
    t(L, "confirmAsk"));
}

async function confirm(s: Session, ctx: Ctx): Promise<Reply[]> {
  const o = s.order;
  // Пока гость думал, время могло уйти: проверяем ещё раз.
  if (!o.time || !fits(s.restaurant!, o.type!, ctx.now, o.time, branchOf(s))) {
    if (o.asap) { o.time = earliest(s.restaurant!, o.type!, ctx.now, branchOf(s)); } else return next(s, ctx);
  }
  const sum = total(s.cart); const c = courierText(s.lang, o, sum);
  const saved = await ctx.createOrder({
    draft: s.draft!, restaurant: s.restaurant!, subtotal: sum, courier: courierText("ru", o, sum).full, order: { ...o }, notes: [...s.notes],
    lines: s.cart.map((l) => ({ id: l.id, name: title(item(l.id)), qty: l.qty, price: item(l.id).p })),
  });
  await ctx.event("order", s.restaurant!, s.restaurant);
  const text = t(s.lang, "confirmed", { id: saved.id, place: s.restaurant!, time: when(o.time!, ctx.now, s.lang), sum: money(sum), courier: c.short });
  reset(s);
  return [{ text }];
}

/** Возвращает к месту, где остановились. */
async function resumeStage(s: Session, ctx: Ctx): Promise<Reply[]> {
  if (s.stage === "offer") return [offer(s, ctx)];
  if (s.stage === "upsell" && s.upsell && !s.upsell.done) {
    const m = item(s.upsell.id);
    return [{ text: t(s.lang, "upsell", { item: title(m), price: money(m.p), sum: money(total(s.cart) + m.p) }), buttons: btn(s, "add", "no") }];
  }
  return next(s, ctx);
}
/** Добавляет к справке короткий возврат к заказу. */
function withStage(s: Session, text: string): Reply {
  if (s.stage === "offer" && s.cart.length) return { text: join(text, cartText(s), sumText(s), t(s.lang, "checkout")), buttons: btn(s, "checkout", "more", "manager") };
  if (s.stage === "confirm") return { text: join(text, t(s.lang, "confirmAsk")), buttons: btn(s, "confirm", "edit", "cancel") };
  if (s.stage === "details" && s.wait === "address") return { text: join(text, t(s.lang, "badAddress")) };
  if (s.stage === "details" && s.wait === "type") return { text: join(text, t(s.lang, "askType")), buttons: btn(s, "delivery", "pickup") };
  if (s.stage === "details" && s.wait === "zone") return { text: join(text, t(s.lang, "askZone")), buttons: btn(s, "city", "suburb") };
  if (s.stage === "details" && s.wait === "time") return { text: join(text, t(s.lang, "unclearTime")), buttons: btn(s, "asap") };
  if (s.stage === "details" && s.wait === "pay") return { text: join(text, t(s.lang, "askPay")), buttons: CONFIG.payments.map((x) => ({ id: "pay:" + x.id, title: x[s.lang] })) };
  if (s.stage === "upsell" && s.upsell) {
    const m = item(s.upsell.id);
    return { text: join(text, t(s.lang, "upsell", { item: title(m), price: money(m.p), sum: money(total(s.cart) + m.p) })), buttons: btn(s, "add", "no") };
  }
  return { text, buttons: s.cart.length ? undefined : btn(s, "idea", "menu") };
}

// ─────────────────────────── Заказы гостя, менеджер, справка ───────────────────────────

async function cancel(s: Session, ctx: Ctx): Promise<Reply[]> {
  if (s.cart.length) { reset(s); return [{ text: t(s.lang, "dropped"), buttons: btn(s, "idea", "menu") }]; }
  const o = await ctx.activeOrder();
  if (!o) return [{ text: t(s.lang, "noOrder"), buttons: btn(s, "idea", "menu") }];
  const ok = await ctx.cancelOrder(o.id);
  return [{ text: t(s.lang, ok ? "orderCancelled" : "tooLate", { id: o.id }), buttons: ok ? undefined : btn(s, "manager") }];
}

async function myOrder(s: Session, ctx: Ctx): Promise<Reply[]> {
  const o = await ctx.activeOrder();
  if (!o) return [withStage(s, t(s.lang, "noOrder"))];
  const text = t(s.lang, "myOrder", {
    id: o.id, place: o.restaurant, what: o.lines.map((l) => `${l.name}${l.qty > 1 ? ` ×${l.qty}` : ""}`).join(", "),
    sum: money(o.subtotal), time: when(o.order.time!, ctx.now, s.lang), status: t(s.lang, "st_" + o.status),
  });
  return [{ text, buttons: o.status === "new" ? btn(s, "move", "cancel", "manager") : btn(s, "manager") }];
}

async function startMove(s: Session, ctx: Ctx): Promise<Reply[]> {
  const o = await ctx.activeOrder();
  if (!o) return [{ text: t(s.lang, "noOrder"), buttons: btn(s, "idea", "menu") }];
  if (o.status !== "new") return [{ text: t(s.lang, "tooLate", { id: o.id }), buttons: btn(s, "manager") }];
  s.moving = o.id;
  return [{ text: t(s.lang, "askNewTime", { id: o.id }), buttons: btn(s, "asap") }];
}

async function doMove(s: Session, ctx: Ctx, want?: number): Promise<Reply[]> {
  const o = await ctx.activeOrder();
  if (!o || o.id !== s.moving) { delete s.moving; return [{ text: t(s.lang, "noOrder") }]; }
  const type = o.order.type!; const branch = type === "pickup" ? o.order.branch : undefined;
  const time = want ?? earliest(o.restaurant, type, ctx.now, branch)!;
  if (!fits(o.restaurant, type, ctx.now, time, branch)) {
    const best = nearest(o.restaurant, type, ctx.now, time, branch); s.offerTime = best;
    return [{ text: t(s.lang, "badTime", { want: when(time, ctx.now, s.lang), time: best ? when(best, ctx.now, s.lang) : "" }), buttons: btn(s, "ok_time") }];
  }
  delete s.moving; delete s.offerTime;
  const ok = await ctx.moveOrder(o.id, time);
  return [{ text: t(s.lang, ok ? "orderMoved" : "tooLate", { id: o.id, time: when(time, ctx.now, s.lang) }) }];
}

/** «Как в прошлый раз»: блюда те же, цены берём из базы заново. */
async function repeat(s: Session, ctx: Ctx): Promise<Reply[]> {
  const last = await ctx.lastOrder();
  const lines = last?.lines.filter((l) => MENU.some((m) => m.id === l.id)) ?? [];
  if (!last || !lines.length) { reset(s); return [ask(s, "noRepeat", "what", btn(s, "idea", "menu"))]; }
  reset(s);
  s.restaurant = last.restaurant; s.cart = lines.map((l) => ({ id: l.id, qty: l.qty })); s.stage = "offer";
  s.order = { type: last.order.type, branch: last.order.branch, zone: last.order.zone, address: last.order.address, pay: last.order.pay };
  s.notes = [...last.notes]; s.shown = lines.map((l) => l.id);
  return [offer(s, ctx, [], t(s.lang, "repeat", { place: last.restaurant }))];
}

async function manager(s: Session, ctx: Ctx, text: string): Promise<Reply[]> {
  s.pausedUntil = ctx.now + CONFIG.limits.pauseMinutes * 60_000;
  const cart = s.cart.length ? ` Набирает: ${s.restaurant}, ${s.cart.map((l) => `${item(l.id).n} ×${l.qty}`).join(", ")}.` : "";
  await ctx.callManager((text ? `«${text.slice(0, 200)}».` : "Нажал кнопку.") + cart);
  return [{ text: t(s.lang, "managerCalled"), buttons: btn(s, "resume") }];
}

/** По одному недорогому примеру из категорий ресторана. */
function placeMenu(s: Session, place: string): Reply {
  s.stage = "ask"; s.req.restaurant = place; s.asked.push("people");
  const seen = new Map<string, MenuItem>();
  for (const m of MENU) if (m.r === place && !m.x && !["sauce", "bread"].includes(m.k) && (!seen.has(m.c) || m.p < seen.get(m.c)!.p)) seen.set(m.c, m);
  const list = [...seen.values()].slice(0, 8).map((m) => `• ${title(m)}, ${money(m.p)}`).join("\n");
  return { text: t(s.lang, "placeMenu", { place, about: about(s, place), list }), buttons: btn(s, "idea", "manager") };
}

const placeButtons = (s: Session): Button[] => RESTAURANTS.map((r) => ({ id: "rest:" + r.name, title: r.name, desc: about(s, r.name) }));
const menuReply = (s: Session): Reply => ({ text: t(s.lang, "menu"), list: t(s.lang, "b_choose"), buttons: placeButtons(s) });

function hoursInfo(s: Session, place?: string): string {
  if (place) return t(s.lang, "hours", { place, hours: hoursText(place) });
  const d = CONFIG.delivery;
  return t(s.lang, "hoursAll", { from: d.opens, to: d.closes, list: RESTAURANTS.map((r) => `${r.name}: ${r.branches.map((b) => `${b.opens}–${b.closes}`).join(" / ")}`).join("\n") });
}
function deliveryInfo(s: Session): string {
  const d = CONFIG.delivery;
  return t(s.lang, "delivery", { from: d.opens, to: d.closes, city: money(d.freeFrom.city), suburb: money(d.freeFrom.suburb), courier: money(d.courierFrom), min: d.minMinutes });
}
