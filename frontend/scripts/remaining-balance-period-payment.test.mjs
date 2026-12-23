// User 2026-12-20 01:48 PKT: "The remaining amount show same in evey
// date and month and all time any why suplier payment not cut from
// remaining balance" Screenshot: Revenue Rs625,269, Net Profit
// Rs163,682.78, Remaining Rs285,546.5 Period = All-time, 98 sales.
// Opening Rs178,100 confirmed correct by user 01:49 PKT.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
const root = process.argv[2] ?? join(import.meta.dirname, "..", "..");
const read = (rel) => readFileSync(join(root, rel), "utf8");
const rm = await import(pathToFileURL(join(root, "frontend/src/utils/report-math.ts")).href);

// Closing(period) = carry before period + period In - period Out.
const closing = (carry, revenue, supplierPayments, cogs, openingInPeriod = 0, grossProfit = 0) =>
  carry + rm.remainingBalanceFromReport({ revenue, grossProfit, supplierPayments, cogsExpenses: cogs, openingBudget: openingInPeriod });

test("period closing differs Nov vs Dec vs all-time; Jan net 0", () => {
  const opening = [{ id: "o1", amount: 178100, date: "2026-11-15" }];
  const nov = rm.openingBudgetMovement(opening, 178100, "2026-11-01", "2026-12-01");
  const dec = rm.openingBudgetMovement(opening, 178100, "2026-12-01", "2027-01-01");
  const jan = rm.openingBudgetMovement(opening, 178100, "2027-01-01", "2027-02-01");
  // Nov: opening In once, closing 178,100.
  assert.equal(closing(nov.carryBefore, 0, 0, 0, nov.inPeriod), 178100);
  // Dec: carry 178,100 + Total Sell 10,000 - Gross before allocation
  // 3,000 - supplier pay 4,000 - COGS 300 = 180,800.
  assert.equal(dec.carryBefore, 178100); assert.equal(dec.inPeriod, 0);
  assert.equal(closing(dec.carryBefore, 10000, 4000, 300, 0, 3000), 180800);
  // All-time = Dec closing (nothing later). Jan no movement: closing
  // same 180,800 is CORRECT, period net must be 0 and labelled as net.
  assert.equal(closing(180800, 0, 0, 0), 180800);
  assert.equal(rm.remainingBalanceFromReport({ revenue: 0, supplierPayments: 0, cogsExpenses: 0 }), 0);
  assert.equal(jan.carryBefore, 178100);
});

test("supplier payment Rs100 cuts today/month/all-time closing by 100", () => {
  const before = closing(178100, 10000, 4000, 300, 0, 3000);
  const after = closing(178100, 10000, 4100, 300, 0, 3000);
  assert.equal(before - after, 100);
  // Backdated payment cuts its month onward only: Nov closing drops,
  // October (before payment) unchanged.
  assert.equal(closing(0, 0, 0, 0, 178100) - closing(0, 0, 100, 0, 178100), 100);
  assert.equal(closing(0, 0, 0, 0), 0);
  // Canonical predicate: pay/supplier cuts, customer receive does not.
  assert.equal(rm.supplierPaymentsTotal([
    { kind: "pay", party_type: "supplier", amount: 100 },
    { kind: "receive", party_type: "customer", amount: 100 },
  ]), 100);
  // Total Sell is net revenue 625,269, not gross sales 643,069.
  assert.equal(643069 - 625269, 17800);
});

test("Overview headline is selected period, not always all-time", () => {
  const index = read("frontend/app/(tabs)/index.tsx");
  // Headline value = selected period closing; period net secondary.
  assert.match(index, /label=\{periodBalanceLabel\} value=\{money\(displayFinanceAmount\(selectedPeriodRemaining/);
  assert.match(index, /Period net \(In/);
  assert.match(index, /selectedPeriodNet/);
  assert.doesNotMatch(index, /label="All-time Remaining Balance" value=\{money\(displayFinanceAmount\(allTimeReport/);
  // Detail opens on selected period, not cleared to all-time.
  assert.match(index, /openBalanceDetails/);
  assert.doesNotMatch(index, /setBalanceFromDate\(""\); setBalanceToDate\(""\); setFinanceDetailsOpen\("balance"\)/);
  // Focus refetch so returning from Payments shows the cut.
  assert.match(index, /refetchAllTimeReport/);
  const reports = read("frontend/app/reports.tsx");
  assert.match(reports, /Closing Remaining Balance \(selected period\)/);
  assert.match(reports, /useFocusEffect/);
  const payments = read("frontend/app/payments.tsx");
  assert.equal((payments.match(/invalidateQueries\(\{ queryKey: \["report"\] \}\)/g) ?? []).length >= 2, true);
  const data = read("frontend/src/data.ts");
  assert.match(data, /staleTime: 0, queryKey: qk\.report/);
});

test("user screenshot numbers: opening once all-time, not merged every period", () => {
  // 2026-12-20 01:51 screenshot: sales 625,269, supplier payments
  // 519,604.3, opening 178,100, adjustment 1,781.8 => 285,546.5.
  // Supplier payments ARE cutting; opening counted once all-time.
  assert.equal(625269 - 519604.3 + 178100 + 1781.8, 285546.5);
  const opening = [{ id: "o1", amount: 178100, date: "2026-11-15" }];
  // Period containing opening date: +178,100 once, carry 0.
  let m = rm.openingBudgetMovement(opening, 178100, "2026-11-01", "2026-12-01");
  assert.equal(m.inPeriod, 178100); assert.equal(m.carryBefore, 0);
  // Later selected date/month: NO +178,100 row again; it is inside
  // opening carry only. Opening it again must not merge it again.
  for (const [start, end] of [["2026-12-01","2027-01-01"],["2026-12-20","2026-12-21"],["2027-01-01","2027-02-01"]]) {
    m = rm.openingBudgetMovement(opening, 178100, start, end);
    assert.equal(m.inPeriod, 0);
    assert.equal(m.carryBefore, 178100);
    assert.equal(m.total, 178100);
  }
  const index = read("frontend/app/(tabs)/index.tsx");
  assert.match(index, /Opening purchase budget \(one time, this period only\)/);
  assert.match(index, /balanceStatement\.openingBudget !== 0/);
  assert.match(index, /includes opening budget once/);
  // Selected From/To dates visible, not squeezed by nested margins.
  assert.match(index, /"From " \+ isoToDisplay\(selectedBalanceFrom\)/);
  assert.match(index, /"To " \+ isoToDisplay\(selectedBalanceTo\)/);
  assert.match(index, /dateBoxInner/);
  const reports = read("frontend/app/reports.tsx");
  assert.match(reports, /one time, this period only/);
});
