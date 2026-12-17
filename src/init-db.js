'use strict';

const fs = require('node:fs');
const { DEFAULT_DB_PATH, importMockData, initSchema, openDb, ROOT } = require('./db');
const path = require('node:path');

const reset = process.argv.includes('--reset');

if (reset) {
  for (const suffix of ['', '-journal', '-wal', '-shm']) {
    fs.rmSync(DEFAULT_DB_PATH + suffix, { force: true });
  }
  console.log('Старая БД удалена.');
}

const db = openDb();
initSchema(db);
const stats = importMockData(db);
db.close();

console.log(`БД инициализирована: ${path.relative(ROOT, DEFAULT_DB_PATH)}`);
for (const [source, stat] of Object.entries(stats)) {
  console.log(`  источник ${source}: получено ${stat.received}, изменено/вставлено ${stat.changed}`);
}
