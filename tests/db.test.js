'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const dbm = require('../src/db');

function seededDb() {
  const db = dbm.openDb(':memory:');
  dbm.initSchema(db);
  dbm.importMockData(db);
  return db;
}

function productId(db, sku) {
  return db.prepare('SELECT id FROM products WHERE sku = ?').get(sku).id;
}

test('БД: FIFO-себестоимость и итоговые показатели на тестовом наборе', () => {
  const db = seededDb();
  const { min, max } = dbm.getMeta(db).bounds;
  assert.equal(min, '2026-12-01');
  assert.equal(max, '2026-12-07');

  const report = dbm.getReports(db, min, max);
  assert.equal(report.summary.revenue_kopecks, 690000);
  assert.equal(report.summary.sold_qty, 5);
  assert.equal(report.summary.cogs_kopecks, 400000);
  assert.equal(report.summary.expenses_kopecks, 129000);
  assert.equal(report.summary.gross_profit_kopecks, 290000);
  assert.equal(report.summary.profit_kopecks, 161000);
  assert.equal(report.summary.margin_percent, 23.33);
  assert.equal(report.summary.sales_count, 3);

  const bySku = Object.fromEntries(report.products.map((p) => [p.sku, p]));
  assert.equal(bySku.A.revenue_kopecks, 450000);
  assert.equal(bySku.A.cogs_kopecks, 280000);
  assert.equal(bySku.A.expenses_kopecks, 85000);
  assert.equal(bySku.A.profit_kopecks, 85000);
  assert.equal(bySku.A.margin_percent, 18.89);
  assert.equal(bySku.B.revenue_kopecks, 240000);
  assert.equal(bySku.B.cogs_kopecks, 120000);
  assert.equal(bySku.B.expenses_kopecks, 44000);
  assert.equal(bySku.B.profit_kopecks, 76000);
  assert.equal(bySku.B.margin_percent, 31.67);

  const byMp = Object.fromEntries(report.marketplaces.map((m) => [m.marketplace_code, m]));
  assert.equal(byMp.ozon.revenue_kopecks, 540000);
  assert.equal(byMp.ozon.cogs_kopecks, 300000);
  assert.equal(byMp.ozon.expenses_kopecks, 99000);
  assert.equal(byMp.ozon.profit_kopecks, 141000);
  assert.equal(byMp.ozon.margin_percent, 26.11);
  assert.equal(byMp.wb.revenue_kopecks, 150000);
  assert.equal(byMp.wb.cogs_kopecks, 100000);
  assert.equal(byMp.wb.expenses_kopecks, 30000);
  assert.equal(byMp.wb.profit_kopecks, 20000);
  assert.equal(byMp.wb.margin_percent, 13.33);

  const exp = Object.fromEntries(report.expenses.map((e) => [e.expense_type, e]));
  assert.equal(exp.commission.amount_kopecks, 69000);
  assert.equal(exp.logistics.amount_kopecks, 27000);
  assert.equal(exp.ads.amount_kopecks, 33000);
  assert.equal(exp.commission.share_percent, 53.5);
  assert.equal(exp.logistics.share_percent, 20.9);
  assert.equal(exp.ads.share_percent, 25.6);
  db.close();
});

test('БД: остатки и их стоимость на дату', () => {
  const db = seededDb();
  const stock = dbm.getStock(db, '2026-12-31');
  assert.equal(stock.total.qty, 4);
  assert.equal(stock.total.value_kopecks, 280000);

  const bySku = Object.fromEntries(stock.items.map((i) => [i.sku, i]));
  assert.equal(bySku.A.qty, 1);
  assert.equal(bySku.A.value_kopecks, 100000);
  assert.equal(bySku.A.layers.length, 1);
  assert.equal(bySku.A.layers[0].doc_date, '2026-12-03');
  assert.equal(bySku.A.layers[0].unit_cost_kopecks, 100000);
  assert.equal(bySku.B.qty, 3);
  assert.equal(bySku.B.value_kopecks, 180000);

  // На 03.12 продаж ещё не было: лежат 1×800 + 3×1000 = 3800 ₽ товара А
  const early = dbm.getStock(db, '2026-12-03');
  assert.equal(early.total.qty, 4);
  assert.equal(early.total.value_kopecks, 380000);
  db.close();
});

