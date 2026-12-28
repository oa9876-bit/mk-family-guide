// Подбор: какой ресторан посоветовать и какие блюда уложить в бюджет.
// Здесь нет ИИ: только база, цены и арифметика, поэтому выдумать блюдо или цену нельзя.
import { CUISINES, PLACE_LIKE } from "./config.ts";
import { allowed, item, MENU, RESTAURANTS, search, total } from "./menu.ts";
import { same, words } from "./nlu.ts";
import { localMinutes, openNow } from "./time.ts";
import type { Kind, Line, MenuItem, Request } from "./types.ts";

const FOOD: Kind[] = ["main", "combo", "platter"];
const LIGHT: Kind[] = ["salad", "soup"];

const likeIndex = (m: MenuItem, stems: string[]) => {
  const n = words(m.n);
  return stems.findIndex((s) => n.some((w) => same(w, s) || (s.length > 4 && w.endsWith(s))));
};

/** Рестораны под запрос, лучший первым. */
export function rankPlaces(req: Request, now: number): string[] {
  const all = ranked(req, now);
  const rest = all.filter((r) => !req.avoid?.includes(r));
  return rest.length ? rest : all;
}
function ranked(req: Request, now: number): string[] {
  const all = RESTAURANTS.map((r) => r.name);
  if (req.restaurant) return [req.restaurant];
  let list: string[];
  const perHead = req.budget ? req.budget / (req.people ?? 1) : undefined;
  if (req.cuisine && CUISINES[req.cuisine]) list = [...CUISINES[req.cuisine].places];
  else if (req.kids || req.mood === "family") list = [...CUISINES.family.places];
  else if (req.kind === "breakfast") list = ["NAN Cakes&Bakes", "Traveler's Coffee", "Afsona Family"];
  else if (req.kind === "dessert" || req.kind === "hotdrink") list = ["Traveler's Coffee", "NAN Cakes&Bakes", "AFSONA"];
  else if (req.kind) list = ["AFSONA", "NAN Cakes&Bakes", "Traveler's Coffee", "Taksim Fast Food", "Afsona Family", "Wok Point", "Sarqyt"];
  else if (req.protein === "fish" || req.protein === "seafood") list = ["NAN Cakes&Bakes", "Sarqyt", "Traveler's Coffee", "Afsona Family", "Wok Point"];
  else if (req.protein === "horse") list = ["Sarqyt", "AFSONA", "Afsona Family"];
  else if (req.spicy === true) list = ["Wok Point", "Taksim Fast Food", "AFSONA", "NAN Cakes&Bakes"];
  else if (req.exclude.includes("meat")) list = ["Traveler's Coffee", "NAN Cakes&Bakes", "AFSONA", "Taksim Fast Food"];
  else if (req.mood === "light") list = ["Traveler's Coffee", "NAN Cakes&Bakes", "Afsona Family"];
  else if (req.mood === "festive") list = ["Sarqyt", "AFSONA", "NAN Cakes&Bakes"];
  else if (perHead !== undefined && perHead >= 9000) list = ["Sarqyt", "NAN Cakes&Bakes", "AFSONA"];
  else if (perHead !== undefined && perHead >= 4500) list = ["AFSONA", "NAN Cakes&Bakes", "Afsona Family", "Taksim Fast Food"];
  else if (perHead !== undefined && perHead < 3000) list = ["Taksim Fast Food", "Wok Point", "Traveler's Coffee", "AFSONA"];
  else list = localMinutes(now) < 660 ? ["NAN Cakes&Bakes", "Traveler's Coffee", "AFSONA"] : ["Taksim Fast Food", "AFSONA", "Wok Point", "Afsona Family"];
  for (const r of all) if (!req.cuisine && !list.includes(r)) list.push(r);
  // Открытые вперёд, порядок внутри групп сохраняется.
  return [...list.filter((r) => openNow(r, now)), ...list.filter((r) => !openNow(r, now))];
}

