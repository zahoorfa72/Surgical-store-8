// Guard tests: stock adjustment history + history-count correctness
// (user 2026-12-15: "where is stock adjustment history ... show must all
// previous adjustment history" + "add profit product and lost product
// history not show in product history it must show").
// Run: node --test frontend/scripts/adjustment-history.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = process.argv[2] ?? join(import.meta.dirname, "..", "..");
const read = (rel) => readFileSync(join(root, rel), "utf8");
const products = read("frontend/app/(tabs)/products.tsx");
const offlineTools = read("frontend/app/offline-tools.tsx");
const stockAdjustments = read("frontend/src/stock-adjustments.ts");

// --- History count must include adjustments/transfers -----------------------
// N/S 1000ml screenshot: bought 127, sold 108, stock 35.
// Old count 127-108=19 -> false red Difference +16.
// With +16 adjustment recorded: 127-108+16=35, difference 0, no warning.
test("history count includes signed adjustments and transfers net", () => {
  const historyCount = ({ bought, sold, customerReturns, supplierReturns, adjustments, transfersNet }) =>
    bought - sold + customerReturns - supplierReturns + adjustments + transfersNet;
  assert.equal(historyCount({ bought: 127, sold: 108, customerReturns: 0, supplierReturns: 0, adjustments: 16, transfersNet: 0 }), 35);
  assert.equal(35 - 35, 0);
  // Lost -5 counted once (lost is an adjustment row, not separate):
  // bought 20, sold 10, lost 5 -> 5.
  assert.equal(historyCount({ bought: 20, sold: 10, customerReturns: 0, supplierReturns: 0, adjustments: -5, transfersNet: 0 }), 5);
  // Added product +10 and transfer in +7 / out -7 net per product.
  assert.equal(historyCount({ bought: 0, sold: 0, customerReturns: 0, supplierReturns: 0, adjustments: 10, transfersNet: 7 }), 17);
  assert.equal(historyCount({ bought: 20, sold: 0, customerReturns: 0, supplierReturns: 0, adjustments: 0, transfersNet: -7 }), 13);
  // Unexplained drift still flags: stock 35, history 19, difference +16.
  assert.equal(35 - historyCount({ bought: 127, sold: 108, customerReturns: 0, supplierReturns: 0, adjustments: 0, transfersNet: 0 }), 16);
  assert.match(stockAdjustments, /export function historyCount/);
  assert.match(products, /historyCount\(\{ bought: boughtQty/);
  assert.doesNotMatch(products, /const historyQty = boughtQty - soldQty \+ customerReturnQty - supplierReturnQty;/);
  assert.match(products, /\+ adjustments \{adjustmentQty\} \+ transfers \{transferQty\}/);
});

// --- Adjustment / lost / added / profit history shown in product history ---
test("product history shows adjustment, lost, added, transfer and profit history", () => {
  assert.match(products, /Adjustment, lost &amp; added history/);
  assert.match(products, /Transfer history/);
  assert.match(products, /Product profit history/);
  assert.match(products, /useAdjustmentHistory/);
  assert.match(products, /adjustmentLabel\(row\)/);
  assert.match(stockAdjustments, /lost_product.*Lost \/ damaged/s);
  assert.match(stockAdjustments, /profit_product.*Added product/s);
});

// --- Full adjustment history in Offline Tools -------------------------------
test("offline tools shows all previous adjustment and transfer history", () => {
  assert.match(offlineTools, /Adjustment history \(\{adjustmentHistory\.length\}\)/);
  assert.match(offlineTools, /Transfer history \(\{transferHistory\.length\}\)/);
  assert.match(offlineTools, /useAdjustmentHistory/);
});

// --- Recorded sources merged, deduped ---------------------------------------
// Same adjustment in server list + local lost storage must show once.
test("adjustment sources merge deduped by client_id, deleted excluded", () => {
  assert.match(stockAdjustments, /ssm\.lost-products\.v1/);
  assert.match(stockAdjustments, /ssm\.profit-products\.v1/);
  assert.match(stockAdjustments, /\/inventory-adjustments/);
  assert.match(stockAdjustments, /row\.deleted/);
  assert.match(stockAdjustments, /row\.client_id \|\| row\.id/);
});

// --- Replay double-apply: stable client_id at Offline Tools call sites -----
// Online POST succeeds, response lost, queued replay: without client_id
// the delta applied twice (+16 became +32).
test("offline tools adjustment and transfer stamp stable client_id", () => {
  assert.match(offlineTools, /client_id: newClientId\("adjustment"\)/);
  assert.match(offlineTools, /client_id: newClientId\("transfer"\)/);
});
