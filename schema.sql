-- База данных бота. Создавать руками не нужно: бот делает это сам при первом запросе (src/store.ts).

-- память диалога: на чём остановились
CREATE TABLE IF NOT EXISTS sessions (
  user_id TEXT PRIMARY KEY,
  state TEXT NOT NULL,
  version INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- номера уже обработанных сообщений WhatsApp
CREATE TABLE IF NOT EXISTS processed (
  msg_id TEXT PRIMARY KEY,
  at INTEGER NOT NULL
);

-- заказы
CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  draft_id TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL,
  channel TEXT NOT NULL,
  restaurant TEXT NOT NULL,
  lines TEXT NOT NULL,
  subtotal INTEGER NOT NULL,
  courier TEXT NOT NULL,
  details TEXT NOT NULL,
  notes TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'new',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS orders_user ON orders (user_id, id);
CREATE INDEX IF NOT EXISTS orders_time ON orders (created_at);

-- гость позвал менеджера
CREATE TABLE IF NOT EXISTS calls (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  note TEXT NOT NULL,
  open INTEGER NOT NULL DEFAULT 1,
  at INTEGER NOT NULL
);

-- ответы менеджера для веб-чата
CREATE TABLE IF NOT EXISTS outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  text TEXT NOT NULL,
  at INTEGER NOT NULL
);

-- что просят и чего не нашли, без личных данных
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  value TEXT NOT NULL,
  place TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS events_time ON events (at);

-- счётчики: сообщения за месяц, ИИ за день, частота
CREATE TABLE IF NOT EXISTS counters (
  name TEXT PRIMARY KEY,
  value INTEGER NOT NULL
);