/** В ресторане бывает несколько кухонь: оставляем блюда той, которую просили. */
const CUISINE_FILTER: Record<string, Partial<Record<string, RegExp>>> = {
  asian: { "NAN Cakes&Bakes": /азия|удон/i, "Wok Point": /воккер|супы|комбо|роллы/i },
  japanese: { "Wok Point": /^роллы|рамен/i, "Friday": /^роллы/i, "Afsona Family": /японская/i },
  turkish: { "Sarqyt": /турецкая/i },
  kazakh: { "AFSONA": /бешбармак|куырдак|кеспе|нарын/i, "Afsona Family": /бешбармак|куырдак|кеспе|нарын/i, "Sarqyt": /горячие блюда|из печи|на мангале/i },
  uzbek: { "Afsona Family": /горячие блюда|мангал|тесто|комбо/i },
  european: { "NAN Cakes&Bakes": /паста|пиццет|основные/i },
  fastfood: { "Wok Point": /бургер|чикен|пицца/i, "Friday": /бургер|чикен/i },
};

function basePool(place: string, req: Request, people: number, now: number): MenuItem[] {
  let kinds: Kind[] = req.cuisine === "coffee" ? ["breakfast", "main"] : FOOD;
  if (req.kind) kinds = req.kind === "drink" ? ["drink", "hotdrink"] : [req.kind];
  else if (req.mood === "light") kinds = LIGHT;
  else if (req.exclude.includes("meat")) kinds = ["main", "salad", "soup", "pastry"];
  else if (localMinutes(now) < 660 && ["NAN Cakes&Bakes", "Traveler's Coffee"].includes(place)) kinds = ["breakfast", "main"];
  let pool = MENU.filter((m) => m.r === place && kinds.includes(m.k) && m.s <= Math.max(1, people) && allowed(m, req.exclude, req.spicy));
  if (pool.length === 0 && !req.kind) pool = MENU.filter((m) => m.r === place && ["main", "salad", "soup", "snack", "breakfast"].includes(m.k) && allowed(m, req.exclude, req.spicy));
  const cf = req.cuisine && !req.kind ? CUISINE_FILTER[req.cuisine]?.[place] : undefined;
  if (cf) { const p = pool.filter((m) => cf.test(m.c) || cf.test(m.n)); if (p.length) pool = p; }
  if (req.protein) { const p = pool.filter((m) => m.t.includes(req.protein!)); if (p.length) pool = p; }
  return pool;
}

export interface Pick { place: string; cart: Line[]; sum: number }

/**
 * Собирает набор на всех гостей. Идём «по едокам»: каждый раз берём лучшее блюдо,
 * после которого денег хватит накормить остальных хотя бы самым дешёвым.
 */
