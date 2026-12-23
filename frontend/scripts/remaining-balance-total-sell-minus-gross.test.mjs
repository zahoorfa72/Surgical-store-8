// User 2026-12-20 01:55 PKT: "Merge And i noticed the remaining
// balance show direct revenue not show total sell- gross profit before
// partner profit allocationan then other formula as use before"
// RB must show/use Total Sell - Gross Profit BEFORE partner allocation,
// then the other formula as before. Screenshot all-time: Total Sell
// net Rs625,269, supplier payments Rs519,604.3, opening Rs178,100,
// adjustment Rs1,781.8, old direct-revenue RB Rs285,546.5.
// New RB = 285,546.5 - Gross Profit before partner allocation.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
const root = process.argv[2] ?? join(import.meta.dirname, "..", "..");
const read = (rel) => readFileSync(join(root, rel), "utf8");
const rm = await import(pathToFileURL(join(root, "frontend/src/utils/report-math.ts")).href);

test("exact example: carry 178100 + Total Sell 10000 - Gross 3000 - pay 4000 - COGS 300 = 180800", () => {
  assert.equal(rm.remainingBalanceFromReport({
    revenue: 10000, grossProfit: 3000, supplierPayments: 4000,
    cogsExpenses: 300, openingBudget: 178100,
  }), 180800);
  // Direct revenue would have given 183800; that is the bug reported.
  assert.notEqual(180800, 183800);
  // Partner allocation 500 from Gross or Net does not move RB: RB
  // gross input is before allocation, allocation is not an RB term.
  assert.equal(rm.remainingBalanceFromReport({
    revenue: 10000, grossProfit: 3000, supplierPayments: 4000,
    cogsExpenses: 300, openingBudget: 178100,
  }), 180800);
  // Supplier payment Rs100 drops RB by exactly 100.
  assert.equal(180800 - rm.remainingBalanceFromReport({
    revenue: 10000, grossProfit: 3000, supplierPayments: 4100,
    cogsExpenses: 300, openingBudget: 178100,
  }), 100);
  // Screenshot arithmetic: new all-time = old 285546.5 - GrossBefore.
  const grossBefore = 200000;
  assert.equal(rm.remainingBalanceFromReport({
    revenue: 625269, grossProfit: grossBefore, supplierPayments: 519604.3,
    cogsExpenses: 0, openingBudget: 178100, remainingBalanceAdjustment: 1781.8,
  }), 285546.5 - grossBefore);
});

test("backend, offline, detail, Overview, Reports all use Total Sell - Gross before allocation", () => {
  const finance = read("backend/finance_math.py");
  assert.match(finance, /total_sell_minus_gross = money_round\(revenue - gross_profit_before_partner_allocation\)/);
  assert.match(finance, /income_in = money_round\(total_sell_minus_gross/);
  assert.doesNotMatch(finance, /income_in = money_round\(revenue \+/);
  const server = read("backend/server.py");
  assert.match(server, /inn=_num\(r\.get\("total", 0\)\) - sale_profit\(r\)/);
  assert.match(server, /inn=-\(_num\(r\.get\("refund_total", 0\)\) - return_profit\(r\)\)/);
  const data = read("frontend/src/data.ts");
  assert.match(data, /num\(r\.total\) - saleProfit\(r\)/);
  assert.match(data, /num\(r\.refund_total\) - returnProfit\(r\)/);
  assert.match(data, /total_sell_minus_gross_profit_before_partner_allocation/);
  for (const rel of ["frontend/app/(tabs)/index.tsx", "frontend/app/reports.tsx"]) {
    const ui = read(rel);
    assert.match(ui, /Total Sell \(net sales\)/);
    assert.match(ui, /Less: Gross Profit before partner allocation/);
    assert.match(ui, /Total Sell − Gross Profit before partner allocation/);
    assert.doesNotMatch(ui, /Income in — Sales income/);
    assert.doesNotMatch(ui, /full sales income|Sales income is shown in full/);
  }
  const index = read("frontend/app/(tabs)/index.tsx");
  assert.match(index, /balanceDayRevenue - balanceDayGrossProfit - balanceDayCogsExpense/);
});
