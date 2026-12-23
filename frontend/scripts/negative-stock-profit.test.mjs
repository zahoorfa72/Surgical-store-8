// Guard tests: negative-stock profit Option A + opening budget never
// blocks purchase (user 2026-12-23 cotton example + screenshot
// "Purchase exceeds remaining opening budget of 0.00", Cotton rolta
// 4inch 6 x 250 = Rs1,500, Zafar khoso, Update purchase).
// Run: node --test frontend/scripts/negative-stock-profit.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const root = process.argv[2] ?? join(import.meta.dirname, "..", "..");
const read = (rel) => readFileSync(join(root, rel), "utf8");
const {
  markNegativePending, allocatePurchaseToPending,
  deallocatePurchaseFromSales, pendingExposure,
} = await import(pathToFileURL(join(root, "frontend/src/utils/negative-stock.ts")).href);

function cottonSale(stockBefore = 0, qty = 6) {
  const layers = [];
  if (stockBefore > 0) layers.push({ quantity: stockBefore, unit_cost: 150, purchase_id: "old" });
  if (qty > stockBefore) layers.push({ quantity: qty - stockBefore, unit_cost: 150, purchase_id: null, cost_unverified: true });
  return {
    id: "s1", created_at: "2026-12-23T10:00:00+05:00", total: 200 * qty,
    cogs: 150 * qty, profit: 50 * qty,
    items: [{ product_id: "cotton", quantity: qty, line_cogs: 150 * qty,
              cost_layers_used: markNegativePending(layers, stockBefore, qty) }],
  };
}

test("cotton: stock 0 sell 6@200 profit +300, buy 6@250 profit -300", () => {
  const sale = cottonSale();
  assert.equal(sale.profit, 300);
  assert.equal(pendingExposure([sale], [], "cotton"), 6);
  const alloc = allocatePurchaseToPending([sale], [],
    { productId: "cotton", quantity: 6, unitCost: 250, purchaseId: "p1" });
  assert.equal(alloc, 6);
  assert.equal(sale.cogs, 1500);
  assert.equal(sale.profit, -300);
  // Offline replay of same purchase: no pending, no double correction.
  assert.equal(allocatePurchaseToPending([sale], [],
    { productId: "cotton", quantity: 6, unitCost: 250, purchaseId: "p1" }), 0);
  assert.equal(sale.profit, -300);
});

test("purchase edit 250->260 profit -360; delete back to +300", () => {
  const sale = cottonSale();
  allocatePurchaseToPending([sale], [], { productId: "cotton", quantity: 6, unitCost: 250, purchaseId: "p1" });
  assert.equal(deallocatePurchaseFromSales([sale], [], { purchaseId: "p1" }), 6);
  assert.equal(sale.profit, 300);
  allocatePurchaseToPending([sale], [], { productId: "cotton", quantity: 6, unitCost: 260, purchaseId: "p1" });
  assert.equal(sale.profit, -360);
  deallocatePurchaseFromSales([sale], [], { purchaseId: "p1" });
  assert.equal(sale.profit, 300);
});

test("partial stock 2 sell 6 buy 4@250 profit -100; partial fill", () => {
  const sale = cottonSale(2);
  allocatePurchaseToPending([sale], [], { productId: "cotton", quantity: 4, unitCost: 250, purchaseId: "p1" });
  assert.equal(sale.cogs, 1300);
  assert.equal(sale.profit, -100);
  const sale2 = cottonSale();
  allocatePurchaseToPending([sale2], [], { productId: "cotton", quantity: 4, unitCost: 250, purchaseId: "p2" });
  assert.equal(sale2.profit, -100);
  assert.equal(pendingExposure([sale2], [], "cotton"), 2);
  allocatePurchaseToPending([sale2], [], { productId: "cotton", quantity: 2, unitCost: 300, purchaseId: "p3" });
  assert.equal(sale2.profit, -400);
});

test("customer return before purchase cancels pending exposure", () => {
  const sale = cottonSale();
  const ret = { id: "r1", sale_id: "s1", items: [{ product_id: "cotton", quantity: 2,
    cost_layers_used: [{ quantity: 2, unit_cost: 150, pending_negative_stock: true }] }] };
  assert.equal(pendingExposure([sale], [ret], "cotton"), 4);
  assert.equal(allocatePurchaseToPending([sale], [ret],
    { productId: "cotton", quantity: 6, unitCost: 250, purchaseId: "p1" }), 4);
});

test("opening budget never blocks purchase create/edit (Rs1,500, remaining 0)", () => {
  const api = read("frontend/src/api.ts");
  const server = read("backend/server.py");
  assert.ok(!api.includes("Purchase exceeds remaining opening budget"),
    "frontend must not throw opening-budget cap");
  assert.ok(!/raise HTTPException\([^)]*Purchase exceeds/.test(server),
    "backend must not raise opening-budget cap");
  assert.ok(api.includes("Opening budget never blocks a purchase"));
  assert.ok(server.includes("Opening budget must NEVER block a purchase"));
});

test("wiring: sale pending, purchase allocate, offline allocate present", () => {
  const api = read("frontend/src/api.ts");
  const offline = read("frontend/src/offline.tsx");
  const server = read("backend/server.py");
  assert.ok(api.includes("markNegativePending"));
  assert.ok(api.includes("allocatePurchaseToPending"));
  assert.ok(offline.includes("pending_negative_stock") || offline.includes("markNegativePending"));
  assert.ok(server.includes("allocate_purchase_to_pending"));
  assert.ok(server.includes("deallocate_purchase_from_sales"));
});
