// Веб-чат. Всё, что пришло с сервера, вставляем только как текст, не как HTML.
const log = document.getElementById("log");
const form = document.getElementById("form");
const input = document.getElementById("text");
const pausedBar = document.getElementById("paused");
const KEY = "mk-guide";

const uuid = () => crypto.randomUUID?.() ?? "10000000-1000-4000-8000-100000000000".replace(/[018]/g, (c) => (c ^ (crypto.getRandomValues(new Uint8Array(1))[0] & (15 >> (c / 4)))).toString(16));
const load = () => { try { return JSON.parse(localStorage.getItem(KEY)); } catch { return null; } };
let state = load();
if (!state?.sid || !Array.isArray(state.items)) state = { sid: uuid(), items: [], paused: false };
let busy = false;
const save = () => { state.items = state.items.slice(-60); try { localStorage.setItem(KEY, JSON.stringify(state)); } catch { /* режим инкогнито: работаем без памяти */ } };

const el = (tag, cls, text) => { const x = document.createElement(tag); if (cls) x.className = cls; if (text !== undefined) x.textContent = text; return x; };

/** Строки «• Плов ×2, 6 780 ₸» показываем списком с ценой справа. */
function fill(box, text) {
  let list = null; let para = null;
  for (const line of text.split("\n")) {
    const dish = line.match(/^• (.+), ([\d\s\u00a0\u202f]+₸)$/);
    if (dish) {
      if (!list) { list = el("ul", "dishes"); box.append(list); para = null; }
      const li = el("li"); li.append(el("span", "", dish[1]), el("span", "price", dish[2])); list.append(li);
      continue;
    }
    list = null;
    if (!line.trim()) { para = null; continue; }
    if (!para) { para = el("p", "", line); box.append(para); } else para.append(document.createElement("br"), line);
  }
}

function draw(item, live) {
  const box = el("div", "msg " + (item.who === "me" ? "me" : item.who === "manager" ? "manager" : item.who === "fail" ? "fail" : ""));
  if (item.who === "me") box.textContent = item.text;
  else { if (item.who === "manager") box.append(el("p", "who", "Менеджер")); fill(box, item.text); }
  log.append(box);
  if (item.buttons?.length && live) {
    const rows = !!item.list || item.buttons.length > 3;
    const wrap = el("div", "choices" + (rows ? " rows" : ""));
    for (const b of item.buttons) {
      const x = el("button", "", b.title); x.type = "button";
      if (rows && b.desc) x.append(el("small", "", b.desc));
      x.addEventListener("click", () => send(b.title, b.id || undefined));
      wrap.append(x);
    }
    log.append(wrap);
  }
}

function render() {
  log.replaceChildren();
  // Кнопки живут только у последнего ответа, чтобы не нажать устаревшую.
  state.items.forEach((x, i) => draw(x, i === state.items.length - 1));
  pausedBar.hidden = !state.paused;
  log.scrollTop = log.scrollHeight;
}

async function call(path, body) {
  const res = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sid: state.sid, ...body }) });
  const data = await res.json();
  if (!res.ok && !data.replies) throw new Error(data.error || "Ошибка");
  return data;
}

async function send(text, button) {
  if (busy || !text.trim()) return;
  busy = true;
  state.items.push({ who: "me", text });
  render();
  const typing = el("div", "typing", "Подбираю ответ…");
  const timer = setTimeout(() => { log.append(typing); log.scrollTop = log.scrollHeight; }, 400);
  try {
    const data = await call("/api/chat", button ? { button } : { text });
    for (const r of data.replies) state.items.push({ who: "bot", ...r });
    state.paused = !!data.paused || (data.replies.at(-1)?.buttons ?? []).some((b) => b.id === "resume");
  } catch {
    state.items.push({ who: "fail", text: "Нет связи с ботом. Проверьте интернет и отправьте сообщение ещё раз." });
    if (!button) input.value = text;
  } finally {
    clearTimeout(timer); busy = false; save(); render(); input.focus({ preventScroll: true });
  }
}

form.addEventListener("submit", (e) => { e.preventDefault(); if (busy) return; const text = input.value; input.value = ""; grow(); send(text); });
input.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); form.requestSubmit(); } });
const grow = () => { input.style.height = "auto"; input.style.height = Math.min(input.scrollHeight + 2, 132) + "px"; };
input.addEventListener("input", grow);
document.getElementById("resume").addEventListener("click", () => send("Вернуть бота", "resume"));
document.getElementById("restart").addEventListener("click", () => { state = { sid: uuid(), items: [], paused: false }; save(); greet(); });

// Пока на связи менеджер, раз в 5 секунд проверяем его ответы.
setInterval(async () => {
  if (!state.paused || busy || document.hidden) return;
  try {
    const { messages } = await call("/api/poll", {});
    if (messages.length) { for (const text of messages) state.items.push({ who: "manager", text }); save(); render(); }
  } catch { /* попробуем в следующий раз */ }
}, 5000);

function greet() {
  state.items = [{ who: "bot", text: "Здравствуйте! Подскажу, где и что заказать в 8 ресторанах MK Family в Актобе. Напишите, чего хочется, сколько вас и на какую сумму.\nҚазақша да жаза аласыз.\n\nЭто учебный прототип: пишите только вымышленный адрес.", buttons: [
    { id: "", title: "Азиатское на двоих до 7 000 ₸" }, { id: "", title: "Екі адамға палау" }, { id: "menu", title: "Рестораны" },
  ] }];
  render();
}
if (state.items.length) render(); else greet();
