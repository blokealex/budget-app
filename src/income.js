// Income: pay history and payslips per person, checked against the tax rules.
// Everything is stored in the local database. No figures live in the code.
import { expectedPayslip, taxYearOf, TAX_YEARS, hicbc, codeCollects, parseTaxCode } from './tax.js';
import { parseCsvText, parseAmount, parseDate } from './csv.js';

export function setupIncome(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS income_pay (
      id           INTEGER PRIMARY KEY,
      person       TEXT NOT NULL,
      employer     TEXT,
      from_date    TEXT NOT NULL,          -- YYYY-MM-DD
      salary       INTEGER NOT NULL,       -- pence a year, pensionable (full-time equivalent)
      allowance    INTEGER NOT NULL DEFAULT 0, -- pence a year, not pensionable (e.g. market pay)
      factor       REAL NOT NULL DEFAULT 1,    -- share actually paid, e.g. term-time/part-time
      pension_rate REAL,                   -- % of pensionable pay
      tax_code     TEXT,
      note         TEXT
    );
    CREATE TABLE IF NOT EXISTS income_payslips (
      id              INTEGER PRIMARY KEY,
      person          TEXT NOT NULL,
      employer        TEXT,
      pay_date        TEXT NOT NULL,       -- YYYY-MM-DD
      tax_code        TEXT,
      pensionable     INTEGER,             -- pence; payments that count for pension
      non_pensionable INTEGER,             -- pence; other payments (allowances, bonus…)
      pension         INTEGER,             -- pence; employee pension (net-pay arrangement)
      pre_tax         INTEGER,             -- pence; other deductions before tax
      tax             INTEGER,
      ni              INTEGER,
      post_tax        INTEGER,             -- pence; other deductions after tax
      net             INTEGER,
      label           TEXT,
      created_at      TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS income_settings (key TEXT PRIMARY KEY, value TEXT);
  `);
}

const P = v => v === '' || v == null || Number.isNaN(Number(v)) ? null : Math.round(Number(v) * 100);
const N = v => v === '' || v == null || Number.isNaN(Number(v)) ? null : Number(v);
const pounds = p => p == null ? null : p / 100;

// ---- Writes ----------------------------------------------------------------

export function savePayChange(db, b) {
  if (!b.person?.trim()) throw new Error('Person required');
  if (!b.from_date) throw new Error('Date required');
  const salary = P(b.salary);
  if (salary == null) throw new Error('Salary required');
  const vals = [b.person.trim(), b.employer?.trim() || null, b.from_date, salary, P(b.allowance) ?? 0,
    N(b.factor) ?? 1, N(b.pension_rate), b.tax_code?.trim() || null, b.note?.trim() || null];
  if (b.id) {
    db.prepare(`UPDATE income_pay SET person=?, employer=?, from_date=?, salary=?, allowance=?, factor=?, pension_rate=?, tax_code=?, note=? WHERE id=?`).run(...vals, Number(b.id));
    return Number(b.id);
  }
  return Number(db.prepare(`INSERT INTO income_pay (person, employer, from_date, salary, allowance, factor, pension_rate, tax_code, note)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(...vals).lastInsertRowid);
}

const SLIP_FIELDS = ['pensionable', 'non_pensionable', 'pension', 'pre_tax', 'tax', 'ni', 'post_tax', 'net'];

export function savePayslip(db, b) {
  if (!b.person?.trim()) throw new Error('Person required');
  if (!b.pay_date) throw new Error('Pay date required');
  const money = SLIP_FIELDS.map(f => P(b[f]));
  if (money[7] == null) throw new Error('Net pay required');
  const vals = [b.person.trim(), b.employer?.trim() || null, b.pay_date, b.tax_code?.trim() || null, ...money, b.label?.trim() || null];
  if (b.id) {
    db.prepare(`UPDATE income_payslips SET person=?, employer=?, pay_date=?, tax_code=?, ${SLIP_FIELDS.map(f => `${f}=?`).join(', ')}, label=? WHERE id=?`).run(...vals, Number(b.id));
    return Number(b.id);
  }
  return Number(db.prepare(`INSERT INTO income_payslips (person, employer, pay_date, tax_code, ${SLIP_FIELDS.join(', ')}, label)
    VALUES (?, ?, ?, ?, ${SLIP_FIELDS.map(() => '?').join(', ')}, ?)`).run(...vals).lastInsertRowid);
}

