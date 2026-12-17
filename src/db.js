'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { computeFifoSales, InsufficientStockError } = require('./fifo');
const { parseRubToKopecks } = require('./money');

const ROOT = path.resolve(__dirname, '..');
const SCHEMA_PATH = path.join(ROOT, 'sql', 'schema.sql');
const REPORTS_PATH = path.join(ROOT, 'sql', 'reports.sql');
const DEFAULT_DB_PATH = path.join(ROOT, 'data.db');
const MOCK_DIR = path.join(ROOT, 'mock_api');

class AppError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'AppError';
    this.status = status;
  }
}

function isIsoDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function openDb(dbPath = DEFAULT_DB_PATH) {
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON');
  return db;
}

function isInitialized(db) {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'products'")
    .get();
  return Boolean(row);
}

function initSchema(db) {
  db.exec(fs.readFileSync(SCHEMA_PATH, 'utf8'));
}

function withTransaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // транзакция могла быть уже откатана SQLite
    }
    throw error;
  }
}

// ---------- Отчётные SQL-запросы из sql/reports.sql ----------

let reportQueriesCache = null;

function getReportQueries() {
  if (reportQueriesCache) return reportQueriesCache;
  const text = fs.readFileSync(REPORTS_PATH, 'utf8');
  const marker = /^--\s*name:\s*([a-z_]+)\s*$/gm;
  const matches = [...text.matchAll(marker)];
  const queries = new Map();
  for (let i = 0; i < matches.length; i += 1) {
    const name = matches[i][1];
    const start = matches[i].index + matches[i][0].length;
    const end = i + 1 < matches.length ? matches[i + 1].index : text.length;
    queries.set(name, text.slice(start, end).trim());
  }
  reportQueriesCache = queries;
  return queries;
}

function getReportSqlMap() {
  return Object.fromEntries(getReportQueries());
}

function runReportQuery(db, name, dateFrom, dateTo) {
  const sql = getReportQueries().get(name);
  if (!sql) throw new Error(`Не найден отчётный запрос: ${name}`);
  return db.prepare(sql).all({ date_from: dateFrom, date_to: dateTo });
}

// ---------- FIFO ----------

function recalcFifo(db) {
  const lots = db
    .prepare('SELECT id, product_id, doc_date, qty, unit_price_kopecks FROM purchase_lots ORDER BY doc_date, id')
    .all();
  const sales = db
    .prepare('SELECT id, product_id, doc_date, qty FROM sales ORDER BY doc_date, id')
    .all();
  const { allocations } = computeFifoSales(lots, sales);

  db.exec('DELETE FROM sale_lot_allocations');
  const insert = db.prepare(
    'INSERT INTO sale_lot_allocations (sale_id, lot_id, qty, unit_cost_kopecks) VALUES (?, ?, ?, ?)'
  );
  for (const a of allocations) insert.run(a.sale_id, a.lot_id, a.qty, a.unit_cost_kopecks);
  return allocations.length;
}

// ---------- Импорт тестовых данных: mock API → raw_api_events → канонические таблицы ----------

