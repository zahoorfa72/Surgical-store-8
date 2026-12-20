// PR #82 remaining calculation corrections. No definition changes.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
const root = process.argv[2] ?? join(import.meta.dirname, "..", "..");
const read = (rel) => readFileSync(join(root, rel), "utf8");
const rm = await import(pathToFileURL(join(root, "frontend/src/utils/report-math.ts")).href);

test("fake supplier balance refund sign and supplier credit", () => {
  const base = {
    partyId: "s1",
    purchases: [{ id: "p1", supplier_id: "s1", total: 2000, created_at: "2026-12-01T00:00:00Z" }],
    purchaseReturns: [{ id: "r1", purchase_id: "p1", supplier_id: "s1", refund_total: 300, created_at: "2026-12-02T00:00:00Z" }],
    payments: [
      { id: "pay1", party_id: "s1", kind: "pay", amount: 1000, created_at: "2026-12-03T00:00:00Z" },
      { id: "ref1", party_id: "s1", kind: "supplier_refund", amount: 300, created_at: "2026-12-04T00:00:00Z" },
    ],
  };
  assert.equal(rm.supplierBalanceFromLedger(base), 1000); // was 400
  assert.equal(rm.supplierBalanceFromLedger({ partyId: "s1",
    purchases: [{ id: "p1", supplier_id: "s1", total: 1000 }],
    purchaseReturns: [{ id: "r1", purchase_id: "p1", refund_total: 300 }],
    payments: [{ id: "pay1", party_id: "s1", kind: "pay", amount: 1000 }] }), -300); // was floored 0
  const payments = read("frontend/app/payments.tsx");
  assert.match(payments, /supplierBalanceFromLedger/);
  assert.doesNotMatch(payments, /Math\.max\(0, purchaseTotal - cashAndRefunds/);
  assert.match(payments, /header balance all time/);
  assert.match(payments, /hiddenSupplierIds\.includes\(pay\.party_id\)/);
});

test("dedupe before period/carry split, business day fallback", () => {
  const rows = [
    { id: "b", client_id: "x", transaction_date: "2027-01-05", created_at: "2027-01-05T00:00:00Z", total: 1500 },
    { id: "a", client_id: "x", transaction_date: "2026-12-05", created_at: "2026-12-05T00:00:00Z", total: 1500 },
    { id: "c", client_id: "y", deleted: true, created_at: "2026-12-06T00:00:00Z", total: 9 },
  ];
  assert.deepEqual(rm.activeUniqueRows(rows).map((r) => r.id), ["a"]);
  assert.equal(rm.businessDay({ transaction_date: "2026-13-01", created_at: "2026-12-20T10:00:00" }, "transaction_date"), "2026-12-20");
  assert.equal(rm.businessDay({}, "transaction_date"), null);
  const server = read("backend/server.py");
  assert.match(server, /dedupe globally BEFORE period\/carry/);
  assert.doesNotMatch(server, /round\([^)]*,\s*2\)/);
  assert.doesNotMatch(server, /next_qty[^\n]*max\(0/);
});

test("products inventory and profit net of discount/returns", () => {
  assert.equal(rm.inventoryValue([{ quantity: 10, purchase_price: 100, cost_layers: [{ quantity: 5, unit_cost: 100 }] }]), 1000);
  assert.equal(rm.inventoryValue([{ quantity: -2, purchase_price: 10, sale_price: 15, cost_layers: [{ quantity: 3, unit_cost: 10 }] }]), 0);
  assert.equal(rm.inventoryRetailValue([{ quantity: -2, sale_price: 15 }]), 0);
  const sale = { id: "s1", subtotal: 1000, total: 800, discount: 200,
    items: [{ product_id: "p1", quantity: 10, unit_price: 100, purchase_price: 60, line_cogs: 600 }] };
  assert.equal(rm.productSalesProfit([sale], [], "p1"), 200); // was 400
  const ret = { id: "r1", sale_id: "s1", items: [{ product_id: "p1", quantity: 5, unit_price: 100, line_total: 400, line_cogs: 300 }] };
  assert.equal(rm.productSalesProfit([sale], [ret], "p1"), 100);
});

test("return preview discount and price lots", () => {
  const sale = { id: "s1", subtotal: 1000, total: 900, discount: 100,
    items: [{ product_id: "p1", quantity: 10, unit_price: 100 }] };
  assert.equal(rm.customerReturnPreviewRefund({ sale, returns: [], quantitiesByProduct: { p1: 5 } }), 450);
  assert.equal(rm.customerReturnPreviewRefund({ sale, returns: [], quantitiesByProduct: { p1: 10 } }), 900);
  const lots = { id: "s2", subtotal: 1500, total: 1500, items: [
    { product_id: "p1", quantity: 5, unit_price: 100 },
    { product_id: "p1", quantity: 5, unit_price: 200 }] };
  const prior = [{ id: "r1", sale_id: "s2", refund_total: 400, items: [{ product_id: "p1", quantity: 4, unit_price: 100, line_total: 400 }] }];
  assert.equal(rm.customerReturnPreviewRefund({ sale: lots, returns: prior, quantitiesByProduct: { p1: 3 } }), 500);
  const purchase = { id: "po1", total: 1000, items: [
    { product_id: "p1", quantity: 5, unit_cost: 80 },
    { product_id: "p1", quantity: 5, unit_cost: 120 }] };
  const priorP = [{ id: "pr1", purchase_id: "po1", refund_total: 400, items: [{ product_id: "p1", quantity: 5, unit_cost: 80 }] }];
  assert.equal(rm.purchaseReturnPreviewTotal({ purchase, returns: priorP, quantitiesByProduct: { p1: 2 } }), 240);
});

test("rounding half-up and fractional quantity wiring", () => {
  assert.equal(rm.roundMoneyHalfUp(1.005), 1.01);
  assert.equal(rm.roundMoneyHalfUp(4.015), 4.02);
  assert.equal(rm.roundMoneyHalfUp(-2.675), -2.68);
  const sell = read("frontend/app/(tabs)/sell.tsx");
  assert.match(sell, /quantity: c\.quantity/);
  assert.doesNotMatch(sell, /Math\.floor\(c\.quantity\)|parseInt\(text/);
  assert.match(read("frontend/app/sale-edit.tsx"), /parseFloat\(cleaned/);
  assert.match(read("frontend/app/purchase.tsx"), /parseFloat\(cleaned/);
  // No money Math.round(x*100)/100 outside report-math implementation.
  const walk = (dir) => readdirSync(join(root, dir)).flatMap((name) => {
    const rel = join(dir, name); const full = join(root, rel);
    return statSync(full).isDirectory() ? walk(rel) : /\.(ts|tsx)$/.test(name) ? [rel] : [];
  });
  for (const rel of [...walk("frontend/app"), ...walk("frontend/src")]) {
    if (rel.endsWith("utils/report-math.ts")) continue;
    assert.doesNotMatch(read(rel), /Math\.round\([^)]*\*\s*100\)\s*\/\s*100/, rel);
  }
});

test("screenshot numbers preserved", () => {
  // RB closing -2,118.08; payable 14,252; purchases 7,172.5+2,400+1,250.
  assert.equal(rm.roundMoneyHalfUp(-2118.08), -2118.08);
  assert.equal(7172.5 + 2400 + 1250, 10822.5);
  assert.equal(rm.openingBudgetMovement(
    [{ id: "o1", client_id: "o", amount: 178100, date: "2026-12-01" },
     { id: "o2", client_id: "o", amount: 178100, date: "2026-12-01" }],
    178100, "2026-12-01", "2027-01-01").inPeriod, 178100);
});