test('БД: детализация продажи — раскладка по партиям FIFO и расходам', () => {
  const db = seededDb();
  const sales = dbm.listSales(db, '0000-01-01', '9999-12-31');
  const ozonA = sales.find((s) => s.external_id === 'OZ-1001-1');
  const detail = dbm.getSaleDetail(db, ozonA.id);

  assert.equal(detail.revenue_kopecks, 300000);
  assert.equal(detail.cogs_kopecks, 180000);
  assert.equal(detail.expenses_kopecks, 55000);
  assert.equal(detail.profit_kopecks, 65000);
  assert.equal(detail.margin_percent, 21.67);
  assert.deepEqual(
    detail.allocations.map((a) => [a.lot_date, a.qty, a.unit_cost_kopecks, a.cost_kopecks]),
    [
      ['2026-12-01', 1, 80000, 80000],
      ['2026-12-03', 1, 100000, 100000],
    ]
  );
  const exp = Object.fromEntries(detail.expenses.map((e) => [e.expense_type, e.amount_kopecks]));
  assert.deepEqual(exp, { commission: 30000, logistics: 10000, ads: 15000 });
  db.close();
});

test('БД: поступление задним числом пересчитывает FIFO прошлых продаж', () => {
  const db = seededDb();
  const idA = productId(db, 'A');
  dbm.createPurchase(db, { product_id: idA, doc_date: '2026-12-02', qty: 1, unit_price: '700' });

  const report = dbm.getReports(db, '2026-12-01', '2026-12-31');
  assert.equal(report.summary.cogs_kopecks, 370000); // 150000 + 100000 + 120000
  assert.equal(report.summary.profit_kopecks, 191000);
  assert.equal(report.summary.margin_percent, 27.68);

  const sales = dbm.listSales(db, '2026-12-01', '2026-12-31');
  const ozonA = sales.find((s) => s.external_id === 'OZ-1001-1');
  const detail = dbm.getSaleDetail(db, ozonA.id);
  assert.equal(detail.cogs_kopecks, 150000);
  assert.equal(detail.profit_kopecks, 95000);
  assert.equal(detail.margin_percent, 31.67);
  assert.deepEqual(
    detail.allocations.map((a) => [a.lot_date, a.qty, a.unit_cost_kopecks]),
    [
      ['2026-12-01', 1, 80000],
      ['2026-12-02', 1, 70000],
    ]
  );

  const wbA = sales.find((s) => s.external_id === 'WB-2001');
  assert.equal(dbm.getSaleDetail(db, wbA.id).cogs_kopecks, 100000);

  const stockA = dbm.getStock(db, '2026-12-31').items.find((i) => i.sku === 'A');
  assert.equal(stockA.qty, 2);
  assert.equal(stockA.value_kopecks, 200000);
  db.close();
});

test('БД: ручная продажа списывает остаток по FIFO и обновляет отчёты', () => {
  const db = seededDb();
  const idA = productId(db, 'A');
  const created = dbm.createSale(db, {
    marketplace_code: 'wb',
    product_id: idA,
    doc_date: '2026-12-08',
    qty: 1,
    unit_price: '2000',
  });

  const detail = dbm.getSaleDetail(db, created.id);
  assert.equal(detail.revenue_kopecks, 200000);
  assert.equal(detail.cogs_kopecks, 100000);
  assert.equal(detail.expenses_kopecks, 0);
  assert.equal(detail.profit_kopecks, 100000);
  assert.equal(detail.allocations.length, 1);
  assert.equal(detail.allocations[0].lot_date, '2026-12-03');

  const report = dbm.getReports(db, '2026-12-01', '2026-12-31');
  assert.equal(report.summary.revenue_kopecks, 890000);
  assert.equal(report.summary.cogs_kopecks, 500000);
  assert.equal(report.summary.profit_kopecks, 261000);

  const stock = dbm.getStock(db, '2026-12-31');
  assert.equal(stock.total.qty, 3);
  assert.equal(stock.items.find((i) => i.sku === 'A'), undefined);
  db.close();
});

