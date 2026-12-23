// Guard tests for the Remaining Balance (Overview) audit.
// Run: node --test frontend/scripts/remaining-balance-audit.test.mjs [repo-root]
//
// Current formula (user 2026-12-20: "remaining balance must show income
// balance from sells ... by selected date and how much income in and
// out with date by date compression and monthly compression"):
//   Closing Remaining = opening carry + income in - income out
//   Income in = (Total Sell - Gross Profit before partner allocation)
//             + supplier refunds
//             + opening budget entries in period + positive adjustment
//   Income out = supplier payments + COGS expenses + negative adjustment
// Direct revenue is NOT Income In (user correction 2026-12-20 01:55).
// Operating still NOT deducted (user 2026-12-15, cuts Gross only).
// Worked example: Total Sell 2000 - Gross before allocation 1000
// - supplier payments 300 - COGS 200 + refunds 20 + opening 30
// monthly 10 IGNORED, adjustment -5 => movement Rs545.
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
  cogsExpenses: 200, supplierRefunds: 20,
  openingBudget: 30, monthlyBudget: 10, remainingBalanceAdjustment: -5,
};

test("formula arithmetic: Total Sell - Gross before allocation, worked example Rs545, operating/monthly not counted", () => {
  assert.equal(rm.remainingBalanceFromReport(EXAMPLE), 545);
  // Net Profit still cuts operating from Gross Profit: 1000-100-50=850.
  assert.equal(rm.netProfitFromGross({
    grossProfit: 1000, operatingExpenses: 100, personalExpenses: 50,
  }), 850);
});

