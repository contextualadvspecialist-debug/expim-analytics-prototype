# Задание №1. Архитектура и структура данных

Документ отвечает на вопросы задания №1: сущности и связи, структура БД, связь поступлений/товаров/продаж/финансовых операций, интеграция с API Ozon и Wildberries, подключение новых модулей без переработки основы. Схема БД — в [sql/schema.sql](sql/schema.sql), отчётные запросы — в [sql/reports.sql](sql/reports.sql).

## 1. Принципы

1. **Единые данные для всех модулей.** Модули читают и пишут одни и те же канонические таблицы (`products`, `marketplace_skus`, `purchase_lots`, `sales`, `expenses`, `returns`). Новый модуль — это новые таблицы со ссылками на существующие сущности, а не отдельная БД.
2. **Сырьё отдельно от канона.** Ответы площадок сохраняются как есть в `raw_api_events` (landing zone), нормализация в канонические таблицы — отдельный шаг. Изменение формата API или повторная нормализация не ломают учёт.
3. **Производные расчёты пересчитываются из первоисточника.** `sale_lot_allocations` (какие партии списаны каждой продажей) не вводится руками: любая мутация поступлений или продаж запускает `recalcFifo`, которая пересчитывает распределение с нуля в той же транзакции.
4. **Деньги — целые копейки, даты — ISO-строки.** Никаких `float` в финансах; `'YYYY-MM-DD'` сравнивается лексикографически и не зависит от таймзоны.
5. **Чистые функции в ядре, тонкие слои вокруг.** `fifo.js` и `money.js` не знают о БД; `db.js` — слой данных; `server.js` — HTTP; `public/` — представление; отчётные SQL-запросы лежат в `sql/reports.sql` и исполняются сервером как есть.

## 2. Схема архитектуры

```mermaid
flowchart LR
  subgraph SRC["Источники (в прототипе — mock_api/*.json)"]
    P["Учёт закупок: purchases.json"]
    OZ["Ozon: постинги + отчёт по расходам"]
    WB["Wildberries: продажи + отчёт по расходам"]
    CAT["Справочник: товары и маппинг SKU"]
  end

  subgraph ING["Приём и нормализация (src/db.js: importMockData)"]
    RAW["raw_api_events: сырой JSON + payload_hash (sha256)"]
    NORM["Нормализация: external_sku → product, upsert по external_id"]
  end

  subgraph CORE["Канонические данные (SQLite: data.db)"]
    PROD["products"]
    MPSKU["marketplace_skus"]
    LOT["purchase_lots — партии FIFO"]
    SALE["sales"]
    EXP["expenses"]
    RET["returns — таблица в схеме, логика не реализована"]
  end

  subgraph CALC["Расчётный слой"]
    FIFO["src/fifo.js: computeFifoSales (чистая функция)"]
    ALLOC["sale_lot_allocations — материализованный результат FIFO"]
  end

  subgraph OUT["Отчётность и интерфейс"]
    SQL["sql/reports.sql: summary, by_product, by_marketplace, expense_structure"]
    API["src/server.js: REST API"]
    UI["public/: дашборд (SPA без сборки)"]
  end

  P --> RAW
  OZ --> RAW
  WB --> RAW
  CAT --> NORM
  RAW --> NORM
  NORM --> PROD
  NORM --> MPSKU
  NORM --> LOT
  NORM --> SALE
  NORM --> EXP
  LOT --> FIFO
  SALE --> FIFO
  FIFO --> ALLOC
  ALLOC --> SQL
  SALE --> SQL
  EXP --> SQL
  SQL --> API
  API --> UI
  UI -- "POST /api/purchases, POST /api/sales" --> API
  API -- "транзакция: INSERT + recalcFifo" --> FIFO
```

Слои и файлы:

| Слой | Файлы | Ответственность |
|---|---|---|
| Источники | `mock_api/*.json` | имитация ответов API площадок и учёта закупок |
| Приём | `src/db.js: importMockData` | landing zone `raw_api_events`, `payload_hash`, `sync_log` |
| Канон | `sql/schema.sql` | товары, маппинг SKU, партии, продажи, расходы, возвраты |
| Расчёт | `src/fifo.js`, `src/money.js`, `recalcFifo` | FIFO-распределение, разбор денег, материализация `sale_lot_allocations` |
| Отчётность | `sql/reports.sql`, `src/db.js: getReports/getStock` | 4 именованных SQL-запроса; остатки на дату — SQL по материализованной `sale_lot_allocations` |
| Транспорт | `src/server.js` | REST API, статика, валидация периода/тела, коды ошибок |
| Представление | `public/index.html`, `app.js`, `styles.css` | дашборд, модалки детализации/форм/SQL, тосты |

