import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, insertTransactions } from '../src/db.js';
import { savePayChange, savePayslip, importIncomeCsv, incomeOverview, setSetting } from '../src/income.js';

// Two made-up people. All figures invented.

function setup() {
  const db = openDb(':memory:');
  savePayChange(db, { person: 'Sam', employer: 'Acme', from_date: '2024-04-01', salary: 60000, pension_rate: 5, tax_code: '1257L' });
  savePayChange(db, { person: 'Sam', employer: 'Acme', from_date: '2025-08-01', salary: 63000, pension_rate: 5, tax_code: '1257L' });
  savePayChange(db, { person: 'Sam', employer: 'Bigco', from_date: '2026-05-01', salary: 72000, allowance: 2400, pension_rate: 6, tax_code: '1007L' });
  savePayChange(db, { person: 'Jo', employer: 'School', from_date: '2025-09-01', salary: 30000, factor: 0.6, pension_rate: 5 });
  return db;
}

test('pay history with rises, part-time factor and allowance', () => {
  const o = incomeOverview(setup(), { today: '2026-12-10' });
  const sam = o.byPerson.find(p => p.person === 'Sam');
  assert.equal(sam.history.length, 3);
  assert.equal(sam.history[1].salaryChangePct.toFixed(2), '5.00');
  assert.equal(sam.history[2].total, 7440000);           // £72,000 + £2,400
  const jo = o.byPerson.find(p => p.person === 'Jo');
  assert.equal(jo.current.factor, 0.6);
  assert.equal(o.household.annualNow, 7440000 + 1800000); // Jo: £30,000 × 0.6
  assert.equal(o.household.annualYearAgo, 6300000 + 1800000);
});

test('payslips are checked against the rules and matched to the bank', () => {
  const db = setup();
  // Correct payslip: £6,000 pensionable + £200 allowance, 6% pension, 1007L.
  // Separate calculation: pension 360, taxable 5840, tax 1371.66, NI 291.50, net 4176.84
  savePayslip(db, { person: 'Sam', pay_date: '2026-11-30', tax_code: '1007L', pensionable: 6000, non_pensionable: 200, pension: 360, tax: 1371.66, ni: 291.50, net: 4176.84 });
  // Wrong tax (£50 too much).
  savePayslip(db, { person: 'Sam', pay_date: '2026-10-30', tax_code: '1007L', pensionable: 6000, non_pensionable: 200, pension: 360, tax: 1421.66, ni: 291.50, net: 4126.84 });
  // Old payslip: kept but not checked.
  savePayslip(db, { person: 'Sam', pay_date: '2019-06-28', tax_code: '1250L', pensionable: 3000, pension: 150, tax: 400, ni: 250, net: 2200 });
  insertTransactions(db, [{ date: '2026-11-30', description: 'BIGCO SALARY', amount: 417684 }], () => 'Income');
  const sam = incomeOverview(db, { today: '2026-12-10' }).byPerson.find(p => p.person === 'Sam');
  const [nov, oct, old] = sam.payslips;
  assert.equal(nov.check.status, 'ok');
  assert.equal(nov.bank.description, 'BIGCO SALARY');
  assert.equal(oct.check.status, 'check');
  assert.equal(oct.check.diff.tax, 5000);
  assert.equal(oct.bank, null);
  assert.equal(old.check.status, 'none');
});

test('child benefit charge falls on the higher earner, with what the code collects', () => {
  const db = setup();
  setSetting(db, 'children', 2);
  const cb = incomeOverview(db, { today: '2026-12-10' }).childBenefitCharge;
  assert.equal(cb.person, 'Sam');
  assert.equal(cb.year, '2026/27');
  // Apr at £63,000 (5%), May–Mar at £72,000 + £2,400 (6%): taxable ≈ 4,987.50 + 11 × 5,840 = 69,227.50
  assert.equal(cb.ani, 69227.5);
  assert.equal(cb.percent, 46);
  assert.equal(cb.charge, Math.floor(2337.4 * 46) / 100);
  assert.equal(cb.collects, 1000);   // 1007L is £2,500 below the standard allowance, at 40%
});

test('pay rise what-if', () => {
  const w = incomeOverview(setup(), { today: '2026-12-10', whatIf: { person: 'Sam', salary: 80000, from: '2027-07-01' } }).whatIf;
  assert.equal(w.grossChangeYear, 8000);
  assert.ok(w.netChangeMonth > 0 && w.netChangeMonth < 666.67 * 0.6, `kept ${w.netChangeMonth}`); // 40% tax + 2% NI + 6% pension
  assert.ok(Math.abs(w.keepPerPound - 0.544) < 0.001, `keep ${w.keepPerPound}`);   // 1 − 0.06 − 0.94×0.40 − 0.02 = 0.544
});

test('import from CSV, and re-importing adds nothing', () => {
  const db = openDb(':memory:');
  const csv = [
    'type,person,employer,date,salary,allowance,factor,pension_rate,tax_code,pensionable,non_pensionable,pension,pre_tax,tax,ni,post_tax,net,label',
    'pay,Sam,Oldco,2019-01-01,"40,000",,,5,1250L,,,,,,,,,started',
    'pay,Jo,School,2023-09-01,25000,,0.6,5,,,,,,,,,,',
    'payslip,Sam,Oldco,2019-03-29,,,,,1250L,3333.33,,166.67,,450.00,300.00,,2416.66,2019 Q1 ACT',
    'payslip,Sam,Oldco,2019-04,,,,,,,,,,,,,2400.00,missing day → 1st',
    'oops,Sam,,2019-05-01,,,,,,,,,,,,,,',
  ].join('\n');
  const r = importIncomeCsv(db, csv);
  assert.deepEqual({ pay: r.pay, payslips: r.payslips, skipped: r.skipped }, { pay: 2, payslips: 1, skipped: 0 });
  assert.equal(r.problems.length, 2);  // bad month-only date and bad type
  assert.deepEqual(importIncomeCsv(db, csv).skipped, 3);
  const o = incomeOverview(db, { today: '2026-12-10' });
  assert.deepEqual(o.people, ['Jo', 'Sam']);
});

test('work out pay from take-home, and find regular incoming payments', async () => {
  const { grossFromNet, regularIncome } = await import('../src/income.js');
  // Round trip: the gross found gives back exactly the take-home.
  const g = grossFromNet(2000, { pensionRate: 5, taxCode: '1257L', date: '2026-11-15' });
  assert.equal(g.net, 2000);
  assert.ok(Math.abs(g.pensionable - 2509.37) < 0.02, `${g.pensionable}`);
  const db = openDb(':memory:');
  const tx = [];
  for (const m of ['2026-07', '2026-08', '2026-09', '2026-10', '2026-11']) {
    tx.push({ date: `${m}-15`, description: 'SCHOOL TRUST PAYROLL', amount: 200000 });
    tx.push({ date: `${m}-28`, description: 'BIGCO SALARY', amount: 417684 });
  }
  tx.push({ date: '2026-11-03', description: 'REFUND SHOP', amount: 60000 });
  insertTransactions(db, tx, () => 'Income');
  const r = regularIncome(db);
  assert.deepEqual(r.map(x => [x.key, x.day]), [['BIGCO SALARY', 28], ['SCHOOL TRUST PAYROLL', 15]]);
});
