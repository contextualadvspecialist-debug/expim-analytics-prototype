'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseRubToKopecks } = require('../src/money');

test('деньги: рубли → копейки (число, строка, пробел-разделитель, запятая)', () => {
  assert.equal(parseRubToKopecks(1500), 150000);
  assert.equal(parseRubToKopecks('1500'), 150000);
  assert.equal(parseRubToKopecks('1 500'), 150000);
  assert.equal(parseRubToKopecks('1\u00a0500,50'), 150050);
  assert.equal(parseRubToKopecks('800.5'), 80050);
  assert.equal(parseRubToKopecks(0), 0);
});

test('деньги: некорректный формат отклоняется', () => {
  for (const bad of ['', 'abc', '-10', '1.234', '12,345', '1e3', null, undefined, NaN, Infinity]) {
    assert.equal(parseRubToKopecks(bad), null, `ожидали null для ${String(bad)}`);
  }
});

test('деньги: число с дробной частью больше 2 знаков и отрицательное число отклоняются', () => {
  for (const bad of [1.234, 0.001, -10, -0.01, 100.0001]) {
    assert.equal(parseRubToKopecks(bad), null, `ожидали null для ${bad}`);
  }
  assert.equal(parseRubToKopecks(1234.56), 123456);
  assert.equal(parseRubToKopecks(800.5), 80050);
  assert.equal(parseRubToKopecks(0.1), 10);
});
