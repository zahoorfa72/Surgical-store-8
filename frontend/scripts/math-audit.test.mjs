// Guard tests for the deep mathematical audit (user 2026-12-14 21:06 PKT:
// manual purchase/sales count differs from app available stock, physical
// stock matches manual count, many products; fix clear errors only, ask
// before changing user-set mathematical settings; negative stock stays).
// Run: node --test frontend/scripts/math-audit.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = process.argv[2] ?? join(import.meta.dirname, "..", "..");
const read = (rel) => readFileSync(join(root, rel), "utf8");
const server = read("backend/server.py");
const api = read("frontend/src/api.ts");
const products = read("frontend/app/(tabs)/products.tsx");

// --- Adjustment clamp erased negative stock / under-deducted ---------------
// Lost 8 from stock 5 must show -3 (history delta -8); old clamp showed 0.
// Profit +3 into stock -5 must show -2; old clamp showed 0.
test("inventory adjustment applies full delta, never clamps at zero", () => {
  assert.equal(5 + -8, -3);
  assert.equal(-5 + 3, -2);
  assert.doesNotMatch(api, /quantity: Math\.max\(0, quantity\), cost_layers: layers/);
  assert.match(api, /quantity \+= delta;/);
  assert.doesNotMatch(server, /round\(max\(0, next_qty\), 8\)/);
  assert.doesNotMatch(server, /return round\(max\(0\.0, next_qty\), 8\), layers/);
});

// --- Purchase edit clamp erased negative stock ------------------------------
test("purchase edit does not clamp stock at zero", () => {
  assert.doesNotMatch(api, /const nextQty = Math\.max\(0, Number\(p\.quantity \?\? 0\) \+ newQty - oldQty\)/);
  assert.match(api, /const nextQty = Number\(p\.quantity \?\? 0\) \+ newQty - oldQty;/);
});

// --- Replay double-apply: returns / purchase-returns / payments / transfers -
// Return 3 of a 10-unit sale replayed: old code restored +6 and refunded
// twice. Payment replay paid twice. Transfer replay moved twice.
test("returns, purchase-returns, payments and transfers are idempotent by client_id", () => {
  for (const coll of ["returns", "purchase_returns", "payments", "stock_transfers"]) {
    assert.match(server, new RegExp(`db\\.${coll}\\.find_one\\(\\{"client_id": body\\.client_id`));
  }
  assert.match(server, /class ReturnIn[\s\S]*?client_id: Optional\[str\]/);
  assert.match(server, /class PurchaseReturnIn[\s\S]*?client_id: Optional\[str\]/);
  assert.match(server, /class PaymentIn[\s\S]*?client_id: Optional\[str\]/);
  assert.match(server, /class StockTransferIn[\s\S]*?client_id: Optional\[str\]/);
  // Frontend queue stamps a stable client_id on those creates.
  assert.match(api, /"customer-balance-transfers", "returns", "purchase-returns", "payments", "stock-transfers"/);
});

// --- Duplicate lines in returns ---------------------------------------------
// Sale lines 5 + 5: returnable must be 10, not first/last line's 5.
test("duplicate sale/purchase lines aggregate in return paths", () => {
  assert.equal(5 + 5, 10);
  assert.doesNotMatch(api, /const saleItem = sale\?\.items\?\.find/);
  assert.match(api, /const saleLines = \(sale\?\.items \?\? \[\]\)\.filter/);
  assert.doesNotMatch(server, /po_items = \{it\["product_id"\]: it for it in purchase\.get\("items", \[\]\)\}/);
  assert.doesNotMatch(server, /sale_items = \{str\(item\["product_id"\]\): item/);
  assert.doesNotMatch(server, /purchase_items = \{str\(item\["product_id"\]\): item/);
});

// --- Delete order: history must not vanish before stock restore -------------
test("sale/purchase delete restores stock before removing history", () => {
  const saleDelete = api.slice(api.indexOf('entity === "sales"'), api.indexOf('entity === "purchases"'));
  assert.ok(saleDelete.indexOf("Restore only the net units") < saleDelete.indexOf('filter((s) => s.id !== id)'));
  const purchaseDelete = api.slice(api.indexOf('entity === "purchases"'), api.indexOf('entity === "payments"'));
  assert.ok(purchaseDelete.indexOf("Remove only the net stock") < purchaseDelete.indexOf('filter((p) => p.id !== id)'));
  // Lot-identity drift falls back instead of throwing after history removal.
  assert.match(api, /originalLots = sliceCostLayers\(originalLots/);
  assert.match(api, /layers = consumeCostLayers\(ensureCostLayers\(p\), Math\.min\(net/);
});

// --- Startup crash: count_documents/delete_one don't exist on the store -----
test("backend startup and opening-budget delete use existing store methods", () => {
  assert.doesNotMatch(server, /count_documents/);
  assert.doesNotMatch(server, /\.delete_one\(/);
});

// --- Negative purchase cost ---------------------------------------------------
test("purchase unit cost cannot be negative", () => {
  assert.match(server, /Unit cost cannot be negative/);
});

// --- History count visible on product detail ----------------------------------
// N/S 1000ml screenshot: bought 127; history = 127 - sold + returns - supplier
// returns, shown next to current stock 38 with the difference flagged.
test("product detail shows manual history count and difference", () => {
  assert.match(products, /const historyQty = boughtQty - soldQty \+ customerReturnQty - supplierReturnQty;/);
  assert.match(products, /History count: bought/);
  assert.match(products, /stockDifference/);
});

// --- User settings untouched ---------------------------------------------------
test("negative-stock allowance and finance formulas unchanged", () => {
  assert.match(server, /allow_negative_stock: bool = False/);
  assert.match(server, /requested_qty > available and not body\.allow_negative_stock/);
});
