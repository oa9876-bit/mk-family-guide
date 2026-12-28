// Панель менеджера. Без верного пароля сервер не отдаёт никаких данных.
const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => { const x = document.createElement(tag); if (cls) x.className = cls; if (text !== undefined) x.textContent = text; return x; };
const money = (n) => Math.round(n).toLocaleString("ru-RU") + " ₸";
const at = (t) => (t ? new Date(t).toLocaleString("ru-RU", { timeZone: "Asia/Aqtobe", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "время не указано");
const STATUS = { new: "Новый", accepted: "Принят", done: "Выполнен", cancelled: "Отменён" };
const NAMES = { asian: "азиатское", japanese: "японское", kazakh: "казахское", uzbek: "узбекское", turkish: "турецкое", european: "европейское", fastfood: "фастфуд", coffee: "кофейня", family: "для семьи", breakfast: "завтрак", dessert: "десерт", drink: "напитки", hotdrink: "горячие напитки", salad: "салаты", soup: "супы", snack: "закуски", side: "гарниры", pastry: "выпечка" };
let key = sessionStorage.getItem("mk-panel") || "";

async function api(body) {
  const headers = { "content-type": "application/json", ...(key ? { "x-panel-key": key } : {}) };
  const res = await fetch("/api/panel", body ? { method: "POST", headers, body: JSON.stringify(body) } : { headers });
  const data = await res.json();
  if (!res.ok) { const e = new Error(data.error); e.status = res.status; throw e; }
  return data;
}

function topList(box, list, empty) {
  box.replaceChildren();
  if (!list.length) { box.append(el("li", "empty", empty)); return; }
  const max = list[0].n;
  for (const x of list) {
    const li = el("li"); const track = el("div", "track"); const fill = el("i");
    fill.style.width = (x.n / max) * 100 + "%"; track.append(fill);
    li.append(el("span", "", NAMES[x.value] ?? x.value), el("span", "n", String(x.n)), track); box.append(li);
  }
}

const act = (title, primary, run) => {
  const b = el("button", primary ? "primary" : "", title); b.type = "button";
  b.addEventListener("click", async () => { b.disabled = true; try { await run(); await refresh(); } catch (e) { say(e.message, true); b.disabled = false; } });
  return b;
};

function orderCard(o) {
  const c = el("article", "card"); const head = el("div", "card-head");
  head.append(el("strong", "", `№${o.id}, ${o.restaurant}, ${money(o.subtotal)}`), el("span", "status " + o.status, STATUS[o.status]));
  const where = o.type === "delivery" ? "Доставка: " + (o.address ?? "адрес удалён") + (o.zone === "suburb" ? " (за городом)" : "") : "Самовывоз";
  c.append(head, el("p", "meta", `${where}. К ${at(o.time)}. ${o.channel}`), el("p", "what", o.lines.map((l) => l.name + (l.qty > 1 ? ` ×${l.qty}` : "")).join(", ")));
  if (o.notes?.length) c.append(el("p", "warn", o.notes.join("; ")));
  if (o.status === "new" || o.status === "accepted") {
    const row = el("div", "actions");
    if (o.status === "new") row.append(act("Принять", true, () => api({ action: "status", id: o.id, status: "accepted" })));
    row.append(act("Отметить выполненным", o.status !== "new", () => api({ action: "status", id: o.id, status: "done" })), act("Отменить заказ", false, () => api({ action: "status", id: o.id, status: "cancelled" })));
    c.append(row);
  }
  return c;
}

function callCard(x) {
  const c = el("article", "card"); const head = el("div", "card-head");
  head.append(el("strong", "", `Код ${x.id}, ${x.channel}`), el("span", "meta", at(x.at)));
  const row = el("div", "actions"); const text = el("textarea"); text.rows = 1; text.maxLength = 1000; text.setAttribute("aria-label", "Ответ гостю, код " + x.id);
  row.append(text, act("Отправить ответ", true, async () => {
    if (!text.value.trim()) throw new Error("Напишите текст ответа.");
    const r = await api({ action: "reply", id: x.id, text: text.value });
    if (!r.ok) throw new Error("Не доставлено: возможно, гость писал больше 24 часов назад.");
    text.value = "";
  }), act("Вернуть бота", false, () => api({ action: "resume", id: x.id })));
  c.append(head, el("p", "what", x.note), row);
  return c;
}

function say(text, bad) { $("hint").textContent = text; $("hint").classList.toggle("bad", !!bad); }

function lock(on) {
  $("login").hidden = !on; $("logout").hidden = on; $("content").hidden = on;
  if (on) for (const id of ["figures", "calls", "orders", "asks", "misses", "dishes"]) $(id).replaceChildren();
}

async function refresh() {
  if (!key) return;
  try {
    const d = await api();
    say("Обновлено " + at(d.now) + ". Данные за 7 дней.");
    lock(false);
    const f = $("figures"); f.replaceChildren();
    for (const [k, v] of [["Заказов сегодня", d.today.count], ["Сумма сегодня", money(d.today.sum)], ["Средний чек, 7 дней", money(d.week.average)], ["Заказов за 7 дней", d.week.count], ["WhatsApp за месяц", `${d.whatsapp.sent} из ${d.whatsapp.free}`]]) {
      const box = el("div"); box.append(el("dt", "", k), el("dd", "", String(v))); f.append(box);
    }
    topList($("asks"), d.asks, "Пока нет запросов."); topList($("misses"), d.misses, "Всё нашлось."); topList($("dishes"), d.week.dishes, "Пока нет заказов.");
    // Не перерисовываем обращения, пока менеджер печатает ответ.
    const calls = d.calls.filter((x) => x.open);
    if (![...$("calls").querySelectorAll("textarea")].some((x) => x.value || x === document.activeElement)) $("calls").replaceChildren(...calls.map(callCard));
    $("callsBox").hidden = !calls.length;
    $("hook").value = d.webhook ?? ""; $("hookBox").hidden = !d.webhook;
    $("orders").replaceChildren(...(d.orders.length ? d.orders.map((o) => orderCard(o)) : [el("p", "empty", "Заказов ещё нет. Оформите пробный в чате, и он появится здесь.")]));
  } catch (e) {
    if (e.status === 401) { key = ""; sessionStorage.removeItem("mk-panel"); lock(true); }
    say(e.message || "Нет связи с сервером.", true);
  }
}

$("login").addEventListener("submit", async (e) => { e.preventDefault(); key = $("key").value; $("key").value = ""; sessionStorage.setItem("mk-panel", key); await refresh(); });
$("logout").addEventListener("click", () => { key = ""; sessionStorage.removeItem("mk-panel"); lock(true); say("Вы вышли. Введите пароль, чтобы войти снова."); });
refresh();
setInterval(() => { if (!document.hidden) refresh(); }, 15000);
