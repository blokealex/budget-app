// Reads HSBC UK current account statements (PDF) into transactions.
//
// A statement's text doesn't come out of the PDF in reading order, so this
// works from where each piece of text sits on the page: rows are grouped by
// their height on the page, and columns (date, type, details, paid out,
// paid in, balance) are found from each page's heading row.
//
// The result is checked against the statement itself: the running balances
// printed on it and the opening/closing balances must all add up, so a
// misread is reported rather than imported.

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const DATE_RE = /^(\d{1,2}) ([A-Za-z]{3}) (\d{2})$/;
const MONEY_RE = /^-?[\d,]+\.\d{2}( D)?$/;
const TYPE_CODES = new Set([')))', 'VIS', 'DD', 'CR', 'SO', 'BP', 'TFR', 'ATM', 'DR', 'OBP', 'CHQ', 'DEB', 'PAY', 'BGC', 'FPI', 'FPO', 'IB', 'CHG', 'INT']);

const squash = s => s.replace(/\s+/g, ' ').trim();
const money = s => {             // "1,234.56 D" → -123456 (pence; D = overdrawn)
  const t = s.replace(/[£,\s]/g, '');
  const neg = /D$/.test(t);
  const n = Math.round(Number(t.replace(/D$/, '')) * 100);
  return neg ? -n : n;
};
function isoDate(s) {
  const m = s.match(DATE_RE);
  if (!m || !MONTHS[m[2].toLowerCase()]) return null;
  return `20${m[3]}-${String(MONTHS[m[2].toLowerCase()]).padStart(2, '0')}-${m[1].padStart(2, '0')}`;
}

async function loadPdfjs() {
  try {
    return await import('pdfjs-dist/legacy/build/pdf.mjs');
  } catch {
    throw new Error('PDF import needs one extra step: run "npm install" in the budget-app folder, then restart the app.');
  }
}

/** Pages of text items: { str, x (left), r (right), y } with y measured from the bottom. */
async function pagesOf(data) {
  const pdfjs = await loadPdfjs();
  const task = pdfjs.getDocument({ data: new Uint8Array(data), isEvalSupported: false, verbosity: 0 });
  let doc;
  try { doc = await task.promise; } catch (e) {
    throw new Error(/password/i.test(e?.name + e?.message)
      ? 'This PDF is password-protected. Download it again without a password.'
      : "Couldn't open this PDF. It may be damaged, or not a PDF.");
  }
  const pages = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const tc = await (await doc.getPage(n)).getTextContent();
    pages.push(tc.items.filter(i => i.str && i.str.trim()).map(i => ({
      str: squash(i.str), x: i.transform[4], r: i.transform[4] + i.width, y: i.transform[5],
    })));
  }
  await task.destroy();
  return pages;
}

// Group items into rows (same height, within a point or so), top to bottom.
function rowsOf(items) {
  const sorted = [...items].sort((a, b) => b.y - a.y || a.x - b.x);
  const rows = [];
  for (const it of sorted) {
    const row = rows.at(-1);
    if (row && Math.abs(row.y - it.y) < 2) row.items.push(it);
    else rows.push({ y: it.y, items: [it] });
  }
  for (const r of rows) r.items.sort((a, b) => a.x - b.x);
  return rows;
}

const letters = s => s.replace(/[^a-z£]/gi, '').toLowerCase();

// The heading row: "Date | Payment type and details | £ Paid out | £ Paid in | £ Balance".
function findColumns(rows) {
  for (const row of rows) {
    const find = key => row.items.find(i => letters(i.str) === key);
    const date = find('date'), out = find('£paidout'), inn = find('£paidin'), bal = find('£balance');
    const details = row.items.find(i => letters(i.str).startsWith('paymenttype'));
    if (date && out && inn && bal && details) {
      return { y: row.y, dateX: date.x, typeX: details.x, outR: out.r, inR: inn.r, balR: bal.r, detailsX: details.x };
    }
  }
  return null;
}

// Which money column an amount belongs to, by its right-hand edge.
function moneyColumn(item, cols) {
  const dist = [['out', Math.abs(item.r - cols.outR)], ['in', Math.abs(item.r - cols.inR)], ['bal', Math.abs(item.r - cols.balR)]];
  // Balances carry a " D" suffix, which pushes their right edge past the heading.
  if (item.str.endsWith(' D')) return 'bal';
  dist.sort((a, b) => a[1] - b[1]);
  return dist[0][1] < 40 ? dist[0][0] : null;
}

function summaryValue(rows, label) {
  for (const row of rows) {
    const i = row.items.findIndex(it => letters(it.str) === letters(label));
    if (i !== -1) {
      const v = row.items.slice(i + 1).find(it => /£[\d,]+\.\d{2}/.test(it.str));
      if (v) return money(v.str);
    }
  }
  return null;
}

/**
 * Parse a statement. Returns { transactions: [{date, description, amount, type}], period, checks, problems }.
 * amount is in pence, negative for money out.
 */
