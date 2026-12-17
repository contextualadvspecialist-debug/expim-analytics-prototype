'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { computeFifoSales, InsufficientStockError } = require('../src/fifo');

const lot = (id, productId, docDate, qty, unitPriceKopecks) => ({
  id,
  product_id: productId,
  doc_date: docDate,
  qty,
  unit_price_kopecks: unitPriceKopecks,
});

const sale = (id, productId, docDate, qty) => ({
  id,
  product_id: productId,
  doc_date: docDate,
  qty,
});

function totalCost(allocations, saleId) {
  return allocations
    .filter((a) => a.sale_id === saleId)
    .reduce((sum, a) => sum + a.qty * a.unit_cost_kopecks, 0);
}

test('FIFO: продажа разбивается между самыми ранними партиями', () => {
  const lots = [
    lot(1, 1, '2026-12-01', 1, 80000),
    lot(2, 1, '2026-12-03', 3, 100000),
    lot(3, 2, '2026-12-04', 5, 60000),
  ];
  const sales = [
    sale(1, 1, '2026-12-05', 2),
    sale(2, 1, '2026-12-06', 1),
    sale(3, 2, '2026-12-07', 2),
  ];

  const { allocations, remainingByLot } = computeFifoSales(lots, sales);

  assert.deepEqual(allocations, [
    { sale_id: 1, lot_id: 1, qty: 1, unit_cost_kopecks: 80000 },
    { sale_id: 1, lot_id: 2, qty: 1, unit_cost_kopecks: 100000 },
    { sale_id: 2, lot_id: 2, qty: 1, unit_cost_kopecks: 100000 },
    { sale_id: 3, lot_id: 3, qty: 2, unit_cost_kopecks: 60000 },
  ]);
  assert.equal(totalCost(allocations, 1), 180000);
  assert.equal(totalCost(allocations, 2), 100000);
  assert.equal(totalCost(allocations, 3), 120000);
  assert.equal(remainingByLot.get(1), 0);
  assert.equal(remainingByLot.get(2), 1);
  assert.equal(remainingByLot.get(3), 3);
});

test('FIFO: партия с датой позже продажи недоступна', () => {
  const lots = [
    lot(1, 1, '2026-12-05', 5, 50000),
    lot(2, 1, '2026-12-01', 1, 40000),
  ];
  const sales = [sale(1, 1, '2026-12-03', 1)];

  const { allocations, remainingByLot } = computeFifoSales(lots, sales);

  assert.equal(allocations.length, 1);
  assert.equal(allocations[0].lot_id, 2);
  assert.equal(allocations[0].unit_cost_kopecks, 40000);
  assert.equal(remainingByLot.get(1), 5);
  assert.equal(remainingByLot.get(2), 0);

  assert.throws(
    () => computeFifoSales(lots, [sale(1, 1, '2026-12-03', 2)]),
    (error) =>
      error instanceof InsufficientStockError &&
      error.details.available === 1 &&
      error.details.requested === 2
  );
});

test('FIFO: продажи обрабатываются в хронологическом порядке независимо от порядка на входе', () => {
  const lots = [
    lot(1, 1, '2026-12-01', 1, 10000),
    lot(2, 1, '2026-12-02', 5, 20000),
  ];
  // Более поздняя продажа передана первой — движок обязан её отсортировать
  const sales = [sale(2, 1, '2026-12-06', 1), sale(1, 1, '2026-12-03', 1)];

  const { allocations, remainingByLot } = computeFifoSales(lots, sales);

  assert.deepEqual(
    allocations.map((a) => [a.sale_id, a.lot_id, a.qty, a.unit_cost_kopecks]),
    [
      [1, 1, 1, 10000],
      [2, 2, 1, 20000],
    ]
  );
  assert.equal(remainingByLot.get(1), 0);
  assert.equal(remainingByLot.get(2), 4);
});

test('FIFO: остатки разных товаров не смешиваются', () => {
  const lots = [
    lot(1, 1, '2026-12-01', 2, 10000),
    lot(2, 2, '2026-12-01', 2, 20000),
  ];
  const sales = [sale(1, 2, '2026-12-02', 1)];

  const { allocations, remainingByLot } = computeFifoSales(lots, sales);

  assert.equal(allocations.length, 1);
  assert.equal(allocations[0].lot_id, 2);
  assert.equal(remainingByLot.get(1), 2);
  assert.equal(remainingByLot.get(2), 1);

  assert.throws(
    () => computeFifoSales(lots, [sale(1, 1, '2026-12-02', 3)]),
    (error) =>
      error instanceof InsufficientStockError &&
      error.details.productId === 1 &&
      error.details.available === 2
  );
});

test('FIFO: при нехватке остатка ошибка содержит контекст для сообщения пользователю', () => {
  const lots = [lot(1, 7, '2026-12-01', 2, 10000)];
  const sales = [sale(5, 7, '2026-12-05', 3)];

  assert.throws(
    () => computeFifoSales(lots, sales),
    (error) =>
      error instanceof InsufficientStockError &&
      error.details.saleId === 5 &&
      error.details.productId === 7 &&
      error.details.docDate === '2026-12-05' &&
      error.details.requested === 3 &&
      error.details.available === 2
  );
});
