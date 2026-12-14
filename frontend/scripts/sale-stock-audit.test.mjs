// Guard tests for the sale -> stock deduction deep audit
// (user 2026-12-14: "check sale and cut stock from available stock i think
// there is error find deeply and fix if there is any error and
// miscalculation"; screenshot showed Dyclo Stock -5, Sold 8).
// Run: node --test frontend/scripts/sale-stock-audit.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = process.argv[2] ?? join(import.meta.dirname, "..", "..");
const read = (rel) => readFileSync(join(root, rel), "utf8");
const server = read("backend/server.py");
const offline = read("frontend/src/offline.tsx");
const products = read("frontend/app/(tabs)/products.tsx");

// --- Numeric proof of the duplicate-line local-stock bug -------------------
// Old applyStockDelta used items.find(...): sale lines Dyclo x3 + Dyclo x2
// from stock 10 deducted only the first line locally -> showed 7, real 5.
test("duplicate product lines deduct in full locally (10 - 3 - 2 = 5)", () => {
  const items = [
    { product_id: "dyclo", quantity: 3 },
    { product_id: "dyclo", quantity: 2 },
  ];
  const oldQty = 10 - Number(items.find((i) => i.product_id === "dyclo").quantity);
  assert.equal(oldQty, 7, "old find() logic under-deducted");
  assert.match(offline, /const lines = items\.filter\(\(i\) => i\.product_id === p\.id\)/);
  assert.match(offline, /const qty = lines\.reduce\(\(sum, i\) => sum \+ Number\(i\.quantity \?\? 0\), 0\)/);
  assert.doesNotMatch(offline, /const line = items\.find\(\(i\) => i\.product_id === p\.id\)/);
});

// --- Lost-response replay must not deduct twice -----------------------------
// Online POST commits, response lost -> app queues same body -> flush
// replays POST. Without client_id the server created a 2nd sale and cut
// stock again (10 - 4 - 4 = 2 instead of 6).
test("sale and purchase creates are idempotent by client_id", () => {
  assert.match(server, /class SaleIn[\s\S]*?client_id: Optional\[str\]/);
  assert.match(server, /existing_sale = await db\.sales\.find_one\(\{"client_id": body\.client_id/);
  assert.match(server, /existing_purchase = await db\.purchases\.find_one\(\{"client_id": body\.client_id/);
  assert.match(offline, /client_id: rawBody\?\.client_id \?\? `sale-/);
  assert.match(offline, /client_id: rawBody\?\.client_id \?\? `purchase-/);
  // The queued outbox body is the same body object carrying client_id.
  assert.match(offline, /\{ local_id: local\.id, kind: "sale", body, created_at: local\.created_at \}/);
});

// --- Same-inventory sale edit kept wrong FIFO lots --------------------------
// used_quantity was incremented BEFORE slicing, so the first line sliced
// from skip=its own quantity: layers [5@10] edited price-only kept 0 lots,
// later delete/return restored quantity with wrong/missing lots.
test("price-only sale edit slices original lots from the right offset", () => {
  const editSection = server.slice(server.indexOf("same_inventory ="), server.indexOf("# Prepare the replacement sale"));
  const sliceAt = editSection.indexOf("_cost_layer_slice(");
  const incrementAt = editSection.indexOf("used_quantity_by_product[it.product_id] = used_quantity_by_product.get(it.product_id, 0.0) + float(it.quantity)");
  assert.ok(sliceAt > 0 && incrementAt > sliceAt, "increment must happen after slicing");
});

// --- Returns -----------------------------------------------------------------
test("return against a deleted sale is rejected (no double stock restore)", () => {
  const createReturn = server.slice(server.indexOf("async def create_return"), server.indexOf("# Purchase returns"));
  assert.match(createReturn, /db\.sales\.find_one\(\{"_id": ObjectId\(body\.sale_id\), "deleted": \{"\$ne": True\}\}\)/);
});

test("returnable quantity aggregates duplicate sale lines (5 + 5 = 10)", () => {
  const createReturn = server.slice(server.indexOf("async def create_return"), server.indexOf("# Purchase returns"));
  assert.doesNotMatch(createReturn, /sale_items = \{it\["product_id"\]: it for it in sale\.get\("items", \[\]\)\}/);
  // Round 2: lines are kept as separate price lots and quantities summed
  // per product (5 + 5 = 10 returnable, priced 1x100 + 2x200 style).
  assert.match(createReturn, /sold_qty\[pid\] = sold_qty\.get\(pid, 0\.0\) \+ float\(sale_line\.get\("quantity", 0\) or 0\)/);
  assert.match(createReturn, /price_lot_segments\(/);
});

// --- Replenishment suggestions net of returns --------------------------------
// Dyclo: sold 8, returned 3 -> net sold 5. Counting gross 8 inflates the
// 30-day target and the suggested quantity.
test("replenishment sold quantity is net of customer returns", () => {
  assert.match(products, /useReturns\(\)/);
  assert.match(products, /soldByProduct\[line\.product_id\] = Math\.max\(0, \(soldByProduct\[line\.product_id\] \?\? 0\) - Number\(line\.quantity \?\? 0\)\)/);
});

// --- Areas audited and found correct (must stay) ------------------------------
test("backend sale create/edit/delete stock math stays aggregated and delta-based", () => {
  // Create: aggregate pre-check + per-line $inc deduction.
  assert.match(server, /requested = _aggregate_item_quantities\(body\.items\)/);
  assert.match(server, /\{"\$inc": \{"quantity": -it\.quantity\}/);
  // Negative stock only with explicit override.
  assert.match(server, /requested_qty > available and not body\.allow_negative_stock/);
  // Edit: available after restoring old quantity; delete restores net of returns.
  assert.match(server, /available_after_restore = float\(p\.get\("quantity", 0\) or 0\) \+ old_qty\.get\(product_id, 0\)/);
  assert.match(server, /restore = item_qty - skip_returned/);
});