function importMockData(db, { mockDir = MOCK_DIR } = {}) {
  const readJson = (name) => JSON.parse(fs.readFileSync(path.join(mockDir, name), 'utf8'));
  const catalog = readJson('catalog.json');
  const purchases = readJson('purchases.json');
  const ozonSales = readJson('ozon_sales.json');
  const wbSales = readJson('wb_sales.json');
  const ozonExpenses = readJson('ozon_expenses.json');
  const wbExpenses = readJson('wb_expenses.json');

  return withTransaction(db, () => {
    const insertMarketplace = db.prepare('INSERT OR IGNORE INTO marketplaces (code, name) VALUES (?, ?)');
    insertMarketplace.run('ozon', 'Ozon');
    insertMarketplace.run('wb', 'Wildberries');

    const insertProduct = db.prepare('INSERT OR IGNORE INTO products (sku, name) VALUES (?, ?)');
    for (const product of catalog.products) insertProduct.run(product.sku, product.name);

    const productIdBySku = new Map(
      db.prepare('SELECT sku, id FROM products').all().map((row) => [row.sku, row.id])
    );
    const insertMpSku = db.prepare(
      'INSERT OR IGNORE INTO marketplace_skus (product_id, marketplace_code, external_sku) VALUES (?, ?, ?)'
    );
    for (const link of catalog.marketplace_skus) {
      insertMpSku.run(productIdBySku.get(link.sku), link.marketplace, link.external_sku);
    }

    // 1) Landing zone: сырые события с идемпотентным upsert по natural key и hash изменений
    const putRaw = (source, entity, externalId, payloadObj) => {
      const payload = JSON.stringify(payloadObj);
      const hash = crypto.createHash('sha256').update(payload).digest('hex');
      const existing = db
        .prepare('SELECT id, payload_hash FROM raw_api_events WHERE source = ? AND entity = ? AND external_id = ?')
        .get(source, entity, externalId);
      if (!existing) {
        db.prepare(
          'INSERT INTO raw_api_events (source, entity, external_id, payload, payload_hash) VALUES (?, ?, ?, ?, ?)'
        ).run(source, entity, externalId, payload, hash);
        return 'inserted';
      }
      if (existing.payload_hash !== hash) {
        db.prepare(
          "UPDATE raw_api_events SET payload = ?, payload_hash = ?, fetched_at = datetime('now') WHERE id = ?"
        ).run(payload, hash, existing.id);
        return 'updated';
      }
      return 'unchanged';
    };

    const statsBySource = new Map();
    const ingest = (source, status) => {
      const stat = statsBySource.get(source) || { received: 0, changed: 0 };
      stat.received += 1;
      if (status !== 'unchanged') stat.changed += 1;
      statsBySource.set(source, stat);
    };

    for (const row of purchases.purchases) ingest('purchase', putRaw('purchase', 'purchase', row.id, row));
    for (const posting of ozonSales.postings) ingest('ozon', putRaw('ozon', 'sale', posting.posting_number, posting));
    for (const sale of wbSales.sales) ingest('wb', putRaw('wb', 'sale', sale.saleID, sale));
    for (const row of ozonExpenses.report) ingest('ozon', putRaw('ozon', 'expense', row.report_id, row));
    for (const row of wbExpenses.report) ingest('wb', putRaw('wb', 'expense', row.report_id, row));

    // 2) Нормализация: raw_api_events → канонические таблицы
    const productByMarketplaceSku = (marketplace, externalSku) => {
      const row = db
        .prepare('SELECT product_id FROM marketplace_skus WHERE marketplace_code = ? AND external_sku = ?')
        .get(marketplace, externalSku);
      if (!row) throw new Error(`Не найден маппинг SKU: ${marketplace} / ${externalSku}`);
      return row.product_id;
    };
    const toKopecks = (value, label) => {
      const kopecks = parseRubToKopecks(value);
      if (kopecks === null) throw new Error(`Некорректная цена в ${label}: ${value}`);
      return kopecks;
    };

    const upsertLot = db.prepare(`
      INSERT INTO purchase_lots (external_id, product_id, doc_date, qty, unit_price_kopecks)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(external_id) DO UPDATE SET
        product_id = excluded.product_id,
        doc_date = excluded.doc_date,
        qty = excluded.qty,
        unit_price_kopecks = excluded.unit_price_kopecks
    `);
    const rawPurchases = db
      .prepare("SELECT external_id, payload FROM raw_api_events WHERE source = 'purchase' AND entity = 'purchase'")
      .all();
    for (const raw of rawPurchases) {
      const p = JSON.parse(raw.payload);
      const productId = productIdBySku.get(p.sku);
      if (!productId) throw new Error(`Неизвестный SKU в поступлении ${raw.external_id}: ${p.sku}`);
      if (!isIsoDate(p.date)) throw new Error(`Некорректная дата в поступлении ${raw.external_id}: ${p.date}`);
      upsertLot.run(raw.external_id, productId, p.date, Number(p.qty), toKopecks(p.price, raw.external_id));
    }

    const upsertSale = db.prepare(`
      INSERT INTO sales (external_id, marketplace_code, product_id, doc_date, qty, unit_price_kopecks)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(external_id) DO UPDATE SET
        marketplace_code = excluded.marketplace_code,
        product_id = excluded.product_id,
        doc_date = excluded.doc_date,
        qty = excluded.qty,
        unit_price_kopecks = excluded.unit_price_kopecks
    `);
    const rawOzonSales = db
      .prepare("SELECT external_id, payload FROM raw_api_events WHERE source = 'ozon' AND entity = 'sale'")
      .all();
    for (const raw of rawOzonSales) {
      const posting = JSON.parse(raw.payload);
      if (!isIsoDate(posting.created_at)) {
        throw new Error(`Некорректная дата в продаже Ozon ${raw.external_id}: ${posting.created_at}`);
      }
      const items = posting.items || [];
      for (const item of items) {
        const externalId = items.length > 1 ? `${posting.posting_number}:${item.sku}` : posting.posting_number;
        upsertSale.run(
          externalId,
          'ozon',
          productByMarketplaceSku('ozon', item.sku),
          posting.created_at,
          Number(item.quantity),
          toKopecks(item.price, externalId)
        );
      }
    }
    const rawWbSales = db
      .prepare("SELECT external_id, payload FROM raw_api_events WHERE source = 'wb' AND entity = 'sale'")
      .all();
    for (const raw of rawWbSales) {
      const s = JSON.parse(raw.payload);
      if (!isIsoDate(s.date)) throw new Error(`Некорректная дата в продаже WB ${s.saleID}: ${s.date}`);
      upsertSale.run(
        s.saleID,
        'wb',
        productByMarketplaceSku('wb', s.nmId),
        s.date,
        Number(s.quantity),
        toKopecks(s.price, s.saleID)
      );
    }

    const upsertExpense = db.prepare(`
      INSERT INTO expenses (external_id, sale_id, marketplace_code, product_id, expense_type, amount_kopecks, doc_date)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(external_id) DO UPDATE SET
        sale_id = excluded.sale_id,
        marketplace_code = excluded.marketplace_code,
        product_id = excluded.product_id,
        expense_type = excluded.expense_type,
        amount_kopecks = excluded.amount_kopecks,
        doc_date = excluded.doc_date
    `);
    const findSale = db.prepare(
      'SELECT id FROM sales WHERE marketplace_code = ? AND product_id = ? AND doc_date = ? ORDER BY id LIMIT 1'
    );
    const rawExpenses = db
      .prepare("SELECT source, external_id, payload FROM raw_api_events WHERE entity = 'expense'")
      .all();
    for (const raw of rawExpenses) {
      const e = JSON.parse(raw.payload);
      if (!isIsoDate(e.date)) throw new Error(`Некорректная дата в расходе ${raw.external_id}: ${e.date}`);
      const marketplace = raw.source;
      const productId = productByMarketplaceSku(marketplace, e.sku);
      const saleRow = findSale.get(marketplace, productId, e.date);
      const saleId = saleRow ? saleRow.id : null;
      for (const type of ['commission', 'logistics', 'ads']) {
        if (e[type] !== undefined && e[type] !== null) {
          upsertExpense.run(
            `${raw.external_id}:${type}`,
            saleId,
            marketplace,
            productId,
            type,
            toKopecks(e[type], raw.external_id),
            e.date
          );
        }
      }
    }

    // 3) FIFO-пересчёт и журнал синхронизации
    recalcFifo(db);
    const logSync = db.prepare(`
      INSERT INTO sync_log (source, finished_at, status, rows_received, rows_upserted)
      VALUES (?, datetime('now'), 'ok', ?, ?)
    `);
    for (const [source, stat] of statsBySource) logSync.run(source, stat.received, stat.changed);

    return Object.fromEntries([...statsBySource.entries()].map(([k, v]) => [k, { ...v }]));
  });
}

