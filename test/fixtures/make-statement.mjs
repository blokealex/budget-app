// Builds test/fixtures/sample-statement.pdf: a MADE-UP statement laid out like
// an HSBC UK current account statement. No real data. Run: node test/fixtures/make-statement.mjs
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { writeFileSync } from 'node:fs';

const doc = await PDFDocument.create();
const font = await doc.embedFont(StandardFonts.Helvetica);
const SIZE = 8, STEP = 11.4;
const COL = { date: 53.3, type: 113, details: 140.3, outR: 390, inR: 472, balR: 550 };

function page(headingY, rows, { summary } = {}) {
  const p = doc.addPage([595.44, 841.68]);
  const text = (s, x, y) => p.drawText(s, { x, y, size: SIZE, font });
  const right = (s, r, y) => text(s, r - font.widthOfTextAtSize(s, SIZE), y);
  // Transactions are drawn BEFORE the heading, like the real statements,
  // so the reader has to rely on positions, not drawing order.
  let y = headingY - 27;
  for (const row of rows) {
    if (row.date) text(row.date, COL.date, y);
    if (row.type) text(row.type, COL.type, y);
    if (row.details) text(row.details, COL.details, y);
    if (row.out) right(row.out, COL.outR, y);
    if (row.in) right(row.in, COL.inR, y);
    if (row.bal) right(row.bal, COL.balR, y);
    if (row.balD) { right(row.balD, COL.balR, y); text('D', COL.balR + 3, y); }   // "D" as a separate word
    y -= STEP;
  }
  text('Date', COL.date, headingY);
  text('Payment type and details', 116.6, headingY);
  right('£ Paid out', 387.3, headingY);
  right('£ Paid in', 470.5, headingY);
  right('£ Balance', 549.5, headingY);
  text('Mr A Sample & Mrs B Sample   00-00-00   12345678', 52.4, headingY + 49);
  if (summary) {
    let sy = 619;
    for (const [label, value] of summary) { text(label, 360.2, sy); right(value, 547, sy); sy -= 14.2; }
    text('1 Example Street', 60.8, 668.5); text('Anytown', 60.8, 657.7);
  }
}

page(394, [
  { date: '03 Feb 27', details: 'BALANCE BROUGHT FORWARD', bal: '50.00 D' },
  { date: '05 Feb 27', type: 'CR', details: 'EXAMPLE CHILD BENEFIT', in: '100.00' },
  { type: 'DD', details: 'WATER CO', out: '36.00' },
  { type: ')))', details: 'CORNER SHOP' },
  { details: 'ANYTOWN', out: '4.50', bal: '9.50' },
  { date: '06 Feb 27', type: 'VIS', details: 'ONLINE STORE' },
  { details: 'LONDON', out: '20.00', bal: '10.50 D' },
  { date: '07 Feb 27', type: ')))', details: 'CAFE' },
  { details: 'ANYTOWN', out: '3.20' },
  { type: ')))', details: 'CAFE' },
  { details: 'ANYTOWN', out: '3.20', balD: '16.90' },
  { details: 'BALANCE CARRIED FORWARD', bal: '16.90 D' },
], { summary: [['Opening Balance', '£50.00 D'], ['Payments In', '£2,100.00'], ['Payments Out', '£968.00'], ['Closing Balance', '£1,082.00']] });

page(615, [
  { details: 'BALANCE BROUGHT FORWARD', bal: '16.90 D' },
  { date: '08 Feb 27', type: 'CR', details: 'EMPLOYER PAYROLL', in: '2,000.00' },
  { type: 'DD', details: 'MORTGAGE CO', out: '900.00', bal: '1,083.10' },
  { date: '09 Feb 27', type: 'DR', details: 'OVERDRAFT INTEREST' },
  { details: 'TO 02FEB2027', out: '1.10', bal: '1,082.00' },
  { date: '09 Feb 27', details: 'BALANCE CARRIED FORWARD', bal: '1,082.00' },
]);

writeFileSync(new URL('./sample-statement.pdf', import.meta.url), await doc.save());
console.log('wrote sample-statement.pdf');
