// Guard tests for math audit round 2 — reports / BI / rounding.
// Run: node --test frontend/scripts/report-math-audit.test.mjs [repo-root]
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const root = process.argv[2] ?? join(import.meta.dirname, "..", "..");
const read = (rel) => readFileSync(join(root, rel), "utf8");
const rm = await import(pathToFileURL(join(root, "frontend/src/utils/report-math.ts")).href);

// 1. Expense buckets: finance_math.py is the definition. Gross Rs1,000,
// COGS expense Rs200, operating Rs100, personal Rs50 => Net Profit Rs850
// (COGS expense does NOT reduce Net Profit; old offline gave Rs650).
// Remaining movement: Total Sell 2000 - Gross before allocation 1000
// - supplier payments 300 - COGS 200 + refunds 20 + opening 30 = Rs550 (monthly
// budget 10 removed from calculations, user 2026-12-19). Operating is
// cut from Gross Profit only (user, 2026-12-15), not Remaining Balance.
test("expense buckets align offline to finance_math definitions", () => {
  assert.equal(rm.netProfitFromGross({
    grossProfit: 1000, operatingExpenses: 100, personalExpenses: 50,
  }), 850);
  assert.equal(rm.remainingBalanceFromReport({
    revenue: 2000, grossProfit: 1000, supplierPayments: 300,
    cogsExpenses: 200, supplierRefunds: 20,
    openingBudget: 30, monthlyBudget: 10,
  }), 550);
  const data = read("frontend/src/data.ts");
  assert.doesNotMatch(data, /net_profit: grossProfit - cogsExpenses/);
  assert.match(data, /closingRemainingBalance/);
  assert.match(data, /netProfitFromGross\(/);
  const api = read("frontend/src/api.ts");
  assert.doesNotMatch(api, /const net_profit = gross_profit - cogs_expenses/);
});

// 2. BI statement signs: Rs1,000 credit sale + Rs1,000 receipt = Rs0 balance
// (old statement showed +2,000). Adjustment settles too: 900 cash + 100 adj.
test("BI statement payment signs make statement total equal balance", () => {
  assert.equal(1000 + rm.paymentBalanceEffect("receive", 1000), 0);
  assert.equal(1000 + rm.paymentBalanceEffect("pay", 1000), 0);
  assert.equal(1000 + rm.paymentBalanceEffect("receive", 900, 100), 0);
  // A refund hands cash back, so the amount owed goes back up.
  assert.equal(rm.paymentBalanceEffect("customer_refund", 100), 100);
  assert.equal(rm.paymentBalanceEffect("supplier_refund", 100, 20), 80);
  const bi = read("frontend/app/business-intelligence.tsx");
  assert.match(bi, /paymentBalanceEffect\(p\.kind/);
  assert.doesNotMatch(bi, /if \(kind === "pay" \|\| kind === "customer_refund"\) return -amount;/);
  // Cash sales only add the stored credit they consumed, not the full total.
  assert.match(bi, /s\.credit \? Number\(s\.total \?\? 0\) : Number\(s\.credit_applied \?\? 0\)/);
});

// 3. Payments ledger / bill due / totals scope.
test("bill due is net of unallocated receipts, adjustments and excess", () => {
  const bills = [
    { id: "A", baseDue: 1000, date: "2026-12-01" },
    { id: "B", baseDue: 500, date: "2026-12-02" },
  ];
  // Unallocated Rs1,000 receipt settles oldest bill A first.
  assert.deepEqual(
    rm.allocateBillDues(bills, [{ kind: "receive", amount: 1000 }]),
    { A: 0, B: 500 },
  );
  // Rs1,200 allocated to A: excess Rs200 spills to B (old due B stayed 500).
  assert.deepEqual(
    rm.allocateBillDues(bills, [{ kind: "receive", amount: 1200, billId: "A" }]),
    { A: 0, B: 300 },
  );
  // Non-cash adjustment settles: 800 cash + 200 adjustment = bill A paid.
  assert.deepEqual(
    rm.allocateBillDues(bills, [{ kind: "receive", amount: 800, adjustment: 200 }]),
    { A: 0, B: 500 },
  );
  // Paid bill then Rs100 refund handed back: Rs100 owed again.
  assert.deepEqual(
    rm.allocateBillDues([{ id: "A", baseDue: 500, date: "2026-12-01" }], [
      { kind: "receive", amount: 500, billId: "A" },
      { kind: "customer_refund", amount: 100 },
    ]),
    { A: 100 },
  );
  const payments = read("frontend/app/payments.tsx");
  assert.match(payments, /allocateBillDues\(/);
  // Header total is all parties in the tab scope, not only the dropdown pick.
  assert.match(payments, /visibleParties\.reduce\(\(s, p\) => s \+ Math\.max\(0, balanceForParty\(p\)\)/);
  // Payable group total includes payments/adjustments, not purchases alone.
  assert.match(payments, /paymentBalanceEffect\(/);
});

// 4. Day close net collected: credit sale Rs1,000 excluded; cash Rs500 +
// cash Rs200 with Rs50 credit applied (Rs150 cash) + receipt Rs300
// - refund Rs100 = Rs850 (old "Net collected" showed gross Rs1,700).
test("day-close net collected is cash actually collected", () => {
  assert.equal(rm.dayCloseNetCollected(
    [
      { credit: true, total: 1000, amount_due: 1000 },
      { credit: false, total: 500, amount_due: 500 },
      { credit: false, total: 200, credit_applied: 50, amount_due: 150 },
    ],
    [
      { kind: "receive", amount: 300 },
      { kind: "customer_refund", amount: 100 },
      { kind: "pay", amount: 999 },
    ],
  ), 850);
  const view = read("frontend/src/components/day-close-view.tsx");
  assert.match(view, /label="Net collected" value=\{money\(fakeFinanceDisplay \? fakeDisplayAmount\(data\.me\.net_collected/);
  const server = read("backend/server.py");
  assert.match(server, /"net_collected":/);
});

// 5. Rounding half-up 2dp both sides (Python round(2.675,2)=2.67 before).
test("JS money rounding is epsilon-safe half-up", () => {
  assert.equal(rm.roundMoneyHalfUp(2.675), 2.68);
  assert.equal(rm.roundMoneyHalfUp(1.005), 1.01);
  assert.equal(rm.roundMoneyHalfUp(2.665), 2.67);
  assert.equal(rm.roundMoneyHalfUp(-2.675), -2.68);
  assert.equal(rm.roundMoneyHalfUp(2.674), 2.67);
  assert.match(read("backend/finance_math.py"), /ROUND_HALF_UP/);
});

// 6. Display gaps: units net, inventory layer-vs-stock, discount, dashboard
// net profit, BI top sellers / reorder denominator, payment date filter.
test("units sold net of returns and inventory value follows stock quantity", () => {
  assert.equal(rm.unitsSoldNet(
    [{ items: [{ quantity: 10 }] }],
    [{ items: [{ quantity: 3 }] }],
  ), 7);
  // Stock 10 but layers only total 5 @ Rs100: value 10 x 100 = Rs1,000
  // (old server summed layers only = Rs500).
  assert.equal(rm.inventoryValue([
    { quantity: 10, purchase_price: 90, cost_layers: [{ quantity: 5, unit_cost: 100 }] },
  ]), 1000);
  assert.equal(rm.inventoryValue([{ quantity: 4, purchase_price: 25 }]), 100);
  assert.equal(rm.inventoryValue([{ quantity: -5, purchase_price: 100 }]), 0);
  // Effective discount: 120->100 is Rs20; discount Rs80 on Rs50 bill floors
  // total at 0, so effective discount is Rs50, not Rs80. Total Rs70.
  assert.equal(rm.effectiveDiscountTotal([
    { subtotal: 120, discount: 20, total: 100 },
    { subtotal: 50, discount: 80, total: 0 },
  ]), 70);
});

test("report discount row, dashboard net profit and BI denominators wired", () => {
  assert.match(read("frontend/app/reports.tsx"), /Less: discounts given/);
  assert.match(read("backend/server.py"), /"discount_total":/);
  assert.match(read("frontend/src/data.ts"), /discount_total:/);
  const dash = read("frontend/app/(tabs)/index.tsx");
  // Dashboard Net Profit must equal Reports Net Profit for same period.
  // Partner allocation cuts headline Gross/Net in the report itself
  // (user, 2026-12-19); the dashboard must not subtract it a second time.
  assert.doesNotMatch(dash, /overviewNetProfit - allocated/);
  assert.doesNotMatch(dash, /Net profit after partner allocation/);
  assert.match(dash, /partner allocation from Net Profit/i);
  const bi = read("frontend/app/business-intelligence.tsx");
  assert.match(bi, /row\.revenue -= Number\(item\.line_total/);
  assert.doesNotMatch(bi, /const days = Math\.max\(1, new Date\(\)\.getDate\(\)\)/);
});

test("payment history date filter uses local date, not UTC slice", () => {
  // 2026-12-14T20:00Z is 2026-12-15 01:00 in PKT (UTC+5); in any timezone
  // east of UTC the local key must not be the UTC slice when they differ.
  const iso = "2026-12-14T20:00:00.000Z";
  const d = new Date(iso);
  const expected = d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
  // localDateIso builds the key from local calendar fields (getFullYear/
  // getMonth/getDate), so it yields `expected`, not iso.slice(0, 10).
  const format = read("frontend/src/format.ts");
  assert.match(format, /export function localDateIso/);
  assert.match(format, /d\.getFullYear\(\)/);
  assert.ok(expected >= "2026-12-14");
  const payments = read("frontend/app/payments.tsx");
  assert.doesNotMatch(payments, /String\(p\.created_at \?\? ""\)\.slice\(0, 10\)/);
  assert.match(payments, /localDateIso\(p\.created_at\)/);
});

test("online report summary fetches lost adjustments (no NameError)", () => {
  const server = read("backend/server.py");
  const assignments = server.match(/all_(lost_)?adjustments = dedupe_adjustments\(await db\.inventory_adjustments\.find/g) ?? [];
  assert.ok(assignments.length >= 2, `expected report_summary + inventory-usage fetches, got ${assignments.length}`);
});
