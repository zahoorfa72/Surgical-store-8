// Guard tests for the Remaining Balance (Overview) audit.
// Run: node --test frontend/scripts/remaining-balance-audit.test.mjs [repo-root]
//
// Current formula (definition NOT changed here; user to confirm):
//   Remaining = Net sales - Gross profit - supplier payments
//             - operating expenses - COGS expenses + supplier refunds
//             + opening purchase budget (dated entries in period)
//             + monthly expenses budget (in full, every period)
//             + admin-selected remaining_balance_adjustment
// Worked example used below: revenue 2000, gross profit 1000, supplier
// payments 300, operating 100, COGS 200, supplier refunds 20, opening 30,
// monthly 10, adjustment -5  =>  Remaining Rs455.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const root = process.argv[2] ?? join(import.meta.dirname, "..", "..");
const read = (rel) => readFileSync(join(root, rel), "utf8");
const rm = await import(pathToFileURL(join(root, "frontend/src/utils/report-math.ts")).href);

const EXAMPLE = {
  revenue: 2000, grossProfit: 1000, supplierPayments: 300,
  operatingExpenses: 100, cogsExpenses: 200, supplierRefunds: 20,
  openingBudget: 30, monthlyBudget: 10, remainingBalanceAdjustment: -5,
};

test("formula arithmetic: worked example is Rs455", () => {
  assert.equal(rm.remainingBalanceFromReport(EXAMPLE), 455);
});

// 1. Drilldown must add up. The balance detail modal omitted the operating
// expenses row: its rows summed to 455 + 100 = Rs555 against a Rs455
// headline. The Overview period card omitted gross profit, both budgets
// and the adjustment: its rows summed to 2000-300-100-200+20 = Rs1,420.
test("Overview statement rows include every formula component", () => {
  const index = read("frontend/app/(tabs)/index.tsx");
  const modal = index.slice(index.indexOf('financeDetailsOpen === "balance"'));
  assert.match(modal, /label="Operating expenses"/,
    "balance modal must show operating expenses (rows were Rs100 over headline)");
  assert.match(modal, /label="Gross profit"/);
  assert.match(modal, /label="COGS expenses"/);
  assert.match(modal, /label="Supplier payments"/);
  assert.match(modal, /label="Supplier refunds"/);
  assert.match(modal, /label="Opening purchase budget"/);
  assert.match(modal, /label="Monthly expenses budget"/);
  // Modal rows come from the same canonical report as the headline, not a
  // second local recomputation that can drift from it.
  assert.match(index, /balanceSelectedReport\?\.operating_expenses/);
  assert.match(index, /balanceSelectedReport\?\.opening_purchase_budget/);

  const card = index.slice(index.indexOf("Remaining balance (cash)"));
  assert.match(card, /label="Gross profit"/,
    "period card must show gross profit (rows were Rs965 over headline)");
  assert.match(card, /label="Opening purchase budget"/);
  assert.match(card, /label="Monthly expenses budget"/);
  assert.match(card, /remaining_balance_adjustment/);
  // The dead lost-stock transfer row would double-count if ever non-zero:
  // the formula has no such term (transfer is always 0 now).
  assert.doesNotMatch(card, /Lost stock transferred from Gross Profit/);
});

// 2. Period secondary figure: it recomputed the balance locally from the
// sales/payments/expenses lists but took the adjustment from the report —
// mixed sources. A deleted/uncached row or a stale budget list made the
// tile disagree with the same period's report (and with the card below).
// It must be the canonical period report value, same definition.
test("period Remaining tile uses the canonical period report", () => {
  const index = read("frontend/app/(tabs)/index.tsx");
  assert.match(index, /const selectedPeriodRemaining = Number\(data\?\.remaining_balance/);
  assert.doesNotMatch(index, /periodSales\.reduce/);
});

// 3. Movements list signs: every non-"pay" payment was shown "+", so a
// Rs100 customer refund (cash handed back) displayed as +Rs100.
test("balance movements list signs cash by payment kind", () => {
  const index = read("frontend/app/(tabs)/index.tsx");
  assert.match(index, /p\.kind === "pay" \|\| p\.kind === "customer_refund"/);
  assert.doesNotMatch(index, /p\.kind === "pay" \? "-" : "\+"/);
});

// 4. Offline report divergence (data.ts localReport vs backend):
//  - deleted rows in cache were counted offline, excluded online;
//  - a row with no date was counted in EVERY period offline (inRange
//    returned true), excluded from periods online;
//  - date-only strings parsed as UTC midnight, shifting opening-budget /
//    adjustment entries a day in negative-offset timezones;
//  - opening/monthly budget components were not returned, so the Overview
//    card could not show them offline.
test("offline local report matches backend row/date rules", () => {
  const data = read("frontend/src/data.ts");
  assert.match(data, /deleted !== true/, "localReport must drop deleted rows");
  assert.doesNotMatch(data, /if \(!iso\) return true;/,
    "dateless rows belong to all-time only, not every period");
  assert.match(data, /opening_purchase_budget: roundMoneyHalfUp\(openingBudgetForRange\)/);
  assert.match(data, /monthly_expenses_budget: roundMoneyHalfUp\(Number\(budget\.monthly_amount/);
  assert.match(data, /T00:00:00/, "date-only values parse as local midnight");
});

// 5. Editing the opening budget offline (Expenses screen, PUT /budget)
// updated opening_amount but not the dated ledger the report sums, so
// Remaining Balance did not move until sync. Opening Rs1,000 -> Rs1,500
// must add a +Rs500 dated delta immediately, exactly as the server does.
test("offline opening-budget edit writes the dated delta the report sums", () => {
  const api = read("frontend/src/api.ts");
  assert.match(api, /Opening budget adjustment/);
  assert.match(api, /amount: delta/);
});

// 6. Backend: an explicitly routed adjustment of a generic type was counted
// offline but silently ignored online (report only loaded lost/profit
// types). Rs500 routed to Remaining Balance must count on both.
test("backend report loads explicitly routed adjustments of any type", () => {
  const server = read("backend/server.py");
  assert.match(server,
    /all_adjustments = await db\.inventory_adjustments\.find\(\{"deleted": \{"\$ne": True\}\}\)/);
  // Adjustment with no date: local calendar day, not the UTC date slice
  // (2026-12-14T20:00Z is 2026-12-15 in Karachi).
  assert.match(server, /local_business_date/);
  assert.doesNotMatch(server, /"date": body\.date or ts\[:10\]/);
});

// 7. Legacy sale/expense with transaction_date "" or null was excluded
// online even when created_at was in period, but counted offline.
test("backend date query falls back to created_at for empty business date", () => {
  const server = read("backend/server.py");
  assert.match(server, /"transaction_date": \{"\$in": \[None, ""\]\}/);
});
