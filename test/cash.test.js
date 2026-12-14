import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, insertTransactions } from '../src/db.js';
import { cashForecast, recordBalance, setCashSetting, currentBalance } from '../src/cash.js';
import { parseStatement } from '../src/csv.js';

// A made-up household, five months of history up to Wed 9 Dec 2026.
function household({ decemberUpTo = '2026-12-09' } = {}) {
  const db = openDb(':memory:');
  const tx = [];
  const months = ['2026-08', '2026-09', '2026-10', '2026-11'];
  const lwd = { '2026-08': '2026-08-31', '2026-09': '2026-09-30', '2026-10': '2026-10-30', '2026-11': '2026-11-30' };
  for (const m of months) {
    tx.push({ date: lwd[m], description: 'EMPLOYER PAY', amount: 400000 });       // last working day
    tx.push({ date: `${m}-15`, description: 'SCHOOL PAYROLL', amount: 180000 });   // around the 15th
    tx.push({ date: `${m}-12`, description: 'WATER CO', amount: -3600 });
    tx.push({ date: `${m}-14`, description: 'STREAMING CO', amount: -1149 });
  }
  for (const m of [...months, '2026-12']) {
    tx.push({ date: `${m}-01`, description: 'MORTGAGE CO', amount: -100000 });
    tx.push({ date: `${m}-07`, description: 'ANYTOWN COUNCIL TAX', amount: -15000 });
    tx.push({ date: `${m}-08`, description: 'CHILD BENEFIT', amount: 17000 });
  }
  // Only history up to "yesterday" exists.
  insertTransactions(db, tx.filter(t => t.date <= decemberUpTo), t => t.amount > 0 ? 'Income' : 'Bills');
  return db;
}

test('next payday is whichever pay comes first, and only bills due before it count', () => {
  const db = household();
  recordBalance(db, '2026-12-10', 50000, 'entered');                       // £500 typed in today
  setCashSetting(db, 'overdraft', 100000);
  const f = cashForecast(db, { today: '2026-12-10' });
  assert.equal(f.payday.name, 'SCHOOL PAYROLL');
  assert.equal(f.payday.date, '2026-12-15');                               // Tue 15 Dec
  assert.deepEqual(f.upcomingPays.map(p => p.date), ['2026-12-15', '2026-12-31']);
  // Water (12th, a Saturday → Mon 14th) and streaming (Mon 14th) are still to come.
  // Mortgage, council tax and child benefit have already happened this month.
  assert.deepEqual(f.events.map(e => [e.date, e.name, e.amount]), [
    ['2026-12-14', 'WATER CO', -3600],
    ['2026-12-14', 'STREAMING CO', -1149],
  ]);
  assert.equal(f.billsDue, 4749);
  assert.equal(f.safe, 50000 - 4749);
  assert.equal(f.days, 5);
  assert.equal(f.perDay, Math.floor((50000 - 4749) / 5));
  assert.equal(f.headroom, 50000 - 4749 + 100000);
});

test('the lowest point, not the end balance, is what is safe to spend', () => {
  const db = household({ decemberUpTo: '2026-12-02' });
  recordBalance(db, '2026-12-03', 2000, 'entered');                        // £20 on 3 Dec
  const f = cashForecast(db, { today: '2026-12-03' });
  // Before payday (15th): council tax −150 on 7th, child benefit +170 on 8th, water and streaming on 14th.
  assert.equal(f.payday.date, '2026-12-15');
  assert.equal(f.lowest.date, '2026-12-07');
  assert.equal(f.lowest.amount, 2000 - 15000);
  assert.equal(f.safe, 2000 - 15000);                 // already short, even though child benefit arrives after
  assert.equal(f.endBalance, 2000 - 15000 + 17000 - 3600 - 1149);
});

test('balance from a statement or midata CSV, plus anything imported since', () => {
  const db = household();
  const csv = parseStatement('Date,Type,Merchant/Description,Debit/Credit,Balance\n05/12/2026,VIS,SHOP,-£20.00,"£1,180.00"\n04/12/2026,VIS,CAFE,-£3.00,£1200.00\n');
  assert.deepEqual(csv.latestBalance, { date: '2026-12-05', amount: 118000 });
  recordBalance(db, csv.latestBalance.date, csv.latestBalance.amount, 'csv');
  // Later imported transactions (7th council tax, 8th child benefit) are added on.
  const b = currentBalance(db, '2026-12-10');
  assert.equal(b.amount, 118000 - 15000 + 17000);
  assert.equal(b.addedSince.count, 2);
  // A figure typed in today wins.
  recordBalance(db, '2026-12-10', 99900, 'entered');
  assert.equal(currentBalance(db, '2026-12-10').amount, 99900);
});

test('no pay history yet', () => {
  const f = cashForecast(openDb(':memory:'), { today: '2026-12-10' });
  assert.equal(f.payday, null);
  assert.match(f.note, /No regular pay/);
});

test('payments marked as separate stay separate in later months', async () => {
  const { possibleDuplicates, markNotDuplicates } = await import('../src/db.js');
  const db = openDb(':memory:');
  const kid = (date, who) => ({ date, description: `SMITH ${who} POCKET MONEY`, amount: -1000 });
  insertTransactions(db, [kid('2026-10-01', 'A'), kid('2026-10-01', 'B')], () => 'Kids');
  assert.equal(possibleDuplicates(db).length, 1);
  markNotDuplicates(db, '2026-10-01', -1000);
  insertTransactions(db, [kid('2026-11-01', 'A'), kid('2026-11-01', 'B'), { date: '2026-11-01', description: 'OTHER SHOP', amount: -1000 }], () => 'Kids');
  // A third, different payee on the same day is still worth a look.
  assert.equal(possibleDuplicates(db).length, 1);
  insertTransactions(db, [kid('2026-12-01', 'A'), kid('2026-12-01', 'B')], () => 'Kids');
  assert.deepEqual(possibleDuplicates(db).map(g => g.date), ['2026-11-01']);
});

test('pairs marked separate before this change are learned too', async () => {
  const { possibleDuplicates } = await import('../src/db.js');
  const db = openDb(':memory:');
  const kid = (date, who) => ({ date, description: `SMITH ${who} POCKET MONEY`, amount: -1000 });
  insertTransactions(db, [kid('2026-10-01', 'A'), kid('2026-10-01', 'B'), kid('2026-11-01', 'A'), kid('2026-11-01', 'B')], () => 'Kids');
  db.prepare("INSERT INTO not_duplicates (date, amount) VALUES ('2026-10-01', -1000)").run();
  assert.deepEqual(possibleDuplicates(db), []);
});

test('money paid every four weeks is projected by the gap, not the day of the month', () => {
  const db = openDb(':memory:');
  const tx = [];
  for (const m of ['2026-08-31', '2026-09-30', '2026-10-30', '2026-11-30']) tx.push({ date: m, description: 'EMPLOYER PAY', amount: 400000 });
  // Every fourth Monday.
  for (const d of ['2026-08-24', '2026-09-21', '2026-10-19', '2026-11-16']) tx.push({ date: d, description: 'FOUR WEEKLY BENEFIT', amount: 17000 });
  insertTransactions(db, tx, () => 'Income');
  recordBalance(db, '2026-12-01', 50000, 'entered');
  const f = cashForecast(db, { today: '2026-12-01' });
  const inn = f.events.filter(e => e.amount > 0);
  assert.deepEqual(inn.map(e => e.date), ['2026-12-14']);
});
