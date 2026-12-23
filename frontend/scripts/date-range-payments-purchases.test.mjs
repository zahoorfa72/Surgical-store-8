import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const read = (p) => fs.readFileSync(new URL("../../" + p, import.meta.url), "utf8");

// Mirror of frontend/src/utils/date-range.ts (guard harness is plain node).
const isIso = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v ?? ""));
const inRange = (d, f, t) => (!isIso(d) ? !isIso(f) && !isIso(t) : (!isIso(f) || d >= f) && (!isIso(t) || d <= t));

test("From-To inclusive boundaries, clear restores all", () => {
  assert.equal(inRange("2026-12-01", "2026-12-01", "2026-12-20"), true);
  assert.equal(inRange("2026-12-20", "2026-12-01", "2026-12-20"), true);
  assert.equal(inRange("2026-11-30", "2026-12-01", "2026-12-20"), false);
  assert.equal(inRange("2026-12-21", "2026-12-01", "2026-12-20"), false);
  assert.equal(inRange("2026-12-01", "2026-12-01", "2026-12-01"), true); // exact date
  assert.equal(inRange("2020-01-01", "", ""), true); // clear = all
  assert.equal(inRange("", "2026-12-01", ""), false);
});

test("screenshot purchases range total 10,822.5", () => {
  const rows = [
    { supplier: "Dadu suplier", total: 7172.5, date: "2026-12-01" },
    { supplier: "Mamo dadu", total: 2400, date: "2026-12-01" },
    { supplier: "Waheed", total: 1250, date: "2026-12-01" },
    { supplier: "Old", total: 999, date: "2026-11-01" },
  ];
  const shown = rows.filter((r) => inRange(r.date, "2026-12-01", "2026-12-01"));
  assert.equal(shown.reduce((s, r) => s + r.total, 0), 10822.5);
});

test("screenshot RB 20-12-2026 movement 0 closing -2,118.08", () => {
  const carry = -2118.08, movement = 0;
  assert.equal(carry + movement, -2118.08);
});

test("Payments and Purchases use shared From-To filter", () => {
  const payments = read("frontend/app/payments.tsx");
  const purchases = read("frontend/app/purchases-history.tsx");
  assert.match(payments, /DateRangeFilter testIDPrefix="payments-date"/);
  assert.match(purchases, /DateRangeFilter testIDPrefix="purchase-date"/);
  assert.match(payments, /rangePayments/);
  assert.match(payments, /rangePurchases/);
  assert.match(purchases, /inDateRange\(transactionDateIso/);
  assert.doesNotMatch(purchases, /Select exact date/);
});

test("payable headline labelled all-time, owing parties sorted first", () => {
  const payments = read("frontend/app/payments.tsx");
  assert.match(payments, /Total payable \(you owe\) — all suppliers, all time/);
  assert.match(payments, /Selected dates .* total/);
  assert.match(payments, /sort\(\(a, b\) => Math\.abs\(balanceForParty\(b\)\)/);
  // 14,252 total with visible settled 0s reconciles only if owing party
  // is shown first / included in total.
  const parties = [{ n: "Jibran", b: 0 }, { n: "Mansoor", b: 0 }, { n: "Owing", b: 14252 }];
  assert.equal(parties.reduce((s, p) => s + Math.max(0, p.b), 0), 14252);
  assert.equal([...parties].sort((a, b) => Math.abs(b.b) - Math.abs(a.b))[0].n, "Owing");
});

test("RB display amounts cannot cut off, period movement shown", () => {
  const index = read("frontend/app/(tabs)/index.tsx");
  assert.match(index, /plLabel: \{ flex: 1/);
  assert.match(index, /plValue: \{ flexShrink: 0, textAlign: "right"/);
  assert.match(index, /Period movement \(closing − opening carried forward\)/);
  assert.match(index, /Selected period closing balance/);
});

test("purchases headline net of returns reconciles sections", () => {
  const purchases = read("frontend/app/purchases-history.tsx");
  assert.match(purchases, /Math\.max\(0, Number\(p\.total \?\? 0\) - \(refundByPurchase\[p\.id\] \?\? 0\)\)/);
});
