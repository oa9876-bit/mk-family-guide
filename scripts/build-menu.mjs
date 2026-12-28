// Готовит меню для бота: берёт базу партнёра и добавляет теги (тип блюда, мясо, на сколько человек).
// Запуск: npm run menu. Названия и цены копируются без изменений.
import { readFileSync, writeFileSync } from "node:fs";

const src = JSON.parse(readFileSync(new URL("../data/MK_Family_menu_database.json", import.meta.url), "utf8"));

const KIND_BY_CATEGORY = {
  "Комбо": "combo", "Супы": "soup", "Салат": "salad", "Салаты": "salad", "Гарнир": "side", "Гарниры": "side",
  "Завтраки": "breakfast", "Сладкие завтраки": "breakfast", "Боул брекфест": "breakfast",
  "Закуски": "snack", "Горячие закуски": "snack", "Холодные закуски": "snack",
  "Хлеб": "bread", "Выпечка": "pastry", "Выпечка и хлеб": "pastry",
  "Десерты": "dessert", "Пахлава": "dessert", "Сладости к чаю": "dessert", "Снеки": "dessert",
  "Напитки": "drink", "Холодные напитки": "drink", "Прохладительные напитки": "drink", "Лимонады": "drink",
  "Кисломолочные напитки": "drink", "Горячие напитки": "hotdrink", "Авторский чай": "hotdrink",
  "Соусы": "sauce", "Детское меню": "kids", "Блюда на компанию": "platter",
};

function kindOf(m) {
  const n = m.name.toLowerCase();
  if (/лепешка|лепёшка|нан шелпек|таба нан|симит$|ата нан|багет|баурсак|хлебная корзина/.test(n) && !/етпен|иримшик/.test(n)) return "bread";
  if (m.category === "Спешл меню") {
    if (/латте|^чай/.test(n)) return "hotdrink";
    if (/лимонад|айс ти/.test(n)) return "drink";
    if (/салат/.test(n)) return "salad";
    if (/завтрак|менемен|круассан/.test(n)) return "breakfast";
    if (/вафли/.test(n)) return "dessert";
    if (/стрипсы|наггетсы|палочки|якитори/.test(n)) return "snack";
    return "main";
  }
  if (/онигири/.test(n)) return "snack";
  if (/^картофель/.test(n)) return "side";
  if (m.category === "Тесто" && !/мант|гульханум/.test(n)) return "pastry";
  return KIND_BY_CATEGORY[m.category] ?? "main";
}

// На сколько человек блюдо. Сначала верим словам в базе, иначе считаем по весу большого блюда.
const SERVES_FIX = {
  "Кос табак": 2, "Мясо маринованное в шубате": 4, "Сэт «Денвер»": 2, "Два бургера и наггетсы": 2, "Пицца и наггетсы": 2, "Суповое свидание": 2,
  "Дуэт с курицей": 2, "Хан-плов": 6, "Дапанджи «Афсона»": 5, "Бешбармак на 4х": 4, "Комбо на компанию от 4 человек": 4,
  "Ассорти на 3-4х": 3, "Комбо на компанию": 2,
};
function servesOf(m, kind) {
  if (SERVES_FIX[m.name]) return SERVES_FIX[m.name];
  if (/на двоих|на 2 персон/i.test(m.name)) return 2;
  if (kind === "platter") return Math.max(2, Math.floor((m.weight_g ?? 800) / 400));
  return 1;
}

const MEAT = {
  chicken: /кури|курин|цыпл|чикен|chicken|товук|тавук|наггетс/i,
  beef: /говя|теля|биф|кефте|beef/i,
  lamb: /баран|ягн|барашк/i,
  horse: /конин|(^|[^а-я])(казы|қазы|жая)(?![а-я])|верблю/i,
  fish: /лосос|семг|сёмг|рыб|судак|осетр|сазан|тунец|(^|[^а-я])(угорь|угр[еёя]м?|уха)(?![а-я])|балык|фишбургер/i,
  seafood: /кревет|кальмар|(^|[^а-я])мидии|морепродукт|краб|том.?ям/i,
};
const ANY_MEAT = /мяс|фарш|колбас|суджук|пепперони|пеперони|бекон|ветчин|ростбиф|люля|шашлык|кебаб|котлет|печен[ьи]|язык|курдю|субпродукт|ребр|рёбр|донер|кофт|митбол|шужык/i;

const menu = src.menu.map((m) => {
  const kind = kindOf(m);
  const inName = Object.keys(MEAT).filter((k) => MEAT[k].test(m.name));
  const text = [m.description, m.composition].join(" ");
  const inText = Object.keys(MEAT).filter((k) => MEAT[k].test(text));
  const landMeat = (list) => list.filter((k) => ["chicken", "beef", "lamb", "horse"].includes(k));
  // Название говорит одно мясо, описание другое: бот предупредит и отправит вопрос оператору.
  const mismatch =
    m.name === "ФЕТУЧИНИ КЕФТЕ" ||
    (landMeat(inName).length > 0 && landMeat(inText).length > 0 && !landMeat(inName).some((k) => inText.includes(k)));
  const tags = [...new Set([...inName, ...inText])];
  const meat = tags.length > 0 || ANY_MEAT.test(m.name + " " + text);
  return {
    id: m.id, r: m.restaurant, c: m.category, n: m.name, p: m.price_kzt, w: m.portion || "",
    k: kind, s: servesOf(m, kind), hot: m.spiciness === "острое" ? 1 : 0,
    note: /острым перцем/.test(m.spiciness_note) ? 1 : 0,
    meat: meat ? 1 : 0, t: tags, x: mismatch ? 1 : 0, d: [m.composition, m.description].filter(Boolean).join(". "),
  };
});

const restaurants = src.restaurants.map((r) => ({ name: r.name, cuisine: r.cuisine, branches: r.branches }));
writeFileSync(
  new URL("../src/menu.data.ts", import.meta.url),
  "// Файл создан автоматически: npm run menu. Руками не править.\n" +
    'import type { MenuItem, Restaurant } from "./types.ts";\n' +
    `export const UPDATED = ${JSON.stringify(src.updated)};\n` +
    `export const RESTAURANTS: Restaurant[] = ${JSON.stringify(restaurants)};\n` +
    `export const MENU: MenuItem[] = [\n${menu.map((m) => JSON.stringify(m)).join(",\n")}\n];\n`,
);
console.log(`Готово: ${menu.length} позиций, ${restaurants.length} ресторанов, расхождений: ${menu.filter((m) => m.x).length}`);
if (process.argv.includes("--show")) {
  console.log(menu.filter((m) => m.x).map((m) => `${m.r}: ${m.n} | ${m.d.slice(0, 120)}`).join("\n"));
  const g = {}; for (const m of menu) (g[m.k] ??= []).push(m.n); for (const k in g) console.log(k, g[k].length, g[k].slice(0, 14).join("; "));
  console.log("большие:", menu.filter((m) => m.s > 1).map((m) => `${m.n}=${m.s}`).join("; "));
}