// 1. Drilldown must add up. Operating expenses are NOT a Remaining
// Balance component (cut from Gross Profit only), so neither the balance
// modal nor the period card may show an operating row in the Remaining
// Balance statement — it would make rows sum Rs100 under the headline.
test("Overview statement rows include every formula component", () => {
  const index = read("frontend/app/(tabs)/index.tsx");
  const modalStart = index.indexOf("Remaining balance —");
  const modal = index.slice(modalStart,
    index.indexOf("Sales and supplier cash movements", modalStart));
  assert.doesNotMatch(modal, /label="Operating expenses"/,
    "balance modal must not deduct operating expenses again");
  assert.match(modal, /Total Sell \(net sales\)/);
  assert.match(modal, /Less: Gross Profit before partner allocation/);
  assert.doesNotMatch(modal, /Income in — Sales income/);
  assert.match(modal, /Opening balance carried forward \(includes opening budget once\)/);
  assert.doesNotMatch(modal, /label="Gross profit"/);
  assert.match(modal, /label="COGS expenses"/);
  assert.match(modal, /label="Supplier payments"/);
  assert.match(modal, /label="Supplier refunds"/);
  assert.match(modal, /label="Opening purchase budget \(one time, this period only\)"/);
  assert.doesNotMatch(modal, /label="Monthly expenses budget"/, "monthly budget removed 2026-12-19");
  // Modal rows come from the same canonical report as the headline, not a
  // second local recomputation that can drift from it.
  assert.match(index, /balanceSelectedReport\?\.opening_purchase_budget/);

  const cardStart = index.indexOf("Remaining balance (cash)");
  const card = index.slice(cardStart, index.indexOf("Cash & payments", cardStart));
  assert.doesNotMatch(card, /label="Operating expenses"/,
    "period card must not deduct operating expenses again");
  assert.match(card, /Opening balance \(carried forward\)|Opening balance carried forward/);
  assert.match(card, /Total Sell \(net sales\)/);
  assert.match(card, /Less: Gross Profit before partner allocation/);
  assert.doesNotMatch(card, /Income in — Sales income/);
  assert.match(card, /Total income in/);
  assert.match(card, /Total income out/);
  assert.match(card, /Date-by-date comparison/);
  assert.match(card, /Monthly comparison/);
  assert.match(card, /label="Opening purchase budget \(one time, this period only\)"/);
  assert.doesNotMatch(card, /label="Monthly expenses budget"/, "monthly budget removed 2026-12-19");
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
  assert.match(index, /isSupplierPayment\(p\) \|\| p\.kind === "customer_refund"/);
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
  assert.match(data, /monthly_expenses_budget: 0,/);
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
    /all_adjustments = dedupe_adjustments\(await db\.inventory_adjustments\.find\(\{"deleted": \{"\$ne": True\}\}\)/);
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

// 8. Deep audit 2026-12-19 (user: "i think there is issue in remaining
// balance system"): online writes did not invalidate the cached report.
// Supplier payment Rs100 online -> Overview kept showing old Remaining
// Balance (30s staleTime, no focus refetch; Payments screen only
// invalidated parties/payments). Central invalidation on every online
// write, like the offline queue path already did.
test("every online write invalidates derived reports", () => {
  const api = read("frontend/src/api.ts");
  const inner = api.slice(api.indexOf("async function apiRequestInner"));
  assert.match(inner, /if \(method !== "GET"\) \{\s*\/\/ Every online write can move Remaining Balance[\s\S]*?invalidateDerivedReports\(\);/);
});

// 9. Custom range with no dates fell through to range "custom": online
// treated it as all-time, offline excluded dateless rows (dateless sale
// Rs1,000/profit Rs400 + dateless supplier payment Rs100: online RB
// Rs500, offline Rs0). No dates = all-time on both.
test("custom range with no dates is all-time online and offline", () => {
  const index = read("frontend/app/(tabs)/index.tsx");
  assert.match(index, /range === "custom" \? "all" :/);
  const data = read("frontend/src/data.ts");
  assert.match(data, /if \(!iso\) return range === "all" \|\| range === "custom";/);
});

// 10. Balance modal: picking From with To cleared forced To = From
// ("2026-12-01" > ""), silently turning "From onward" into one day.
test("balance modal From-only stays open-ended", () => {
  const index = read("frontend/app/(tabs)/index.tsx");
  assert.match(index, /if \(selectedBalanceTo && iso > selectedBalanceTo\) setBalanceToDate\(iso\);/);
});

// 11. Balance modal loading fallback omitted the admin-selected
// adjustment (revenue 1,000 - gross 400 - supplier pay 100 + adjustment
// 700 = Rs1,200 canonical, fallback showed Rs500).
test("balance modal fallback includes Remaining Balance adjustment", () => {
  const index = read("frontend/app/(tabs)/index.tsx");
  assert.match(index, /const balanceDayAdjustment =/);
  assert.match(index, /\+ balanceDayAdjustment;/);
  assert.match(index, /balanceSelectedReport\?\.remaining_balance_adjustment \?\? balanceDayAdjustment/);
});

// 12. Modal drill-down signed in excluded items: operating/personal
// expenses and customer receipts/refunds are not Remaining Balance
// components and must not appear in its movements list.
test("balance movements list only Remaining Balance movements", () => {
  const index = read("frontend/app/(tabs)/index.tsx");
  assert.match(index, /balanceDayExpenses\.filter\(\(e: any\) => expenseBucket\(e\) === "cogs"\)/);
  assert.match(index, /balanceDayPayments\.filter\(\(p: any\) => isSupplierPayment\(p\) \|\| isSupplierRefund\(p\)\)/);
});

// 13. Dateless opening-budget entry Rs5,000 counted offline all-time,
// never online. Valid date required both sides; deleted rows excluded.
test("opening budget entries: deleted excluded, dateless counts all-time/carry not vanish", () => {
  const data = read("frontend/src/data.ts");
  // One-count permanent helper: deleted tombstone wins, legacy only
  // when no ledger row ever existed, dateless carries forward.
  assert.match(data, /openingBudgetMovement\(/);
  assert.match(data, /openingDay/);
  const server = read("backend/server.py");
  assert.match(server, /opening_rows = await db\.opening_budget_transactions\.find\(\{\}\)/);
  assert.match(server, /opening_budget_movement\(/);
});

// 14. Sub-cent components: backend rounds each component first; offline
// passed unrounded sums (revenue 100.004, gross 0.005: offline headline
// Rs100.00 vs rows/online Rs99.99). Corrupt amount must count 0, not
// poison the balance to Rs0.
test("offline Remaining Balance rounds components and survives corrupt amounts", () => {
  const data = read("frontend/src/data.ts");
  assert.match(data, /closingRemainingBalance/);
  assert.match(data, /rbOpeningCarry/);
  assert.equal(rm.remainingBalanceFromReport({
    revenue: 1000, grossProfit: 400, supplierPayments: 100,
    cogsExpenses: 0, supplierRefunds: 0, openingBudget: 0,
    monthlyBudget: 0, remainingBalanceAdjustment: "abc",
  }), 500);
});

// 15. Negative components rendered "- Rs -500" (loss period) /
// "+ Rs -3,000" (opening reduction). Sign must flip.
test("Remaining Balance rows flip sign for negative components", () => {
  const index = read("frontend/app/(tabs)/index.tsx");
  assert.match(index, /const minusRow = \(value: number\) => \(value >= 0 \? "- " : "\+ "\) \+ money\(Math\.abs\(value\)\);/);
  assert.match(index, /const plusRow = \(value: number\) => \(value >= 0 \? "\+ " : "- "\) \+ money\(Math\.abs\(value\)\);/);
});

// 16. Opening-budget screen opened offline with empty local storage wiped
// the budget cache ledger, dropping opening budget from Remaining
// Balance until next online fetch.
test("opening budget screen does not wipe cached ledger offline", () => {
  const screen = read("frontend/app/opening-budget.tsx");
  assert.match(screen, /const seed = \(cached \?\? \[\]\)\.length \? \(cached \?\? \[\]\) : \(budgetCache\?\.opening_transactions \?\? \[\]\);/);
  assert.match(screen, /getConnectionMode\(\)\) !== "offline" && !\(await hasPendingWrites\(\)\)/);
});

// 17. Edit first of multiple returns re-priced from later lots: sale
// 5@100 + 5@200, returns 3 (refund 300) + 3 (refund 400), RB Rs480.
// No-op edit of first return changed refund to 400, RB Rs420 phantom.
// Edited return keeps original position online and offline; cap counts all.
test("return edit keeps original lot position", () => {
  const server = read("backend/server.py");
  assert.match(server, /only returns\s*\n?\s*# created BEFORE it consume earlier price lots|Only returns\s*\n?\s*# created BEFORE it/);
  assert.match(server, /already_all\.get\(product_id, 0\.0\) \+ returned_in_this_edit/);
  const api = read("frontend/src/api.ts");
  assert.match(api, /Original-position pricing: only returns created BEFORE/);
  assert.match(api, /Original-position lots, like returns/);
});

// 18. Online timeout-after-commit duplicated payment/expense/return/
// opening-budget (no client_id on first attempt, replay invented one):
// supplier payment Rs1,000 cut Remaining Balance twice.
test("idempotent creates carry client_id on first attempt", () => {
  const api = read("frontend/src/api.ts");
  assert.match(api, /Idempotent creates must carry their client_id on the FIRST attempt/);
  assert.match(api, /body: writeBody/);
  assert.match(api, /queueWrite\(method, path, writeBody, expectedUpdatedAt\)/);
});

// 19. Queued DELETE replay after commit got 404 and blocked queue forever.
test("delete replay 404 does not block offline queue", () => {
  const api = read("frontend/src/api.ts");
  assert.match(api, /op\.method === "DELETE" && e instanceof ApiError && e\.status === 404/);
});

// 20. Supabase sort([("date",-1),...]) crashed GET /budget once a row
// existed; budget save applied but reported failure, phone kept stale
// monthly/opening amounts in offline Remaining Balance.
test("supabase store sort accepts mongo-style tuple list", () => {
  const store = read("backend/supabase_store.py");
  assert.match(store, /isinstance\(self\.sort_key, \(list, tuple\)\)/);
});

// 21. Backend range=day got lifetime opening budget, unknown/date: ranges
// silently all-time, invalid month/year 500. Karachi fallback dates:
// 2026-12-19T20:00Z is 2026-12-20 in Karachi, not 19th.
test("backend report range validation and Karachi fallback dates", () => {
  const server = read("backend/server.py");
  assert.match(server, /range\.startswith\("date:"\) and not date/);
  assert.match(server, /range not in \("today", "day", "week", "month", "year", "all"\)/);
  assert.match(server, /astimezone\(STORE_TZ\)\.date\(\)\.isoformat\(\)/);
  assert.doesNotMatch(server, /body\.date or now_iso\(\)\[:10\]/);
  // Invalid business dates re-checked, string/None amounts cannot crash.
  assert.match(server, /_row_in_period\(r, start, end, tz_offset_minutes, "transaction_date"\)/);
  assert.match(server, /def _num\(value\) -> float:/);
});

// 22. User 2026-12-19 20:36 PKT, Expenses Store budget screenshot
// (Opening 178100, Monthly 0, Expenses Total Rs12,200, Operating
// Rs4,700): "Remove this budget from expenses side and its calculations
// remain only opening budget from setting". Monthly value present in
// data must not move Remaining Balance; opening from Settings moves it
// exactly; Expenses has no budget card/modal; rows add without monthly.
test("monthly budget removed, opening budget Settings-only", () => {
  const base = { revenue: 2000, grossProfit: 1000, supplierPayments: 300, cogsExpenses: 200, supplierRefunds: 20, remainingBalanceAdjustment: -5 };
  assert.equal(rm.remainingBalanceFromReport({ ...base, openingBudget: 178100, monthlyBudget: 500 }),
               rm.remainingBalanceFromReport({ ...base, openingBudget: 178100, monthlyBudget: 0 }));
  assert.equal(rm.remainingBalanceFromReport({ ...base, openingBudget: 178100 })
             - rm.remainingBalanceFromReport({ ...base, openingBudget: 0 }), 178100);
  const expenses = read("frontend/app/expenses.tsx");
  assert.doesNotMatch(expenses, /budget-card|Store budget|Monthly expense budget|opening-budget-input/);
  const settings = read("frontend/app/settings.tsx");
  assert.match(settings, /Manage opening budget/);
  assert.match(settings, /\/opening-budget/);
  const index = read("frontend/app/(tabs)/index.tsx");
  assert.doesNotMatch(index, /Monthly expenses budget/);
  assert.match(index, /Opening purchase budget/);
  const finance = read("backend/finance_math.py");
  assert.doesNotMatch(finance, /\+ float\(monthly_expenses_budget/);
  const server = read("backend/server.py");
  assert.match(server, /monthly_expenses_budget = 0\.0/);
  const data = read("frontend/src/data.ts");
  assert.match(data, /monthly_expenses_budget: 0,/);
  assert.doesNotMatch(data, /monthlyBudget: roundMoneyHalfUp/);
});
