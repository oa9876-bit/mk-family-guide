// Поиск по меню. Единственный источник блюд и цен для всего бота.
import { MENU, RESTAURANTS } from "./menu.data.ts";
import { same, words } from "./nlu.ts";
import type { Line, MenuItem } from "./types.ts";

export { MENU, RESTAURANTS };
export const BY_ID = new Map(MENU.map((m) => [m.id, m]));
export const item = (id: string): MenuItem => {
  const m = BY_ID.get(id);
  if (!m) throw new Error("Нет такой позиции: " + id);
  return m;
};
export const total = (cart: Line[]) => cart.reduce((s, l) => s + item(l.id).p * l.qty, 0);
export const money = (n: number) => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, " ") + " ₸";

/** «ЗАВТРАК НА СКОВОРОДЕ» → «Завтрак на сковороде»: читать в WhatsApp легче. */
export function title(m: MenuItem): string {
  if (m.n !== m.n.toUpperCase() || !/[А-Я]{4}/.test(m.n)) return m.n;
  const s = m.n.toLowerCase();
  return s[0].toUpperCase() + s.slice(1);
}

/** Слова гостей → слова меню. note: чего в меню нет и что показываем вместо этого. */
const ALIAS: Record<string, string> = {
  кола: "кока", колу: "кока", колы: "кока", coca: "кока", cola: "кока", кокакола: "кока", кокаколу: "кока",
  бешпармак: "бешбармак", беш: "бешбармак", бесбармак: "бешбармак", беспармак: "бешбармак", ет: "бешбармак",
  палау: "плов", палауы: "плов", палауды: "плов", донар: "донер", донэр: "донер", денер: "донер",
  кумыс: "кымыз", шай: "чай", шайы: "чай", кортоп: "картофель", картошка: "картофель", картошку: "картофель", картошки: "картофель", фри: "фри",
  пельмени: "пельмени", мант: "манты", манти: "манты", мантов: "манты", шашлычок: "шашлык", шашлыки: "шашлык", кауап: "кебаб", капуч: "капучино",
  нан: "лепешка", хлеб: "лепешка", сорпа: "сорпа", торт: "торт", торты: "торт", тортик: "торт", су: "вода", воды: "вода", водичка: "вода", лимонадик: "лимонад",
  суши: "ролл", сушки: "ролл", роллы: "ролл", роллов: "ролл", шаурма: "дурум", шаурму: "дурум", шаурмы: "дурум", шаверма: "дурум", шаверму: "дурум",
  чая: "чай", чаю: "чай", чаев: "чай", чаем: "чай", чаи: "чай", сока: "сок", соки: "сок", соков: "сок", риса: "рис", рису: "рис",
  лапшу: "лапша", кеспе: "кеспе", кофе: "кофе", кофеек: "кофе", pizza: "пицца", burger: "бургер", sushi: "ролл", tea: "чай", coffee: "кофе",
};
export const REPLACED: Record<string, { ru: string; kk: string }> = {
  суши: { ru: "Отдельно суши в меню нет, есть роллы.", kk: "Мәзірде суши жеке жоқ, роллдар бар." },
  шаурм: { ru: "Шаурмы в меню нет, похожее блюдо: дурум.", kk: "Мәзірде шаурма жоқ, ұқсасы: дүрүм." },
  шаверм: { ru: "Шавермы в меню нет, похожее блюдо: дурум.", kk: "Мәзірде шаверма жоқ, ұқсасы: дүрүм." },
};
const COFFEE = /капучино|латте|американо|раф|эспрессо|бамбл/i;

interface Indexed { m: MenuItem; name: string[]; cat: string[]; desc: string[] }
const INDEX: Indexed[] = MENU.map((m) => ({
  m,
  name: words(m.n),
  cat: words(m.c),
  desc: [...new Set(words(m.d))].filter((w) => w.length > 2),
}));
const VOCAB = new Set(INDEX.flatMap((x) => [...x.name, ...x.cat]).filter((w) => w.length > 2));
const VOCAB_LIST = [...VOCAB];

const nameHit = (list: string[], q: string) =>
  list.some((w) => (same(w, q) && !(q === "комбо" && w !== q))      // «комбе ет» это не комбо
     || (q.length >= 5 && w.length > q.length && (w.endsWith(q) || w.endsWith(q.slice(0, -1)))));

