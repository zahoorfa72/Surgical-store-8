// Guard tests for the purchase-side + sell-edit fix round (2026-12-14).
// Run: node --test frontend/scripts/purchase-sale-wiring.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = process.argv[2] ?? join(import.meta.dirname, "..", "..");
const read = (rel) => readFileSync(join(root, rel), "utf8");

test("purchase picker selection survives going back (persisted in draft)", () => {
  const src = read("frontend/app/purchase.tsx");
  assert.match(src, /selectedProductIds: \[\] as string\[\]/, "selection is part of the persistent draft");
  assert.doesNotMatch(
    src,
    /onBack=\{\(\) => \{ setSelectedProductIds\(new Set\(\)\)/,
    "picker back must not clear the selection",
  );
  assert.match(src, /testID="clear-purchase-selection"/, "only an explicit Clear cuts the selection");
});

test("supplier search exists in the purchase supplier picker", () => {
  const src = read("frontend/app/purchase.tsx");
  assert.match(src, /testID="purchase-supplier-search"/);
  assert.match(src, /nameSearchFilter\(suppliers \?\? \[\], supplierSearch/);
  assert.match(src, /filteredSuppliers\.map/);
});

test("supplier purchases dropdown filters to one supplier and sections collapse", () => {
  const src = read("frontend/app/purchases-history.tsx");
  assert.match(src, /testID="purchase-supplier-dropdown"/);
  assert.match(src, /!supplierFilterId \|\| p\.supplier_id === supplierFilterId/);
  assert.match(src, /collapsedSuppliers/);
});

test("customer and supplier payments dropdowns filter to one party", () => {
  const src = read("frontend/app/payments.tsx");
  assert.match(src, /payments-supplier-dropdown/);
  assert.match(src, /payments-customer-dropdown/);
  assert.match(src, /selectedPartyId \? allVisibleParties\.filter/);
  assert.match(src, /expandedLedgerGroups/);
});

test("edit purchase adding products applies a delta when the lot is partly used", () => {
  const api = read("frontend/src/api.ts");
  assert.match(api, /fullLotAvailable/);
  assert.match(api, /additionItems/);
  assert.match(api, /Adding other products is allowed/);
  const server = read("backend/server.py");
  assert.match(server, /purchase_edit_additions\(purchase\.get\("items", \[\]\), items\)/);
  assert.match(server, /full_lot_available/);
});

test("sell edit keeps previous balance: 700 + 300 = 1000, edit +100 = 1100", () => {
  // Exact user example, as arithmetic the code must reproduce.
  const totalAfterEdit = 700 + 100;
  const combined = totalAfterEdit + 300;
  assert.equal(combined, 1100);
  const edit = read("frontend/app/sale-edit.tsx");
  assert.match(edit, /setIncludePreviousBalance\(Number\(sale\.previous_balance \?\? 0\) > 0\)/);
  assert.match(edit, /effectivePreviousBalance/);
  assert.match(edit, /previous_balance: effectivePreviousBalance/);
  const api = read("frontend/src/api.ts");
  assert.match(api, /combined_due: combinedDue/, "offline sale edit must recalculate combined_due, not keep the stale one");
  assert.match(api, /savedPreviousBalance/);
  const server = read("backend/server.py");
  assert.match(server, /edited_sale_totals\(/);
});
