'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const dbm = require('./db');

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '127.0.0.1';
const PUBLIC_DIR = path.join(dbm.ROOT, 'public');

function ensureDb() {
  const db = dbm.openDb();
  if (!dbm.isInitialized(db)) {
    dbm.initSchema(db);
    dbm.importMockData(db);
    console.log('Создана новая БД data.db и загружены тестовые данные (mock_api/*).');
  }
  return db;
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

const MAX_BODY_BYTES = 1_000_000;

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      if (tooLarge) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        // тело дочитываем до конца и только потом отвечаем 413: резкий destroy()
        // обрывает соединение раньше, чем клиент получает статус и JSON с ошибкой
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) {
        const error = new dbm.AppError(413, 'Слишком большое тело запроса');
        error.closeConnection = true;
        reject(error);
        return;
      }
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new dbm.AppError(400, 'Тело запроса должно быть JSON'));
      }
    });
    req.on('error', reject);
  });
}

function resolvePeriod(db, url) {
  const meta = dbm.getMeta(db);
  const from = url.searchParams.get('from') || meta.bounds?.min || '0000-01-01';
  const to = url.searchParams.get('to') || meta.bounds?.max || '9999-12-31';
  if (!dbm.isIsoDate(from) || !dbm.isIsoDate(to)) {
    throw new dbm.AppError(400, 'Дата должна быть в формате ГГГГ-ММ-ДД');
  }
  if (from > to) throw new dbm.AppError(400, 'Начало периода не может быть позже окончания');
  return { from, to };
}

async function handleApi(req, res, url, db) {
  const { pathname } = url;
  const method = req.method || 'GET';

  if (method === 'GET' && pathname === '/api/meta') {
    return sendJson(res, 200, dbm.getMeta(db));
  }
  if (method === 'GET' && pathname === '/api/reports') {
    const { from, to } = resolvePeriod(db, url);
    return sendJson(res, 200, { period: { from, to }, ...dbm.getReports(db, from, to) });
  }
  if (method === 'GET' && pathname === '/api/stock') {
    const meta = dbm.getMeta(db);
    const asOf = url.searchParams.get('to') || meta.bounds?.max || new Date().toISOString().slice(0, 10);
    if (!dbm.isIsoDate(asOf)) throw new dbm.AppError(400, 'Дата должна быть в формате ГГГГ-ММ-ДД');
    return sendJson(res, 200, dbm.getStock(db, asOf));
  }
  if (method === 'GET' && pathname === '/api/sales') {
    const { from, to } = resolvePeriod(db, url);
    return sendJson(res, 200, { items: dbm.listSales(db, from, to) });
  }
  const saleMatch = pathname.match(/^\/api\/sales\/(\d+)$/);
  if (method === 'GET' && saleMatch) {
    const detail = dbm.getSaleDetail(db, Number(saleMatch[1]));
    if (!detail) throw new dbm.AppError(404, 'Продажа не найдена');
    return sendJson(res, 200, detail);
  }
  if (method === 'GET' && pathname === '/api/purchases') {
    const { from, to } = resolvePeriod(db, url);
    return sendJson(res, 200, { items: dbm.listPurchases(db, from, to) });
  }
  if (method === 'POST' && pathname === '/api/purchases') {
    const body = await readJsonBody(req);
    return sendJson(res, 201, dbm.createPurchase(db, body));
  }
  if (method === 'POST' && pathname === '/api/sales') {
    const body = await readJsonBody(req);
    return sendJson(res, 201, dbm.createSale(db, body));
  }
  if (method === 'GET' && pathname === '/api/report-sql') {
    return sendJson(res, 200, dbm.getReportSqlMap());
  }
  if (method === 'GET' && pathname === '/api/sync') {
    return sendJson(res, 200, { items: dbm.getSyncLog(db) });
  }
  throw new dbm.AppError(404, 'Не найдено');
}

function serveStatic(res, pathname) {
  if (pathname === '/favicon.ico') {
    res.writeHead(204);
    res.end();
    return;
  }
  const relative = pathname === '/' ? '/index.html' : pathname;
  let decoded;
  try {
    decoded = decodeURIComponent(relative);
  } catch {
    res.writeHead(400);
    res.end('Bad request');
    return;
  }
  const filePath = path.normalize(path.join(PUBLIC_DIR, decoded));
  if (!filePath.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Не найдено');
      return;
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(data);
  });
}

function createServer(db) {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    try {
      if (url.pathname.startsWith('/api/')) {
        await handleApi(req, res, url, db);
      } else {
        serveStatic(res, url.pathname);
      }
    } catch (error) {
      if (error instanceof dbm.AppError) {
        sendJson(res, error.status, { error: error.message }, error.closeConnection ? { Connection: 'close' } : {});
      } else {
        console.error('[server] Необработанная ошибка:', error);
        sendJson(res, 500, { error: 'Внутренняя ошибка сервера' });
      }
    }
  });
}

if (require.main === module) {
  const db = ensureDb();
  const server = createServer(db);
  server.listen(PORT, HOST, () => {
    console.log(`EXPIM · Управленческая аналитика: http://localhost:${PORT}`);
    console.log(`База данных: ${dbm.DEFAULT_DB_PATH}`);
  });
}

module.exports = { createServer, ensureDb };
