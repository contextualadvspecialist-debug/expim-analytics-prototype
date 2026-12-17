-- EXPIM · Отчётные SQL-запросы, которые реально исполняет сервер (src/db.js, parseNamedQueries).
-- Каждый блок начинается с маркера "-- name: <имя>". Параметры: :date_from, :date_to (ISO, включительно).
-- Деньги — в копейках; маржинальность = чистая прибыль / выручка * 100.

-- name: summary
SELECT
  COALESCE((SELECT SUM(s.qty * s.unit_price_kopecks)
              FROM sales s
             WHERE s.doc_date BETWEEN :date_from AND :date_to), 0) AS revenue_kopecks,
  COALESCE((SELECT SUM(s.qty)
              FROM sales s
             WHERE s.doc_date BETWEEN :date_from AND :date_to), 0) AS sold_qty,
  COALESCE((SELECT SUM(a.qty * a.unit_cost_kopecks)
              FROM sale_lot_allocations a
              JOIN sales s ON s.id = a.sale_id
             WHERE s.doc_date BETWEEN :date_from AND :date_to), 0) AS cogs_kopecks,
  COALESCE((SELECT SUM(e.amount_kopecks)
              FROM expenses e
             WHERE e.doc_date BETWEEN :date_from AND :date_to), 0) AS expenses_kopecks,
  (SELECT COUNT(*)
     FROM sales s
    WHERE s.doc_date BETWEEN :date_from AND :date_to) AS sales_count;

-- name: by_product
WITH rev AS (
  SELECT s.product_id AS product_id,
         SUM(s.qty) AS sold_qty,
         SUM(s.qty * s.unit_price_kopecks) AS revenue_kopecks
    FROM sales s
   WHERE s.doc_date BETWEEN :date_from AND :date_to
   GROUP BY s.product_id
),
cogs AS (
  SELECT s.product_id AS product_id,
         SUM(a.qty * a.unit_cost_kopecks) AS cogs_kopecks
    FROM sales s
    JOIN sale_lot_allocations a ON a.sale_id = s.id
   WHERE s.doc_date BETWEEN :date_from AND :date_to
   GROUP BY s.product_id
),
exp AS (
  SELECT e.product_id AS product_id,
         SUM(e.amount_kopecks) AS expenses_kopecks,
         SUM(CASE WHEN e.expense_type = 'commission' THEN e.amount_kopecks ELSE 0 END) AS commission_kopecks,
         SUM(CASE WHEN e.expense_type = 'logistics'  THEN e.amount_kopecks ELSE 0 END) AS logistics_kopecks,
         SUM(CASE WHEN e.expense_type = 'ads'        THEN e.amount_kopecks ELSE 0 END) AS ads_kopecks
    FROM expenses e
   WHERE e.doc_date BETWEEN :date_from AND :date_to
   GROUP BY e.product_id
),
-- Ключи = товары с продажами ИЛИ с расходами: расход без продажи (sale_id = NULL) не теряется
prod_keys AS (
  SELECT product_id FROM rev
  UNION
  SELECT product_id FROM exp
)
SELECT p.id   AS product_id,
       p.sku  AS sku,
       p.name AS product_name,
       COALESCE(rev.sold_qty, 0) AS sold_qty,
       COALESCE(rev.revenue_kopecks, 0) AS revenue_kopecks,
       COALESCE(cogs.cogs_kopecks, 0) AS cogs_kopecks,
       COALESCE(exp.expenses_kopecks, 0) AS expenses_kopecks,
       COALESCE(exp.commission_kopecks, 0) AS commission_kopecks,
       COALESCE(exp.logistics_kopecks, 0) AS logistics_kopecks,
       COALESCE(exp.ads_kopecks, 0) AS ads_kopecks,
       COALESCE(rev.revenue_kopecks, 0) - COALESCE(cogs.cogs_kopecks, 0) - COALESCE(exp.expenses_kopecks, 0) AS profit_kopecks,
       ROUND((COALESCE(rev.revenue_kopecks, 0) - COALESCE(cogs.cogs_kopecks, 0) - COALESCE(exp.expenses_kopecks, 0)) * 100.0
             / NULLIF(rev.revenue_kopecks, 0), 2) AS margin_percent
  FROM prod_keys
  JOIN products p ON p.id = prod_keys.product_id
  LEFT JOIN rev  ON rev.product_id  = prod_keys.product_id
  LEFT JOIN cogs ON cogs.product_id = prod_keys.product_id
  LEFT JOIN exp  ON exp.product_id  = prod_keys.product_id
 ORDER BY profit_kopecks DESC, p.name;