// ---------- Запросы для API ----------

function getMeta(db) {
  const products = db.prepare('SELECT id, sku, name FROM products ORDER BY name').all();
  const marketplaces = db.prepare('SELECT code, name FROM marketplaces ORDER BY name').all();
  const bounds = db
    .prepare(
      `SELECT MIN(d) AS min, MAX(d) AS max FROM (
         SELECT doc_date AS d FROM sales
         UNION ALL
         SELECT doc_date AS d FROM purchase_lots
         UNION ALL
         SELECT doc_date AS d FROM expenses
       )`
    )
    .get();
  const min = bounds?.min ?? null;
  const max = bounds?.max ?? null;
  return { products, marketplaces, bounds: min ? { min, max } : null };
}

function getReports(db, dateFrom, dateTo) {
  const summaryRow = runReportQuery(db, 'summary', dateFrom, dateTo)[0];
  const revenue = Number(summaryRow.revenue_kopecks);
  const cogs = Number(summaryRow.cogs_kopecks);
  const expenses = Number(summaryRow.expenses_kopecks);
  const profit = revenue - cogs - expenses;
  return {
    summary: {
      revenue_kopecks: revenue,
      sold_qty: Number(summaryRow.sold_qty),
      cogs_kopecks: cogs,
      expenses_kopecks: expenses,
      gross_profit_kopecks: revenue - cogs,
      profit_kopecks: profit,
      margin_percent: revenue > 0 ? Math.round((profit * 10000) / revenue) / 100 : null,
      sales_count: Number(summaryRow.sales_count),
    },
    products: runReportQuery(db, 'by_product', dateFrom, dateTo),
    marketplaces: runReportQuery(db, 'by_marketplace', dateFrom, dateTo),
    expenses: runReportQuery(db, 'expense_structure', dateFrom, dateTo),
  };
}

