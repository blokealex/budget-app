// Year-to-date view: totals and month-by-month spend per category over a period.

const ym = d => d.slice(0, 7);
const pad = n => String(n).padStart(2, '0');

// Period boundaries as YYYY-MM-DD (inclusive from, exclusive to).
export function periodRange(period, today = new Date()) {
  const y = today.getFullYear(), m = today.getMonth() + 1, d = today.getDate();
  const tomorrow = new Date(y, m - 1, d + 1);
  const to = `${tomorrow.getFullYear()}-${pad(tomorrow.getMonth() + 1)}-${pad(tomorrow.getDate())}`;
  if (period === 'tax') {
    // UK tax year starts on 6 April.
    const startYear = (m > 4 || (m === 4 && d >= 6)) ? y : y - 1;
    return { from: `${startYear}-04-06`, to, label: `Tax year ${startYear}/${String(startYear + 1).slice(2)} so far` };
  }
  if (period === 'last12') {
    const start = new Date(y, m - 12, 1);
    return { from: `${start.getFullYear()}-${pad(start.getMonth() + 1)}-01`, to, label: 'Last 12 months' };
  }
  return { from: `${y}-01-01`, to, label: `${y} so far` };
}

function monthsBetween(from, to) {
  const out = [];
  let [y, m] = from.split('-').map(Number);
  const end = ym(to);
  while (`${y}-${pad(m)}` <= end) {
    out.push(`${y}-${pad(m)}`);
    m++; if (m === 13) { m = 1; y++; }
  }
  // "to" is exclusive; drop its month if the period ends on the 1st.
  if (to.endsWith('-01') && out.at(-1) === ym(to)) out.pop();
  return out;
}

export function yearReport(db, period, budgets, knownCategories = [], today = new Date()) {
  const { from, to, label } = periodRange(period, today);
  const months = monthsBetween(from, to);
  const rows = db.prepare(`SELECT substr(date,1,7) AS m, category, SUM(amount) AS total
    FROM live WHERE date >= ? AND date < ? GROUP BY m, category`).all(from, to);

  const income = Object.fromEntries(months.map(m => [m, 0]));
  const spent = Object.fromEntries(months.map(m => [m, 0]));
  const byCat = new Map();
  for (const r of rows) {
    if (r.category === 'Transfers') continue;
    if (r.category === 'Income') { income[r.m] += r.total; continue; }
    spent[r.m] -= r.total;
    if (!byCat.has(r.category)) byCat.set(r.category, {});
    byCat.get(r.category)[r.m] = -r.total;
  }

  // Average over months that actually have transactions, so a part-imported
  // period doesn't drag the average down.
  const dataMonths = months.filter(m => income[m] !== 0 || spent[m] !== 0);
  const n = Math.max(dataMonths.length, 1);

  const order = budgets._categories ?? [];
  const targets = Object.fromEntries(Object.entries(budgets).filter(([k, v]) => !k.startsWith('_') && typeof v === 'number'));
  const names = new Set([...order, ...Object.keys(targets), ...knownCategories, ...byCat.keys()]);
  ['Income', 'Transfers'].forEach(x => names.delete(x));

  const categories = [...names].map(name => {
    const byMonth = byCat.get(name) ?? {};
    const total = Object.values(byMonth).reduce((a, b) => a + b, 0);
    const target = targets[name] != null ? Math.round(targets[name] * 100) : null;
    return { name, byMonth, total, avg: Math.round(total / n),
             target, targetTotal: target == null ? null : target * n };
  }).filter(c => c.total !== 0 || order.includes(c.name) || c.target != null)
    .sort((a, b) => (b.target != null) - (a.target != null)
      || (order.indexOf(a.name) + 1 || 99) - (order.indexOf(b.name) + 1 || 99)
      || b.total - a.total);

  const sum = o => Object.values(o).reduce((a, b) => a + b, 0);
  return {
    period, label, from, to, months, dataMonths, income, spent, categories,
    totals: { income: sum(income), spent: sum(spent), net: sum(income) - sum(spent),
              avgIncome: Math.round(sum(income) / n), avgSpent: Math.round(sum(spent) / n) },
  };
}

// ---- Year on year --------------------------------------------------------------