function oneTypo(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0; let j = 0; let miss = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue; }
    if (++miss > 1) return false;
    if (a.length > b.length) i++; else if (a.length < b.length) j++; else { i++; j++; }
  }
  return miss + (a.length - i) + (b.length - j) <= 1;
}

/** Самые частые блюда: здесь опечатку исправляем и в коротком слове («плв», «дрнер»). */
const COMMON = ["плов", "донер", "дурум", "лагман", "манты", "пицца", "бургер", "борщ", "самса", "шашлык", "рамен", "бешбармак"];

/** Приводит слово гостя к слову меню; исправляет одну опечатку. */
export function canon(w: string): string {
  if (ALIAS[w]) return ALIAS[w];
  if (w.length >= 6 && !VOCAB_LIST.some((v) => same(v, w))) {
    const fix = VOCAB_LIST.find((v) => v.length >= 6 && v.slice(0, 2) === w.slice(0, 2) && (oneTypo(v, w) || oneTypo(v.slice(0, -1), w.slice(0, -1))));
    if (fix) return fix;
  }
  if (w.length >= 3 && w.length <= 6 && !VOCAB.has(w) && !VOCAB_LIST.some((v) => same(v, w))) return COMMON.find((v) => v[0] === w[0] && oneTypo(v, w)) ?? w;
  return w;
}

export const inMenuWords = (w: string) => { const q = canon(w); return q === "кофе" || q === "торт" || VOCAB_LIST.some((v) => nameHit([v], q)); };

export interface Found { m: MenuItem; score: number }

/**
 * Ищет блюда, где есть ВСЕ слова запроса. Первое слово должно быть в названии или категории,
 * остальные могут быть и в описании: «пицца с грибами».
 */
export function search(query: string[], place?: string): Found[] {
  const qs = query.map(canon);
  if (qs.length === 0) return [];
  const out: Found[] = [];
  for (const x of INDEX) {
    if (place && x.m.r !== place) continue;
    let score = 0; let ok = true; let head = false;
    for (const q of qs) {
      if (q === "кофе") { if (COFFEE.test(x.m.n)) { score += 3; head = true; } else { ok = false; break; } }
      else if (q === "торт" && x.m.k === "dessert" && /торт|медовик|наполеон|чизкейк|бархат/i.test(x.m.n)) { score += /торт/i.test(x.m.n) ? 4 : 3; head = true; }
      else if (nameHit(x.name, q)) { score += x.name[0] === q || same(x.name[0], q) ? 5 : 3; head = true; }
      else if (nameHit(x.cat, q)) { score += 2; head = true; }
      else if (qs.length > 1 && x.desc.some((w) => same(w, q))) score += 1;
      else { ok = false; break; }
    }
    if (!ok || !head) continue;
    score += Math.max(0, 1 - Math.abs(x.name.length - qs.length) * 0.2);
    if (x.m.k === "combo" || x.m.k === "platter" || x.m.k === "sauce" || x.m.k === "kids") score -= 1.5;
    out.push({ m: x.m, score });
  }
  return out.sort((a, b) => b.score - a.score || a.m.p - b.m.p);
}

/** Все слова запроса стоят в самом названии: «пицца с курицей и грибами» это одно блюдо. */
export const named = (m: MenuItem, query: string[]) => { const n = words(m.n); return query.map(canon).every((q) => nameHit(n, q)); };

/** Блюдо отвечает на все слова запроса, а не на одно из них: «стейк рибай» это не любой стейк. */
export function covers(m: MenuItem, query: string[]): boolean {
  const n = words(m.n + " " + m.d + " " + m.c).map(canon);
  return query.map(canon).every((q) => q === "кофе" || q === "торт" || n.some((w) => same(w, q)));
}

/** Слово есть в названиях, но не вместе с остальными: находим «голову» запроса, например «пицца». */
export function headWord(query: string[]): string | undefined {
  return query.find((w) => search([w]).length > 0);
}

