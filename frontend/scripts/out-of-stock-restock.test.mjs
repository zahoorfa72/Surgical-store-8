// Guard: 0/low stock sell with checkbox + direct restock from sale
// (user 2026-12-24). Run: node --test frontend/scripts/out-of-stock-restock.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
const root = process.argv[2] ?? join(import.meta.dirname, "..", "..");
const read = (rel) => readFileSync(join(root, rel), "utf8");
const { markNegativePending, allocatePurchaseToPending, pendingExposure } =
  await import(pathToFileURL(join(root, "frontend/src/utils/negative-stock.ts")).href);

test("stock 0 sell 6 allow-on: pending, no unverified blocker segment", () => {
  const used = [{ quantity: 6, unit_cost: 150, purchase_id: null, cost_unverified: true }];
  const marked = markNegativePending(used, 0, 6, true);
  assert.equal(marked.some((s) => s.cost_unverified), false);
  assert.equal(marked.reduce((n, s) => n + (s.pending_negative_stock ? s.quantity : 0), 0), 6);
});

test("low stock 2 unverified layers sell 6 allow-on: all unknown cost pending", () => {
  const used = [
    { quantity: 2, unit_cost: 150, purchase_id: null, cost_unverified: true, cost_issue: "missing_cost_layer" },
    { quantity: 4, unit_cost: 150, purchase_id: null, cost_unverified: true },
  ];
  const marked = markNegativePending(used, 2, 6, true);
  assert.equal(marked.some((s) => s.cost_unverified), false);
  const sale = { id: "s1", created_at: "2026-12-24T04:00:00+05:00", total: 1200, cogs: 900, profit: 300,
    items: [{ product_id: "cotton", quantity: 6, line_cogs: 900, cost_layers_used: marked }] };
  assert.equal(pendingExposure([sale], [], "cotton"), 6);
  // Direct restock 6@250 reprices whole unknown-cost sale: profit -300.
  assert.equal(allocatePurchaseToPending([sale], [], { productId: "cotton", quantity: 6, unitCost: 250, purchaseId: "p1" }), 6);
  assert.equal(sale.profit, -300);
});

test("allow-off keeps unverified positive stock blocking", () => {
  const used = [{ quantity: 2, unit_cost: 150, purchase_id: null, cost_unverified: true }];
  const marked = markNegativePending(used, 2, 2, false);
  assert.equal(marked.some((s) => s.cost_unverified), true);
});

test("wiring: backend/offline pass allow flag, sell screen restock direct", () => {
  const server = read("backend/server.py");
  const offline = read("frontend/src/offline.tsx");
  const api = read("frontend/src/api.ts");
  const sell = read("frontend/app/(tabs)/sell.tsx");
  assert.ok(server.includes("allow_negative_stock=bool(body.allow_negative_stock)"));
  assert.ok(offline.includes("markNegativePending(costLayersUsed, stockBefore, Number(it.quantity || 0), !!body.allow_negative_stock)"));
  assert.ok(api.includes("allow_negative_stock"));
  assert.ok(sell.includes("allow-out-of-stock-toggle-main"));
  assert.ok(sell.includes("restock-from-sale-"));
  assert.ok(sell.includes("cart-restock-"));
  assert.ok(sell.includes("save-restock-from-sale"));
  assert.ok(sell.includes("createPurchase"));
  assert.ok(sell.includes("Restock direct from sale"));
});
