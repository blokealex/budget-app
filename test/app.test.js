import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseStatement, parseAmount, parseDate } from '../src/csv.js';
import { openDb, insertTransactions } from '../src/db.js';
import { makeCategoriser } from '../src/config.js';
import { monthReport } from '../src/report.js';

test('amounts in pence', () => {
  assert.equal(parseAmount('"2,350.00"'.replace(/"/g, '')), 235000);
  assert.equal(parseAmount('-0.1'), -10);
  assert.equal(parseAmount('12.34 DR'), -1234);
  assert.equal(parseDate('05/11/2026'), '2026-11-05');
});

test('import, dedupe, report', () => {
  const csv = readFileSync(new URL('./sample-hsbc.csv', import.meta.url), 'utf8');
  const { transactions } = parseStatement(csv);
  assert.equal(transactions.length, 12);
  const db = openDb(':memory:');
  const cat = makeCategoriser([
    { match: 'TESCO', category: 'Groceries' },
    { match: 'AMZN', category: 'Shopping' },
  ]);
  assert.deepEqual(insertTransactions(db, transactions, cat), { added: 12, duplicates: 0, filled: 0, matched: 0 });
  assert.deepEqual(insertTransactions(db, transactions, cat), { added: 0, duplicates: 12, filled: 0, matched: 0 }); // re-import safe
  const r = monthReport(db, '2026-11', { Groceries: 350, Shopping: 50 }, new Date(2026, 10, 26));
  const g = r.categories.find(c => c.name === 'Groceries');
  assert.equal(g.spent, 13028);
  const s = r.categories.find(c => c.name === 'Shopping');
  assert.equal(s.spent, 5299);          // refund netted off
  assert.equal(s.status, 'over');
  assert.equal(r.income, 235000);
});

test('header with paid in / paid out columns', () => {
  const { transactions } = parseStatement('Date,Description,Paid out,Paid in\n01/11/2026,TESCO,10.00,\n02/11/2026,PAY,,100.00\n');
  assert.deepEqual(transactions.map(t => t.amount), [-1000, 10000]);
});

test('HSBC midata export (signed Debit/Credit column, £ signs, balance)', () => {
  const csv = 'Date,Type,Merchant/Description,Debit/Credit,Balance\n' +
    '27/11/2026,VIS,TESCO STORES 3297,-£42.18,"£1,203.55"\n' +
    '26/11/2026,CR,SALARY ACME,"£2,350.00","£1,245.73"\n' +
    '25/11/2026,DD,BRITISH GAS,£-180.00,£-1064.27\n' +
    '\n' +
    'Arranged overdraft limit,27/11/2026,£500.00\n';
  const { transactions } = parseStatement(csv);
  assert.deepEqual(transactions.map(t => [t.date, t.description, t.amount]), [
    ['2026-11-27', 'TESCO STORES 3297', -4218],
    ['2026-11-26', 'SALARY ACME', 235000],
    ['2026-11-25', 'BRITISH GAS', -18000],
  ]);
});

test('regular payments: finds bills, ignores the weekly shop, spots changes', async () => {
  const { findRegularPayments } = await import('../src/recurring.js');
  const db = openDb(':memory:');
  const tx = [];
  const months = ['2026-06', '2026-07', '2026-08', '2026-09', '2026-10', '2026-11'];
  months.forEach((m, i) => {
    tx.push({ date: `${m}-01`, description: 'STREAMING CO 44123' + i, amount: i < 5 ? -4500 : -4900 }); // went up
    tx.push({ date: `${m}-07`, description: 'ANYTOWN COUNCIL TAX', amount: -15000 });
    for (const d of ['03', '10', '17', '24']) tx.push({ date: `${m}-${d}`, description: 'TESCO STORES 3297', amount: -4000 - i });
  });
  ['2026-06', '2026-07', '2026-08'].forEach(m => tx.push({ date: `${m}-15`, description: 'OLD GYM', amount: -2500 }));
  insertTransactions(db, tx, () => 'Uncategorised');
  const { payments } = findRegularPayments(db);
  const by = Object.fromEntries(payments.map(p => [p.key, p]));
  assert.equal(by['STREAMING CO'].status, 'up');
  assert.equal(by['STREAMING CO'].change, 400);
  assert.equal(by['ANYTOWN COUNCIL TAX'].status, 'ok');
  assert.equal(by['ANYTOWN COUNCIL TAX'].day, 7);
  assert.equal(by['OLD GYM'].status, 'stopped');
  assert.equal(by['TESCO STORES'], undefined); // weekly shop isn't a bill
});

test('GoCardless: rules by amount, and two identical subs count as one regular line', async () => {
  const { findRegularPayments } = await import('../src/recurring.js');
  const cat = makeCategoriser([
    { match: 'GOCARDLESS DD', category: 'Kids', amount: 9.5 },
    { match: 'GOCARDLESS DD', category: 'Self Care', amount: 25 },
  ]);
  assert.equal(cat({ description: 'GOCARDLESS DD', amount: -950 }), 'Kids');
  assert.equal(cat({ description: 'GOCARDLESS DD', amount: -2500 }), 'Self Care');
  assert.equal(cat({ description: 'GOCARDLESS DD', amount: -999 }), 'Uncategorised');

  const db = openDb(':memory:');
  const tx = [];
  for (const m of ['2026-08', '2026-09', '2026-10', '2026-11']) {
    tx.push({ date: `${m}-05`, description: 'GOCARDLESS DD', amount: -950 });
    tx.push({ date: `${m}-05`, description: 'GOCARDLESS DD', amount: -950 });
    tx.push({ date: `${m}-01`, description: 'GOCARDLESS DD', amount: -2500 });
  }
  insertTransactions(db, tx, cat);
  const { payments } = findRegularPayments(db);
  const subs = payments.find(p => p.key === 'GOCARDLESS DD 9.50');
  assert.equal(subs.perMonth, 2);
  assert.equal(subs.last, 1900);
  assert.equal(subs.category, 'Kids');
  assert.ok(payments.find(p => p.key === 'GOCARDLESS DD 25.00'));
});

test('masked midata rows get filled in from a normal CSV instead of duplicated', () => {
  const db = openDb(':memory:');
  const cat = makeCategoriser([{ match: 'STREAMING', category: 'Entertainment' }]);
  // midata: two masked lines, one normal
  insertTransactions(db, [
    { date: '2026-09-03', description: '******', amount: -1149 },
    { date: '2026-09-03', description: '******', amount: -1149 },
    { date: '2026-09-04', description: 'TESCO STORES', amount: -4218 },
  ], cat);
  // normal CSV covering the same days
  const r = insertTransactions(db, [
    { date: '2026-09-03', description: 'STREAMING.COM', amount: -1149 },
    { date: '2026-09-03', description: 'MUSIC SUB', amount: -1149 },
    { date: '2026-09-04', description: 'TESCO STORES 1234 ANYTOWN', amount: -4218 },
  ], cat);
  assert.equal(r.filled, 2);
  const rows = db.prepare('SELECT description, category FROM live ORDER BY id').all();
  assert.deepEqual(rows.map(x => x.description), ['STREAMING.COM', 'MUSIC SUB', 'TESCO STORES', 'TESCO STORES 1234 ANYTOWN']);
  assert.equal(rows[0].category, 'Entertainment');
  // Re-importing either file again changes nothing.
  assert.equal(insertTransactions(db, [{ date: '2026-09-03', description: 'STREAMING.COM', amount: -1149 }], cat).duplicates, 1);
  assert.equal(insertTransactions(db, [{ date: '2026-09-03', description: '******', amount: -1149 }], cat).duplicates, 1);
});

test('delete, undo, duplicates review', async () => {
  const { deleteTransaction, restoreTransaction, possibleDuplicates, markNotDuplicates } = await import('../src/db.js');
  const db = openDb(':memory:');
  insertTransactions(db, [
    { date: '2026-09-04', description: 'TESCO STORES', amount: -4218 },
    { date: '2026-09-04', description: 'TESCO STORES 1234 ANYTOWN', amount: -4218 },
    { date: '2026-09-05', description: 'GOCARDLESS DD', amount: -950 },
    { date: '2026-09-05', description: 'GOCARDLESS DD', amount: -950 },
  ], () => 'Food');
  assert.equal(possibleDuplicates(db).length, 2);
  markNotDuplicates(db, '2026-09-05', -950);            // two identical club subs
  const [g] = possibleDuplicates(db);
  assert.equal(g.transactions.length, 2);
  deleteTransaction(db, g.transactions[0].id);
  assert.equal(possibleDuplicates(db).length, 0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM live').get().n, 3);
  // A deleted row doesn't come back when the same statement is imported again.
  assert.equal(insertTransactions(db, [{ date: '2026-09-04', description: 'TESCO STORES', amount: -4218 }], () => 'Food').duplicates, 1);
  restoreTransaction(db, g.transactions[0].id);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM live').get().n, 4);
});

test('regular payments: last paid and "paid in N of the last 12 months"', async () => {
  const { findRegularPayments } = await import('../src/recurring.js');
  const db = openDb(':memory:');
  const tx = [];
  // 14 months of history; a bill paid every month except two in the last year.
  for (let i = 0; i < 14; i++) {
    const d = new Date(Date.UTC(2025, 9 + i, 3)).toISOString().slice(0, 10);   // Oct 2025 … Nov 2026
    if (i !== 5 && i !== 8) tx.push({ date: d, description: 'WATER CO', amount: -3600 });
  }
  insertTransactions(db, tx, () => 'Utilities');
  const r = findRegularPayments(db);
  assert.equal(r.firstMonth, '2025-10');
  assert.equal(r.latestMonth, '2026-11');
  assert.equal(r.windowMonths, 12);
  const w = r.payments.find(p => p.key === 'WATER CO');
  assert.equal(w.lastDate, '2026-11-03');
  assert.equal(w.recentMonths, 10);   // Dec 2025 … Nov 2026, minus the two missed
  assert.equal(w.monthsSeen, 12);
});