export function compose(place: string, req: Request, now: number, avoid: string[] = []): Pick | undefined {
  const people = Math.max(1, req.people ?? 1);
  const kids = Math.min(req.people ? req.kids ?? 0 : 0, people);
  const budget = req.budget ?? Infinity;
  const cart: Line[] = [];
  const add = (m: MenuItem, qty = 1) => { const l = cart.find((x) => x.id === m.id); if (l) l.qty += qty; else cart.push({ id: m.id, qty }); };
  const pool = basePool(place, req, people - kids, now);
  if (pool.length === 0) return undefined;
  const kidsPool = kids ? MENU.filter((m) => m.r === place && m.k === "kids" && allowed(m, req.exclude, req.spicy)) : [];

  let left = budget;
  const cheapKid = kidsPool.length ? Math.min(...kidsPool.map((m) => m.p)) : 0;
  let heads = people - (kidsPool.length ? kids : 0);
  const minHead = Math.min(...pool.map((m) => m.p / m.s));
  if (minHead * heads + cheapKid * (people - heads) > budget) return undefined;

  const like = [...(req.cuisine ? CUISINES[req.cuisine].like : []), ...(PLACE_LIKE[place] ?? [])];
  const sorted = pool.map((m) => m.p / m.s).sort((a, b) => a - b);
  const typical = sorted[Math.floor(sorted.length * 0.4)];
  const target = Number.isFinite(budget) ? Math.min((budget * (people >= 5 ? 0.78 : 0.88)) / people, typical * 1.8) : typical;
  const used = new Map<string, number>();
  const usedMeat = new Map<string, number>();
  const base = new Map(pool.map((m) => {
    const li = likeIndex(m, like);
    let s = li >= 0 ? 4 - Math.min(li, 6) * 0.35 : 0;
    s -= (Math.abs(m.p / m.s - target) / target) * 3;
    if (m.k === "platter") s += people >= 4 ? 1.5 : -2;
    if (m.k === "combo") s += m.s === people ? 0.6 : -0.6;
    if (req.spicy === true && m.hot) s += 4;
    if (req.spicy === undefined && m.hot) s -= 1.2;
    if (m.note) s -= req.spicy === false ? 1.5 : 0.2;
    if (m.x) s -= 4;
    if (avoid.includes(m.id)) s -= 7;
    return [m.id, s] as const;
  }));

  const keepForKids = cheapKid * (people - heads);
  let kidsLeft = people - heads;
  const maxKinds = people >= 5 ? Math.min(6, Math.ceil(people / 2)) : people;   // длинный список неудобно читать
  let narrow = true;
  while (heads > 0) {
    let best: MenuItem | undefined; let bestScore = -Infinity;
    for (const m of pool) {
      if (narrow && used.size >= maxKinds && !used.has(m.id)) continue;
      if (m.s > heads) continue;
      if (m.p > left - keepForKids - (heads - m.s) * minHead + 0.001) continue;
      const times = used.get(m.id) ?? 0;
      const meat = m.t[0] ?? "none";
      const s = base.get(m.id)! - times * (people >= 5 ? 1.1 : 2.2) - (usedMeat.get(meat) ?? 0) * (people >= 5 ? 0.35 : 0.6);
      if (s > bestScore) { bestScore = s; best = m; }
    }
    if (!best && narrow) { narrow = false; continue; }
    if (!best) return undefined;
    add(best); left -= best.p; heads -= best.s;
    used.set(best.id, (used.get(best.id) ?? 0) + 1);
    usedMeat.set(best.t[0] ?? "none", (usedMeat.get(best.t[0] ?? "none") ?? 0) + 1);
  }
  const kidsSorted = [...kidsPool].sort((a, b) => a.p - b.p);
  for (let i = 0; kidsLeft > 0; i++) {
    const m = kidsSorted.filter((x) => x.p <= left - (kidsLeft - 1) * cheapKid)[i % 2] ?? kidsSorted[0];
    if (m.p > left) break;
    add(m); left -= m.p; kidsLeft--;
  }

  // Добавки: салат и хлеб на стол для компании, гарнир или салат в готовый набор «до суммы».
  if (!req.kind && Number.isFinite(budget) && !req.dish) {
    const extras = (kinds: Kind[], qty: number, share: number) => {
      const m = MENU.filter((x) => x.r === place && kinds.includes(x.k) && allowed(x, req.exclude, req.spicy === true ? undefined : false) && !x.x && x.p * qty <= left * share)
        .sort((a, b) => b.p - a.p)[0];
      if (m) { add(m, qty); left -= m.p * qty; }
    };
    if (people >= 5) {
      const q = Math.ceil(people / 4);
      extras(["salad"], q, 0.6);
      extras(["bread"], q, 0.6);
    } else if (!req.mood && left > budget * 0.22) extras(["side", "salad", "bread"], 1, 0.62);
  }
  return { place, cart, sum: total(cart) };
}

