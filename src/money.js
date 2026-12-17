'use strict';

/** "1 500", "1500,50", 1500 → копейки (целое число) или null при ошибке формата. */
function parseRubToKopecks(value) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) return null;
    const scaled = value * 100;
    const kopecks = Math.round(scaled);
    if (Math.abs(scaled - kopecks) > 1e-6) return null;
    return Number.isSafeInteger(kopecks) ? kopecks : null;
  }
  if (typeof value !== 'string') return null;
  const normalized = value.trim().replace(/\u00a0/g, '').replace(/\s+/g, '').replace(',', '.');
  if (!/^\d{1,12}(\.\d{1,2})?$/.test(normalized)) return null;
  const [rubles, fraction = ''] = normalized.split('.');
  const kopecks = Number(rubles) * 100 + Number((fraction + '00').slice(0, 2));
  return Number.isSafeInteger(kopecks) ? kopecks : null;
}

module.exports = { parseRubToKopecks };
