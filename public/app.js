'use strict';

const state = {
  meta: null,
  period: { from: null, to: null },
  reports: null,
  stock: null,
  sales: [],
  purchases: [],
  sync: [],
};

const nf0 = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 0 });
const nf2 = new Intl.NumberFormat('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const EXPENSE_META = {
  commission: { label: 'Комиссия', color: '#6366f1' },
  logistics: { label: 'Логистика', color: '#f59e0b' },
  ads: { label: 'Реклама', color: '#ec4899' },
  other: { label: 'Прочее', color: '#94a3b8' },
};

// ---------- Форматирование ----------

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[ch]));
}

function rub(kopecks) {
  const n = Number(kopecks || 0);
  const sign = n < 0 ? '−' : '';
  const abs = Math.abs(n);
  return `${sign}${abs % 100 === 0 ? nf0.format(abs / 100) : nf2.format(abs / 100)} ₽`;
}

function pct(value) {
  if (value === null || value === undefined) return '—';
  return `${Number(value).toFixed(1).replace('.', ',')} %`;
}

function fmtDate(iso) {
  if (!iso) return '—';
  const [y, m, d] = String(iso).split('-');
  return `${d}.${m}.${y}`;
}

function fmtDateShort(iso) {
  if (!iso) return '—';
  const [, m, d] = String(iso).split('-');
  return `${d}.${m}`;
}

