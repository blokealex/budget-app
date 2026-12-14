import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { parseHsbcStatement } from '../src/pdf-statement.js';
import { openDb, insertTransactions, deleteTransaction } from '../src/db.js';

// sample-statement.pdf is MADE UP (see test/fixtures/make-statement.mjs).
const sample = readFileSync(new URL('./fixtures/sample-statement.pdf', import.meta.url));

test('reads a statement by position and checks it adds up', async () => {
  const r = await parseHsbcStatement(sample);
  assert.deepEqual(r.problems, []);
  assert.deepEqual(r.transactions.map(t => [t.date, t.description, t.amount]), [
    ['2027-02-05', 'EXAMPLE CHILD BENEFIT', 10000],
    ['2027-02-05', 'WATER CO', -3600],
    ['2027-02-05', 'CORNER SHOP ANYTOWN', -450],          // description over two lines
    ['2027-02-06', 'ONLINE STORE LONDON', -2000],
    ['2027-02-07', 'CAFE ANYTOWN', -320],
    ['2027-02-07', 'CAFE ANYTOWN', -320],                 // two identical payments, same day
    ['2027-02-08', 'EMPLOYER PAYROLL', 200000],           // across a page break
    ['2027-02-08', 'MORTGAGE CO', -90000],
    ['2027-02-09', 'OVERDRAFT INTEREST TO 02FEB2027', -110],
  ]);
  assert.equal(r.checks.opening, -5000);                  // "50.00 D" = overdrawn
  assert.equal(r.checks.closing, 108200);
  assert.equal(r.checks.balanceChecks, 5);                // every printed running balance checked
  assert.deepEqual(r.period, { from: '2027-02-05', to: '2027-02-09' });
});

test('fills starred midata rows, skips ones already there, adds the rest, and re-imports cleanly', async () => {
  const db = openDb(':memory:');
  const cat = t => /PAYROLL/.test(t.description) ? 'Income' : 'Uncategorised';
  insertTransactions(db, [
    { date: '2027-02-05', description: '******', amount: -3600 },              // masked midata row
    { date: '2027-02-07', description: 'CAFE', amount: -320 },                  // from a CSV, different wording
    { date: '2027-02-08', description: 'EMPLOYER LTD SALARY', amount: 200000 }, // from a CSV
    { date: '2027-02-06', description: 'ONLINE STORE', amount: -2000 },
  ], cat);
  // A duplicate the user deleted earlier stays deleted.
  deleteTransaction(db, db.prepare("SELECT id FROM transactions WHERE description = 'ONLINE STORE'").get().id);

  const { transactions } = await parseHsbcStatement(sample);
  const r = insertTransactions(db, transactions, cat, { matchDateAmount: true });
  // WATER CO fills the starred row; one CAFE, the salary and the deleted
  // ONLINE STORE match existing rows; the second CAFE and the rest are new.
  assert.deepEqual(r, { added: 5, duplicates: 0, filled: 1, matched: 3 });
  const live = db.prepare('SELECT date, description, amount FROM live ORDER BY date, id').all();
  assert.equal(live.length, 8);
  assert.ok(live.some(t => t.description === 'WATER CO'));
  assert.equal(live.filter(t => t.date === '2027-02-07').length, 2);
  assert.equal(live.filter(t => t.description.includes('ONLINE STORE')).length, 0);

  // Importing the same statement again adds nothing.
  assert.deepEqual(insertTransactions(db, transactions, cat, { matchDateAmount: true }), { added: 0, duplicates: 9, filled: 0, matched: 0 });
});

async function tinyPdf(lines) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const p = doc.addPage([595, 842]);
  for (const [s, x, y, alignRight] of lines) p.drawText(s, { x: alignRight ? x - font.widthOfTextAtSize(s, 8) : x, y, size: 8, font });
  return Buffer.from(await doc.save());
}

test('a statement that does not add up is reported, not trusted', async () => {
  const pdf = await tinyPdf([
    ['Date', 53, 394], ['Payment type and details', 116, 394], ['£ Paid out', 387, 394, true], ['£ Paid in', 470, 394, true], ['£ Balance', 549, 394, true],
    ['01 Mar 27', 53, 370], ['BALANCE BROUGHT FORWARD', 140, 370], ['100.00', 550, 370, true],
    ['02 Mar 27', 53, 358], ['DD', 113, 358], ['SOME BILL', 140, 358], ['30.00', 390, 358, true], ['75.00', 550, 358, true],  // should be 70.00
  ]);
  const r = await parseHsbcStatement(pdf);
  assert.equal(r.transactions.length, 1);
  assert.match(r.problems[0], /statement says 75\.00, transactions add up to 70\.00/);
});

test('a PDF that is not a statement is reported', async () => {
  const r = await parseHsbcStatement(await tinyPdf([['Hello, this is a letter', 60, 700]]));
  assert.ok(r.problems.some(p => /Couldn't find any transactions/.test(p)));
});
