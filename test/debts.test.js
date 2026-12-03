import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, insertTransactions } from '../src/db.js';
import { project, saveDebt, recordBalance, debtsOverview, closeDebt } from '../src/debts.js';

// All figures here are made up.

test('card: £6,000 at 24% APR paying £200 a month takes 47 months, £3,254.66 interest', () => {
  // Cross-checked with an independent month-by-month calculation.
  const p = project([{ id: 1, balance: 600000, apr: 24, payment_type: 'fixed', monthly_payment: 20000 }], { start: '2026-12-01' });
  assert.equal(p.months, 47);
  assert.equal(p.totalInterest, 325466);
});

test('minimum payments take decades; a fixed payment that misses the interest is flagged', () => {
  const min = project([{ id: 1, balance: 600000, apr: 24, payment_type: 'minimum' }], { start: '2026-12-01' });
  assert.ok(min.months > 200, `months ${min.months}`);
  const stuck = project([{ id: 1, balance: 600000, apr: 24, payment_type: 'fixed', monthly_payment: 10000 }], { start: '2026-12-01' });
  assert.equal(stuck.months, null);
  assert.equal(stuck.debts[0].stalled, true);
});

test('0% loan maths, promo ending, and overpaying the highest rate first', () => {
  const loan = project([{ id: 1, balance: 1000000, apr: 0, payment_type: 'fixed', monthly_payment: 50000 }], { start: '2026-12-01' });
  assert.equal(loan.months, 20);
  assert.equal(loan.totalInterest, 0);

  const promo = project([{ id: 1, balance: 500000, apr: 24.9, promo_rate: 0, promo_end: '2027-06-01', payment_type: 'fixed', monthly_payment: 20000 }], { start: '2026-12-01' });
  assert.equal(promo.debts[0].promoEndBalance, 500000 - 5 * 20000); // Jan–May payments made before it ends on 1 June

  const debts = [
    { id: 1, balance: 600000, apr: 24, payment_type: 'fixed', monthly_payment: 20000 },
    { id: 2, balance: 1000000, apr: 6.9, payment_type: 'fixed', monthly_payment: 30000 },
  ];
  const base = project(debts, { start: '2026-12-01' });
  const extra = project(debts, { start: '2026-12-01', extra: 10000 });
  assert.ok(extra.months < base.months);
  assert.ok(extra.totalInterest < base.totalInterest);
  // The card (higher rate) clears first and much sooner with the extra £100.
  assert.ok(extra.debts.find(d => d.id === 1).paidOffMonths < base.debts.find(d => d.id === 1).paidOffMonths - 10);
});

test('debts stored in the database, with balance history and payments from transactions', () => {
  const db = openDb(':memory:');
  insertTransactions(db, [
    { date: '2026-11-15', description: 'EXAMPLE BANK CARD PAYMENT', amount: -18000 },
    { date: '2026-10-15', description: 'EXAMPLE BANK CARD PAYMENT', amount: -19000 },
    { date: '2026-11-15', description: 'TESCO', amount: -5000 },
  ], () => 'Debt');
  const id = saveDebt(db, { name: 'Example card', type: 'card', apr: 24, payment_type: 'fixed', monthly_payment: 20000, match: 'EXAMPLE BANK CARD' });
  recordBalance(db, id, '2026-10-27', 620000);
  recordBalance(db, id, '2026-11-27', 600500);
  recordBalance(db, id, '2026-11-27', 600000); // same-day correction replaces
  const o = debtsOverview(db, { today: '2026-12-03', extra: 5000 });
  assert.equal(o.total, 600000);
  assert.equal(o.debts[0].history.length, 2);
  assert.equal(o.debts[0].payments.length, 2);
  assert.ok(o.planWithExtra.months < o.plan.months);
  closeDebt(db, id);
  assert.equal(debtsOverview(db, { today: '2026-12-03' }).debts.length, 0);
});

test('recommends which debt to target', () => {
  const db = openDb(':memory:');
  const card = saveDebt(db, { name: 'Card', type: 'card', apr: 24, payment_type: 'fixed', monthly_payment: 20000 });
  const loan = saveDebt(db, { name: 'Loan', type: 'loan', apr: 6.9, payment_type: 'fixed', monthly_payment: 30000 });
  const small = saveDebt(db, { name: 'Small 0% card', type: 'card', apr: 24.9, promo_rate: 0, promo_end: '2028-02-01', payment_type: 'fixed', monthly_payment: 6000 });
  recordBalance(db, card, '2026-12-01', 600000);
  recordBalance(db, loan, '2026-12-01', 1000000);
  recordBalance(db, small, '2026-12-01', 150000);
  const o = debtsOverview(db, { today: '2026-12-03', extra: 10000 });
  // Highest rate now is the 24% card; smallest balance is the 0% card.
  assert.equal(o.recommendation.strategy, 'avalanche');
  assert.equal(o.recommendation.targetName, 'Card');
  assert.equal(o.recommendation.alternativeTargetName, 'Small 0% card');
  assert.ok(o.recommendation.saving > 0);
});