function fmtDateTime(sqliteUtc) {
  if (!sqliteUtc) return '';
  const d = new Date(`${String(sqliteUtc).replace(' ', 'T')}Z`);
  if (Number.isNaN(d.getTime())) return String(sqliteUtc);
  return d.toLocaleString('ru-RU', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function todayIso() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function tone(kopecks) {
  return Number(kopecks) < 0 ? 'neg' : '';
}

// ---------- API ----------

async function api(path, options) {
  const res = await fetch(path, options);
  let data = null;
  try {
    data = await res.json();
  } catch {
    // не-JSON ответ
  }
  if (!res.ok) {
    throw new Error((data && data.error) || `Ошибка запроса (${res.status})`);
  }
  return data;
}

// ---------- Период ----------

function effectivePeriod() {
  const b = state.meta && state.meta.bounds;
  return {
    from: state.period.from || (b && b.min) || '',
    to: state.period.to || (b && b.max) || '',
  };
}

function syncPeriodInputs() {
  const b = state.meta && state.meta.bounds;
  document.getElementById('date-from').value = state.period.from || (b && b.min) || '';
  document.getElementById('date-to').value = state.period.to || (b && b.max) || '';
}

function periodQuery() {
  const { from, to } = effectivePeriod();
  const params = new URLSearchParams();
  if (from) params.set('from', from);
  if (to) params.set('to', to);
  const qs = params.toString();
  return qs ? `?${qs}` : '';
}

// ---------- Загрузка ----------

async function loadMeta() {
  state.meta = await api('/api/meta');
  syncPeriodInputs();
}

async function refresh() {
  const qs = periodQuery();
  const { to } = effectivePeriod();
  const stockQs = to ? `?to=${encodeURIComponent(to)}` : '';
  const [reports, stock, sales, purchases, sync] = await Promise.all([
    api(`/api/reports${qs}`),
    api(`/api/stock${stockQs}`),
    api(`/api/sales${qs}`),
    api(`/api/purchases${qs}`),
    api('/api/sync'),
  ]);
  state.reports = reports;
  state.stock = stock;
  state.sales = sales.items;
  state.purchases = purchases.items;
  state.sync = sync.items;
  renderAll();
}

async function safeRefresh() {
  try {
    await refresh();
  } catch (error) {
    showToast(error.message, true);
  }
}

// ---------- Рендер: KPI ----------

function renderKpis() {
  const s = state.reports.summary;
  const stockTotal = state.stock.total;
  const cards = [
    {
      label: 'Выручка',
      value: rub(s.revenue_kopecks),
      sub: `${nf0.format(s.sales_count)} прод. · ${nf0.format(s.sold_qty)} шт`,
    },
    {
      label: 'Себестоимость FIFO',
      value: rub(s.cogs_kopecks),
      sub: 'списано партий по FIFO',
    },
    {
      label: 'Расходы',
      value: rub(s.expenses_kopecks),
      sub: 'комиссии, логистика, реклама',
    },
    {
      label: 'Чистая прибыль',
      value: rub(s.profit_kopecks),
      sub: `валовая прибыль ${rub(s.gross_profit_kopecks)}`,
      cls: `accent${s.profit_kopecks < 0 ? ' negative' : ''}`,
    },
    {
      label: 'Маржинальность',
      value: pct(s.margin_percent),
      sub: 'чистая прибыль / выручка',
    },
    {
      label: 'Остатки',
      value: rub(stockTotal.value_kopecks),
      sub: `${nf0.format(stockTotal.qty)} шт на ${fmtDate(state.stock.as_of)}`,
    },
  ];
  document.getElementById('kpi-grid').innerHTML = cards
    .map(
      (c) => `
      <div class="kpi ${c.cls || ''}">
        <div class="kpi-label">${esc(c.label)}</div>
        <div class="kpi-value" title="${esc(c.value)}">${esc(c.value)}</div>
        <div class="kpi-sub" title="${esc(c.sub)}">${esc(c.sub)}</div>
      </div>`
    )
    .join('');
}

// ---------- Рендер: товары ----------

function renderProducts() {
  const products = state.reports.products;
  const { from, to } = effectivePeriod();
  document.getElementById('products-note').textContent =
    from && to ? `${fmtDate(from)} — ${fmtDate(to)}` : '';
  const body = document.getElementById('products-body');
  if (!products.length) {
    body.innerHTML = '<div class="empty">За выбранный период продаж нет</div>';
    return;
  }
  body.innerHTML = `
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Товар</th>
            <th class="num">Продано</th>
            <th class="num">Выручка</th>
            <th class="num">Себест. FIFO</th>
            <th class="num">Расходы</th>
            <th class="num">Прибыль</th>
            <th class="num">Маржа</th>
          </tr>
        </thead>
        <tbody>
          ${products
            .map(
              (p) => `
            <tr>
              <td><b>${esc(p.product_name)}</b> <span class="small muted">${esc(p.sku)}</span></td>
              <td class="num">${nf0.format(p.sold_qty)} шт</td>
              <td class="num">${rub(p.revenue_kopecks)}</td>
              <td class="num">${rub(p.cogs_kopecks)}</td>
              <td class="num">${rub(p.expenses_kopecks)}</td>
              <td class="num ${tone(p.profit_kopecks)}"><b>${rub(p.profit_kopecks)}</b></td>
              <td class="num">${pct(p.margin_percent)}</td>
            </tr>`
            )
            .join('')}
        </tbody>
      </table>
    </div>`;
}

// ---------- Рендер: каналы продаж ----------

function renderChannels() {
  const rows = state.reports.marketplaces;
  const body = document.getElementById('channels-body');
  if (!rows.length) {
    body.innerHTML = '<div class="empty">За выбранный период продаж нет</div>';
    return;
  }
  body.innerHTML = `<div class="channels">${rows
    .map(
      (m) => `
      <div class="channel">
        <div class="channel-top">
          <span class="badge mp-${esc(m.marketplace_code)}">${esc(m.marketplace_name)}</span>
          <span class="channel-margin ${tone(m.profit_kopecks)}">маржа ${pct(m.margin_percent)}</span>
        </div>
        <div class="channel-nums">
          <div><span>Выручка</span><b>${rub(m.revenue_kopecks)}</b></div>
          <div><span>Расходы</span><b>${rub(m.expenses_kopecks)}</b></div>
          <div><span>Прибыль</span><b class="${tone(m.profit_kopecks)}">${rub(m.profit_kopecks)}</b></div>
        </div>
      </div>`
    )
    .join('')}</div>`;
}

// ---------- Рендер: структура расходов ----------

function renderExpenses() {
  const rows = state.reports.expenses;
  const total = state.reports.summary.expenses_kopecks;
  const body = document.getElementById('expenses-body');
  document.getElementById('expenses-note').textContent = `всего ${rub(total)}`;
  if (!rows.length) {
    body.innerHTML = '<div class="empty">Расходов за период нет</div>';
    return;
  }
  body.innerHTML = `
    <div class="exp-list">
      ${rows
        .map((e) => {
          const meta = EXPENSE_META[e.expense_type] || { label: e.expense_type, color: '#94a3b8' };
          const width = Math.min(100, Math.max(2, Number(e.share_percent) || 0));
          return `
          <div class="exp-item">
            <div class="exp-name"><span class="dot" style="background:${meta.color}"></span>${esc(meta.label)}</div>
            <div class="exp-bar"><i style="width:${width}%;background:${meta.color}"></i></div>
            <div class="exp-amount">${rub(e.amount_kopecks)}<span class="exp-share">${pct(e.share_percent)}</span></div>
          </div>`;
        })
        .join('')}
    </div>
    <div class="exp-total"><span>Всего расходов</span><span>${rub(total)}</span></div>`;
}

// ---------- Рендер: продажи ----------

function renderSales() {
  const body = document.getElementById('sales-body');
  if (!state.sales.length) {
    body.innerHTML = '<div class="empty">За выбранный период продаж нет</div>';
    return;
  }
  body.innerHTML = `
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Дата</th>
            <th>Площадка</th>
            <th>Товар</th>
            <th class="num">Кол-во</th>
            <th class="num">Цена</th>
            <th class="num">Выручка</th>
            <th class="num">Себест. FIFO</th>
            <th class="num">Расходы</th>
            <th class="num">Прибыль</th>
            <th class="num">Маржа</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          ${state.sales
            .map(
              (s) => `
            <tr>
              <td class="nowrap">${fmtDate(s.doc_date)}</td>
              <td><span class="badge mp-${esc(s.marketplace_code)}">${esc(s.marketplace_name)}</span></td>
              <td>${esc(s.product_name)}</td>
              <td class="num">${s.qty} шт</td>
              <td class="num">${rub(s.unit_price_kopecks)}</td>
              <td class="num">${rub(s.revenue_kopecks)}</td>
              <td class="num">${rub(s.cogs_kopecks)}</td>
              <td class="num">${rub(s.expenses_kopecks)}</td>
              <td class="num ${tone(s.profit_kopecks)}"><b>${rub(s.profit_kopecks)}</b></td>
              <td class="num">${pct(s.margin_percent)}</td>
              <td class="num"><button type="button" class="link-btn" data-sale-id="${s.id}">Детали</button></td>
            </tr>`
            )
            .join('')}
        </tbody>
      </table>
    </div>`;
}

// ---------- Рендер: остатки ----------

function renderStock() {
  const stock = state.stock;
  document.getElementById('stock-note').textContent = `на ${fmtDate(stock.as_of)}`;
  const body = document.getElementById('stock-body');
  if (!stock.items.length) {
    body.innerHTML = '<div class="empty">Остатков нет</div>';
    return;
  }
  body.innerHTML = `
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Товар</th>
            <th class="num">Кол-во</th>
            <th class="num">Стоимость</th>
            <th>Партии FIFO</th>
          </tr>
        </thead>
        <tbody>
          ${stock.items
            .map(
              (item) => `
            <tr>
              <td><b>${esc(item.name)}</b> <span class="small muted">${esc(item.sku)}</span></td>
              <td class="num">${nf0.format(item.qty)} шт</td>
              <td class="num"><b>${rub(item.value_kopecks)}</b></td>
              <td>
                <div class="layers">
                  ${item.layers
                    .map(
                      (l) =>
                        `<span class="layer">${fmtDateShort(l.doc_date)} · ${l.qty} шт × ${rub(l.unit_cost_kopecks)} = ${rub(l.value_kopecks)}</span>`
                    )
                    .join('')}
                </div>
              </td>
            </tr>`
            )
            .join('')}
        </tbody>
        <tfoot>
          <tr>
            <td>Итого</td>
            <td class="num">${nf0.format(stock.total.qty)} шт</td>
            <td class="num">${rub(stock.total.value_kopecks)}</td>
            <td></td>
          </tr>
        </tfoot>
      </table>
    </div>`;
}

// ---------- Рендер: поступления ----------

function renderPurchases() {
  const body = document.getElementById('purchases-body');
  if (!state.purchases.length) {
    body.innerHTML = '<div class="empty">За выбранный период поступлений нет</div>';
    return;
  }
  body.innerHTML = `
    <div class="table-wrap">
      <table class="table-compact">
        <thead>
          <tr>
            <th>Дата</th>
            <th>Товар</th>
            <th class="num">Кол-во</th>
            <th class="num">Цена</th>
            <th class="num">Сумма</th>
            <th class="num">Остаток</th>
            <th>Источник</th>
          </tr>
        </thead>
        <tbody>
          ${state.purchases
            .map(
              (p) => `
            <tr>
              <td class="nowrap">${fmtDate(p.doc_date)}</td>
              <td>${esc(p.product_name)}</td>
              <td class="num">${nf0.format(p.qty)} шт</td>
              <td class="num">${rub(p.unit_price_kopecks)}</td>
              <td class="num">${rub(p.total_kopecks)}</td>
              <td class="num">${nf0.format(p.remaining_qty)} из ${nf0.format(p.qty)}</td>
              <td>${p.external_id ? `<span class="tag">${esc(p.external_id)}</span>` : '<span class="tag">вручную</span>'}</td>
            </tr>`
            )
            .join('')}
        </tbody>
      </table>
    </div>`;
}

// ---------- Рендер: футер ----------

function renderFooter() {
  const last = state.sync[0];
  const when = last && (last.finished_at || last.started_at);
  document.getElementById('sync-info').textContent =
    `Данные: имитация API Ozon и Wildberries (mock_api/*.json)` +
    (when ? ` · последняя синхронизация ${fmtDateTime(when)}` : '');
}

function renderAll() {
  renderKpis();
  renderProducts();
  renderChannels();
  renderExpenses();
  renderSales();
  renderStock();
  renderPurchases();
  renderFooter();
}

// ---------- Модальные окна ----------

function openModal({ title, html, onMount, wide = false }) {
  const backdrop = document.getElementById('modal-backdrop');
  const modal = document.getElementById('modal');
  document.getElementById('modal-title').textContent = title;
  const body = document.getElementById('modal-body');
  body.innerHTML = html;
  modal.classList.toggle('wide', Boolean(wide));
  backdrop.hidden = false;
  backdrop.scrollTop = 0;
  document.body.classList.add('modal-open');
  if (onMount) {
    onMount(body);
  }
  const firstField = body.querySelector('select, input, button');
  if (firstField) firstField.focus();
  else document.getElementById('modal-close').focus();
}

function closeModal() {
  document.getElementById('modal-backdrop').hidden = true;
  document.getElementById('modal-body').innerHTML = '';
  document.body.classList.remove('modal-open');
}

let toastTimer = null;

function showToast(message, isError = false) {
  const el = document.getElementById('toast');
  el.textContent = message;
  el.classList.toggle('toast-error', Boolean(isError));
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.hidden = true;
  }, isError ? 5500 : 3200);
}