export async function parseHsbcStatement(data) {
  const pages = await pagesOf(data);
  if (!pages.length || !pages.flat().length) throw new Error("This PDF has no readable text. Is it a scanned image? Download the statement from online banking instead.");

  const firstRows = rowsOf(pages[0]);
  const summary = {
    opening: summaryValue(firstRows, 'Opening Balance'),
    paidIn: summaryValue(firstRows, 'Payments In'),
    paidOut: summaryValue(firstRows, 'Payments Out'),
    closing: summaryValue(firstRows, 'Closing Balance'),
  };
  // "£22.21 D" style summary values: the D is a separate word on some statements.
  const openingRow = firstRows.find(r => r.items.some(i => letters(i.str) === 'openingbalance'));
  if (openingRow && summary.opening != null && openingRow.items.some(i => /D$/.test(i.str))) summary.opening = -Math.abs(summary.opening);

  const transactions = [];
  const problems = [];
  let date = null, pending = null, balance = null, opening = null, closing = null;
  const balanceChecks = [];

  for (const [pi, items] of pages.entries()) {
    const rows = rowsOf(items);
    const cols = findColumns(rows);
    if (!cols) continue;                               // e.g. the terms-and-conditions page
    for (const row of rows) {
      if (row.y >= cols.y - 1) continue;               // heading and everything above it
      const text = row.items.map(i => i.str).join(' ');
      const isBF = /BALANCE BROUGHT FORWARD/i.test(text);
      const isCF = /BALANCE CARRIED FORWARD/i.test(text);
      let rowDate = null, type = null, details = [], amountOut = null, amountIn = null, bal = null;
      for (const it of row.items) {
        if (it.x < cols.detailsX - 30 && isoDate(it.str)) { rowDate = isoDate(it.str); continue; }
        if (MONEY_RE.test(it.str) && it.x > cols.detailsX + 100) {
          const c = moneyColumn(it, cols);
          if (c === 'out') amountOut = money(it.str);
          else if (c === 'in') amountIn = money(it.str);
          else if (c === 'bal') bal = money(it.str);
          continue;
        }
        if (it.x < cols.detailsX + 20 && TYPE_CODES.has(it.str)) { type = it.str; continue; }
        if (it.x >= cols.detailsX + 20 && it.x < cols.outR - 60) details.push(it.str);
      }
      // On some rows the overdrawn marker "D" is a separate word after the balance.
      if (bal != null && bal > 0 && row.items.some(i => i.str === 'D' && i.x > cols.inR)) bal = -bal;
      if (rowDate) date = rowDate;

      if (isBF) {
        if (opening == null && bal != null) { opening = bal; balance = bal; }
        continue;
      }
      if (isCF) {
        if (bal != null) closing = bal;
        continue;
      }

      if (type) {                                       // a new transaction starts
        if (pending) problems.push(`Couldn't find an amount for "${pending.details.join(' ')}" (${pending.date})`);
        pending = { date, type, details: [...details] };
      } else if (pending && details.length) {
        pending.details.push(...details);
      }

      const amount = amountOut != null ? -Math.abs(amountOut) : amountIn != null ? Math.abs(amountIn) : null;
      if (amount != null) {
        if (!pending) { problems.push(`An amount (${(amount / 100).toFixed(2)}) on ${date} with no description`); }
        else {
          transactions.push({ date: pending.date, type: pending.type, description: squash(pending.details.join(' ')), amount });
          if (balance != null) balance += amount;
          pending = null;
        }
      }
      if (bal != null && balance != null) {
        balanceChecks.push({ date, statement: bal, worked: balance });
        if (bal !== balance) problems.push(`Balance on ${date}: statement says ${(bal / 100).toFixed(2)}, transactions add up to ${(balance / 100).toFixed(2)}`);
        balance = bal;                                  // carry on from the statement's figure
      }
    }
  }
  if (pending) problems.push(`Couldn't find an amount for "${pending.details.join(' ')}"`);

  const paidIn = transactions.filter(t => t.amount > 0).reduce((n, t) => n + t.amount, 0);
  const paidOut = -transactions.filter(t => t.amount < 0).reduce((n, t) => n + t.amount, 0);
  if (summary.paidIn != null && summary.paidIn !== paidIn) problems.push(`Money in adds up to ${(paidIn / 100).toFixed(2)}, but the statement says ${(summary.paidIn / 100).toFixed(2)}`);
  if (summary.paidOut != null && summary.paidOut !== paidOut) problems.push(`Money out adds up to ${(paidOut / 100).toFixed(2)}, but the statement says ${(summary.paidOut / 100).toFixed(2)}`);
  if (!transactions.length) problems.push("Couldn't find any transactions. Is this an HSBC current account statement?");

  return {
    transactions,
    period: transactions.length ? { from: transactions[0].date, to: transactions.at(-1).date } : null,
    checks: { opening, closing, paidIn, paidOut, summary, balanceChecks: balanceChecks.length },
    problems,
  };
}