const payer = d => String(d).toUpperCase().replace(/[^A-Z&' ]/g, ' ').split(/\s+/).filter(Boolean).slice(0, 3).join(' ');
const shift = (d, years) => `${Number(d.slice(0, 4)) + years}${d.slice(4)}`;

/**
 * Income (by source) and spending (by category) for each calendar or tax year
 * with data. The current year is "so far", and is also compared with the same
 * stretch of last year so the change is like for like. Months with no
 * transactions are counted so part-imported years can be spotted.
 */
export function compareYears(db, kind, budgets, today = new Date()) {
  const first = db.prepare('SELECT MIN(date) d FROM live').get().d;
  if (!first) return { kind, years: [], categories: [], sources: [] };
  const now = periodRange(kind === 'tax' ? 'tax' : 'calendar', today);
  const startOf = d => kind === 'tax'
    ? (d.slice(5) >= '04-06' ? `${d.slice(0, 4)}-04-06` : `${Number(d.slice(0, 4)) - 1}-04-06`)
    : `${d.slice(0, 4)}-01-01`;
  const label = from => kind === 'tax' ? `${from.slice(0, 4)}/${String(Number(from.slice(0, 4)) + 1).slice(2)}` : from.slice(0, 4);

  const q = db.prepare(`SELECT category, description, amount, date FROM live WHERE date >= ? AND date < ? AND category != 'Transfers'`);
  const tally = (from, to, only) => {
    const spend = {}, income = {}, monthsSeen = new Set();
    for (const t of q.all(from, to)) {
      if (only && !only.has(t.date.slice(5, 7))) continue;
      monthsSeen.add(t.date.slice(0, 7));
      if (t.category === 'Income') { const k = payer(t.description); (income[k] ??= { total: 0, name: t.description }).total += t.amount; }
      else spend[t.category ?? 'Uncategorised'] = (spend[t.category ?? 'Uncategorised'] ?? 0) - t.amount;
    }
    return { spend, income, months: monthsSeen.size };
  };

  const years = [];
  for (let from = startOf(first); from <= now.from; from = shift(from, 1)) {
    const current = from === now.from;
    const to = current ? now.to : shift(from, 1);
    const y = { label: label(from), from, to, current, ...tally(from, to) };
    // The same stretch of the year before, for a like-for-like change.
    // Only months with data in both years count, so a part-imported year
    // doesn't make the change look bigger than it is.
    if (current && years.length) {
      const mm = t => new Set(q.all(...t).map(r => r.date.slice(5, 7)));
      const before = mm([shift(from, -1), shift(to, -1)]);
      const common = new Set([...mm([from, to])].filter(m => before.has(m)));
      if (common.size) y.likeForLike = { now: tally(from, to, common), before: tally(shift(from, -1), shift(to, -1), common), months: common.size };
    }
    years.push(y);
  }

  // Income sources: the bigger ones by name, everything else as "Other".
  const srcTotals = {};
  for (const y of years) for (const [k, v] of Object.entries(y.income)) {
    srcTotals[k] ??= { total: 0, name: v.name };
    srcTotals[k].total += v.total;
    srcTotals[k].name = v.name;
  }
  const grand = Object.values(srcTotals).reduce((a, s) => a + s.total, 0) || 1;
  const named = Object.entries(srcTotals).filter(([, s]) => s.total / grand >= 0.03).sort((a, b) => b[1].total - a[1].total).slice(0, 6).map(([k]) => k);
  const groupIncome = inc => {
    const out = { Other: 0 };
    for (const [k, v] of Object.entries(inc)) named.includes(k) ? out[k] = v.total : out.Other += v.total;
    return out;
  };

  const order = budgets._categories ?? [];
  const cats = new Set(years.flatMap(y => Object.keys(y.spend)));
  const categories = [...cats].sort((a, b) => (order.indexOf(a) + 1 || 99) - (order.indexOf(b) + 1 || 99) || a.localeCompare(b));
  const sources = [...named.map(k => ({ key: k, name: srcTotals[k].name })), { key: 'Other', name: 'Other income' }];

  const sum = o => Object.values(o).reduce((a, b) => a + b, 0);
  const shape = t => ({ spend: t.spend, income: groupIncome(t.income), months: t.months, totalIn: Object.values(t.income).reduce((a, v) => a + v.total, 0), totalOut: sum(t.spend) });
  return {
    kind, categories, sources: sources.filter(s => years.some(y => groupIncome(y.income)[s.key])),
    years: years.map(y => ({ label: y.label, from: y.from, current: y.current, ...shape(y),
      likeForLike: y.likeForLike && { months: y.likeForLike.months, now: shape(y.likeForLike.now), before: shape(y.likeForLike.before) } })),
  };
}
