import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseTaxCode, expectedPayslip, monthlyTax, monthlyNI, taxYearOf, hicbc, childBenefitYear, codeCollects } from '../src/tax.js';

// All figures are made up. Expected values come from a separate calculation.

test('tax codes', () => {
  assert.deepEqual(parseTaxCode('1257L'), { allowance: 12579, month1: false });
  assert.deepEqual(parseTaxCode('850L/1'), { allowance: 8509, month1: true });
  assert.deepEqual(parseTaxCode('850L M1'), { allowance: 8509, month1: true });
  assert.deepEqual(parseTaxCode('850L W1/M1'), { allowance: 8509, month1: true });
  assert.deepEqual(parseTaxCode('K100'), { allowance: -1009, month1: false });
  assert.deepEqual(parseTaxCode('BR'), { allowance: 0, flat: 0.2, month1: false });
  assert.deepEqual(parseTaxCode('C1257L'), { allowance: 12579, month1: false });
  assert.equal(parseTaxCode('nonsense'), null);
});

test('tax years start on 6 April', () => {
  assert.equal(taxYearOf('2026-04-05'), '2025/26');
  assert.equal(taxYearOf('2026-04-06'), '2026/27');
  assert.equal(taxYearOf('2027-03-31'), '2026/27');
});

test('basic-rate payslip', () => {
  const e = expectedPayslip({ pensionable: 4000, pensionRate: 5, taxCode: '1257L', date: '2026-06-30' });
  assert.deepEqual(e, { year: '2026/27', gross: 4000, pension: 200, taxable: 3800, tax: 550.2, ni: 236.16, net: 3013.64, assumedRates: false });
});

test('higher-rate payslip with a K code and a non-pensionable allowance', () => {
  const e = expectedPayslip({ pensionable: 9000, nonPensionable: 500, pensionRate: 6, taxCode: 'K100', date: '2026-06-30' });
  assert.equal(e.pension, 540);
  assert.equal(e.tax, 2989.26);
  assert.equal(e.ni, 357.5);
  assert.equal(e.net, 5613.24);
});

test('additional rate and flat codes', () => {
  assert.equal(monthlyTax(15000, '0T', '2026/27'), 5600.25);
  assert.equal(monthlyNI(15000, '2026/27'), 467.5);
  assert.equal(monthlyTax(1000, 'BR', '2026/27'), 200);
  assert.equal(monthlyTax(1000, 'NT', '2026/27'), 0);
  assert.equal(expectedPayslip({ pensionable: 3000, taxCode: '1257L', date: '2019-06-30' }), null); // year not covered
  assert.equal(expectedPayslip({ pensionable: 4000, pensionRate: 5, taxCode: '1257L', date: '2027-06-30' }).assumedRates, true); // future: latest rates
});

test('child benefit charge', () => {
  assert.equal(childBenefitYear('2026/27', 2), 2337.4);
  assert.deepEqual(hicbc('2026/27', 59000, 2), { childBenefit: 2337.4, percent: 0, charge: 0 });
  assert.deepEqual(hicbc('2026/27', 65100, 1), { childBenefit: 1406.6, percent: 25, charge: 351.65 });
  assert.deepEqual(hicbc('2026/27', 85000, 3), { childBenefit: 3268.2, percent: 100, charge: 3268.2 });
  assert.equal(codeCollects('2026/27', '1007L'), 1000);   // £2,500 less allowance at 40%
});
