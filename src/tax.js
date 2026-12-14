// UK (England, Wales, NI) income tax and employee National Insurance for
// monthly-paid employees, plus the High Income Child Benefit Charge.
// Only tax years whose figures have been checked are included; payslips
// from other years are stored and shown but not checked.

const SAME = {
  personalAllowance: 12570,
  basicBand: 37700,          // taxable income above the allowance taxed at 20%
  additionalFrom: 125140,    // taxable income (after allowance) taxed at 45% above this
  rates: { basic: 0.20, higher: 0.40, additional: 0.45 },
  ni: { monthlyPT: 1048, monthlyUEL: 4189, main: 0.08, upper: 0.02 },   // category A
  hicbc: { from: 60000, to: 80000, step: 200 },
};

export const TAX_YEARS = {
  '2024/25': { ...SAME, childBenefit: { eldest: 25.60, other: 16.95 } },
  '2025/26': { ...SAME, childBenefit: { eldest: 26.05, other: 17.25 } },
  '2026/27': { ...SAME, childBenefit: { eldest: 27.05, other: 17.90 } },
};

const KNOWN = Object.keys(TAX_YEARS).sort();
// Rules for a tax year. Future years use the latest known rates (thresholds
// are frozen until April 2031); years before the table aren't covered.
export function rulesFor(year) {
  if (Object.hasOwn(TAX_YEARS, year)) return TAX_YEARS[year];
  if (year > KNOWN.at(-1)) return { ...TAX_YEARS[KNOWN.at(-1)], assumed: true };
  return null;
}

// UK tax years run 6 April to 5 April.
export function taxYearOf(date) {
  const [y, m, d] = date.split('-').map(Number);
  const start = (m > 4 || (m === 4 && d >= 6)) ? y : y - 1;
  return `${start}/${String(start + 1).slice(2)}`;
}

const floor2 = x => Math.floor(x * 100 + 1e-6) / 100;   // truncate to pence

/**
 * Parse a tax code. Returns { allowance (annual £, can be negative for K codes),
 * flat (a single rate for BR/D0/D1/NT), month1 (non-cumulative basis) }.
 * "850L/1", "850L M1", "850L W1/M1" and "850L X" all mean month 1.
 */
export function parseTaxCode(raw) {
  if (!raw) return null;
  let code = String(raw).toUpperCase().replace(/\s+/g, ' ').trim();
  let month1 = false;
  const basis = code.match(/^(\S+?)(?:\s*\/\s*1|\s+(?:W1\/?M1|M1|W1|X))$/);
  if (basis) { code = basis[1]; month1 = true; }
  code = code.replace(/^[SC]/, '');                      // Scottish/Welsh prefix (Welsh rates = rUK)
  if (code === 'BR') return { allowance: 0, flat: 0.20, month1 };
  if (code === 'D0') return { allowance: 0, flat: 0.40, month1 };
  if (code === 'D1') return { allowance: 0, flat: 0.45, month1 };
  if (code === 'NT') return { allowance: 0, flat: 0, month1 };
  if (code === '0T') return { allowance: 0, month1 };
  let m = code.match(/^(\d+)[LMNT]$/);
  if (m) return { allowance: Number(m[1]) * 10 + 9, month1 };
  m = code.match(/^K(\d+)$/);
  if (m) return { allowance: -(Number(m[1]) * 10 + 9), month1 };
  return null;
}

/** Monthly tax on a month-1 basis (also right for steady cumulative pay). */
export function monthlyTax(taxable, taxCode, year) {
  const y = rulesFor(year);
  const code = parseTaxCode(taxCode);
  if (!y || !code) return null;
  if (code.flat != null) return floor2(Math.max(0, taxable) * code.flat);
  const freePay = code.allowance / 12;                    // negative for K codes
  const taxed = Math.max(0, Math.floor(taxable - freePay)); // whole pounds
  const basic = y.basicBand / 12, addl = y.additionalFrom / 12;
  const t = Math.min(taxed, basic) * y.rates.basic
    + Math.max(0, Math.min(taxed, addl) - basic) * y.rates.higher
    + Math.max(0, taxed - addl) * y.rates.additional;
  return floor2(t);
}

/** Monthly employee NI, category A. */
export function monthlyNI(niablePay, year) {
  const y = rulesFor(year);
  if (!y) return null;
  const { monthlyPT, monthlyUEL, main, upper } = y.ni;
  const mainPart = Math.max(0, Math.min(niablePay, monthlyUEL) - monthlyPT) * main;
  const upperPart = Math.max(0, niablePay - monthlyUEL) * upper;
  return floor2(mainPart) + floor2(upperPart);
}

/**
 * What a month's payslip should be, in pounds.
 * pensionable/nonPensionable: this month's pay; pensionRate: % of pensionable
 * pay (net-pay arrangement: reduces taxable pay, not NI); preTax: other
 * deductions before tax (e.g. salary sacrifice reduces both: pass as sacrifice).
 */
export function expectedPayslip({ pensionable = 0, nonPensionable = 0, pensionRate = 0, pension, preTax = 0, sacrifice = 0, postTax = 0, taxCode, date }) {
  const year = taxYearOf(date);
  const rules = rulesFor(year);
  if (!rules) return null;
  const gross = Math.round((pensionable + nonPensionable) * 100) / 100;
  const pen = pension ?? Math.round(pensionable * pensionRate) / 100;
  const taxable = Math.round((gross - pen - preTax - sacrifice) * 100) / 100;
  const tax = monthlyTax(taxable, taxCode, year);
  const ni = monthlyNI(gross - sacrifice, year);
  if (tax == null || ni == null) return null;
  const net = Math.round((gross - pen - preTax - sacrifice - tax - ni - postTax) * 100) / 100;
  return { year, gross, pension: pen, taxable, tax, ni, net, assumedRates: !!rules.assumed };
}

/** Child benefit a year for n children. */
export function childBenefitYear(year, children) {
  const y = rulesFor(year);
  if (!y || !children) return 0;
  return Math.round((y.childBenefit.eldest + (children - 1) * y.childBenefit.other) * 52 * 100) / 100;
}

/** High Income Child Benefit Charge: { percent, charge } for an adjusted net income. */
export function hicbc(year, adjustedNetIncome, children) {
  const y = rulesFor(year);
  if (!y) return null;
  const cb = childBenefitYear(year, children);
  const { from, to, step } = y.hicbc;
  const percent = adjustedNetIncome <= from ? 0
    : adjustedNetIncome >= to ? 100
    : Math.min(100, Math.floor((adjustedNetIncome - from) / step));
  return { childBenefit: cb, percent, charge: Math.floor(cb * percent) / 100 };
}

/**
 * Roughly how much extra tax a reduced tax code collects in a year compared
 * with the standard allowance, at the person's marginal rate.
 */
export function codeCollects(year, taxCode, marginalRate = 0.4) {
  const y = rulesFor(year);
  const code = parseTaxCode(taxCode);
  if (!y || !code || code.flat != null) return null;
  const standard = y.personalAllowance + 9;
  return Math.max(0, Math.round((standard - code.allowance) * marginalRate * 100) / 100);
}