function getStock(db, asOfDate) {
  // Остаток партии на дату = приход минус списания по материализованной FIFO-раскладке.
  // Аллокации продаж с doc_date <= asOfDate не зависят от более поздних продаж (префиксное свойство FIFO),
  // поэтому пересчитывать FIFO на каждом GET не нужно.
  const lots = db
    .prepare(
      `SELECT l.id, l.product_id, l.doc_date, l.qty, l.unit_price_kopecks,
              l.qty - COALESCE((
                SELECT SUM(a.qty)
                  FROM sale_lot_allocations a
                  JOIN sales s ON s.id = a.sale_id
                 WHERE a.lot_id = l.id AND s.doc_date <= ?
              ), 0) AS remaining_qty
         FROM purchase_lots l
        WHERE l.doc_date <= ?
        ORDER BY l.doc_date, l.id`
    )
    .all(asOfDate, asOfDate);

  const products = db.prepare('SELECT id, sku, name FROM products ORDER BY name').all();
  const byProduct = new Map(
    products.map((p) => [
      p.id,
      { product_id: p.id, sku: p.sku, name: p.name, qty: 0, value_kopecks: 0, layers: [] },
    ])
  );
  for (const lot of lots) {
    const remaining = Number(lot.remaining_qty);
    if (remaining <= 0) continue;
    const item = byProduct.get(lot.product_id);
    if (!item) continue;
    const value = remaining * Number(lot.unit_price_kopecks);
    item.qty += remaining;
    item.value_kopecks += value;
    item.layers.push({
      lot_id: lot.id,
      doc_date: lot.doc_date,
      unit_cost_kopecks: Number(lot.unit_price_kopecks),
      qty: remaining,
      value_kopecks: value,
    });
  }
  const items = [...byProduct.values()].filter((item) => item.qty > 0);
  const total = items.reduce(
    (acc, item) => ({ qty: acc.qty + item.qty, value_kopecks: acc.value_kopecks + item.value_kopecks }),
    { qty: 0, value_kopecks: 0 }
  );
  return { as_of: asOfDate, total, items };
}

function withMargin(row) {
  const revenue = Number(row.revenue_kopecks);
  const cogs = Number(row.cogs_kopecks);
  const expenses = Number(row.expenses_kopecks);
  const profit = revenue - cogs - expenses;
  return {
    ...row,
    revenue_kopecks: revenue,
    cogs_kopecks: cogs,
    expenses_kopecks: expenses,
    profit_kopecks: profit,
    margin_percent: revenue > 0 ? Math.round((profit * 10000) / revenue) / 100 : null,
  };
}