test('БД: продажа при нехватке остатка отклоняется и не меняет данные', () => {
  const db = seededDb();
  const idA = productId(db, 'A');

  assert.throws(
    () =>
      dbm.createSale(db, {
        marketplace_code: 'ozon',
        product_id: idA,
        doc_date: '2026-12-09',
        qty: 2,
        unit_price: '1500',
      }),
    (error) =>
      error instanceof dbm.AppError &&
      error.status === 422 &&
      /Недостаточно остатка товара «Товар А»/.test(error.message) &&
      /доступно 1 шт, запрошено 2 шт/.test(error.message)
  );

  // Транзакция откатилась: ни продажи, ни изменений в FIFO-раскладке
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sales').get().n, 3);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sale_lot_allocations').get().n, 4);
  assert.equal(dbm.getReports(db, '2026-12-01', '2026-12-31').summary.profit_kopecks, 161000);
  db.close();
});

test('БД: валидация ручного ввода операций', () => {
  const db = seededDb();
  const idA = productId(db, 'A');
  const valid = { product_id: idA, doc_date: '2026-12-09', qty: 1, unit_price: '100' };

  const badPurchases = [
    { ...valid, doc_date: '2026-13-40' },
    { ...valid, qty: 0 },
    { ...valid, qty: 1.5 },
    { ...valid, qty: '2' },
    { ...valid, unit_price: 'abc' },
    { ...valid, unit_price: '-5' },
    { ...valid, unit_price: 1.234 },
    { ...valid, unit_price: -1 },
    { ...valid, product_id: '1' },
    { ...valid, product_id: 999999 },
  ];
  for (const input of badPurchases) {
    assert.throws(
      () => dbm.createPurchase(db, input),
      (error) => error instanceof dbm.AppError && error.status === 422,
      `ожидали 422 для ${JSON.stringify(input)}`
    );
  }

  assert.throws(
    () => dbm.createSale(db, { ...valid, marketplace_code: 'unknown' }),
    (error) => error instanceof dbm.AppError && error.status === 422
  );
  assert.throws(
    () => dbm.createSale(db, { ...valid }),
    (error) => error instanceof dbm.AppError && error.status === 422
  );
  db.close();
});

test('БД: фильтр по периоду сужает отчётность и остатки на дату', () => {
  const db = seededDb();
  const report = dbm.getReports(db, '2026-12-05', '2026-12-06');
  assert.equal(report.summary.revenue_kopecks, 450000);
  assert.equal(report.summary.sold_qty, 3);
  assert.equal(report.summary.cogs_kopecks, 280000);
  assert.equal(report.summary.expenses_kopecks, 85000);
  assert.equal(report.summary.profit_kopecks, 85000);
  assert.equal(report.summary.margin_percent, 18.89);
  assert.equal(report.summary.sales_count, 2);

  const stock = dbm.getStock(db, '2026-12-06');
  assert.equal(stock.total.qty, 6);
  assert.equal(stock.total.value_kopecks, 400000);
  const bySku = Object.fromEntries(stock.items.map((i) => [i.sku, i]));
  assert.equal(bySku.A.qty, 1);
  assert.equal(bySku.A.value_kopecks, 100000);
  assert.equal(bySku.B.qty, 5);
  assert.equal(bySku.B.value_kopecks, 300000);

  const salesIn = dbm.listSales(db, '2026-12-05', '2026-12-06');
  assert.equal(salesIn.length, 2);
  assert.deepEqual(
    salesIn.map((s) => s.doc_date),
    ['2026-12-05', '2026-12-06']
  );
  db.close();
});

test('БД: повторный импорт идемпотентен', () => {
  const db = seededDb();
  const counts = () => ({
    products: db.prepare('SELECT COUNT(*) AS n FROM products').get().n,
    lots: db.prepare('SELECT COUNT(*) AS n FROM purchase_lots').get().n,
    sales: db.prepare('SELECT COUNT(*) AS n FROM sales').get().n,
    expenses: db.prepare('SELECT COUNT(*) AS n FROM expenses').get().n,
    raw: db.prepare('SELECT COUNT(*) AS n FROM raw_api_events').get().n,
    allocations: db.prepare('SELECT COUNT(*) AS n FROM sale_lot_allocations').get().n,
  });
  const before = counts();
  assert.deepEqual(before, { products: 2, lots: 3, sales: 3, expenses: 9, raw: 9, allocations: 4 });

  const stats = dbm.importMockData(db);
  for (const stat of Object.values(stats)) assert.equal(stat.changed, 0, JSON.stringify(stat));
  assert.deepEqual(counts(), before);
  assert.equal(dbm.getReports(db, '2026-12-01', '2026-12-31').summary.profit_kopecks, 161000);
  db.close();
});