## 3. Структура базы данных

### 3.1. ER-диаграмма

```mermaid
erDiagram
    marketplaces ||--o{ marketplace_skus : "code"
    marketplaces ||--o{ sales : "code"
    marketplaces ||--o{ expenses : "code"
    products ||--o{ marketplace_skus : "product_id"
    products ||--o{ purchase_lots : "product_id"
    products ||--o{ sales : "product_id"
    products ||--o{ expenses : "product_id"
    products ||--o{ returns : "product_id"
    marketplaces ||--o{ returns : "code"
    sales ||--o{ sale_lot_allocations : "sale_id"
    purchase_lots ||--o{ sale_lot_allocations : "lot_id"
    sales ||--o{ expenses : "sale_id"
    sales ||--o{ returns : "sale_id"

    products {
      INTEGER id PK
      TEXT sku UK "внутренний артикул: A, B"
      TEXT name
    }
    marketplace_skus {
      INTEGER id PK
      INTEGER product_id FK
      TEXT marketplace_code FK
      TEXT external_sku "OZ-A-001 / WB-A-001"
    }
    purchase_lots {
      INTEGER id PK
      TEXT external_id UK "NULL при ручном вводе"
      INTEGER product_id FK
      TEXT doc_date
      INTEGER qty
      INTEGER unit_price_kopecks
    }
    sales {
      INTEGER id PK
      TEXT external_id UK "NULL при ручном вводе"
      TEXT marketplace_code FK
      INTEGER product_id FK
      TEXT doc_date
      INTEGER qty
      INTEGER unit_price_kopecks
    }
    expenses {
      INTEGER id PK
      TEXT external_id UK
      INTEGER sale_id FK
      TEXT marketplace_code FK
      INTEGER product_id FK
      TEXT expense_type "commission / logistics / ads / other"
      INTEGER amount_kopecks
      TEXT doc_date
    }
    returns {
      INTEGER id PK
      TEXT external_id UK
      INTEGER sale_id FK
      TEXT marketplace_code FK
      INTEGER product_id FK
      TEXT doc_date
      INTEGER qty
      INTEGER amount_kopecks
    }
    sale_lot_allocations {
      INTEGER sale_id PK
      INTEGER lot_id PK
      INTEGER qty
      INTEGER unit_cost_kopecks
    }
    raw_api_events {
      INTEGER id PK
      TEXT source
      TEXT entity
      TEXT external_id
      TEXT payload
      TEXT payload_hash
    }
    sync_log {
      INTEGER id PK
      TEXT source
      TEXT status
      INTEGER rows_received
      INTEGER rows_upserted
    }
```

### 3.2. Таблицы

| Таблица | Назначение | Ключевые поля и ограничения |
|---|---|---|
| `schema_migrations` | версия схемы | `version` PK |
| `marketplaces` | справочник площадок | `code` PK (`ozon`, `wb`), `name` |
| `products` | внутренние товары компании | `id` PK, `sku` UNIQUE, `name` |
| `marketplace_skus` | артикул товара на площадке | `UNIQUE(marketplace_code, external_sku)`; один `product_id` → много внешних артикулов |
| `raw_api_events` | landing zone: сырые ответы API | `UNIQUE(source, entity, external_id)`, `payload` (JSON как пришёл), `payload_hash` = sha256(payload), `fetched_at` |
| `sync_log` | журнал синхронизаций | `source`, `started_at`, `finished_at`, `status`, `rows_received`, `rows_upserted`, `note` |
| `purchase_lots` | поступление = партия (слой FIFO) | `external_id` UNIQUE (NULL — ручной ввод), `product_id` FK, `doc_date`, `qty > 0`, `unit_price_kopecks >= 0` |
| `sales` | продажа | `external_id` UNIQUE (NULL — ручной ввод), `marketplace_code` FK, `product_id` FK, `doc_date`, `qty > 0`, `unit_price_kopecks >= 0` |
| `returns` | возвраты (схема; логика не реализована) | `external_id` UNIQUE, `sale_id` FK, `qty > 0`, `amount_kopecks DEFAULT 0 CHECK (amount_kopecks >= 0)` |
| `expenses` | расходы, привязанные к продаже | `external_id` UNIQUE, `sale_id` FK (NULL допустим), `expense_type` ∈ `commission, logistics, ads, other`, `amount_kopecks >= 0`, `doc_date` |
| `sale_lot_allocations` | результат FIFO: какие партии списаны продажей | PK `(sale_id, lot_id)`, `qty > 0`, `unit_cost_kopecks >= 0`; `sale_id` с `ON DELETE CASCADE`, `lot_id` — FK без каскада |

