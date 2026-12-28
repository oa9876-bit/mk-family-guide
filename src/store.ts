// База данных Cloudflare D1. Таблицы создаются сами при первом запросе, та же схема лежит в schema.sql.
import { CONFIG } from "./config.ts";
import type { NewOrder } from "./dialog.ts";
import { localDay, localMonth } from "./time.ts";
import type { OrderStatus, SavedOrder, Session } from "./types.ts";

export const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS sessions (user_id TEXT PRIMARY KEY, state TEXT NOT NULL, version INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS processed (msg_id TEXT PRIMARY KEY, at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS orders (id INTEGER PRIMARY KEY AUTOINCREMENT, draft_id TEXT NOT NULL UNIQUE, user_id TEXT NOT NULL, channel TEXT NOT NULL, restaurant TEXT NOT NULL, lines TEXT NOT NULL, subtotal INTEGER NOT NULL, courier TEXT NOT NULL, details TEXT NOT NULL, notes TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'new', created_at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS orders_user ON orders (user_id, id)`,
  `CREATE INDEX IF NOT EXISTS orders_time ON orders (created_at)`,
  `CREATE TABLE IF NOT EXISTS calls (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, note TEXT NOT NULL, open INTEGER NOT NULL DEFAULT 1, at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS outbox (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, value TEXT NOT NULL, place TEXT NOT NULL, at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS events_time ON events (at)`,
  `CREATE TABLE IF NOT EXISTS counters (name TEXT PRIMARY KEY, value INTEGER NOT NULL)`,
];

interface OrderRow {
  id: number; draft_id: string; user_id: string; channel: string; restaurant: string; lines: string; subtotal: number;
  courier: string; details: string; notes: string; status: string; created_at: number;
}
const toOrder = (r: OrderRow): SavedOrder => ({
  id: r.id, draft: r.draft_id, user: r.user_id, channel: r.channel, restaurant: r.restaurant, lines: JSON.parse(r.lines), subtotal: r.subtotal,
  courier: r.courier, order: JSON.parse(r.details), notes: JSON.parse(r.notes), status: r.status as OrderStatus, createdAt: r.created_at,
});
export interface Call { id: number; user_id: string; note: string; open: number; at: number }

let ready: Promise<unknown> | undefined;

export class Store {
  private db: D1Database;
  constructor(db: D1Database) { this.db = db; }

  /** Создаёт таблицы. Один раз на запущенную копию сервера. */
  async init(): Promise<void> {
    ready ??= this.db.batch(SCHEMA.map((x) => this.db.prepare(x)));
    try { await ready; } catch (e) { ready = undefined; throw e; }
  }

  private run(sql: string, ...args: unknown[]) { return this.db.prepare(sql).bind(...args).run(); }

  /** true, если сообщение видим впервые. Meta иногда присылает одно и то же дважды. */
  async firstTime(msgId: string, now: number): Promise<boolean> {
    const r = await this.run("INSERT OR IGNORE INTO processed (msg_id, at) VALUES (?, ?)", msgId, now);
    return r.meta.changes === 1;
  }

  async loadSession(user: string, now: number): Promise<{ state?: Session; version: number }> {
    const r = await this.db.prepare("SELECT state, version, updated_at FROM sessions WHERE user_id = ?").bind(user).first<{ state: string; version: number; updated_at: number }>();
    if (!r) return { version: 0 };
    if (now - r.updated_at > CONFIG.limits.sessionHours * 3_600_000) return { version: r.version };
    return { state: JSON.parse(r.state), version: r.version };
  }

  /** Сохраняет, только если никто не успел раньше: два быстрых сообщения не перезатрут друг друга. */
  async saveSession(user: string, s: Session, version: number, now: number): Promise<boolean> {
    const state = JSON.stringify(s);
    const r = version === 0
      ? await this.run("INSERT OR IGNORE INTO sessions (user_id, state, version, updated_at) VALUES (?, ?, 1, ?)", user, state, now)
      : await this.run("UPDATE sessions SET state = ?, version = version + 1, updated_at = ? WHERE user_id = ? AND version = ?", state, now, user, version);
    return r.meta.changes === 1;
  }

  /** Повторное нажатие «Подтвердить» вернёт тот же заказ: draft_id в базе уникален. */
  async createOrder(user: string, channel: string, o: NewOrder, now: number): Promise<{ order: SavedOrder; created: boolean }> {
    const r = await this.run(
      "INSERT OR IGNORE INTO orders (draft_id, user_id, channel, restaurant, lines, subtotal, courier, details, notes, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'new', ?)",
      o.draft, user, channel, o.restaurant, JSON.stringify(o.lines), o.subtotal, o.courier, JSON.stringify(o.order), JSON.stringify(o.notes), now);
    const row = await this.db.prepare("SELECT * FROM orders WHERE draft_id = ?").bind(o.draft).first<OrderRow>();
    return { order: toOrder(row!), created: r.meta.changes === 1 };
  }

  async lastOrder(user: string): Promise<SavedOrder | undefined> {
    const r = await this.db.prepare("SELECT * FROM orders WHERE user_id = ? AND status <> 'cancelled' ORDER BY id DESC LIMIT 1").bind(user).first<OrderRow>();
    return r ? toOrder(r) : undefined;
  }

  /** Последний незавершённый заказ за сутки. */
  async activeOrder(user: string, now: number): Promise<SavedOrder | undefined> {
    const r = await this.db.prepare("SELECT * FROM orders WHERE user_id = ? AND status IN ('new', 'accepted') AND created_at > ? ORDER BY id DESC LIMIT 1")
      .bind(user, now - 3 * 86_400_000).first<OrderRow>();
    return r ? toOrder(r) : undefined;
  }

  async order(id: number): Promise<SavedOrder | undefined> {
    const r = await this.db.prepare("SELECT * FROM orders WHERE id = ?").bind(id).first<OrderRow>();
    return r ? toOrder(r) : undefined;
  }

  async setStatus(id: number, status: OrderStatus, from: OrderStatus[]): Promise<boolean> {
    const r = await this.run(`UPDATE orders SET status = ? WHERE id = ? AND status IN (${from.map(() => "?").join(",")})`, status, id, ...from);
    return r.meta.changes === 1;
  }

  async moveOrder(id: number, time: number): Promise<boolean> {
    const r = await this.run("UPDATE orders SET details = json_set(details, '$.time', ?, '$.asap', json('false')) WHERE id = ? AND status = 'new'", time, id);
    return r.meta.changes === 1;
  }

  async ordersSince(from: number, limit = 200): Promise<SavedOrder[]> {
    const r = await this.db.prepare("SELECT * FROM orders WHERE created_at >= ? ORDER BY id DESC LIMIT ?").bind(from, limit).all<OrderRow>();
    return r.results.map(toOrder);
  }

  /** «Удалить мои данные»: переписка и адреса стираются, в заказах остаются только блюда и суммы. */
  async deleteUser(user: string): Promise<void> {
    await this.db.batch([
      this.db.prepare("UPDATE orders SET user_id = 'удалён', notes = '[]', details = json_remove(details, '$.address'), status = CASE status WHEN 'new' THEN 'cancelled' ELSE status END WHERE user_id = ?").bind(user),
      this.db.prepare("DELETE FROM sessions WHERE user_id = ?").bind(user),
      this.db.prepare("DELETE FROM calls WHERE user_id = ?").bind(user),
      this.db.prepare("DELETE FROM outbox WHERE user_id = ?").bind(user),
      this.db.prepare("DELETE FROM counters WHERE name LIKE ? OR name = ?").bind(`rate:${user}:%`, "box2:" + user),
    ]);
  }

  async callManager(user: string, note: string, now: number): Promise<number> {
    await this.run("UPDATE calls SET open = 0 WHERE user_id = ? AND open = 1", user);
    const r = await this.run("INSERT INTO calls (user_id, note, at) VALUES (?, ?, ?)", user, note.slice(0, 500), now);
    return r.meta.last_row_id;
  }
  async openCall(user: string): Promise<Call | undefined> {
    return (await this.db.prepare("SELECT * FROM calls WHERE user_id = ? AND open = 1 ORDER BY id DESC LIMIT 1").bind(user).first<Call>()) ?? undefined;
  }
  async call(id: number): Promise<Call | undefined> {
    return (await this.db.prepare("SELECT * FROM calls WHERE id = ?").bind(id).first<Call>()) ?? undefined;
  }
  async calls(from: number): Promise<Call[]> {
    return (await this.db.prepare("SELECT * FROM calls WHERE at >= ? ORDER BY id DESC LIMIT 50").bind(from).all<Call>()).results;
  }
  async closeCall(id: number): Promise<void> { await this.run("UPDATE calls SET open = 0 WHERE id = ?", id); }
  async addToCall(id: number, text: string): Promise<void> { await this.run("UPDATE calls SET note = substr(note || ' | ' || ?, 1, 1500) WHERE id = ?", text.slice(0, 300), id); }

  /** Ответы менеджера для гостей веб-чата: страница забирает их сама. */
  async pushOut(user: string, text: string, now: number): Promise<void> { await this.run("INSERT INTO outbox (user_id, text, at) VALUES (?, ?, ?)", user, text, now); }
  async takeOut(user: string): Promise<string[]> {
    const r = await this.db.prepare("DELETE FROM outbox WHERE user_id = ? RETURNING id, text").bind(user).all<{ id: number; text: string }>();
    return r.results.sort((a, b) => a.id - b.id).map((x) => x.text);
  }

  /** Для аналитики: что просят и чего не нашли. Цифры вырезаем, чтобы не сохранить телефон или адрес. */
  async event(kind: string, value: string, place: string, now: number): Promise<void> {
    const clean = value.replace(/[\d+@]+/g, "").replace(/\s+/g, " ").trim().slice(0, 40);
    if (clean) await this.run("INSERT INTO events (kind, value, place, at) VALUES (?, ?, ?, ?)", kind, clean, place, now);
  }
  async top(kind: string, from: number, limit = 8): Promise<{ value: string; n: number }[]> {
    return (await this.db.prepare("SELECT value, COUNT(*) AS n FROM events WHERE kind = ? AND at >= ? GROUP BY value ORDER BY n DESC, value LIMIT ?").bind(kind, from, limit).all<{ value: string; n: number }>()).results;
  }

  /** Увеличивает счётчик и возвращает новое значение. */
  async count(name: string, by = 1): Promise<number> {
    const r = await this.db.prepare("INSERT INTO counters (name, value) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET value = value + excluded.value RETURNING value").bind(name, by).first<{ value: number }>();
    return r?.value ?? by;
  }
  async get(name: string): Promise<number> {
    return (await this.db.prepare("SELECT value FROM counters WHERE name = ?").bind(name).first<{ value: number }>())?.value ?? 0;
  }
  async set(name: string, value: number): Promise<void> {
    await this.run("INSERT INTO counters (name, value) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value", name, value);
  }

  /** Не больше limit сообщений в минуту. */
  async allowed(key: string, limit: number, now: number): Promise<boolean> {
    return (await this.count(`rate:${key}:${Math.floor(now / 60_000)}`)) <= limit;
  }

  /** Уборка: служебные записи не должны копиться, а переписка храниться дольше 30 дней. */
  async cleanup(now: number): Promise<void> {
    const day = 86_400_000;
    await this.db.batch([
      this.db.prepare("DELETE FROM processed WHERE at < ?").bind(now - 8 * day),
      this.db.prepare("DELETE FROM sessions WHERE updated_at < ?").bind(now - 30 * day),
      this.db.prepare("DELETE FROM counters WHERE name LIKE 'box2:%' AND substr(name, 6) NOT IN (SELECT user_id FROM sessions)"),
      this.db.prepare("DELETE FROM outbox WHERE at < ?").bind(now - day),
      this.db.prepare("DELETE FROM calls WHERE at < ?").bind(now - 30 * day),
      this.db.prepare("DELETE FROM counters WHERE name LIKE 'rate:%' AND CAST(substr(name, -8) AS INTEGER) < ?").bind(Math.floor(now / 60_000) - 5),
    ]);
  }

  monthKey = (now: number) => `wa:${localMonth(now)}`;
  aiKey = (now: number) => `ai:${localDay(now)}`;
}