function listSales(db, dateFrom, dateTo) {
  const rows = db
    .prepare(
      `SELECT s.id, s.external_id, s.doc_date, s.marketplace_code, m.name AS marketplace_name,
              s.product_id, p.name AS product_name, s.qty, s.unit_price_kopecks,
              s.qty * s.unit_price_kopecks AS revenue_kopecks,
              COALESCE((SELECT SUM(a.qty * a.unit_cost_kopecks) FROM sale_lot_allocations a WHERE a.sale_id = s.id), 0) AS cogs_kopecks,
              COALESCE((SELECT SUM(e.amount_kopecks) FROM expenses e WHERE e.sale_id = s.id), 0) AS expenses_kopecks
         FROM sales s
         JOIN products p ON p.id = s.product_id
         JOIN marketplaces m ON m.code = s.marketplace_code
        WHERE s.doc_date BETWEEN ? AND ?
        ORDER BY s.doc_date, s.id`
    )
    .all(dateFrom, dateTo);
  return rows.map(withMargin);
}

function getSaleDetail(db, id) {
  const sale = db
    .prepare(
      `SELECT s.id, s.external_id, s.doc_date, s.marketplace_code, m.name AS marketplace_name,
              s.product_id, p.name AS product_name, p.sku AS product_sku, s.qty, s.unit_price_kopecks, s.created_at
         FROM sales s
         JOIN products p ON p.id = s.product_id
         JOIN marketplaces m ON m.code = s.marketplace_code
        WHERE s.id = ?`
    )
    .get(id);
  if (!sale) return null;

  const allocations = db
    .prepare(
      `SELECT a.lot_id, a.qty, a.unit_cost_kopecks, a.qty * a.unit_cost_kopecks AS cost_kopecks,
              l.doc_date AS lot_date, l.external_id AS lot_external_id
         FROM sale_lot_allocations a
         JOIN purchase_lots l ON l.id = a.lot_id
        WHERE a.sale_id = ?
        ORDER BY l.doc_date, l.id`
    )
    .all(id);
  const expenses = db
    .prepare(
      `SELECT id, expense_type, amount_kopecks, doc_date
         FROM expenses WHERE sale_id = ? ORDER BY amount_kopecks DESC, expense_type`
    )
    .all(id);

  const revenue = Number(sale.qty) * Number(sale.unit_price_kopecks);
  const cogs = allocations.reduce((sum, a) => sum + Number(a.cost_kopecks), 0);
  const exp = expenses.reduce((sum, e) => sum + Number(e.amount_kopecks), 0);
  const profit = revenue - cogs - exp;
  return {
    ...sale,
    allocations: allocations.map((a) => ({ ...a, qty: Number(a.qty), unit_cost_kopecks: Number(a.unit_cost_kopecks), cost_kopecks: Number(a.cost_kopecks) })),
    expenses: expenses.map((e) => ({ ...e, amount_kopecks: Number(e.amount_kopecks) })),
    revenue_kopecks: revenue,
    cogs_kopecks: cogs,
    expenses_kopecks: exp,
    profit_kopecks: profit,
    margin_percent: revenue > 0 ? Math.round((profit * 10000) / revenue) / 100 : null,
  };
}

function listPurchases(db, dateFrom, dateTo) {
  // remaining_qty — остаток партии на конец периода (dateTo), тот же расчёт, что и в getStock
  const rows = db
    .prepare(
      `SELECT l.id, l.external_id, l.product_id, p.name AS product_name, l.doc_date, l.qty,
              l.unit_price_kopecks, l.qty * l.unit_price_kopecks AS total_kopecks, l.created_at,
              l.qty - COALESCE((
                SELECT SUM(a.qty)
                  FROM sale_lot_allocations a
                  JOIN sales s ON s.id = a.sale_id
                 WHERE a.lot_id = l.id AND s.doc_date <= ?
              ), 0) AS remaining_qty
         FROM purchase_lots l
         JOIN products p ON p.id = l.product_id
        WHERE l.doc_date BETWEEN ? AND ?
        ORDER BY l.doc_date, l.id`
    )
    .all(dateTo, dateFrom, dateTo);

  return rows.map((row) => ({
    ...row,
    qty: Number(row.qty),
    unit_price_kopecks: Number(row.unit_price_kopecks),
    total_kopecks: Number(row.total_kopecks),
    remaining_qty: Number(row.remaining_qty),
  }));
}