-- name: by_marketplace
WITH rev AS (
  SELECT s.marketplace_code AS marketplace_code,
         SUM(s.qty) AS sold_qty,
         SUM(s.qty * s.unit_price_kopecks) AS revenue_kopecks
    FROM sales s
   WHERE s.doc_date BETWEEN :date_from AND :date_to
   GROUP BY s.marketplace_code
),
cogs AS (
  SELECT s.marketplace_code AS marketplace_code,
         SUM(a.qty * a.unit_cost_kopecks) AS cogs_kopecks
    FROM sales s
    JOIN sale_lot_allocations a ON a.sale_id = s.id
   WHERE s.doc_date BETWEEN :date_from AND :date_to
   GROUP BY s.marketplace_code
),
exp AS (
  SELECT e.marketplace_code AS marketplace_code,
         SUM(e.amount_kopecks) AS expenses_kopecks
    FROM expenses e
   WHERE e.doc_date BETWEEN :date_from AND :date_to
   GROUP BY e.marketplace_code
),
-- Ключи = площадки с продажами ИЛИ с расходами: расход без продажи (sale_id = NULL) не теряется
mp_keys AS (
  SELECT marketplace_code FROM rev
  UNION
  SELECT marketplace_code FROM exp
)
SELECT m.code AS marketplace_code,
       m.name AS marketplace_name,
       COALESCE(rev.sold_qty, 0) AS sold_qty,
       COALESCE(rev.revenue_kopecks, 0) AS revenue_kopecks,
       COALESCE(cogs.cogs_kopecks, 0) AS cogs_kopecks,
       COALESCE(exp.expenses_kopecks, 0) AS expenses_kopecks,
       COALESCE(rev.revenue_kopecks, 0) - COALESCE(cogs.cogs_kopecks, 0) - COALESCE(exp.expenses_kopecks, 0) AS profit_kopecks,
       ROUND((COALESCE(rev.revenue_kopecks, 0) - COALESCE(cogs.cogs_kopecks, 0) - COALESCE(exp.expenses_kopecks, 0)) * 100.0
             / NULLIF(rev.revenue_kopecks, 0), 2) AS margin_percent
  FROM mp_keys
  JOIN marketplaces m ON m.code = mp_keys.marketplace_code
  LEFT JOIN rev  ON rev.marketplace_code  = mp_keys.marketplace_code
  LEFT JOIN cogs ON cogs.marketplace_code = mp_keys.marketplace_code
  LEFT JOIN exp  ON exp.marketplace_code  = mp_keys.marketplace_code
 ORDER BY profit_kopecks DESC, m.name;

-- name: expense_structure
WITH agg AS (
  SELECT e.expense_type AS expense_type,
         SUM(e.amount_kopecks) AS amount_kopecks
    FROM expenses e
   WHERE e.doc_date BETWEEN :date_from AND :date_to
   GROUP BY e.expense_type
)
SELECT expense_type,
       amount_kopecks,
       ROUND(amount_kopecks * 100.0 / NULLIF(SUM(amount_kopecks) OVER (), 0), 1) AS share_percent
  FROM agg
 ORDER BY amount_kopecks DESC;