/** Самый недорогой честный вариант, когда бюджета не хватает. */
export function cheapest(req: Request, now: number, places: string[]): Pick | undefined {
  const people = Math.max(1, req.people ?? 1);
  let best: { m: MenuItem; cost: number } | undefined;
  const pass = (onlyOpen: boolean) => {
    for (const place of places) {
      if (onlyOpen && !openNow(place, now)) continue;
      for (const m of MENU) {
        if (m.r !== place || m.x || !(req.kind ? m.k === req.kind : m.k === "main" || (m.k === "combo" && m.s === people)) || !allowed(m, req.exclude, req.spicy)) continue;
        const cost = m.p * Math.ceil(people / m.s);
        if (!best || cost < best.cost) best = { m, cost };
      }
    }
  };
  pass(true);
  if (!best) pass(false);
  return best && { place: best.m.r, cart: [{ id: best.m.id, qty: Math.ceil(people / best.m.s) }], sum: best.cost };
}

/** Что вообще можно купить на маленькую сумму. */
export const smallThing = (budget: number, place: string) =>
  MENU.filter((m) => m.r === place && m.p <= budget && !["sauce"].includes(m.k)).sort((a, b) => b.p - a.p)[0];

const DRINKS: Kind[] = ["drink", "hotdrink"];
const PAIRS: [RegExp, string[]][] = [
  [/плов|бешбармак|куырдак|манты|лагман|самса|сорпа|қазы|казы|ет /i, ["чай", "компот", "айран", "морс"]],
  [/донер|дурум|кебаб|шашлык|люля|пиде|кефте|кофте|чопшиш/i, ["айран", "кока", "компот"]],
  [/завтрак|омлет|сырник|блин|круассан|каша|торт|чизкейк|десерт|менемен|вафл/i, ["капучино", "чай", "сок"]],
  [/./, ["кока", "фьюз", "морс", "сок", "лимонад", "вода"]],
];

/** Одна допродажа из того же ресторана: напиток, если его нет, иначе десерт или салат. */
export function pickUpsell(cart: Line[], place: string, req: Request, need = 0): MenuItem | undefined {
  const have = cart.map((l) => item(l.id));
  const sum = total(cart);
  const room = req.budget ? req.budget - sum : Infinity;
  const inCart = new Set(cart.map((l) => l.id));
  const hasDrink = have.some((m) => DRINKS.includes(m.k) || /кола|компот|чай|морс|айс ти|кумыс|сок/i.test(m.k === "combo" ? m.d : ""));
  const ok = (m: MenuItem) => m.r === place && !inCart.has(m.id) && !m.x && allowed(m, req.exclude, req.spicy === true ? undefined : false);
  const names = have.map((m) => m.n).join(" ");
  const options: MenuItem[] = [];
  if (!hasDrink) {
    const wish = PAIRS.find(([re]) => re.test(names))![1];
    for (const w of [...wish, "кока", "морс", "компот", "сок", "лимонад", "вода"]) {
      options.push(...search([w], place).map((x) => x.m).filter((m) => DRINKS.includes(m.k) && ok(m)).sort((a, b) => a.p - b.p));
    }
  }
  const byKind = (k: Kind) => MENU.filter((m) => m.k === k && ok(m)).sort((a, b) => a.p - b.p);
  options.push(...byKind("dessert"), ...byKind("salad"));
  if (options.length === 0) options.push(...MENU.filter((m) => ok(m) && ["main", "snack"].includes(m.k)).sort((a, b) => a.p - b.p));
  // Если до бесплатной доставки немного не хватает, берём позицию, которая закрывает разницу.
  if (need > 0) {
    const closing = [...options, ...byKind("side"), ...byKind("pastry")].filter((m) => m.p >= need && m.p <= need + 1500).sort((a, b) => a.p - b.p);
    const cheap = closing.find((m) => m.p <= room) ?? closing[0];
    if (cheap) return cheap;
  }
  return options.find((m) => m.p <= room) ?? options.sort((a, b) => a.p - b.p)[0];
}