function getSyncLog(db, limit = 10) {
  return db.prepare('SELECT * FROM sync_log ORDER BY id DESC LIMIT ?').all(limit);
}

// ---------- Ручной ввод операций ----------

function validateOperationInput(db, input, { needMarketplace }) {
  if (!input || typeof input !== 'object') throw new AppError(422, 'Некорректное тело запроса');

  const productId = input.product_id;
  const product = Number.isInteger(productId)
    ? db.prepare('SELECT id, name, sku FROM products WHERE id = ?').get(productId)
    : null;
  if (!product) throw new AppError(422, 'Не выбран товар');

  if (!isIsoDate(input.doc_date)) throw new AppError(422, 'Дата должна быть в формате ГГГГ-ММ-ДД');

  const qty = input.qty;
  if (!Number.isInteger(qty) || qty <= 0 || qty > 1_000_000) {
    throw new AppError(422, 'Количество должно быть целым числом больше 0');
  }

  const unitPriceKopecks = parseRubToKopecks(input.unit_price);
  if (unitPriceKopecks === null || unitPriceKopecks < 0) {
    throw new AppError(422, 'Цена должна быть неотрицательным числом (до 2 знаков после запятой)');
  }

  let marketplace = null;
  if (needMarketplace) {
    marketplace = db
      .prepare('SELECT code, name FROM marketplaces WHERE code = ?')
      .get(String(input.marketplace_code || ''));
    if (!marketplace) throw new AppError(422, 'Не выбрана площадка');
  }

  return {
    product,
    marketplace,
    product_id: product.id,
    doc_date: input.doc_date,
    qty,
    unit_price_kopecks: unitPriceKopecks,
  };
}

function createPurchase(db, input) {
  const data = validateOperationInput(db, input, { needMarketplace: false });
  return withTransaction(db, () => {
    const res = db
      .prepare(
        'INSERT INTO purchase_lots (external_id, product_id, doc_date, qty, unit_price_kopecks) VALUES (NULL, ?, ?, ?, ?)'
      )
      .run(data.product_id, data.doc_date, data.qty, data.unit_price_kopecks);
    recalcFifo(db);
    return {
      id: Number(res.lastInsertRowid),
      product_id: data.product_id,
      product_name: data.product.name,
      doc_date: data.doc_date,
      qty: data.qty,
      unit_price_kopecks: data.unit_price_kopecks,
    };
  });
}

function createSale(db, input) {
  const data = validateOperationInput(db, input, { needMarketplace: true });
  try {
    return withTransaction(db, () => {
      const res = db
        .prepare(
          'INSERT INTO sales (external_id, marketplace_code, product_id, doc_date, qty, unit_price_kopecks) VALUES (NULL, ?, ?, ?, ?, ?)'
        )
        .run(data.marketplace.code, data.product_id, data.doc_date, data.qty, data.unit_price_kopecks);
      recalcFifo(db);
      return {
        id: Number(res.lastInsertRowid),
        marketplace_code: data.marketplace.code,
        product_id: data.product_id,
        product_name: data.product.name,
        doc_date: data.doc_date,
        qty: data.qty,
        unit_price_kopecks: data.unit_price_kopecks,
      };
    });
  } catch (error) {
    if (error instanceof InsufficientStockError) {
      const d = error.details;
      throw new AppError(
        422,
        `Недостаточно остатка товара «${data.product.name}» на ${d.docDate}: доступно ${d.available} шт, запрошено ${d.requested} шт. Продажа не добавлена.`
      );
    }
    throw error;
  }
}

module.exports = {
  AppError,
  DEFAULT_DB_PATH,
  InsufficientStockError,
  ROOT,
  createPurchase,
  createSale,
  getMeta,
  getReportSqlMap,
  getReports,
  getSaleDetail,
  getStock,
  getSyncLog,
  importMockData,
  initSchema,
  isInitialized,
  isIsoDate,
  listPurchases,
  listSales,
  openDb,
  parseRubToKopecks,
  recalcFifo,
  withTransaction,
};
