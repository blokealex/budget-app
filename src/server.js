// Local web app: http://localhost:3000
import { createServer } from 'node:http';
import { checkRequest, SECURITY_HEADERS } from './security.js';
import { readFileSync } from 'node:fs';
import { parseStatement } from './csv.js';
import { openDb, insertTransactions, recategoriseAll, setCategory, months,
  deleteTransaction, restoreTransaction, possibleDuplicates, markNotDuplicates } from './db.js';
import { loadBudgets, makeCategoriser, addRule, addCategory } from './config.js';
import { monthReport } from './report.js';
import { findRegularPayments } from './recurring.js';
import { yearReport, compareYears } from './year.js';
import { parseHsbcStatement } from './pdf-statement.js';
import { cashForecast, recordBalance as recordCashBalance, setCashSetting } from './cash.js';
import { debtsOverview, saveDebt, recordBalance, closeDebt, reopenDebt } from './debts.js';
import { incomeOverview, savePayChange, savePayslip, deletePayChange, deletePayslip, setSetting, importIncomeCsv, grossFromNet, regularIncome } from './income.js';

const PORT = Number(process.env.PORT ?? 3000);
const db = openDb();
// Read on every request so page changes show up with a browser refresh.
const page = () => readFileSync(new URL('./page.html', import.meta.url), 'utf8');

const currentMonth = () => new Date().toISOString().slice(0, 7);

function readBody(req, limit = 5_000_000, raw = false) {
  return new Promise((ok, fail) => {
    let size = 0; const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > limit) { fail(new Error('File too large')); req.destroy(); }
      else chunks.push(c);
    });
    req.on('end', () => ok(raw ? Buffer.concat(chunks) : Buffer.concat(chunks).toString('utf8')));
    req.on('error', fail);
  });
}

function send(res, status, body, type = 'application/json') {
  res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': type });
  res.end(type === 'application/json' ? JSON.stringify(body) : body);
}

