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
  // User correction 2026-12-20: Total Sell 10000 - Gross before
  // allocation 3000 - supplier payment 4000 - COGS 300 + opening
  // carry 178100 = 180800 (NOT direct revenue 183800).
  const day1 = rm.remainingBalanceFromReport({ revenue: 10000, grossProfit: 3000, supplierPayments: 4000, cogsExpenses: 300, openingBudget: 178100 });
  assert.equal(day1, 180800);
  // Supplier payment Rs100 more drops closing by exactly 100.
  assert.equal(day1 - rm.remainingBalanceFromReport({ revenue: 10000, grossProfit: 3000, supplierPayments: 4100, cogsExpenses: 300, openingBudget: 178100 }), 100);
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
    assert.match(ui, /Total Sell \(net sales\)/);
    assert.match(ui, /Less: Gross Profit before partner allocation/);
    assert.doesNotMatch(ui, /Income in — Sales income/);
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

test("opening budget counts once, permanent; delete/add/edit change amount exactly once", () => {
  // User 2026-12-20: "The opening budget count only one and it remain
  // permanent if i delete transaction of opening budget or add
  // transaction then amount change"
  const opening = [{ id: "o1", client_id: "legacy-opening-budget", amount: 178100, date: "2026-11-15" }];
  // Its own month: In once, no carry. Later month: carry once, In 0.
  let m = rm.openingBudgetMovement(opening, 178100, "2026-11-01", "2026-12-01");
  assert.equal(m.inPeriod, 178100); assert.equal(m.carryBefore, 0); assert.equal(m.total, 178100);
  m = rm.openingBudgetMovement(opening, 178100, "2026-12-01", "2027-01-01");
  assert.equal(m.inPeriod, 0); assert.equal(m.carryBefore, 178100); assert.equal(m.total, 178100);
  // Before its date: unchanged (0). All-time: once, ledger+legacy no double.
  m = rm.openingBudgetMovement(opening, 178100, "2026-10-01", "2026-11-01");
  assert.equal(m.total, 0);
  m = rm.openingBudgetMovement(opening, 178100, null, null);
  assert.equal(m.inPeriod, 178100); assert.equal(m.totalActive, 178100);
  // Delete transaction: amount drops exactly 178100 everywhere from
  // its date onward; stale legacy singleton must not resurrect it.
  const deleted = [{ ...opening[0], deleted: true }];
  for (const [start, end] of [["2026-11-01","2026-12-01"],["2026-12-01","2027-01-01"],[null,null]]) {
    m = rm.openingBudgetMovement(deleted, 178100, start, end);
    assert.equal(m.total, 0); assert.equal(m.totalActive, 0);
  }
  // Replay active copy after delete (same client_id) stays deleted;
  // duplicate replay of active counts once.
  m = rm.openingBudgetMovement([...deleted, opening[0]], 178100, null, null);
  assert.equal(m.total, 0);
  m = rm.openingBudgetMovement([opening[0], { ...opening[0], id: "o1-copy" }], 0, null, null);
  assert.equal(m.total, 178100);
  // Add new transaction Rs10,000 in December: rises once, permanent.
  const added = [...opening, { id: "o2", client_id: "add-1", amount: 10000, date: "2026-12-10" }];
  m = rm.openingBudgetMovement(added, 178100, "2026-12-01", "2027-01-01");
  assert.equal(m.carryBefore, 178100); assert.equal(m.inPeriod, 10000); assert.equal(m.total, 188100);
  m = rm.openingBudgetMovement(added, 178100, "2027-01-01", "2027-02-01");
  assert.equal(m.inPeriod, 0); assert.equal(m.carryBefore, 188100);
  // Edit 10000 -> 12500: delta +2500 exactly once.
  const edited = [opening[0], { id: "o2", client_id: "add-1", amount: 12500, date: "2026-12-10" }];
  m = rm.openingBudgetMovement(edited, 0, "2027-01-01", "2027-02-01");
  assert.equal(m.carryBefore, 190600);
  // Legacy singleton alone: once permanent, later month carry not In.
  m = rm.openingBudgetMovement([], 178100, "2026-12-01", "2027-01-01");
  assert.equal(m.carryBefore, 178100); assert.equal(m.inPeriod, 0);
  m = rm.openingBudgetMovement([], 178100, null, null);
  assert.equal(m.inPeriod, 178100); assert.equal(m.total, 178100);
  // Wiring: offline + Overview + server use the one-count rule;
  // server delete is a tombstone, legacy migrates before first add.
  const data = read("frontend/src/data.ts");
  assert.match(data, /openingBudgetMovement\(/);
  assert.match(data, /openingMovement\.carryBefore/);
  const server = read("backend/server.py");
  assert.match(server, /opening_budget_movement\(/);
  assert.match(server, /_migrate_legacy_opening_budget/);
  assert.match(server, /"deleted": True, "deleted_at"/);
  const screen = read("frontend/app/opening-budget.tsx");
  assert.match(screen, /counts only once and remains permanent/);
});
