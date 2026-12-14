# Budget app

A personal budget tracker. It imports your real HSBC transactions, categorises them automatically, and shows your spending against your budget each month.

It uses Node's built-in SQLite, so you need **Node 22.5 or newer** (`node --version`). Run `npm install` once to add the PDF reader.

## Run it

```bash
npm start
```

Then open http://localhost:3000. The app only listens on your own machine, and your data stays in `data/budget.db`.

## Get your transactions from HSBC

1. Log in to HSBC online banking on a computer (the app doesn't offer downloads).
2. Open your current account (or credit card) and choose **Download transactions**.
3. Pick a date range and the **CSV** format.
4. In the budget app, click **Import statement**.

Overlapping statements are fine to import. Transactions you've already imported are skipped, so you can download "last 30 days" every week or two without worrying.

You can also import from the terminal: `npm run import -- ~/Downloads/TransactionHistory.csv`

### Masked midata rows

Midata sometimes hides a description as `******`. Import a normal CSV covering the same days and the app fills those rows in, matching on date and amount, instead of adding duplicates. Categories you've set by hand are kept, and your rules apply to the filled-in description.

### Duplicates and deleting

- If any transactions share the same date and amount, a banner offers to **Review** them. Delete the extra copy, or mark the group as **separate payments** (e.g. two kids' subs on the same day) and it won't be flagged again.
- Any transaction can be deleted with the **×** at the end of its row. Click once to arm it, then again to delete, and **Undo** is offered straight away. Deleted transactions are hidden rather than erased, so re-importing the same statement won't bring them back.

## Make it yours

The first time it runs, the app copies `config/*.example.json` to `config/budgets.json` and `config/rules.json`. Those two copies are yours. Git ignores them, so your real figures never go to GitHub. Only the example versions are committed.

- **`config/budgets.json`** sets your category list (`_categories`) and monthly **targets** for the categories you're actively limiting (e.g. Food). Every other category is compared with what you usually spend (the average of the previous 3 months).
- **`config/rules.json`** holds the auto-categorisation rules. Each rule is a piece of text, and any description containing it gets that category. The first match wins.
- In the app, change a transaction's category from its dropdown. You'll then be offered a **Save rule** option so the same kind of transaction gets that category automatically in future. Saved rules are added to `rules.json`.
- Some payments, like **GOCARDLESS DD**, don't say who they're for. For those, the app offers an **only for £X** option when you save a rule, so each amount can have its own category. Regular payments lists each GoCardless amount separately.
- Use the category **Transfers** for money moved between your own accounts. Transfers are left out of both spending and income.

### PDF statements

You can also import HSBC current account **statements as PDFs** (the monthly statements from online banking). Use them to fill in midata rows shown as `******`, or as your regular import.

- The app reads each page by where the text sits, then checks itself against the statement: every running balance, the opening and closing balances, and the money in/out totals must add up. If they don't, nothing is imported and you're told why.
- Statement wording differs slightly from the CSV downloads, so a PDF transaction with the same date and amount as one you already have counts as the same payment. Starred rows are filled in, and nothing is added twice. Re-importing the same PDF adds nothing.
- PDF reading uses Mozilla's PDF.js: run `npm install` once after updating.

## Reading the dashboard

- **Targets** show spending against your limit. The thin line on each bar shows where an even pace would be today.
- **Everything else** shows this month's spend, with a marker at your usual amount.
- **Regular payments** is worked out from your transactions: anything paid most months at a similar amount. It flags bills that have gone **up** or **down**, payments that are **new**, and ones that seem to have **stopped**.

- **Green** means within target. **Amber** means you're spending faster than the month is passing. **Red** means over target.
- Refunds are deducted from their category's spending.
- Rows highlighted in amber are uncategorised. Clear those first after each import.

## Cash (the page it opens on)

"How much can we spend before payday?" The Cash tab answers that, using the regular payments the app has already spotted.

- **Balance now:** type it in from your banking app (best), or the app uses the closing balance from your latest PDF statement or midata download, plus anything imported since. It shows where the figure came from and how old it is.
- **Next payday:** whichever regular pay (£500 or more) is due next. Pay on the last working day of the month is treated as such; otherwise weekend pay comes the working day before, and weekend bills the next working day.
- **Safe to spend until payday:** the **lowest** the balance gets before payday, once the regular bills still to come (and smaller regular money in, like child benefit, which is projected every 1, 2 or 4 weeks if that’s how it arrives) are taken into account, as a total, a day and a week. If it goes below zero the tab says how short you'll be, when, and how much overdraft is left (set your arranged overdraft limit at the bottom).
- **Still to come:** a timeline of each bill and payment in, with the balance after each. A bill that's a few days late and hasn't shown yet is still counted and flagged.

Anything irregular, like the weekly shop, isn't counted as a bill: it comes out of the "safe to spend" figure.

## Bills

The **Bills** tab lists your regular payments, worked out from your transactions: anything paid most months at a similar amount. It shows the monthly total, a breakdown by category, and each bill in the order it goes out. Bills that have gone **up**, are **new** or seem to have **stopped** are flagged.

## Debts

The **Debts** tab tracks your loans and credit cards. Add each one with what's owed, the interest rate and what you pay each month; for cards, add any 0% deal and when it ends. The figures are saved in your local database, never in the code.

- **Totals:** what you owe, what you pay each month, an estimate of this month's interest, and your debt-free date.
- **Each debt:** when it'll be paid off and the interest still to pay, a balance history line, and warnings, e.g. how much will still be owed when a 0% deal ends, or a payment that doesn't cover the interest.
- **Payments spotted automatically:** add the text that appears on your statement for that debt and recent payments are shown from your transactions.
- **Where extra money should go:** the app tries highest-interest-first and smallest-balance-first on your actual debts and recommends whichever costs less. Enter an extra monthly amount to see how much sooner you'd be debt-free and how much interest you'd save, with a chart.
- **Update balance** whenever you get a statement (a reminder appears after 35 days). **Paid off / remove** hides a debt, with undo.

Projections assume rates stay the same and nothing new is borrowed; minimum payments are estimated as interest + 1% (at least £25).

## Year view

Switch to **Year** at the top for this calendar year, this tax year (from 6 April) or the last 12 months. It shows each category month by month, with totals and monthly averages. A month that's noticeably above a category's average is shaded, and clicking any cell opens that month with the category expanded. Averages only count months that have transactions.

**Compare years** (at the bottom of the Year tab) puts each calendar year, or tax year if that's chosen above, side by side: money in by source, money out by category, and what was left over. Switch between **Totals** and **Per month**, which is fairer for years that are only partly imported. The current year is "so far", and **Change** compares it with the same stretch of last year, using only months that have data in both. Transfers are left out.

## Income

The **Income** tab tracks pay for everyone in the household: pay history, payslips, and checks against the tax rules. The figures are saved in your local database, never in the code.

- **Pay history:** each salary from a date, with any allowance that doesn't count for pension, the share actually paid (for part-time or term-time pay, e.g. 38.4 ÷ 52) and the pension rate. A chart shows pay over time, and each change shows its % rise.
- **Payslips:** enter them as they come. Each one is **checked against the tax rules** (tax code, including reduced codes, K codes and month-1 "/1" codes; NI; pension) for tax years 2024/25 to 2026/27, and matched to the take-home landing in your bank account.
- **Child benefit charge:** enter how many children get child benefit and the app estimates the higher earner's adjusted net income, the charge, and how much their tax code collects, and flags a big gap.
- **What would a pay rise mean?** Enter a new salary to see the change in take-home, how much of each extra £1 you keep, and the effect on the child benefit charge.
- **Work out pay from take-home:** pick a regular payment into your account and the app works backwards through the tax rules to the pay behind it.
- **Import pay history (CSV)** with columns `type,person,employer,date,salary,allowance,factor,pension_rate,tax_code,pensionable,non_pensionable,pension,pre_tax,tax,ni,post_tax,net,label`. `type` is `pay` (a salary from a date) or `payslip`; amounts in pounds. Importing the same file again adds nothing twice.

Tax years after 2026/27 use 2026/27's rates (thresholds are frozen until 2031). Estimates, not tax advice.

## Security

- The app only listens on your own computer (`127.0.0.1`), so traffic between your browser and the app never touches the network.
- It refuses requests addressed to any other host name (blocking DNS-rebinding attacks), and only accepts changes sent from its own pages (blocking other websites from changing or deleting your data).
- Security headers stop it from being embedded in other sites and keep responses out of caches.
- For phone access, use Tailscale: traffic is encrypted end to end, and `tailscale serve` gives an HTTPS address (`*.ts.net`) that the app accepts. To allow another host name, set `BUDGET_ALLOWED_HOSTS`.
- Your data lives in `data/budget.db`, which isn't encrypted by the app. Use full-disk encryption (FileVault on a Mac).

## Project layout

```
src/csv.js         CSV parsing (HSBC format, tolerant of others)
src/db.js          SQLite storage + duplicate detection
src/config.js      rules & budgets
src/report.js      targets vs actual, usual spend
src/recurring.js   regular payment detection
src/year.js        year / tax-year / last-12-months totals
src/debts.js       debt tracker, payoff projections, recommendation
src/security.js    host and origin checks, security headers
src/tax.js         UK income tax, NI and child benefit charge rules
src/income.js      pay history, payslips, checks, what-ifs
src/server.js      local web server + JSON API
src/page.html      the dashboard
test/              npm test
```

## Ideas for next steps

- Automatic imports through open banking (e.g. Enable Banking), so you don't need to download CSVs
- A 12-month trend chart per category
- Splitting one transaction across categories
- A "safe to spend today" figure