Индексы (`sql/schema.sql`): `idx_lots_product_date (product_id, doc_date, id)`, `idx_sales_date (doc_date)`, `idx_sales_product_date (product_id, doc_date)`, `idx_sales_market_date (marketplace_code, doc_date)`, `idx_expenses_date (doc_date)`, `idx_expenses_sale (sale_id)`, `idx_alloc_lot (lot_id)`.

## 4. Как связаны поступления, товары, продажи и финансовые операции

- **Товар — один, артикулов на площадках — много.** Внутренний `products.sku` (`A`, `B`) — ключ учёта. Внешние идентификаторы Ozon и WB (`OZ-A-001`, `WB-A-001`) живут в `marketplace_skus` и сводятся к одному `product_id`. Поэтому продажи на разных площадках и закупки сходятся в одном товаре без дублирования.
- **Поступление — это партия (`purchase_lots`).** Один товар закупается несколько раз по разным ценам — это несколько строк с разными `doc_date` и `unit_price_kopecks`. Партия — слой FIFO.
- **Продажа (`sales`) не хранит себестоимость.** Себестоимость определяется FIFO-раскладкой `sale_lot_allocations`: `(sale_id, lot_id, qty, unit_cost_kopecks)`. Себестоимость продажи = `SUM(qty * unit_cost_kopecks)` по её строкам; `SUM(qty)` по продаже всегда равен `sales.qty` (инвариант движка). Цена партии дублируется в раскладке, чтобы отчёты и детализация не джойнили лишний раз, а при изменении данных пересчёт перезаписывает раскладку целиком.
- **Финансовые операции — `expenses` и `returns`.** Расходы (`commission`, `logistics`, `ads`, `other`) привязаны к продаже через `sale_id`; в прототипе связь устанавливается при нормализации по совпадению «площадка + товар + дата». Если продажи нет, `sale_id` = NULL — расход всё равно попадёт в сводку, структуру расходов и разрезы по товару/площадке (ключи разрезов = продажи ∪ расходы), но не в детализацию конкретной продажи. Возвраты (`returns`) ссылаются на `sales.id` и сторнируют её (таблица в схеме, логика — следующий шаг).
- **Связь через дату (`doc_date`).** Все отчёты фильтруют по `doc_date` и не зависят от `created_at`/`id`, поэтому задним числом внесённая операция встаёт в свой период.

## 5. FIFO: правила и пересчёт

Движок — `src/fifo.js: computeFifoSales(lots, sales)` (чистая функция, без БД, 82 строки):

1. Партия доступна продаже, только если `lot.doc_date <= sale.doc_date`: поступление «будущим» числом не покрывает раннюю продажу.
2. Внутри товара партии списываются в порядке `(doc_date, id)`; остатки разных товаров не смешиваются.
3. Продажи обрабатываются в порядке `(doc_date, id)` независимо от порядка на входе.
4. Если доступного остатка меньше `sale.qty` — `InsufficientStockError` с контекстом `{saleId, productId, docDate, requested, available}`.
5. Выход: `allocations [{sale_id, lot_id, qty, unit_cost_kopecks}]` и `remainingByLot: Map<lot_id, остаток>`.

Алгоритм: сортировка партий и продаж + один проход двумя указателями с очередями партий по товару — `O((L + S) log(L + S))` на сортировку и линейный проход, память `O(L + S)`.

Материализация (`src/db.js: recalcFifo`): `DELETE FROM sale_lot_allocations` + полный пересчёт + `INSERT` в той же транзакции `BEGIN IMMEDIATE`, что и изменение. Следствия:

