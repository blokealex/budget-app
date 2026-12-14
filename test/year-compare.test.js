import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, insertTransactions } from '../src/db.js';
import { compareYears } from '../src/year.js';

// Made-up figures.
function db2y() {
  const db = openDb(':memory:');
  const tx = [];
  for (const y of [2025, 2026]) for (let m = 1; m <= 12; m++) {
    const mm = String(m).padStart(2, '0');
    if (y === 2026 && m === 12) { tx.push({ date: '2026-12-10', description: 'FOOD SHOP', amount: -10000, c: 'Food' }); continue; }
    tx.push({ date: `${y}-${mm}-28`, description: 'ACME LTD SALARY', amount: y === 2025 ? 300000 : 330000, c: 'Income' });
    tx.push({ date: `${y}-${mm}-10`, description: 'FOOD SHOP', amount: -40000, c: 'Food' });
    tx.push({ date: `${y}-${mm}-01`, description: 'MORTGAGE CO', amount: -100000, c: 'House' });
    tx.push({ date: `${y}-${mm}-05`, description: 'TO SAVINGS', amount: -50000, c: 'Transfers' });
    if (m === 6) tx.push({ date: `${y}-06-15`, description: 'GIFT FROM GRAN', amount: 2000, c: 'Income' });
  }
  insertTransactions(db, tx, t => t.c);
  return db;
}

test('year on year income by source and spending by category', () => {
  const c = compareYears(db2y(), 'calendar', { _categories: ['House', 'Food'] }, new Date(2026, 11, 14));
  assert.deepEqual(c.years.map(y => y.label), ['2025', '2026']);
  assert.deepEqual(c.categories, ['House', 'Food']);
  const [y25, y26] = c.years;
  assert.equal(y25.totalIn, 12 * 300000 + 2000);
  assert.equal(y25.spend.House, 1200000);
  assert.equal(y25.spend.Transfers, undefined);           // transfers left out
  assert.equal(y26.current, true);
  assert.equal(y26.spend.Food, 11 * 40000 + 10000);
  // Same time last year: 1 Jan – 14 Dec 2025, so Dec's food shop (10th) counts but not its pay (28th).
  assert.equal(y26.likeForLike.months, 12);
  assert.equal(y26.likeForLike.before.spend.Food, 12 * 40000);
  assert.equal(y26.likeForLike.before.totalIn, 11 * 300000 + 2000);
  // The salary is a named source; the small gift falls under "Other".
  assert.deepEqual(c.sources.map(s => s.key), ['ACME LTD SALARY', 'Other']);
  assert.equal(y25.income.Other, 2000);
  assert.equal(y25.months, 12);
});

test('tax years run from 6 April', () => {
  const c = compareYears(db2y(), 'tax', {}, new Date(2026, 11, 14));
  assert.deepEqual(c.years.map(y => y.label), ['2024/25', '2025/26', '2026/27']);
  assert.equal(c.years[0].months, 4);                      // Jan to 5 Apr 2025
});

test('change only uses months with data in both years', () => {
  const db = openDb(':memory:');
  const tx = [];
  for (let m = 4; m <= 12; m++) tx.push({ date: `2025-${String(m).padStart(2, '0')}-10`, description: 'FOOD SHOP', amount: -40000 });
  for (let m = 1; m <= 11; m++) tx.push({ date: `2026-${String(m).padStart(2, '0')}-10`, description: 'FOOD SHOP', amount: -46000 });
  insertTransactions(db, tx, () => 'Food');
  const lfl = compareYears(db, 'calendar', {}, new Date(2026, 11, 14)).years[1].likeForLike;
  assert.equal(lfl.months, 8);                              // April to November
  assert.equal(lfl.now.spend.Food, 8 * 46000);
  assert.equal(lfl.before.spend.Food, 8 * 40000);
});