const server = createServer(async (req, res) => {
  const blocked = checkRequest(req);
  if (blocked) return send(res, 403, { error: blocked });
  const url = new URL(req.url, 'http://localhost');
  try {
    if (req.method === 'GET' && url.pathname === '/') return send(res, 200, page(), 'text/html; charset=utf-8');

    if (req.method === 'GET' && url.pathname === '/api/report') {
      const month = url.searchParams.get('month') ?? months(db)[0] ?? currentMonth();
      const budgets = loadBudgets();
      // Every category ever used, so ones you've created (e.g. "Work") are available in every month.
      const used = db.prepare('SELECT DISTINCT category FROM live WHERE category IS NOT NULL').all().map(r => r.category);
      const report = monthReport(db, month, budgets, new Date(), used);
      const cats = new Set([...(budgets._categories ?? []), ...Object.keys(budgets).filter(k => !k.startsWith('_')), ...used]);
      ['Income', 'Transfers', 'Uncategorised'].forEach(c => cats.add(c));
      return send(res, 200, { ...report, months: months(db), allCategories: [...cats].sort(),
        regular: findRegularPayments(db), duplicateCount: possibleDuplicates(db).length });
    }

    if (req.method === 'GET' && url.pathname === '/api/year') {
      const period = ['calendar', 'tax', 'last12'].includes(url.searchParams.get('period')) ? url.searchParams.get('period') : 'calendar';
      const used = db.prepare('SELECT DISTINCT category FROM live WHERE category IS NOT NULL').all().map(r => r.category);
      const budgets = loadBudgets();
      return send(res, 200, { ...yearReport(db, period, budgets, used.filter(c => c !== 'Uncategorised')),
        compare: compareYears(db, period === 'tax' ? 'tax' : 'calendar', budgets) });
    }

    // ---- Cash ----
    if (req.method === 'GET' && url.pathname === '/api/cash') return send(res, 200, cashForecast(db));
    if (req.method === 'POST' && url.pathname === '/api/cash/balance') {
      const { amount } = JSON.parse(await readBody(req));
      const p = Math.round(Number(String(amount).replace(/[£,\s]/g, '')) * 100);
      if (!Number.isFinite(p)) return send(res, 400, { error: 'Enter the balance as a number, e.g. 523.40 or -120.00 if overdrawn' });
      recordCashBalance(db, new Date().toISOString().slice(0, 10), p, 'entered');
      return send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && url.pathname === '/api/cash/settings') {
      const { overdraft } = JSON.parse(await readBody(req));
      setCashSetting(db, 'overdraft', Math.max(0, Math.round(Number(String(overdraft).replace(/[£,\s]/g, '')) * 100) || 0));
      return send(res, 200, { ok: true });
    }

    // ---- Income ----
    if (req.method === 'GET' && url.pathname === '/api/income') {
      const q = url.searchParams;
      const whatIf = q.get('wi_person') ? { person: q.get('wi_person'), salary: q.get('wi_salary'), allowance: q.get('wi_allowance'), from: q.get('wi_from') } : null;
      return send(res, 200, { ...incomeOverview(db, { whatIf }), regularIncome: regularIncome(db) });
    }
    if (req.method === 'GET' && url.pathname === '/api/income/from-net') {
      const q = url.searchParams;
      const r = grossFromNet(Number(q.get('net')), { pensionRate: Number(q.get('pension') || 0), taxCode: q.get('code') || '1257L',
        date: q.get('date') || new Date().toISOString().slice(0, 10), allowanceMonthly: Number(q.get('allowance') || 0) });
      return send(res, r ? 200 : 400, r ?? { error: "Can't work that out (check the tax code)" });
    }
    if (req.method === 'POST' && url.pathname.startsWith('/api/income/')) {
      const action = url.pathname.slice('/api/income/'.length);
      if (action === 'import') return send(res, 200, importIncomeCsv(db, await readBody(req)));
      const b = JSON.parse(await readBody(req));
      if (action === 'pay') return send(res, 200, { id: savePayChange(db, b) });
      if (action === 'payslip') return send(res, 200, { id: savePayslip(db, b) });
      if (action === 'delete-pay') { deletePayChange(db, b.id); return send(res, 200, { ok: true }); }
      if (action === 'delete-payslip') { deletePayslip(db, b.id); return send(res, 200, { ok: true }); }
      if (action === 'settings') { setSetting(db, 'children', Math.max(0, Math.min(20, Number(b.children) || 0))); return send(res, 200, { ok: true }); }
      return send(res, 404, { error: 'Not found' });
    }

    // ---- Debts ----
    if (req.method === 'GET' && url.pathname === '/api/debts') {
      const extra = Math.max(0, Math.round(Number(url.searchParams.get('extra') ?? 0) * 100)) || 0;
      return send(res, 200, debtsOverview(db, { extra }));
    }
    if (req.method === 'POST' && url.pathname === '/api/debts') {
      const b = JSON.parse(await readBody(req));
      const pence = v => v === '' || v == null ? null : Math.round(Number(v) * 100);
      const num = v => v === '' || v == null ? null : Number(v);
      const id = saveDebt(db, {
        id: b.id ? Number(b.id) : undefined, name: b.name?.trim(), type: b.type,
        apr: num(b.apr), promo_rate: num(b.promo_rate), promo_end: b.promo_end || null,
        payment_type: b.payment_type || 'fixed', monthly_payment: pence(b.monthly_payment),
        end_date: b.end_date || null, match: b.match?.trim() || null, notes: b.notes?.trim() || null,
      });
      if (b.balance !== '' && b.balance != null) recordBalance(db, id, b.balance_date || new Date().toISOString().slice(0, 10), pence(b.balance));
      return send(res, 200, { ok: true, id });
    }
    if (req.method === 'POST' && url.pathname === '/api/debts/balance') {
      const b = JSON.parse(await readBody(req));
      if (b.balance === '' || b.balance == null || Number.isNaN(Number(b.balance))) return send(res, 400, { error: 'Balance required' });
      recordBalance(db, Number(b.id), b.date || new Date().toISOString().slice(0, 10), Math.round(Number(b.balance) * 100));
      return send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && (url.pathname === '/api/debts/close' || url.pathname === '/api/debts/reopen')) {
      const { id } = JSON.parse(await readBody(req));
      (url.pathname.endsWith('close') ? closeDebt : reopenDebt)(db, Number(id));
      return send(res, 200, { ok: true });
    }

    if (req.method === 'POST' && url.pathname === '/api/import-pdf') {
      const st = await parseHsbcStatement(await readBody(req, 20_000_000, true));
      // Only import a statement that adds up: if the running balances or totals
      // don't match, something was misread, so nothing is imported.
      if (st.problems.length) return send(res, 422, { error: `Couldn't read this statement reliably: ${st.problems[0]}`, problems: st.problems });
      const result = insertTransactions(db, st.transactions, makeCategoriser(), { matchDateAmount: true });
      if (st.checks.closing != null) recordCashBalance(db, st.period.to, st.checks.closing, 'statement');
      return send(res, 200, { ...result, period: st.period, latestMonth: st.period.to.slice(0, 7), checks: st.checks });
    }

    if (req.method === 'POST' && url.pathname === '/api/import') {
      const { transactions, skippedLines, latestBalance } = parseStatement(await readBody(req));
      const result = insertTransactions(db, transactions, makeCategoriser());
      if (latestBalance) recordCashBalance(db, latestBalance.date, latestBalance.amount, 'csv');
      const latest = transactions.map(t => t.date).sort().at(-1).slice(0, 7);
      return send(res, 200, { ...result, skippedLines, latestMonth: latest });
    }

    if (req.method === 'POST' && (url.pathname === '/api/delete' || url.pathname === '/api/restore')) {
      const { id } = JSON.parse(await readBody(req));
      if (!Number.isInteger(id)) return send(res, 400, { error: 'id required' });
      (url.pathname === '/api/delete' ? deleteTransaction : restoreTransaction)(db, id);
      return send(res, 200, { ok: true });
    }

    if (req.method === 'GET' && url.pathname === '/api/duplicates') {
      return send(res, 200, { groups: possibleDuplicates(db) });
    }

    if (req.method === 'POST' && url.pathname === '/api/not-duplicates') {
      const { date, amount } = JSON.parse(await readBody(req));
      markNotDuplicates(db, date, amount);
      return send(res, 200, { ok: true });
    }

    if (req.method === 'POST' && url.pathname === '/api/category') {
      const { id, category, rule, ruleAmount } = JSON.parse(await readBody(req));
      if (!category?.trim()) return send(res, 400, { error: 'Category required' });
      if (rule?.trim()) {
        // "Always categorise things like this" — save a rule and apply it everywhere.
        addRule(rule.trim(), category.trim(), ruleAmount);
        recategoriseAll(db, makeCategoriser());
      }
      if (id) setCategory(db, id, category.trim());
      addCategory(category.trim()); // remember new categories even if no transaction uses them later
      return send(res, 200, { ok: true });
    }

    send(res, 404, { error: 'Not found' });
  } catch (e) {
    send(res, 400, { error: e.message });
  }
});

// Bound to localhost only: your financial data never leaves your machine.
server.listen(PORT, '127.0.0.1', () => console.log(`Budget app running at http://localhost:${PORT}`));