- поступление задним числом автоматически меняет себестоимость прошлых продаж (очередь FIFO перестраивается);
- остатки (`getStock`) и остаток каждой партии (`listPurchases.remaining_qty`, на конец периода `to`) всегда согласованы с продажами и считаются SQL-ом по материализованной `sale_lot_allocations`, без пересчёта FIFO на чтении: аллокации продаж с `doc_date <= D` не зависят от более поздних продаж (префиксное свойство FIFO);
- чтение отчётов не пересчитывает FIFO — берёт готовую раскладку; `computeFifoSales` вызывается только в `recalcFifo` (мутации).

Ручная продажа (`createSale`): `INSERT INTO sales` → `recalcFifo`; при `InsufficientStockError` транзакция откатывается, API возвращает 422 с текстом «Недостаточно остатка товара «…» на …: доступно N шт, запрошено M шт. Продажа не добавлена.».

Разбор тестового набора:

| Продажа | Очередь FIFO | Списание | Себестоимость |
|---|---|---|---:|
| 05.12, Ozon, Товар А, 2 шт | 01.12 ×1 @ 800; 03.12 ×3 @ 1 000 | 1×800 + 1×1 000 | 1 800 ₽ |
| 06.12, WB, Товар А, 1 шт | 03.12 ×2 @ 1 000 | 1×1 000 | 1 000 ₽ |
| 07.12, Ozon, Товар Б, 2 шт | 04.12 ×5 @ 600 | 2×600 | 1 200 ₽ |

Остатки на 07.12: Товар А — 1 × 1 000 ₽; Товар Б — 3 × 600 ₽; итого 4 шт / 2 800 ₽.

Если 02.12 добавить поступление Товара А 1 шт × 700 ₽, очередь Товара А станет `01.12 @ 800 → 02.12 @ 700 → 03.12 @ 1 000`, и продажа 05.12 спишет 800 + 700 = 1 500 ₽; продажа 06.12 останется 1 000 ₽ (партия 03.12).

## 6. Интеграция с API Ozon и Wildberries

В прототипе площадки имитируются файлами `mock_api/*.json`, но конвейер построен так же, как для реального API: **адаптер → landing zone → нормализация → канон → пересчёт**. Подробности для продакшена (расписание, скользящее окно, контроль полноты) — в [ANSWERS_TASK3.md](ANSWERS_TASK3.md), раздел 1.

### 6.1. Конвейер

1. **Адаптер источника** приводит ответ API к «сырому событию» `{source, entity, external_id, payload}`:
   - Ozon: постинги (`posting_number`, `created_at`, `items[{sku, quantity, price}]`), отчёт по расходам (`report_id`, `date`, `sku`, `commission`, `logistics`, `ads`);
   - Wildberries: продажи (`saleID`, `date`, `nmId`, `quantity`, `price`), отчёт по расходам (`report_id`, …);
   - закупки: `purchases.json` (`id`, `date`, `sku`, `qty`, `price`), источник `purchase`.
2. **Landing zone `raw_api_events`**: сырой JSON пишется как есть. Natural key — `(source, entity, external_id)`. `payload_hash = sha256(payload)`:
   - события нет → `INSERT`;
   - hash совпал → ничего не меняем (повторное получение идемпотентно);
   - hash изменился → `UPDATE payload, payload_hash, fetched_at` — это и есть «данные изменились задним числом», дальше событие пере-нормализуется и FIFO пересчитывается.
3. **Нормализация** `raw_api_events` → канонические таблицы:
   - внешний SKU → `product_id` через `marketplace_skus` (неизвестный SKU — ошибка импорта, а не молчаливая потеря);
   - `sales`: upsert по `external_id` (`ON CONFLICT(external_id) DO UPDATE`); у Ozon при нескольких `items` в одном постинге ключ продажи — `posting_number:sku`;
   - `purchase_lots`: upsert по `id` закупки;
   - `expenses`: `external_id = <report_id>:<тип>`, `sale_id` ищется по `(площадка, товар, дата)`;
   - цены проходят `parseRubToKopecks` (не больше 2 знаков после запятой, неотрицательные); даты продаж Ozon/WB и расходов проверяются `isIsoDate`; некорректная цена или дата — ошибка импорта с откатом всей транзакции.