// ─── Ограничения по составу ───
const INGREDIENT: Record<string, RegExp> = {
  dairy: /молок|молоч|сливк|сливоч|сыр|творог|йогурт|кефир|айран|сметан|моцарел|пармезан|чеддер|брынз|кумыс|кымыз|шубат|курт(?!к)|сузбе|каймак|латте|капучино|раф |чиз|мороже|страчат|фета|гауда|крем(?!ов)|кремов|альфредо|карбонара|цезарь|тирамису|сникерс|орео|иримшик|шоколад|масло|бешамель|беарн|греческ|ранч|хачапури|кесадиль|каша|бри(?!о)|маскарпоне|панкейк|вафл|блин|торт|пирож|круассан|сгущ/i,
  nuts: /орех|орешк|миндал|фисташ|кешью|арахис|фундук|кедров|пахлав|грецк|пралине|дубайск|нутел|гранол|песто|жент|макарунс|сникерс/i,
  egg: /яйц|яич|омлет|глазунь|скрэмбл|пашот|майонез|шакшук|менемен|цезарь|блин|вафл|сырник|торт|бисквит|рамен|панкейк|карбонара|драник/i,
  gluten: /тест|хлеб|булоч|булк|лаваш|паст|пицц|пиде|лапш|мант|лепеш|лепёш|бургер|сэндвич|дурум|самса|чебурек|круассан|панир|хрустящ|пшени|булгур|вафл|блин|симит|спагетт|фетучин|равиол|лазан|баурсак|торт|пирож|бешбармак|лагман|кляр|темпур|соев|пахлав|чучвар|пельмен|шницель|наггетс|тост|гренк|багет|чуду|борек|тортиль/i,
  mushroom: /гриб|шампиньон|вешен/i,
  onion: /лук(?!ум)|луком/i,
  cheese: /сыр|моцарел|пармезан|чеддер|брынз|чиз|страчат|фета|гауда|цезарь/i,
  pork: /свин|бекон/i,
  fish: /рыб|лосос|семг|сёмг|судак|осетр|сазан|тунец|(^|[^а-я])(угорь|угр[еёя]м?|уха)(?![а-я])|балык|филадельф|(^|[^а-я])икр/i,
  seafood: /кревет|краб|кальмар|мидии|морепродукт|устри|том.?ям/i,
};

/** Есть ли в названии или описании то, что гость исключил. */
export function contains(m: MenuItem, what: string): boolean {
  if (what === "meat") return m.meat === 1 || m.t.length > 0;
  if (["beef", "lamb", "chicken", "horse"].includes(what)) return m.t.includes(what);
  const text = m.n + " " + m.d;
  const re = INGREDIENT[what];
  if (re) return re.test(text);
  return words(text).some((w) => same(w, what));
}

/** Подходит ли под все ограничения. Без описания не рискуем: такое блюдо не предлагаем. */
export function allowed(m: MenuItem, exclude: string[], spicy?: boolean): boolean {
  if (spicy === false && m.hot) return false;
  if (exclude.length && !m.d) return false;
  if (exclude.length && m.x) return false;
  return !exclude.some((e) => contains(m, e));
}

/** Известные блюда, которых нет в меню: на что они похожи. Замена всегда берётся из базы. */
const SIMILAR: [RegExp, { kind?: MenuItem["k"]; dish?: string; type?: string }][] = [
  [/тирамису|морожен|пломбир|эклер|макарун|маффин|пончик|донат|конфет|желе|мусс|сорбет|штрудел/, { kind: "dessert" }],
  [/вареник|хинкал|дим ?сам|гедза|равиол/, { dish: "манты" }],
  [/окрошк|солянк|рассольник|харчо|гаспачо|(^|[^а-я])(щи|уха)(?![а-я])/, { kind: "soup" }],
  [/паэл|ризот|пилав/, { dish: "плов" }],
  [/устриц|лобстер|омар|мидии|кальмар|осьминог|краб/, { type: "seafood" }],
  [/фуагра|утк[аиу]|индейк|гус[ья]|перепел/, { type: "chicken" }],
  [/хот ?дог|сосиск|корн ?дог/, { dish: "бургер" }],
  [/буррито|тако(с|)(?![а-я])|фахитас|гирос|энчилад/, { dish: "дурум" }],
  [/пепси|квас|энергетик|смузи|молочн[а-я]* коктейл|газировк|тархун/, { kind: "drink" }],
  [/котлет|отбивн|гуляш|жарко[ея]/, { type: "beef" }],
];
export function similarItems(phrase: string): MenuItem[] {
  const hit = SIMILAR.find(([re]) => re.test(phrase))?.[1];
  if (!hit) return [];
  if (hit.dish) return search([hit.dish]).filter((x) => x.score >= 3).map((x) => x.m);
  if (hit.kind) return MENU.filter((m) => m.k === hit.kind);
  return MENU.filter((m) => m.k === "main" && (hit.type === "seafood" ? contains(m, "seafood") : m.t.includes(hit.type!)));
}