test('БД: изменение данных в mock API ловится по payload_hash и пересчитывает FIFO', () => {
  const db = seededDb();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'expim-mock-'));
  try {
    const mockDir = path.join(dbm.ROOT, 'mock_api');
    for (const file of fs.readdirSync(mockDir)) {
      fs.copyFileSync(path.join(mockDir, file), path.join(tmp, file));
    }
    // Площадка задним числом скорректировала закупочную цену первой партии: 800 → 500
    const purchasesPath = path.join(tmp, 'purchases.json');
    const purchases = JSON.parse(fs.readFileSync(purchasesPath, 'utf8'));
    purchases.purchases[0].price = 500;
    fs.writeFileSync(purchasesPath, JSON.stringify(purchases, null, 2));

    const stats = dbm.importMockData(db, { mockDir: tmp });
    assert.equal(stats.purchase.changed, 1);
    assert.equal(stats.ozon.changed, 0);
    assert.equal(stats.wb.changed, 0);

    const sales = dbm.listSales(db, '0000-01-01', '9999-12-31');
    const ozonA = sales.find((s) => s.external_id === 'OZ-1001-1');
    assert.equal(dbm.getSaleDetail(db, ozonA.id).cogs_kopecks, 150000); // 500 + 1000
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sales').get().n, 3);

    const again = dbm.importMockData(db, { mockDir: tmp });
    for (const stat of Object.values(again)) assert.equal(stat.changed, 0, JSON.stringify(stat));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  db.close();
});

test('БД: остаток партии в поступлениях считается на конец периода и сходится с остатками', () => {
  const db = seededDb();

  // Период 01.12–06.12: продажа B от 07.12 ещё не списана, у PUR-003 остаток 5 из 5
  const inPeriod = dbm.listPurchases(db, '2026-12-01', '2026-12-06');
  const byId = Object.fromEntries(inPeriod.map((p) => [p.external_id, p]));
  assert.equal(byId['PUR-001'].remaining_qty, 0);
  assert.equal(byId['PUR-002'].remaining_qty, 1);
  assert.equal(byId['PUR-003'].remaining_qty, 5);

  const stock = dbm.getStock(db, '2026-12-06');
  assert.equal(stock.total.qty, 6);
  assert.equal(inPeriod.reduce((sum, p) => sum + p.remaining_qty, 0), stock.total.qty);

  // На полном периоде (по 07.12) партия B уже списана на 2 шт: 5 − 2 = 3
  const full = Object.fromEntries(
    dbm.listPurchases(db, '2026-12-01', '2026-12-07').map((p) => [p.external_id, p])
  );
  assert.equal(full['PUR-003'].remaining_qty, 3);
  assert.equal(full['PUR-002'].remaining_qty, 1);

  // Ручная продажа 09.12 уменьшает остаток на дату «по» 09.12, но не задним числом на 07.12
  dbm.createSale(db, {
    marketplace_code: 'wb',
    product_id: productId(db, 'B'),
    doc_date: '2026-12-09',
    qty: 1,
    unit_price: '1000',
  });
  const afterManual = Object.fromEntries(
    dbm.listPurchases(db, '2026-12-01', '2026-12-09').map((p) => [p.external_id, p])
  );
  assert.equal(afterManual['PUR-003'].remaining_qty, 2);
  const beforeManual = Object.fromEntries(
    dbm.listPurchases(db, '2026-12-01', '2026-12-07').map((p) => [p.external_id, p])
  );
  assert.equal(beforeManual['PUR-003'].remaining_qty, 3);
  db.close();
});