4. **Пересчёт и журнал**: `recalcFifo` + запись в `sync_log` на источник (`rows_received`, `rows_upserted`, `status = 'ok'`). В интерфейсе из `sync_log` выводится «последняя синхронизация».

### 6.2. Проверяемые свойства

- **Идемпотентность.** Повторный `importMockData` возвращает `changed = 0` по всем источникам и не меняет ни строк, ни цифр (тест «повторный импорт идемпотентен»).
- **Изменение задним числом.** Если в `mock_api` изменить цену закупки (`PUR-001`: 800 → 500), `payload_hash` ловит изменение: `stats.purchase.changed = 1`, `sale_lot_allocations` пересчитывается, себестоимость продажи 05.12 становится 500 + 1 000 = 1 500 ₽ (тест «изменение данных в mock API ловится по payload_hash и пересчитывает FIFO»).
- **Разные идентификаторы на площадках.** `OZ-A-001` и `WB-A-001` — один товар `A`; продажи обеих площадок попадают в одну строку отчёта по товару.
- **Частичный сбой.** `importMockData` выполняется целиком в одной транзакции: при ошибке нормализации (неизвестный SKU, плохая дата, плохая цена) откатывается всё, включая `raw_api_events` и `sync_log`.

## 7. Подключение новых модулей без переработки основы

Ядро не знает о модулях. Контракт расширения — три точки: **канонические таблицы**, **функции слоя данных** (`src/db.js`) и **REST API** (`src/server.js`). Отчётные запросы добавляются новым блоком `-- name: <имя>` в `sql/reports.sql` и сразу доступны через `getReportSqlMap()` / UI.

- **Новый маркетплейс:** строка в `marketplaces` + маппинг в `marketplace_skus` + адаптер; `by_marketplace` уже параметризован через `JOIN marketplaces` и `GROUP BY marketplace_code`. Существующие таблицы не меняются.
- **Возвраты:** таблица `returns` уже в схеме (`sale_id`, `qty`, `amount_kopecks`, `doc_date`). Модуль: нормализация возвратов → правка расчётного слоя (возврат qty в партию или обратный слой) → сторно в именованных SQL. Канонические таблицы не перерабатываются, добавляются только функции пересчёта и отчёт.
- **Складской учёт (несколько складов):** `warehouses`, `stock_moves` со ссылками на `purchase_lots`/`sales`/`returns` — надстройка над теми же партиями; FIFO остаётся ядром.
- **Закупочное планирование:** `purchase_plans` → `products`, читает остатки через `getStock`/`getReport`.
- **Общие расходы и налоги:** новые `expense_type` или отдельная таблица `period_expenses` с аллокацией по выручке — сводка и структура расходов уже группируются по типу.
- **ИИ-ассистент / автоматизация:** читает те же отчёты и API; любые изменения данных — только через сервисные функции `db.js` (валидация, транзакция, `recalcFifo`), поэтому внешний модуль не может «испортить» FIFO в обход пересчёта.
- **Миграции:** `schema_migrations` хранит версию схемы; расширение — `CREATE TABLE` / `ALTER TABLE ... ADD COLUMN` без переписывания существующих таблиц. `initSchema` идемпотентен (`CREATE TABLE IF NOT EXISTS`).

## 8. Обоснование технических решений