// ---------- Детализация продажи ----------

async function showSaleDetail(id) {
  const d = await api(`/api/sales/${id}`);
  const allocRows = d.allocations
    .map(
      (a) => `
      <div class="calc-row sub">
        <span>Партия ${fmtDate(a.lot_date)}${a.lot_external_id ? ` · ${esc(a.lot_external_id)}` : ''} · ${a.qty} шт × ${rub(a.unit_cost_kopecks)}</span>
        <span><b>${rub(a.cost_kopecks)}</b></span>
      </div>`
    )
    .join('');
  const expRows = d.expenses
    .map((e) => {
      const meta = EXPENSE_META[e.expense_type] || { label: e.expense_type };
      return `
      <div class="calc-row sub">
        <span>${esc(meta.label)}</span>
        <span>${rub(e.amount_kopecks)}</span>
      </div>`;
    })
    .join('');
  const html = `
    <div class="detail-meta">
      <span class="badge mp-${esc(d.marketplace_code)}">${esc(d.marketplace_name)}</span>
      <b>${esc(d.product_name)}</b>
      <span>${d.qty} шт × ${rub(d.unit_price_kopecks)}</span>
      ${d.external_id ? `<span class="tag">${esc(d.external_id)}</span>` : '<span class="tag">добавлено вручную</span>'}
    </div>
    <div class="calc">
      <div class="calc-row">
        <span>Выручка</span>
        <span class="pos"><b>${rub(d.revenue_kopecks)}</b></span>
      </div>
      <div class="calc-row">
        <span>− Себестоимость (FIFO)</span>
        <span>${rub(d.cogs_kopecks)}</span>
      </div>
      ${allocRows}
      <div class="calc-row">
        <span>− Расходы</span>
        <span>${rub(d.expenses_kopecks)}</span>
      </div>
      ${expRows || '<div class="calc-row sub muted"><span>Расходов нет</span><span>0 ₽</span></div>'}
      <div class="calc-row">
        <span>Маржинальность</span>
        <span>${pct(d.margin_percent)}</span>
      </div>
      <div class="calc-total ${d.profit_kopecks < 0 ? 'negative' : ''}">
        <span>Чистая прибыль</span>
        <span>${rub(d.profit_kopecks)}</span>
      </div>
    </div>`;
  openModal({ title: `Продажа #${d.id} · ${fmtDate(d.doc_date)}`, html });
}

