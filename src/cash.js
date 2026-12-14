// Cash left until payday: where the balance is now, what's still due to go
// out (and come in) before the next payday, and so what's safe to spend.
import { findRegularPayments } from './recurring.js';
import { regularIncome } from './income.js';

export function setupCash(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS balances (
      id         INTEGER PRIMARY KEY,
      date       TEXT NOT NULL,              -- the day the balance applies to (end of that day for statements)
      amount     INTEGER NOT NULL,           -- pence; negative = overdrawn
      source     TEXT NOT NULL,              -- 'entered' | 'statement' | 'csv'
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS cash_settings (key TEXT PRIMARY KEY, value TEXT);
  `);
}

export function recordBalance(db, date, amount, source) {
  db.prepare('INSERT INTO balances (date, amount, source) VALUES (?, ?, ?)').run(date, amount, source);
}
export function setCashSetting(db, key, value) {
  db.prepare('INSERT INTO cash_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(value));
}
const setting = (db, key) => db.prepare('SELECT value FROM cash_settings WHERE key = ?').get(key)?.value ?? null;

// ---- Dates ------------------------------------------------------------------
const iso = d => d.toISOString().slice(0, 10);
const day = s => new Date(s + 'T12:00:00Z');
const addDays = (s, n) => { const d = day(s); d.setUTCDate(d.getUTCDate() + n); return iso(d); };
const isWeekend = s => [0, 6].includes(day(s).getUTCDay());
const daysBetween = (a, b) => Math.round((day(b) - day(a)) / 864e5);
function dateIn(ym, dom) {                       // day-of-month, clamped to the month's length
  const [y, m] = ym.split('-').map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${ym}-${String(Math.min(dom, last)).padStart(2, '0')}`;
}
const nextMonth = ym => { let [y, m] = ym.split('-').map(Number); m++; if (m > 12) { m = 1; y++; } return `${y}-${String(m).padStart(2, '0')}`; };
function lastWorkingDay(ym) {
  let d = dateIn(ym, 31);
  while (isWeekend(d)) d = addDays(d, -1);
  return d;
}
const nextWorkingDay = s => { while (isWeekend(s)) s = addDays(s, 1); return s; };
const prevWorkingDay = s => { while (isWeekend(s)) s = addDays(s, -1); return s; };

/**
 * When a regular payment is next expected, after `today`.
 * Pay that usually lands in the last few days of the month is treated as
 * "last working day"; other pay moves to the working day before a weekend,
 * bills to the working day after. Something a few days late counts as due today.
 */
function nextExpected({ lastDate, day: dom, isPay, lastWorking }, today) {
  let ym = lastDate.slice(0, 7);
  for (let i = 0; i < 3; i++) {
    ym = nextMonth(ym);
    let d = lastWorking ? lastWorkingDay(ym) : dateIn(ym, dom);
    if (!lastWorking) d = isPay ? prevWorkingDay(d) : nextWorkingDay(d);
    if (d <= lastDate) continue;
    if (d > today) return { date: d, late: false };
    if (daysBetween(d, today) <= 5) return { date: today, late: true };   // due, not shown yet
  }
  return null;
}

/**
 * Payments every 1, 2 or 4 weeks (e.g. child benefit, paid every fourth
 * Monday) drift through the month, so they're projected by the gap between
 * them instead of by day of the month. Returns null for monthly payments.
 */
function weeklyStep(dates) {
  if (dates.length < 3) return null;
  const sorted = [...dates].sort();
  const gaps = sorted.slice(1).map((d, i) => daysBetween(sorted[i], d));
  for (const step of [7, 14, 28]) if (gaps.every(g => Math.abs(g - step) <= 1)) return step;
  return null;
}

function nextByStep(lastDate, step, today) {
  let d = lastDate;
  while (true) {
    d = addDays(d, step);
    if (d > today) return { date: d, late: false };
    if (daysBetween(d, today) <= 5) return { date: today, late: true };
  }
}

const nextIncome = (inc, today, opts) => {
  const step = weeklyStep(inc.recent.map(r => r.date));
  return step ? nextByStep(inc.latest.date, step, today) : nextExpected({ lastDate: inc.latest.date, day: inc.day, isPay: true, ...opts }, today);
};

// ---- Balance now -------------------------------------------------------------

export function currentBalance(db, today) {
  const snap = db.prepare(`SELECT * FROM balances WHERE date <= ? ORDER BY date DESC, created_at DESC, id DESC LIMIT 1`).get(today);
  if (!snap) return null;
  // Statement/CSV balances are end-of-day, so add anything imported after that day.
  const after = db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(amount), 0) s FROM live WHERE date > ? AND date <= ?`).get(snap.date, today);
  return {
    amount: snap.amount + after.s, asOf: snap.date, source: snap.source, base: snap.amount,
    addedSince: { count: after.n, amount: after.s }, enteredAt: snap.source === 'entered' ? snap.created_at : null,
  };
}

// ---- Forecast ------------------------------------------------------------------

export function cashForecast(db, { today = new Date().toISOString().slice(0, 10) } = {}) {
  const balance = currentBalance(db, today);
  const overdraft = Number(setting(db, 'overdraft') ?? 0) || 0;   // pence

  // Pay: regular money in of £500+. Other regular money in (e.g. child benefit) counts as income.
  const incoming = regularIncome(db, { minAmount: 1000 });
  const pays = incoming.filter(i => i.latest.amount >= 50000);
  const others = incoming.filter(i => i.latest.amount < 50000);
  const payDates = pays.map(p => {
    const n = nextIncome(p, today, { lastWorking: p.day >= 25 });
    return n && { name: p.name, date: n.date, amount: p.latest.amount };
  }).filter(Boolean).sort((a, b) => a.date.localeCompare(b.date));
  const payday = payDates.find(p => p.date > today) ?? null;

  if (!payday) return { today, balance, overdraft, payday: null, events: [], note: 'No regular pay found yet. Import a few months of statements.' };

  // Everything expected from tomorrow (or late, today) up to the day before payday.
  const events = [];
  for (const b of findRegularPayments(db).payments) {
    if (b.status === 'stopped') continue;
    const n = nextExpected({ lastDate: b.lastDate, day: b.day, isPay: false }, today);
    if (n && n.date < payday.date) events.push({ date: n.date, name: b.name, category: b.category, amount: -b.last, late: n.late, kind: 'bill' });
  }
  for (const o of others) {
    const n = nextIncome(o, today);
    if (n && n.date < payday.date) events.push({ date: n.date, name: o.name, amount: o.latest.amount, late: n.late, kind: 'in' });
  }
  events.sort((a, b) => a.date.localeCompare(b.date) || a.amount - b.amount);

  const start = balance?.amount ?? 0;
  let running = start, lowest = { amount: start, date: today };
  for (const e of events) {
    running += e.amount;
    e.balance = running;
    if (running < lowest.amount) lowest = { amount: running, date: e.date };
  }
  const billsDue = -events.filter(e => e.amount < 0).reduce((n, e) => n + e.amount, 0);
  const moneyIn = events.filter(e => e.amount > 0).reduce((n, e) => n + e.amount, 0);
  // Safe to spend = the lowest the balance gets before payday: spend more than
  // that and it dips below zero at some point, even if it recovers later.
  const safe = lowest.amount;
  const days = Math.max(1, daysBetween(today, payday.date));
  return {
    today, balance, overdraft, payday, upcomingPays: payDates,
    events, billsDue, moneyIn, safe, endBalance: running, days,
    perDay: Math.floor(safe / days), perWeek: Math.floor(safe / days * 7),
    lowest,
    // How much could be spent before hitting the overdraft limit.
    headroom: lowest.amount + overdraft,
    known: !!balance,
  };
}
