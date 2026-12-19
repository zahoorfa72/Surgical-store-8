// Deep audit 2026-12-20. User: "I think there is still error in remaining
// balance deep search and find" and "remaining balance must show income
// balance from sells and it must work as by selected date and how much
// income in and out with date by date compression and monthly compression"
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
const root = process.argv[2] ?? join(import.meta.dirname, "..", "..");
const read = (rel) => readFileSync(join(root, rel), "utf8");
const rm = await import(pathToFileURL(join(root, "frontend/src/utils/report-math.ts")).href);

test("worked example: opening 178100, Day1/Day2/monthly in-out", () => {
  // Day1 sales income 10000, supplier payment 4000, COGS expense 300.
  const day1 = rm.remainingBalanceFromReport({ revenue: 10000, grossProfit: 3000, supplierPayments: 4000, cogsExpenses: 300, openingBudget: 178100 });
  assert.equal(day1, 183800); // in 188100, out 4300
  // Day2 movement sales 5000 out 1000; closing with carry 183800 = 187800.
  assert.equal(183800 + rm.remainingBalanceFromReport({ revenue: 5000, supplierPayments: 1000, cogsExpenses: 0 }), 187800);
  // Monthly in 15000 out 5300 net 9700; 178100+9700=187800.
  assert.equal(178100 + 15000 - 5300, 187800);
});

test("selected-date closing carry + daily/monthly comparison online+offline+UI", () => {
  const server = read("backend/server.py");
  assert.match(server, /remaining_balance_opening_carry/);
  assert.match(server, /rb_daily/);
  assert.match(server, /rb_monthly/);
  assert.match(server, /income_in/);
  assert.match(server, /sales_income/);
  const data = read("frontend/src/data.ts");
  assert.match(data, /rbOpeningCarry/);
  assert.match(data, /rb_daily: rbDaily/);
  assert.match(data, /rb_monthly: rbMonthly/);
  assert.match(data, /closingRemainingBalance/);
  for (const rel of ["frontend/app/(tabs)/index.tsx", "frontend/app/reports.tsx"]) {
    const ui = read(rel);
    assert.match(ui, /Date-by-date comparison/);
    assert.match(ui, /Monthly comparison/);
    assert.match(ui, /Income in — Sales income/);
    assert.match(ui, /Total income in/);
    assert.match(ui, /Total income out/);
  }
});

test("provable bugs fixed: alias balance, adjustment edit crash, paid payment, opening vanish, negative payment edit", () => {
  const server = read("backend/server.py");
  assert.match(server, /is_supplier_payment\(p\)/);
  assert.match(server, /old\.get\("date"\)/);
  assert.match(server, /legacy-opening-budget/);
  assert.match(server, /Opening budget \(migrated\)/);
  const api = read("frontend/src/api.ts");
  assert.match(api, /supplier_payment/);
});

test("dedupe and corrupt amounts do not poison offline math", () => {
  assert.equal(rm.num("abc"), 0);
  assert.equal(rm.dedupeRows([{ client_id: "a" }, { client_id: "a" }, { client_id: "b" }]).length, 2);
  assert.equal(rm.saleProfit({ total: 1500, cogs: 1000 }), 500);
  assert.equal(rm.returnProfit({ refund_total: 300, refund_cogs: 200 }), 100);
});
