'use strict';

class InsufficientStockError extends Error {
  constructor(details) {
    super(
      `Недостаточно остатка: товар #${details.productId}, ${details.docDate}: ` +
        `доступно ${details.available}, требуется ${details.requested}`
    );
    this.name = 'InsufficientStockError';
    this.details = details;
  }
}

function compareByDateThenId(a, b) {
  if (a.doc_date < b.doc_date) return -1;
  if (a.doc_date > b.doc_date) return 1;
  return (a.id ?? 0) - (b.id ?? 0);
}

/**
 * FIFO-распределение продаж по партиям поступления.
 *
 * Правила:
 *  - партия доступна продаже, только если дата поступления <= даты продажи;
 *  - внутри товара партии списываются в порядке (doc_date, id);
 *  - дата — ISO-строка 'YYYY-MM-DD', поэтому сравнивается лексикографически.
 *
 * Вход: lots [{id, product_id, doc_date, qty, unit_price_kopecks}], sales [{id, product_id, doc_date, qty}].
 * Выход: { allocations: [{sale_id, lot_id, qty, unit_cost_kopecks}], remainingByLot: Map<lot_id, qty> }.
 * Если остатка не хватает — бросает InsufficientStockError.
 */
function computeFifoSales(lots, sales) {
  const sortedLots = [...lots].sort(compareByDateThenId);
  const sortedSales = [...sales].sort(compareByDateThenId);

  const queues = new Map();
  const remainingByLot = new Map(sortedLots.map((lot) => [lot.id, Number(lot.qty)]));
  const allocations = [];
  let lotIndex = 0;

  for (const sale of sortedSales) {
    while (lotIndex < sortedLots.length && sortedLots[lotIndex].doc_date <= sale.doc_date) {
      const lot = sortedLots[lotIndex++];
      if (!queues.has(lot.product_id)) queues.set(lot.product_id, []);
      queues.get(lot.product_id).push({ lot, remaining: Number(lot.qty) });
    }

    const queue = queues.get(sale.product_id) || [];
    let available = 0;
    for (const item of queue) available += item.remaining;

    let need = Number(sale.qty);
    if (available < need) {
      throw new InsufficientStockError({
        saleId: sale.id,
        productId: sale.product_id,
        docDate: sale.doc_date,
        requested: need,
        available,
      });
    }

    for (const item of queue) {
      if (need === 0) break;
      if (item.remaining <= 0) continue;
      const take = Math.min(item.remaining, need);
      allocations.push({
        sale_id: sale.id,
        lot_id: item.lot.id,
        qty: take,
        unit_cost_kopecks: Number(item.lot.unit_price_kopecks),
      });
      item.remaining -= take;
      remainingByLot.set(item.lot.id, item.remaining);
      need -= take;
    }
  }

  return { allocations, remainingByLot };
}

module.exports = { computeFifoSales, InsufficientStockError };
