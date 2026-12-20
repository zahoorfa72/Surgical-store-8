// Supplier payments cut Remaining Balance; edit purchase crash guards.
// User 2026-12-19: "all suplier payment must cut from remaining balance
// and when i click edit purchase the app says something went wrong fix it"
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
const root = process.argv[2] ?? join(import.meta.dirname, "..", "..");
const read = (rel) => readFileSync(join(root, rel), "utf8");
const rm = await import(pathToFileURL(join(root, "frontend/src/utils/report-math.ts")).href);

test("all supplier payments cut RB once: canonical, legacy alias, dedupe", () => {
  const rows = [
    { kind: "pay", party_type: "supplier", amount: 100, client_id: "a" },
    { kind: "pay", party_type: "supplier", amount: 100, client_id: "a" }, // replay duplicate
    { kind: "supplier_payment", party_type: "supplier", amount: 50 },
    { kind: "pay", amount: 25 }, // legacy missing party_type
    { kind: "pay", party_type: "customer", amount: 999 }, // not supplier cash
    { kind: "receive", party_type: "customer", amount: 999 },
    { kind: "pay", party_type: "supplier", amount: 999, deleted: true },
  ];
  assert.equal(rm.supplierPaymentsTotal(rows), 175);
  // RB movement: Total Sell 10000 - Gross before allocation 2000
  // - supplier payments 175 = 7825 (user correction 2026-12-20)
  assert.equal(rm.remainingBalanceFromReport({ revenue: 10000, grossProfit: 2000, supplierPayments: 175, cogsExpenses: 0 }), 7825);
  assert.equal(rm.supplierRefundsTotal([{ kind: "supplier_refund", party_type: "supplier", amount: 40 }]), 40);
});

test("paid now on purchase creates one linked pay payment online+offline", () => {
  const purchase = read("frontend/app/purchase.tsx");
  assert.match(purchase, /purchase-paid-now-input/);
  assert.match(purchase, /paid_amount: paidNow/);
  assert.match(purchase, /cuts Remaining Balance once/);
  const server = read("backend/server.py");
  assert.match(server, /_ensure_purchase_paid_payment/);
  assert.match(server, /"kind": "pay"/);
  assert.match(server, /:paid/);
  const offline = read("frontend/src/offline.tsx");
  assert.match(offline, /Paid at purchase/);
  assert.match(offline, /total \?\? 0\) - paidNow/);
  const api = read("frontend/src/api.ts");
  assert.match(api, /Paid at purchase/);
});

test("payment date cuts RB in its period, adjustment labelled non-cash", () => {
  const payments = read("frontend/app/payments.tsx");
  assert.match(payments, /payment-date-input/);
  assert.match(payments, /transaction_date: paymentDate/);
  assert.match(payments, /non-cash — does not cut Remaining Balance/);
  assert.match(payments, /if \(busy\) return;/);
  const data = read("frontend/src/data.ts");
  assert.match(data, /rowDay\(p, "transaction_date"\)/);
  assert.match(data, /supplierPaymentsTotal\(payments/);
  const server = read("backend/server.py");
  assert.match(server, /payments = \[r for r in all_payments if _row_in_period\(r, start, end, tz_offset_minutes, "transaction_date"\)\]/);
});

test("edit purchase: old draft without productSearch cannot crash", () => {
  const draft = read("frontend/src/utils/use-persistent-draft.ts");
  assert.match(draft, /\{ \.\.\.\(initialValue as object\), \.\.\.\(stored\.value as object\) \}/);
  const purchase = read("frontend/app/purchase.tsx");
  assert.match(purchase, /const productSearch = purchaseDraft\.productSearch \?\? "";/);
  assert.doesNotMatch(purchase, /const \{ lines, costText, supplierId, transactionDate, productSearch/);
  assert.match(purchase, /Array\.isArray\(editing\.items\)/);
  assert.match(purchase, /String\(it\.batch_number \?\? ""\)/);
  assert.match(purchase, /String\(p\.name \?\? ""\)\.toLowerCase\(\)/);
  const server = read("backend/server.py");
  assert.match(server, /"items": d\.get\("items"\) or \[\]/);
});
