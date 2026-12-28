// Общие типы. Это «словарь» проекта: какие данные ходят между файлами.
export type Lang = "ru" | "kk";

export interface Branch { address: string; opens: string; closes: string }
export interface Restaurant { name: string; cuisine: string; branches: Branch[] }

export type Kind =
  | "main" | "combo" | "platter" | "soup" | "salad" | "side" | "snack" | "bread" | "pastry"
  | "breakfast" | "kids" | "dessert" | "drink" | "hotdrink" | "sauce";

export interface MenuItem {
  id: string;
  r: string;        // ресторан
  c: string;        // категория
  n: string;        // название
  p: number;        // цена в тенге
  w: string;        // порция
  k: Kind;          // тип блюда
  s: number;        // на сколько человек
  hot: 0 | 1;       // острое
  note: 0 | 1;      // само неострое, но подают с острым перцем
  meat: 0 | 1;      // есть мясо или рыба
  t: string[];      // виды мяса
  x: 0 | 1;         // название и описание расходятся
  d: string;        // описание
}

export interface Line { id: string; qty: number }

export type Stage = "idle" | "ask" | "offer" | "upsell" | "details" | "confirm";
export type Slot = "type" | "branch" | "zone" | "address" | "time" | "pay";

/** Что гость попросил. Пустое поле значит «не сказал». */
export interface Request {
  cuisine?: string;
  restaurant?: string;
  budget?: number;
  people?: number;
  kids?: number;
  spicy?: boolean;          // false = без острого, true = хочет острое
  exclude: string[];        // что исключить: dairy, nuts, meat или слово из сообщения
  avoid?: string[];         // рестораны, которые гость попросил не предлагать
  allergy?: boolean;
  protein?: string;
  kind?: Kind;
  mood?: string;
  dish?: string[];          // слова из названия блюда
}

export interface Order {
  type?: "delivery" | "pickup";
  branch?: number;
  zone?: "city" | "suburb";
  address?: string;
  time?: number;            // время готовности, миллисекунды
  asap?: boolean;
  pay?: string;
}

export interface Session {
  lang: Lang;
  stage: Stage;
  req: Request;
  asked: string[];          // какие вопросы уже задавали
  cart: Line[];
  restaurant?: string;
  shown: string[];          // что уже предлагали
  listed?: string[];        // последний показанный список: «второй» выбирает из него
  upsell?: { id: string; done: boolean };
  order: Order;
  wantTime?: number;        // время, которое гость назвал до оформления
  offerTime?: number;       // ближайшее время, которое предложил бот
  wait?: Slot;
  moving?: number;          // номер заказа, который переносим
  draft?: string;           // номер черновика: защищает от двойного заказа
  notes: string[];          // пожелания для оператора
  pausedUntil?: number;
  misses: number;
  greeted?: boolean;
}

export interface Button { id: string; title: string; desc?: string }
export interface Reply { text: string; buttons?: Button[]; list?: string }

export type OrderStatus = "new" | "accepted" | "done" | "cancelled";
export interface SavedOrder {
  id: number;
  draft: string;
  user: string;
  channel: string;
  restaurant: string;
  lines: { id: string; name: string; qty: number; price: number }[];
  subtotal: number;
  courier: string;
  order: Order;
  notes: string[];
  status: OrderStatus;
  createdAt: number;
}
