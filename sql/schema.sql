-- EXPIM · Управленческая аналитика — схема БД (SQLite)
-- Деньги хранятся в копейках (INTEGER), даты — ISO 8601 ('YYYY-MM-DD').
-- Себестоимость списаний (sale_lot_allocations) — производная величина: пересчитывается FIFO-движком.

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS schema_migrations (
  version     INTEGER PRIMARY KEY,
  applied_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS marketplaces (
  code  TEXT PRIMARY KEY,            -- 'ozon' | 'wb'
  name  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS products (
  id   INTEGER PRIMARY KEY AUTOINCREMENT,
  sku  TEXT NOT NULL UNIQUE,         -- внутренний артикул компании
  name TEXT NOT NULL
);

-- Артикул товара на конкретной площадке: на Ozon и WB у одного товара разные идентификаторы
CREATE TABLE IF NOT EXISTS marketplace_skus (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id       INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  marketplace_code TEXT NOT NULL REFERENCES marketplaces(code),
  external_sku     TEXT NOT NULL,
  UNIQUE (marketplace_code, external_sku)
);

-- Сырые ответы API (landing zone): идемпотентный upsert по (source, entity, external_id),
-- payload_hash позволяет поймать изменение данных задним числом.
CREATE TABLE IF NOT EXISTS raw_api_events (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  source       TEXT NOT NULL,        -- 'ozon' | 'wb' | 'purchase'
  entity       TEXT NOT NULL,        -- 'sale' | 'expense' | 'purchase'
  external_id  TEXT NOT NULL,
  payload      TEXT NOT NULL,        -- исходный JSON в том виде, как пришёл
  payload_hash TEXT NOT NULL,        -- sha256(payload)
  fetched_at   TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (source, entity, external_id)
);

CREATE TABLE IF NOT EXISTS sync_log (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  source         TEXT NOT NULL,
  started_at     TEXT NOT NULL DEFAULT (datetime('now')),
  finished_at    TEXT,
  status         TEXT NOT NULL DEFAULT 'running',   -- 'running' | 'ok' | 'error'
  rows_received  INTEGER,
  rows_upserted  INTEGER,
  note           TEXT
);

-- Поступление = партия товара по конкретной закупочной цене (слой FIFO)
CREATE TABLE IF NOT EXISTS purchase_lots (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  external_id        TEXT UNIQUE,     -- ID из внешнего источника; NULL для ручного ввода
  product_id         INTEGER NOT NULL REFERENCES products(id),
  doc_date           TEXT NOT NULL,
  qty                INTEGER NOT NULL CHECK (qty > 0),
  unit_price_kopecks INTEGER NOT NULL CHECK (unit_price_kopecks >= 0),
  created_at         TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS sales (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  external_id        TEXT UNIQUE,
  marketplace_code   TEXT NOT NULL REFERENCES marketplaces(code),
  product_id         INTEGER NOT NULL REFERENCES products(id),
  doc_date           TEXT NOT NULL,
  qty                INTEGER NOT NULL CHECK (qty > 0),
  unit_price_kopecks INTEGER NOT NULL CHECK (unit_price_kopecks >= 0),
  created_at         TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Возвраты: предусмотрены схемой; в тестовом наборе данных их нет (см. README, «Ограничения»)
CREATE TABLE IF NOT EXISTS returns (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  external_id      TEXT UNIQUE,
  sale_id          INTEGER REFERENCES sales(id),
  marketplace_code TEXT NOT NULL REFERENCES marketplaces(code),
  product_id       INTEGER NOT NULL REFERENCES products(id),
  doc_date         TEXT NOT NULL,
  qty              INTEGER NOT NULL CHECK (qty > 0),
  amount_kopecks   INTEGER NOT NULL DEFAULT 0 CHECK (amount_kopecks >= 0)
);

-- Расходы: в прототипе относятся к продаже (sale_id); в проде возможны и расходы периода без привязки
CREATE TABLE IF NOT EXISTS expenses (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  external_id      TEXT UNIQUE,
  sale_id          INTEGER REFERENCES sales(id) ON DELETE CASCADE,
  marketplace_code TEXT NOT NULL REFERENCES marketplaces(code),
  product_id       INTEGER NOT NULL REFERENCES products(id),
  expense_type     TEXT NOT NULL CHECK (expense_type IN ('commission', 'logistics', 'ads', 'other')),
  amount_kopecks   INTEGER NOT NULL CHECK (amount_kopecks >= 0),
  doc_date         TEXT NOT NULL
);

-- Результат FIFO: какие партии и по какой себестоимости списаны каждой продажей
CREATE TABLE IF NOT EXISTS sale_lot_allocations (
  sale_id           INTEGER NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
  lot_id            INTEGER NOT NULL REFERENCES purchase_lots(id),
  qty               INTEGER NOT NULL CHECK (qty > 0),
  unit_cost_kopecks INTEGER NOT NULL CHECK (unit_cost_kopecks >= 0),
  PRIMARY KEY (sale_id, lot_id)
);

CREATE INDEX IF NOT EXISTS idx_lots_product_date  ON purchase_lots (product_id, doc_date, id);
CREATE INDEX IF NOT EXISTS idx_sales_date         ON sales (doc_date);
CREATE INDEX IF NOT EXISTS idx_sales_product_date ON sales (product_id, doc_date);
CREATE INDEX IF NOT EXISTS idx_sales_market_date  ON sales (marketplace_code, doc_date);
CREATE INDEX IF NOT EXISTS idx_expenses_date      ON expenses (doc_date);
CREATE INDEX IF NOT EXISTS idx_expenses_sale      ON expenses (sale_id);
CREATE INDEX IF NOT EXISTS idx_alloc_lot          ON sale_lot_allocations (lot_id);

INSERT OR IGNORE INTO schema_migrations (version) VALUES (1);
