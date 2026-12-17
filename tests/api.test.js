'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const dbm = require('../src/db');
const { createServer } = require('../src/server');

async function startTestServer() {
  const db = dbm.openDb(':memory:');
  dbm.initSchema(db);
  dbm.importMockData(db);
  const server = createServer(db);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    db,
    server,
    base: `http://127.0.0.1:${port}`,
    async close() {
      await new Promise((resolve) => server.close(resolve));
      db.close();
    },
  };
}

async function getJson(base, pathName) {
  const res = await fetch(base + pathName);
  return { status: res.status, body: await res.json() };
}

async function postJson(base, pathName, payload) {
  const res = await fetch(base + pathName, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return { status: res.status, body: await res.json() };
}

test('API: отчёты, метаданные и остатки на тестовом наборе', async (t) => {
  const ctx = await startTestServer();
  t.after(() => ctx.close());

  const meta = await getJson(ctx.base, '/api/meta');
  assert.equal(meta.status, 200);
  assert.deepEqual(meta.body.bounds, { min: '2026-12-01', max: '2026-12-07' });
  assert.deepEqual(
    meta.body.marketplaces.map((m) => m.code).sort(),
    ['ozon', 'wb']
  );
  assert.deepEqual(
    meta.body.products.map((p) => p.sku).sort(),
    ['A', 'B']
  );

  const reports = await getJson(ctx.base, '/api/reports');
  assert.equal(reports.status, 200);
  assert.deepEqual(reports.body.period, { from: '2026-12-01', to: '2026-12-07' });
  assert.equal(reports.body.summary.revenue_kopecks, 690000);
  assert.equal(reports.body.summary.cogs_kopecks, 400000);
  assert.equal(reports.body.summary.expenses_kopecks, 129000);
  assert.equal(reports.body.summary.profit_kopecks, 161000);
  assert.equal(reports.body.summary.margin_percent, 23.33);
  assert.equal(reports.body.products.length, 2);
  assert.equal(reports.body.marketplaces.length, 2);
  assert.equal(reports.body.expenses.length, 3);

  const stock = await getJson(ctx.base, '/api/stock');
  assert.equal(stock.status, 200);
  assert.equal(stock.body.as_of, '2026-12-07');
  assert.equal(stock.body.total.qty, 4);
  assert.equal(stock.body.total.value_kopecks, 280000);
});

test('API: валидация периода возвращает 400', async (t) => {
  const ctx = await startTestServer();
  t.after(() => ctx.close());

  const inverted = await getJson(ctx.base, '/api/reports?from=2026-12-07&to=2026-12-05');
  assert.equal(inverted.status, 400);
  assert.match(inverted.body.error, /позже окончания/);

  const badFormat = await getJson(ctx.base, '/api/reports?from=07.12.2026');
  assert.equal(badFormat.status, 400);
  assert.match(badFormat.body.error, /ГГГГ-ММ-ДД/);

  const badStock = await getJson(ctx.base, '/api/stock?to=not-a-date');
  assert.equal(badStock.status, 400);
});

test('API: POST /api/purchases задним числом меняет детализацию продажи', async (t) => {
  const ctx = await startTestServer();
  t.after(() => ctx.close());

  const meta = await getJson(ctx.base, '/api/meta');
  const productA = meta.body.products.find((p) => p.sku === 'A');

  const created = await postJson(ctx.base, '/api/purchases', {
    product_id: productA.id,
    doc_date: '2026-12-02',
    qty: 1,
    unit_price: '700',
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.unit_price_kopecks, 70000);

  const reports = await getJson(ctx.base, '/api/reports');
  assert.equal(reports.body.summary.cogs_kopecks, 370000);
  assert.equal(reports.body.summary.profit_kopecks, 191000);

  const sales = await getJson(ctx.base, '/api/sales');
  const ozonA = sales.body.items.find((s) => s.external_id === 'OZ-1001-1');
  const detail = await getJson(ctx.base, `/api/sales/${ozonA.id}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.body.cogs_kopecks, 150000);
  assert.deepEqual(
    detail.body.allocations.map((a) => [a.lot_date, a.unit_cost_kopecks]),
    [
      ['2026-12-01', 80000],
      ['2026-12-02', 70000],
    ]
  );

  const stock = await getJson(ctx.base, '/api/stock');
  assert.equal(stock.body.total.qty, 5); // 2×A + 3×B
  assert.equal(stock.body.total.value_kopecks, 380000);
});

test('API: POST /api/sales — успех с автопересчётом и 422 при нехватке остатка', async (t) => {
  const ctx = await startTestServer();
  t.after(() => ctx.close());

  const meta = await getJson(ctx.base, '/api/meta');
  const productA = meta.body.products.find((p) => p.sku === 'A');

  const rejected = await postJson(ctx.base, '/api/sales', {
    marketplace_code: 'ozon',
    product_id: productA.id,
    doc_date: '2026-12-09',
    qty: 5,
    unit_price: '1500',
  });
  assert.equal(rejected.status, 422);
  assert.match(rejected.body.error, /Недостаточно остатка товара «Товар А»/);
  assert.match(rejected.body.error, /доступно 1 шт, запрошено 5 шт/);

  const unchanged = await getJson(ctx.base, '/api/reports');
  assert.equal(unchanged.body.summary.profit_kopecks, 161000);

  const created = await postJson(ctx.base, '/api/sales', {
    marketplace_code: 'wb',
    product_id: productA.id,
    doc_date: '2026-12-08',
    qty: 1,
    unit_price: '2 000',
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.unit_price_kopecks, 200000);

  const reports = await getJson(ctx.base, '/api/reports');
  assert.equal(reports.body.summary.revenue_kopecks, 890000);
  assert.equal(reports.body.summary.cogs_kopecks, 500000);
  assert.equal(reports.body.summary.profit_kopecks, 261000);

  const stock = await getJson(ctx.base, '/api/stock?to=2026-12-08');
  assert.equal(stock.body.total.qty, 3);

  const badJson = await fetch(ctx.base + '/api/sales', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{not json',
  });
  assert.equal(badJson.status, 400);
});

test('API: отчётный SQL, журнал синхронизации, статика и 404', async (t) => {
  const ctx = await startTestServer();
  t.after(() => ctx.close());

  const sql = await getJson(ctx.base, '/api/report-sql');
  assert.equal(sql.status, 200);
  for (const name of ['summary', 'by_product', 'by_marketplace', 'expense_structure']) {
    assert.ok(typeof sql.body[name] === 'string' && /SELECT/i.test(sql.body[name]), `нет SQL для ${name}`);
  }

  const sync = await getJson(ctx.base, '/api/sync');
  assert.equal(sync.status, 200);
  assert.ok(sync.body.items.length >= 3);
  assert.ok(sync.body.items.every((row) => row.status === 'ok'));

  const missingApi = await getJson(ctx.base, '/api/unknown');
  assert.equal(missingApi.status, 404);
  assert.equal(missingApi.body.error, 'Не найдено');

  const missingSale = await getJson(ctx.base, '/api/sales/99999');
  assert.equal(missingSale.status, 404);

  const indexRes = await fetch(ctx.base + '/');
  assert.equal(indexRes.status, 200);
  assert.match(indexRes.headers.get('content-type'), /text\/html/);
  const html = await indexRes.text();
  assert.match(html, /EXPIM/);

  const cssRes = await fetch(ctx.base + '/styles.css');
  assert.equal(cssRes.status, 200);
  assert.match(cssRes.headers.get('content-type'), /text\/css/);

  const missingStatic = await fetch(ctx.base + '/nope.html');
  assert.equal(missingStatic.status, 404);
});

test('API: тело запроса больше 1 МБ → 413, соединение не рвётся, сервер жив', async (t) => {
  const ctx = await startTestServer();
  t.after(() => ctx.close());

  const big = JSON.stringify({
    product_id: 1,
    doc_date: '2026-12-09',
    qty: 1,
    unit_price: '100',
    pad: 'x'.repeat(1_100_000),
  });
  const res = await fetch(ctx.base + '/api/purchases', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: big,
  });
  assert.equal(res.status, 413);
  assert.equal((await res.json()).error, 'Слишком большое тело запроса');
  assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM purchase_lots').get().n, 3);

  // После 413 сервер отвечает на обычные запросы
  const meta = await getJson(ctx.base, '/api/meta');
  assert.equal(meta.status, 200);
});

test('API: /api/purchases отдаёт остаток партии на конец периода и сходится с /api/stock', async (t) => {
  const ctx = await startTestServer();
  t.after(() => ctx.close());

  const purchases = await getJson(ctx.base, '/api/purchases?from=2026-12-01&to=2026-12-06');
  assert.equal(purchases.status, 200);
  const byId = Object.fromEntries(purchases.body.items.map((p) => [p.external_id, p]));
  assert.equal(byId['PUR-003'].remaining_qty, 5);

  const stock = await getJson(ctx.base, '/api/stock?to=2026-12-06');
  assert.equal(
    purchases.body.items.reduce((sum, p) => sum + p.remaining_qty, 0),
    stock.body.total.qty
  );

  // На 07.12 партия B уже списана на 2 шт
  const later = await getJson(ctx.base, '/api/purchases?from=2026-12-01&to=2026-12-07');
  const byIdLater = Object.fromEntries(later.body.items.map((p) => [p.external_id, p]));
  assert.equal(byIdLater['PUR-003'].remaining_qty, 3);
});