| Решение | Почему |
|---|---|
| SQLite (`data.db`) через встроенный `node:sqlite` | нулевая настройка и локальный запуск; транзакции, SQL, файл легко бэкапить; схема переносится на PostgreSQL (копейки — `INTEGER`/`BIGINT`, даты — `DATE`/`TEXT`) без смены модели |
| Деньги в копейках, целые числа | нет ошибок плавающей точки; округление процентов только на выводе (`ROUND(…, 2)` в SQL, одна цифра в UI) |
| Даты — ISO-строки `'YYYY-MM-DD'` | `BETWEEN`, сортировка, сравнение партия/продажа работают лексикографически, без таймзон |
| `sale_lot_allocations` как материализованная производная | детализация и отчёты не пересчитывают FIFO при каждом чтении; себестоимость продажи = `SUM(qty * unit_cost_kopecks)`; при изменении данных пересчёт в той же транзакции |
| Landing zone `raw_api_events` + `payload_hash` | идемпотентность повторной загрузки, обнаружение изменений задним числом, сырьё не теряется — можно пере-нормализовать |
| Именованные SQL в `sql/reports.sql` | отчётные запросы — обычный ревьюируемый SQL; сервер исполняет ровно те тексты, которые показывает UI |
| Ноль npm-зависимостей (`node:http`, `node:sqlite`, `node:test`) | запуск одной командой без `npm install`; меньше поверхности поломок и обновлений; ванильный JS без сборки |
| Поступления и продажи — отдельные таблицы, а не «движения» | разные атрибуты и разные владельцы данных; партии — слои FIFO с ценой; продажа не хранит себестоимость, она — результат FIFO |
| `BEGIN IMMEDIATE` + полный пересчёт FIFO | любое изменение атомарно; нехватка остатка откатывает транзакцию целиком; нет инкрементальных ошибок «дрейфа» раскладки |
| Сервер по умолчанию на `127.0.0.1` | локальный прототип без аутентификации не торчит в сеть |

## 9. Поток данных: пример `POST /api/sales`

1. UI (`submitOperation`) → `POST /api/sales {marketplace_code, product_id, doc_date, qty, unit_price}`.
2. `server.js`: `readJsonBody` (лимит 1 МБ → 413, невалидный JSON → 400) → `handleApi` → `db.createSale`.
3. `validateOperationInput`: товар существует, дата — ISO, `qty` — целое > 0 (≤ 1 000 000), цена через `parseRubToKopecks`, площадка из `marketplaces`; иначе 422 с понятным текстом.
4. `withTransaction` (`BEGIN IMMEDIATE`): `INSERT INTO sales` → `recalcFifo`. Не хватило остатка → `InsufficientStockError` → `ROLLBACK` → 422 «Недостаточно остатка товара «…» на …: доступно N шт, запрошено M шт. Продажа не добавлена.».
5. UI: модалка закрывается → `loadMeta` (границы дат могли расшириться) → `refresh` (`reports`, `stock`, `sales`, `purchases`, `sync`) → тост «Продажа добавлена — показатели пересчитаны».

## 10. REST API

| Метод | Путь | Ответ / тело запроса |
|---|---|---|
| GET | `/api/meta` | `{products:[{id,sku,name}], marketplaces:[{code,name}], bounds:{min,max}\|null}` |
| GET | `/api/reports?from=&to=` | `{period:{from,to}, summary:{revenue_kopecks, sold_qty, cogs_kopecks, expenses_kopecks, gross_profit_kopecks, profit_kopecks, margin_percent, sales_count}, products:[…], marketplaces:[…], expenses:[…]}` |
| GET | `/api/stock?to=` | `{as_of, total:{qty, value_kopecks}, items:[{product_id, sku, name, qty, value_kopecks, layers:[{lot_id, doc_date, unit_cost_kopecks, qty, value_kopecks}]}]}` |
| GET | `/api/sales?from=&to=` | `{items:[…]}` — продажи с `cogs_kopecks`, `expenses_kopecks`, `profit_kopecks`, `margin_percent` |
| GET | `/api/sales/:id` | продажа + `allocations:[{lot_id, qty, unit_cost_kopecks, cost_kopecks, lot_date, lot_external_id}]` + `expenses:[{id, expense_type, amount_kopecks, doc_date}]` + итоги |
| GET | `/api/purchases?from=&to=` | `{items:[…]}` — партии с `total_kopecks`, `remaining_qty` |
| POST | `/api/purchases` | тело `{product_id, doc_date, qty, unit_price}` → 201 |
| POST | `/api/sales` | тело `{marketplace_code, product_id, doc_date, qty, unit_price}` → 201 |
| GET | `/api/report-sql` | `{summary, by_product, by_marketplace, expense_structure}` — тексты SQL |
| GET | `/api/sync` | `{items:[…]}` — последние 10 записей `sync_log` |

Без параметров `from`/`to` период = `bounds` из `/api/meta` (весь период данных). Ошибки: `{ "error": "…" }` с кодами 400 (формат даты `ГГГГ-ММ-ДД`, `from > to`, невалидный JSON), 404, 413, 422, 500. Статика отдаётся из `public/` с защитой от выхода за каталог (`path.normalize` + проверка префикса → 403).