// ---------- Формы добавления ----------

function productOptions() {
  return (state.meta ? state.meta.products : [])
    .map((p) => `<option value="${p.id}">${esc(p.name)}</option>`)
    .join('');
}

function marketplaceOptions() {
  return (state.meta ? state.meta.marketplaces : [])
    .map((m) => `<option value="${esc(m.code)}">${esc(m.name)}</option>`)
    .join('');
}

async function submitOperation(form, url, payload, okMessage) {
  const errorBox = form.querySelector('.form-error');
  const submitBtn = form.querySelector('button[type="submit"]');
  if (errorBox) errorBox.hidden = true;
  if (submitBtn) submitBtn.disabled = true;
  try {
    await api(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    closeModal();
    await loadMeta();
    await refresh();
    showToast(okMessage);
  } catch (error) {
    if (errorBox) {
      errorBox.textContent = error.message;
      errorBox.hidden = false;
    } else {
      showToast(error.message, true);
    }
    if (submitBtn) submitBtn.disabled = false;
  }
}

function openAddPurchase() {
  const html = `
    <form id="form-purchase" class="form" novalidate>
      <label>Товар
        <select name="product_id" required>${productOptions()}</select>
      </label>
      <div class="form-row">
        <label>Дата
          <input type="date" name="doc_date" value="${todayIso()}" required>
        </label>
        <label>Количество, шт
          <input type="number" name="qty" min="1" step="1" value="1" inputmode="numeric" required>
        </label>
      </div>
      <label>Цена закупки за единицу, ₽
        <input type="text" name="unit_price" inputmode="decimal" placeholder="например, 1000" autocomplete="off" required>
      </label>
      <div class="form-error" id="form-error" hidden></div>
      <div class="form-actions">
        <button type="button" class="btn btn-ghost" data-close>Отмена</button>
        <button type="submit" class="btn btn-primary">Добавить поступление</button>
      </div>
      <p class="hint">Партия встаёт в очередь FIFO по дате. Если дата раньше уже совершённых продаж, себестоимость и прибыль пересчитаются автоматически.</p>
    </form>`;
  openModal({
    title: 'Новое поступление',
    html,
    onMount(body) {
      const form = body.querySelector('#form-purchase');
      form.addEventListener('submit', (event) => {
        event.preventDefault();
        const fd = new FormData(form);
        submitOperation(
          form,
          '/api/purchases',
          {
            product_id: Number(fd.get('product_id')),
            doc_date: String(fd.get('doc_date') || ''),
            qty: Number(fd.get('qty')),
            unit_price: String(fd.get('unit_price') || ''),
          },
          'Поступление добавлено — показатели пересчитаны'
        );
      });
    },
  });
}

function openAddSale() {
  const html = `
    <form id="form-sale" class="form" novalidate>
      <div class="form-row">
        <label>Площадка
          <select name="marketplace_code" required>${marketplaceOptions()}</select>
        </label>
        <label>Товар
          <select name="product_id" required>${productOptions()}</select>
        </label>
      </div>
      <div class="form-row">
        <label>Дата
          <input type="date" name="doc_date" value="${todayIso()}" required>
        </label>
        <label>Количество, шт
          <input type="number" name="qty" min="1" step="1" value="1" inputmode="numeric" required>
        </label>
      </div>
      <label>Цена продажи за единицу, ₽
        <input type="text" name="unit_price" inputmode="decimal" placeholder="например, 1500" autocomplete="off" required>
      </label>
      <div class="form-error" id="form-error" hidden></div>
      <div class="form-actions">
        <button type="button" class="btn btn-ghost" data-close>Отмена</button>
        <button type="submit" class="btn btn-primary">Добавить продажу</button>
      </div>
      <p class="hint">Себестоимость спишется с самых ранних доступных партий (FIFO). Если остатка не хватит, продажа не добавится — появится сообщение с доступным количеством.</p>
    </form>`;
  openModal({
    title: 'Новая продажа',
    html,
    onMount(body) {
      const form = body.querySelector('#form-sale');
      form.addEventListener('submit', (event) => {
        event.preventDefault();
        const fd = new FormData(form);
        submitOperation(
          form,
          '/api/sales',
          {
            marketplace_code: String(fd.get('marketplace_code') || ''),
            product_id: Number(fd.get('product_id')),
            doc_date: String(fd.get('doc_date') || ''),
            qty: Number(fd.get('qty')),
            unit_price: String(fd.get('unit_price') || ''),
          },
          'Продажа добавлена — показатели пересчитаны'
        );
      });
    },
  });
}

// ---------- SQL отчётов ----------

async function showSql() {
  const sql = await api('/api/report-sql');
  const names = {
    summary: 'summary — сводка за период',
    by_product: 'by_product — по товарам',
    by_marketplace: 'by_marketplace — по площадкам',
    expense_structure: 'expense_structure — структура расходов',
  };
  const html = Object.entries(sql)
    .map(([name, text]) => `<h3 class="sql-name">${esc(names[name] || name)}</h3><pre class="sql">${esc(text)}</pre>`)
    .join('');
  openModal({ title: 'SQL-запросы отчётности · sql/reports.sql', html, wide: true });
}

// ---------- События ----------

function onPeriodChange() {
  const fromEl = document.getElementById('date-from');
  const toEl = document.getElementById('date-to');
  const from = fromEl.value || null;
  const to = toEl.value || null;
  if (from && to && from > to) {
    showToast('Начало периода не может быть позже окончания', true);
    syncPeriodInputs();
    return;
  }
  state.period = { from, to };
  safeRefresh();
}

function resetPeriod() {
  state.period = { from: null, to: null };
  syncPeriodInputs();
  safeRefresh();
}

function bindEvents() {
  document.getElementById('date-from').addEventListener('change', onPeriodChange);
  document.getElementById('date-to').addEventListener('change', onPeriodChange);
  document.getElementById('btn-reset-period').addEventListener('click', resetPeriod);
  document.getElementById('btn-add-purchase').addEventListener('click', openAddPurchase);
  document.getElementById('btn-add-sale').addEventListener('click', openAddSale);
  document.getElementById('btn-sql').addEventListener('click', () => {
    showSql().catch((error) => showToast(error.message, true));
  });

  document.getElementById('sales-body').addEventListener('click', (event) => {
    const btn = event.target.closest('[data-sale-id]');
    if (!btn) return;
    showSaleDetail(Number(btn.dataset.saleId)).catch((error) => showToast(error.message, true));
  });

  document.getElementById('modal-close').addEventListener('click', closeModal);
  document.getElementById('modal-backdrop').addEventListener('click', (event) => {
    if (event.target === event.currentTarget) closeModal();
  });
  document.getElementById('modal-body').addEventListener('click', (event) => {
    if (event.target.closest('[data-close]')) closeModal();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !document.getElementById('modal-backdrop').hidden) closeModal();
  });
}

async function init() {
  bindEvents();
  try {
    await loadMeta();
    await refresh();
  } catch (error) {
    showToast(error.message, true);
  }
}

init();
