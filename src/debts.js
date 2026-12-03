// Debt tracker: loans and credit cards, balance history, payoff projections.
// Everything is stored in the local database. No figures live in the code.

export function setupDebts(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS debts (
      id              INTEGER PRIMARY KEY,
      name            TEXT NOT NULL,
      type            TEXT NOT NULL CHECK (type IN ('card', 'loan')),
      apr             REAL,                 -- % a year, e.g. 25.6
      promo_rate      REAL,                 -- % a year while a promo lasts (usually 0)
      promo_end       TEXT,                 -- YYYY-MM-DD
      payment_type    TEXT NOT NULL DEFAULT 'fixed' CHECK (payment_type IN ('fixed', 'minimum')),
      monthly_payment INTEGER,              -- pence
      end_date        TEXT,                 -- loans: final payment date, if known
      match           TEXT,                 -- text that identifies its payments in your bank transactions
      notes           TEXT,
      closed_at       TEXT
    );
    CREATE TABLE IF NOT EXISTS debt_balances (
      id      INTEGER PRIMARY KEY,
      debt_id INTEGER NOT NULL REFERENCES debts(id),
      date    TEXT NOT NULL,                -- YYYY-MM-DD
      balance INTEGER NOT NULL              -- pence owed
    );
    CREATE INDEX IF NOT EXISTS idx_debt_bal ON debt_balances(debt_id, date);
  `);
}

const FIELDS = ['name', 'type', 'apr', 'promo_rate', 'promo_end', 'payment_type', 'monthly_payment', 'end_date', 'match', 'notes'];

export function saveDebt(db, d) {
  const vals = FIELDS.map(f => d[f] === '' || d[f] === undefined ? null : d[f]);
  if (!vals[0]) throw new Error('Name required');
  if (!['card', 'loan'].includes(vals[1])) throw new Error('Type must be card or loan');
  if (d.id) {
    db.prepare(`UPDATE debts SET ${FIELDS.map(f => `${f} = ?`).join(', ')} WHERE id = ?`).run(...vals, d.id);
    return d.id;
  }
  const r = db.prepare(`INSERT INTO debts (${FIELDS.join(', ')}) VALUES (${FIELDS.map(() => '?').join(', ')})`).run(...vals);
  return Number(r.lastInsertRowid);
}

export function recordBalance(db, debtId, date, balance) {
  // One balance per debt per day: a correction replaces that day's figure.
  db.prepare('DELETE FROM debt_balances WHERE debt_id = ? AND date = ?').run(debtId, date);
  db.prepare('INSERT INTO debt_balances (debt_id, date, balance) VALUES (?, ?, ?)').run(debtId, date, balance);
}

export const closeDebt = (db, id) => db.prepare("UPDATE debts SET closed_at = datetime('now') WHERE id = ?").run(id);
export const reopenDebt = (db, id) => db.prepare('UPDATE debts SET closed_at = NULL WHERE id = ?').run(id);

// ---- Projection -----------------------------------------------------------

const addMonths = (iso, n) => {
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1 + n, Math.min(d, 28)));
  return dt.toISOString().slice(0, 10);
};

// Rough UK credit card minimum: interest + 1% of the balance, at least £25
// (or the whole balance if less). Real terms vary by card.
const minimumPayment = (balance, interest) => Math.min(balance + interest, Math.max(Math.round(interest + balance * 0.01), 2500));

function rateFor(debt, date) {
  if (debt.promo_end && date < debt.promo_end && debt.promo_rate != null) return debt.promo_rate;
  return debt.apr ?? 0;
}

/**
 * Month-by-month projection of every open debt from its latest balance.
 * extra (pence a month) goes to the debt with the highest current interest
 * rate ("avalanche"); when a debt is paid off, its payment rolls on to the next.
 */
export function project(debts, { extra = 0, rollover = extra > 0, strategy = 'avalanche', start, maxMonths = 600 } = {}) {
  start ??= new Date().toISOString().slice(0, 10);
  const live = debts.filter(d => d.balance > 0).map(d => ({
    ...d, bal: d.balance, interestPaid: 0, paidOffMonth: null, promoEndBalance: null, stalled: false, lastDue: 0,
  }));
  let month = 0, freed = 0, firstTarget = null;
  const timeline = [{ date: start, total: live.reduce((n, d) => n + d.bal, 0) }];
  const paidOff = d => { d.paidOffMonth = month; if (rollover) freed += d.payment_type === 'minimum' ? d.lastDue : (d.monthly_payment ?? 0); };

  while (live.some(d => d.bal > 0) && month < maxMonths) {
    month++;
    const date = addMonths(start, month);
    let pool = extra + freed;
    // What's still owed on the day a 0% deal ends (before full interest kicks in).
    for (const d of live) if (d.promo_end && d.promoEndBalance == null && date >= d.promo_end) d.promoEndBalance = Math.max(0, d.bal);
    for (const d of live) {
      if (d.bal <= 0) continue;
      const interest = Math.round(d.bal * rateFor(d, date) / 100 / 12);
      d.interestPaid += interest;
      const due = d.payment_type === 'minimum' ? minimumPayment(d.bal, interest) : (d.monthly_payment ?? 0);
      d.lastDue = due;
      d.bal += interest;
      const pay = Math.min(d.bal, due);
      d.bal -= pay;
      if (pay <= interest && d.bal > 0) d.stalled = true; // payment doesn't cover the interest
      if (d.bal <= 0) paidOff(d);
    }
    // Overpayment (plus freed-up payments): avalanche = highest current rate first,
    // snowball = smallest balance first.
    const order = live.filter(d => d.bal > 0).sort(strategy === 'snowball'
      ? (a, b) => a.bal - b.bal
      : (a, b) => rateFor(b, date) - rateFor(a, date) || a.bal - b.bal);
    if (month === 1) firstTarget = order[0]?.id ?? null;
    for (const d of order) {
      if (pool <= 0) break;
      const p = Math.min(pool, d.bal);
      d.bal -= p; pool -= p;
      if (d.bal <= 0) paidOff(d);
    }
    timeline.push({ date, total: live.reduce((n, d) => n + Math.max(0, d.bal), 0) });
  }

  const finished = live.every(d => d.bal <= 0);
  return {
    months: finished ? month : null,
    debtFreeDate: finished ? addMonths(start, month) : null,
    totalInterest: live.reduce((n, d) => n + d.interestPaid, 0),
    firstTarget,
    timeline,
    debts: live.map(d => ({
      id: d.id,
      paidOffMonths: d.paidOffMonth,
      paidOffDate: d.paidOffMonth ? addMonths(start, d.paidOffMonth) : null,
      interest: d.interestPaid,
      promoEndBalance: d.promoEndBalance,
      stalled: d.stalled && !d.paidOffMonth,
    })),
  };
}

// ---- Read model for the Debts tab ------------------------------------------

export function debtsOverview(db, { extra = 0, today = new Date().toISOString().slice(0, 10) } = {}) {
  const debts = db.prepare('SELECT * FROM debts WHERE closed_at IS NULL ORDER BY id').all();
  const hist = db.prepare('SELECT date, balance FROM debt_balances WHERE debt_id = ? ORDER BY date');
  const since = addMonths(today, -6);
  const paymentsFor = db.prepare(`SELECT date, description, amount FROM live
    WHERE amount < 0 AND date >= ? AND instr(upper(description), upper(?)) > 0 ORDER BY date DESC`);

  const rows = debts.map(d => {
    const history = hist.all(d.id);
    const latest = history.at(-1) ?? null;
    const payments = d.match ? paymentsFor.all(since, d.match).map(p => ({ ...p, amount: -p.amount })) : [];
    return { ...d, history, balance: latest?.balance ?? 0, balanceDate: latest?.date ?? null, payments };
  });

  const base = project(rows, { start: today });
  const withExtra = extra > 0 ? project(rows, { extra, start: today }) : null;
  const byId = p => Object.fromEntries(p.debts.map(x => [x.id, x]));
  const baseById = byId(base);

  // Which debt should extra money go to? Try both approaches with the extra
  // amount (or £50 a month if none is set) and recommend whichever costs less.
  const trial = extra > 0 ? extra : 5000;
  const strategies = rows.some(d => d.balance > 0) ? ['avalanche', 'snowball'].map(strategy => {
    const p = project(rows, { extra: trial, start: today, strategy });
    return { strategy, target: p.firstTarget, months: p.months, debtFreeDate: p.debtFreeDate, totalInterest: p.totalInterest };
  }) : [];
  const [av, sn] = strategies;
  let recommendation = null;
  if (av) {
    // Highest rate first unless smallest-first is noticeably cheaper (more than £10).
    const best = sn.months != null && (av.months == null || sn.totalInterest < av.totalInterest - 1000) ? sn : av;
    const other = best === av ? sn : av;
    const target = rows.find(d => d.id === best.target);
    recommendation = {
      ...best, trialExtra: trial, targetName: target?.name ?? null,
      sameTarget: av.target === sn.target,
      saving: other.totalInterest - best.totalInterest,
      alternative: other,
      alternativeTargetName: rows.find(d => d.id === other.target)?.name ?? null,
    };
  }

  return {
    today,
    recommendation,
    total: rows.reduce((n, d) => n + d.balance, 0),
    monthlyPayments: rows.reduce((n, d) => n + (d.payment_type === 'fixed' ? (d.monthly_payment ?? 0) : 0), 0),
    hasMinimum: rows.some(d => d.payment_type === 'minimum' && d.balance > 0),
    interestThisMonth: rows.reduce((n, d) => n + Math.round(d.balance * rateFor(d, today) / 100 / 12), 0),
    debts: rows.map(d => ({ ...d, projection: baseById[d.id] ?? null })),
    plan: base,
    extra,
    planWithExtra: withExtra,
    closed: db.prepare('SELECT id, name FROM debts WHERE closed_at IS NOT NULL ORDER BY closed_at DESC').all(),
  };
}