test('БД: расход без продажи (sale_id = NULL) виден в сводке и разрезах', () => {
  const db = seededDb();
  const idA = productId(db, 'A');
  db.prepare(
    `INSERT INTO expenses (external_id, sale_id, marketplace_code, product_id, expense_type, amount_kopecks, doc_date)
     VALUES ('TEST-EXP-ORPHAN', NULL, 'ozon', ?, 'other', 50000, '2026-12-08')`
  ).run(idA);

  // Граница периода расширяется на дату расхода
  assert.equal(dbm.getMeta(db).bounds.max, '2026-12-08');

  // День только с расходом: сводка, товары и площадка дают одинаковую прибыль −500 ₽
  const onlyExpense = dbm.getReports(db, '2026-12-08', '2026-12-08');
  assert.equal(onlyExpense.summary.revenue_kopecks, 0);
  assert.equal(onlyExpense.summary.expenses_kopecks, 50000);
  assert.equal(onlyExpense.summary.profit_kopecks, -50000);
  assert.equal(onlyExpense.products.length, 1);
  assert.equal(onlyExpense.products[0].sku, 'A');
  assert.equal(onlyExpense.products[0].sold_qty, 0);
  assert.equal(onlyExpense.products[0].revenue_kopecks, 0);
  assert.equal(onlyExpense.products[0].expenses_kopecks, 50000);
  assert.equal(onlyExpense.products[0].profit_kopecks, -50000);
  assert.equal(onlyExpense.products[0].margin_percent, null);
  assert.equal(onlyExpense.marketplaces.length, 1);
  assert.equal(onlyExpense.marketplaces[0].marketplace_code, 'ozon');
  assert.equal(onlyExpense.marketplaces[0].sold_qty, 0);
  assert.equal(onlyExpense.marketplaces[0].expenses_kopecks, 50000);
  assert.equal(onlyExpense.marketplaces[0].profit_kopecks, -50000);
  assert.equal(onlyExpense.marketplaces[0].margin_percent, null);
  assert.equal(onlyExpense.expenses.length, 1);
  assert.equal(onlyExpense.expenses[0].expense_type, 'other');
  assert.equal(onlyExpense.expenses[0].share_percent, 100);

  // В общем периоде сумма разрезов сходится со сводкой
  const all = dbm.getReports(db, '2026-12-01', '2026-12-08');
  assert.equal(all.summary.expenses_kopecks, 179000);
  assert.equal(all.summary.profit_kopecks, 111000);
  assert.equal(
    all.products.reduce((sum, p) => sum + p.expenses_kopecks, 0),
    all.summary.expenses_kopecks
  );
  assert.equal(
    all.products.reduce((sum, p) => sum + p.profit_kopecks, 0),
    all.summary.profit_kopecks
  );
  const byMp = Object.fromEntries(all.marketplaces.map((m) => [m.marketplace_code, m]));
  assert.equal(byMp.ozon.expenses_kopecks, 149000);
  assert.equal(byMp.ozon.profit_kopecks, 91000);
  assert.equal(byMp.wb.profit_kopecks, 20000);
  const bySku = Object.fromEntries(all.products.map((p) => [p.sku, p]));
  assert.equal(bySku.A.expenses_kopecks, 135000);
  assert.equal(bySku.A.profit_kopecks, 35000);
  db.close();
});

test('БД: импорт отклоняет некорректные даты в продажах и расходах с полным откатом', () => {
  const corruptions = [
    { file: 'ozon_sales.json', label: 'Ozon', mutate: (d) => { d.postings[0].created_at = '07.12.2026'; } },
    { file: 'wb_sales.json', label: 'WB', mutate: (d) => { d.sales[0].date = '2026-02-30'; } },
    { file: 'ozon_expenses.json', label: 'расходе', mutate: (d) => { d.report[0].date = 'not-a-date'; } },
  ];
  for (const { file, label, mutate } of corruptions) {
    const db = seededDb();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'expim-mock-'));
    try {
      const mockDir = path.join(dbm.ROOT, 'mock_api');
      for (const name of fs.readdirSync(mockDir)) {
        fs.copyFileSync(path.join(mockDir, name), path.join(tmp, name));
      }
      const data = JSON.parse(fs.readFileSync(path.join(tmp, file), 'utf8'));
      mutate(data);
      fs.writeFileSync(path.join(tmp, file), JSON.stringify(data, null, 2));

      // Валидное новое поступление в том же импорте: при ошибке оно тоже не должно сохраниться
      const purchasesPath = path.join(tmp, 'purchases.json');
      const purchases = JSON.parse(fs.readFileSync(purchasesPath, 'utf8'));
      purchases.purchases.push({ id: 'PUR-BAD', date: '2026-12-10', sku: 'A', qty: 1, price: 100 });
      fs.writeFileSync(purchasesPath, JSON.stringify(purchases, null, 2));

      assert.throws(
        () => dbm.importMockData(db, { mockDir: tmp }),
        new RegExp(`Некорректная дата.*${label}`),
        `ожидали ошибку даты для ${file}`
      );
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM purchase_lots').get().n, 3);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sales').get().n, 3);
      assert.equal(dbm.getReports(db, '2026-12-01', '2026-12-31').summary.profit_kopecks, 161000);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
      db.close();
    }
  }
});