export const deletePayChange = (db, id) => db.prepare('DELETE FROM income_pay WHERE id = ?').run(Number(id));
export const deletePayslip = (db, id) => db.prepare('DELETE FROM income_payslips WHERE id = ?').run(Number(id));

export function setSetting(db, key, value) {
  db.prepare('INSERT INTO income_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(value));
}
const getSetting = (db, key, dflt) => db.prepare('SELECT value FROM income_settings WHERE key = ?').get(key)?.value ?? dflt;

// ---- Import ----------------------------------------------------------------
// CSV with a header row. Each row is either a pay change or a payslip:
//   type,person,employer,date,salary,allowance,factor,pension_rate,tax_code,
//   pensionable,non_pensionable,pension,pre_tax,tax,ni,post_tax,net,label
// type = "pay" (salary from a date) or "payslip". Amounts in pounds.
// Re-importing the same file adds nothing twice.
export const IMPORT_COLUMNS = ['type', 'person', 'employer', 'date', 'salary', 'allowance', 'factor', 'pension_rate', 'tax_code',
  'pensionable', 'non_pensionable', 'pension', 'pre_tax', 'tax', 'ni', 'post_tax', 'net', 'label'];

export function importIncomeCsv(db, text) {
  const rows = parseCsvText(text);
  if (rows.length < 2) throw new Error('The file has no rows.');
  const head = rows[0].map(h => h.trim().toLowerCase());
  const col = name => head.indexOf(name);
  for (const need of ['type', 'person', 'date']) if (col(need) === -1) throw new Error(`Missing column "${need}"`);
  const get = (r, name) => { const i = col(name); return i === -1 ? '' : (r[i] ?? '').trim(); };
  const money = (r, name) => { const p = parseAmount(get(r, name)); return p == null ? '' : p / 100; };

  const payExists = db.prepare('SELECT 1 FROM income_pay WHERE person = ? AND from_date = ? AND salary = ?');
  const slipExists = db.prepare('SELECT 1 FROM income_payslips WHERE person = ? AND pay_date = ? AND net IS ?');
  let pay = 0, payslips = 0, skipped = 0;
  const problems = [];
  db.exec('BEGIN');
  try {
    rows.slice(1).forEach((r, i) => {
      const type = get(r, 'type').toLowerCase();
      const date = parseDate(get(r, 'date'));
      const person = get(r, 'person');
      if (!type && !person) return;
      if (!date || !person) { problems.push(`Line ${i + 2}: needs a person and a date`); return; }
      if (type === 'pay') {
        const salary = money(r, 'salary');
        if (salary === '') { problems.push(`Line ${i + 2}: pay row needs a salary`); return; }
        if (payExists.get(person, date, Math.round(salary * 100))) { skipped++; return; }
        savePayChange(db, { person, employer: get(r, 'employer'), from_date: date, salary, allowance: money(r, 'allowance'),
          factor: get(r, 'factor'), pension_rate: get(r, 'pension_rate'), tax_code: get(r, 'tax_code'), note: get(r, 'label') });
        pay++;
      } else if (type === 'payslip') {
        const net = money(r, 'net');
        if (net === '') { problems.push(`Line ${i + 2}: payslip needs net pay`); return; }
        if (slipExists.get(person, date, Math.round(net * 100))) { skipped++; return; }
        const b = { person, employer: get(r, 'employer'), pay_date: date, tax_code: get(r, 'tax_code'), label: get(r, 'label') };
        for (const f of SLIP_FIELDS) b[f] = money(r, f);
        savePayslip(db, b);
        payslips++;
      } else problems.push(`Line ${i + 2}: type should be "pay" or "payslip"`);
    });
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return { pay, payslips, skipped, problems };
}

// ---- Read model ------------------------------------------------------------

const ym = d => d.slice(0, 7);
function addMonths(ymStr, n) {
  let [y, m] = ymStr.split('-').map(Number);
  m += n; while (m > 12) { m -= 12; y++; } while (m < 1) { m += 12; y--; }
  return `${y}-${String(m).padStart(2, '0')}`;
}
// Last working day (Mon–Fri) of a month, ignoring bank holidays.
function lastWorkingDay(ymStr) {
  const [y, m] = ymStr.split('-').map(Number);
  const d = new Date(Date.UTC(y, m, 0));
  while (d.getUTCDay() === 0 || d.getUTCDay() === 6) d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

function rateOn(rates, date) {
  let r = null;
  for (const x of rates) if (x.from_date <= date) r = x;
  return r;
}

// What a month's pay should look like from a pay rate (pounds).
function monthFromRate(rate, date, taxCodeOverride) {
  const pensionable = rate.salary * rate.factor / 100 / 12;
  const nonPensionable = rate.allowance * rate.factor / 100 / 12;
  const taxCode = taxCodeOverride || rate.tax_code || '1257L';
  const e = expectedPayslip({ pensionable: Math.round(pensionable * 100) / 100, nonPensionable: Math.round(nonPensionable * 100) / 100,
    pensionRate: rate.pension_rate ?? 0, taxCode, date });
  return { pensionable, nonPensionable, taxCode, expected: e };
}

function checkPayslip(s) {
  if (s.pensionable == null || s.tax == null || s.ni == null || !s.tax_code || !parseTaxCode(s.tax_code)) return { status: 'none', reason: 'Not enough detail to check' };
  if (!Object.hasOwn(TAX_YEARS, taxYearOf(s.pay_date))) return { status: 'none', reason: 'Only tax years 2024/25 to 2026/27 are checked' };
  const e = expectedPayslip({
    pensionable: pounds(s.pensionable), nonPensionable: pounds(s.non_pensionable ?? 0), pension: pounds(s.pension ?? 0),
    preTax: pounds(s.pre_tax ?? 0), postTax: pounds(s.post_tax ?? 0), taxCode: s.tax_code, date: s.pay_date,
  });
  if (!e) return { status: 'none', reason: 'Can\'t check this tax code' };
  const diff = { tax: Math.round(s.tax - e.tax * 100), ni: Math.round(s.ni - e.ni * 100), net: Math.round(s.net - e.net * 100) };
  const ok = Math.abs(diff.tax) <= 100 && Math.abs(diff.ni) <= 100;
  return { status: ok ? 'ok' : 'check', expected: { tax: Math.round(e.tax * 100), ni: Math.round(e.ni * 100), net: Math.round(e.net * 100) }, diff };
}

export function incomeOverview(db, { today = new Date().toISOString().slice(0, 10), whatIf = null } = {}) {
  const rates = db.prepare('SELECT * FROM income_pay ORDER BY person, from_date, id').all();
  const slips = db.prepare('SELECT * FROM income_payslips ORDER BY pay_date DESC, id DESC').all();
  const people = [...new Set([...rates.map(r => r.person), ...slips.map(s => s.person)])].sort();
  const children = Number(getSetting(db, 'children', '0')) || 0;
  const year = taxYearOf(today);
  const yearStart = `${year.slice(0, 4)}-04-06`;

  // Salary payments into the bank (for matching payslips).
  const bankIn = db.prepare(`SELECT date, description, amount FROM live WHERE amount > 0 AND date BETWEEN ? AND ?`);

  const byPerson = people.map(person => {
    const pr = rates.filter(r => r.person === person);
    const history = pr.map((r, i) => {
      const prev = pr[i - 1];
      const total = Math.round((r.salary + r.allowance) * r.factor);
      const prevTotal = prev ? Math.round((prev.salary + prev.allowance) * prev.factor) : null;
      return { ...r, total, change: prevTotal ? total - prevTotal : null, changePct: prevTotal ? (total / prevTotal - 1) * 100 : null,
        salaryChangePct: prev ? (r.salary / prev.salary - 1) * 100 : null };
    });
    const current = rateOn(pr, today);
    const ps = slips.filter(s => s.person === person).map(s => {
      const window = [addDays(s.pay_date, -5), addDays(s.pay_date, 5)];
      const hit = bankIn.all(...window).find(t => t.amount === s.net);
      return { ...s, check: checkPayslip(s), bank: hit ? { date: hit.date, description: hit.description } : null };
    });
    const latestSlip = ps[0] ?? null;
    const currentMonth = current ? monthFromRate(current, today, latestSlip?.tax_code) : null;

    // Adjusted net income for this tax year: real payslips where we have them,
    // otherwise an estimate from the pay rate in force that month.
    const months = [];
    for (let i = 0; i < 12; i++) {
      const m = addMonths(`${year.slice(0, 4)}-04`, i);
      const slip = ps.find(s => ym(s.pay_date) === m && s.pay_date >= yearStart);
      if (slip && slip.pensionable != null) {
        months.push({ month: m, source: 'payslip', taxable: (slip.pensionable + (slip.non_pensionable ?? 0) - (slip.pension ?? 0) - (slip.pre_tax ?? 0)) / 100 });
      } else {
        const r = rateOn(pr, lastWorkingDay(m));
        if (!r) { months.push({ month: m, source: 'none', taxable: 0 }); continue; }
        const mr = monthFromRate(r, lastWorkingDay(m));
        months.push({ month: m, source: 'estimate', taxable: mr.expected ? mr.expected.taxable : (mr.pensionable + mr.nonPensionable) });
      }
    }
    const ani = Math.round(months.reduce((n, x) => n + x.taxable, 0) * 100) / 100;

    return {
      person, history, current, payslips: ps,
      currentMonthly: currentMonth?.expected ?? null,
      currentTaxCode: currentMonth?.taxCode ?? null,
      latestSlip,
      ani, aniMonths: months,
      taxThisYear: ps.filter(s => s.pay_date >= yearStart && s.pay_date <= today).reduce((n, s) => n + (s.tax ?? 0) + (s.ni ?? 0), 0),
    };
  });

  // Child benefit charge: falls on the higher earner.
  let cb = null;
  if (children > 0 && byPerson.length && Object.hasOwn(TAX_YEARS, year)) {
    const higher = [...byPerson].sort((a, b) => b.ani - a.ani)[0];
    const h = hicbc(year, higher.ani, children);
    const collects = higher.currentTaxCode ? codeCollects(year, higher.currentTaxCode) : null;
    cb = { year, children, person: higher.person, ani: higher.ani, ...h, taxCode: higher.currentTaxCode, collects,
      gap: collects == null ? null : Math.round((collects - h.charge) * 100) / 100,
      estimatedMonths: higher.aniMonths.filter(m => m.source === 'estimate').length };
  }

  // Pay-rise "what if": new salary (pounds, full-time equivalent) from a date.
  let what = null;
  if (whatIf?.person && whatIf.salary) {
    const p = byPerson.find(x => x.person === whatIf.person);
    if (p?.current) {
      const from = whatIf.from || today;
      const nowM = monthFromRate(p.current, from, p.currentTaxCode);
      const newRate = { ...p.current, salary: Math.round(Number(whatIf.salary) * 100), allowance: whatIf.allowance != null && whatIf.allowance !== '' ? Math.round(Number(whatIf.allowance) * 100) : p.current.allowance };
      const newM = monthFromRate(newRate, from, p.currentTaxCode);
      if (nowM.expected && newM.expected) {
        const y2 = taxYearOf(from);
        const aniNew = Math.round(newM.expected.taxable * 12 * 100) / 100;
        const aniNow = Math.round(nowM.expected.taxable * 12 * 100) / 100;
        const cbNow = children ? hicbc(y2, aniNow, children) : null;
        const cbNew = children ? hicbc(y2, aniNew, children) : null;
        what = {
          person: p.person, from, salary: newRate.salary, allowance: newRate.allowance,
          grossNow: nowM.expected.gross, grossNew: newM.expected.gross,
          netNow: nowM.expected.net, netNew: newM.expected.net,
          netChangeMonth: Math.round((newM.expected.net - nowM.expected.net) * 100) / 100,
          grossChangeYear: Math.round(((newRate.salary + newRate.allowance) - (p.current.salary + p.current.allowance)) * p.current.factor) / 100,
          netChangeYear: Math.round((newM.expected.net - nowM.expected.net) * 12 * 100) / 100,
          keepPerPound: newM.expected.gross > nowM.expected.gross ? (newM.expected.net - nowM.expected.net) / (newM.expected.gross - nowM.expected.gross) : null,
          cbChargeNow: cbNow?.charge ?? null, cbChargeNew: cbNew?.charge ?? null,
          pensionNew: newM.expected.pension, pensionNow: nowM.expected.pension,
          assumedRates: newM.expected.assumedRates,
          note: 'Uses the current tax code; a pay rise can change the child benefit charge and your code.',
        };
      }
    }
  }

  // Household totals.
  const latestNet = byPerson.reduce((n, p) => n + (p.latestSlip?.net ?? (p.currentMonthly ? Math.round(p.currentMonthly.net * 100) : 0)), 0);
  const annualNow = byPerson.reduce((n, p) => n + (p.current ? Math.round((p.current.salary + p.current.allowance) * p.current.factor) : 0), 0);
  const yearAgo = addDays(today, -365);
  const annualYearAgo = byPerson.reduce((n, p) => {
    const r = rateOn(p.history, yearAgo);
    return n + (r ? Math.round((r.salary + r.allowance) * r.factor) : 0);
  }, 0);

  return {
    today, year, children, people, byPerson, childBenefitCharge: cb, whatIf: what,
    household: {
      latestNet, annualNow, annualYearAgo,
      changeYear: annualYearAgo ? annualNow - annualYearAgo : null,
      changeYearPct: annualYearAgo ? (annualNow / annualYearAgo - 1) * 100 : null,
      taxThisYear: byPerson.reduce((n, p) => n + p.taxThisYear, 0),
    },
    importColumns: IMPORT_COLUMNS,
  };
}

function addDays(iso, n) {
  const d = new Date(iso + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

// ---- Working out pay from take-home ------------------------------------------

/**
 * Monthly gross (pounds) that gives this take-home, by searching the tax rules.
 * Assumes all pay is pensionable unless allowanceMonthly is given.
 */
export function grossFromNet(net, { pensionRate = 0, taxCode = '1257L', date, allowanceMonthly = 0 }) {
  const netFor = p => expectedPayslip({ pensionable: p, nonPensionable: allowanceMonthly, pensionRate, taxCode, date })?.net;
  if (netFor(net) == null) return null;
  let lo = 0, hi = Math.max(net * 3, 1000);
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2;
    if (netFor(mid) < net) lo = mid; else hi = mid;
  }
  const pensionable = Math.round(hi * 100) / 100;
  const e = expectedPayslip({ pensionable, nonPensionable: allowanceMonthly, pensionRate, taxCode, date });
  return { pensionable, ...e };
}

/** Regular incoming payments (e.g. salaries): paid most months at a similar day. */
export function regularIncome(db, { minAmount = 50000 } = {}) {
  const rows = db.prepare(`SELECT date, description, amount FROM live WHERE amount >= ? ORDER BY date`).all(minAmount);
  const groups = new Map();
  for (const r of rows) {
    const key = r.description.toUpperCase().replace(/[^A-Z&' ]/g, ' ').split(/\s+/).filter(Boolean).slice(0, 3).join(' ');
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  const out = [];
  for (const [key, txs] of groups) {
    const months = new Set(txs.map(t => t.date.slice(0, 7)));
    if (months.size < 3) continue;
    const days = txs.map(t => Number(t.date.slice(8, 10))).sort((a, b) => a - b);
    const last = txs.at(-1);
    out.push({ key, name: last.description, day: days[Math.floor(days.length / 2)], months: months.size,
      latest: { date: last.date, amount: last.amount },
      recent: txs.slice(-6).reverse().map(t => ({ date: t.date, amount: t.amount })) });
  }
  return out.sort((a, b) => b.latest.amount - a.latest.amount);
}
