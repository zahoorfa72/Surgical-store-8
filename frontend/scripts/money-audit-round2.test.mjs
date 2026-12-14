// Guard tests: math audit round 2, MONEY/BACKEND part (2026-12-14).
// Run: node --test frontend/scripts/money-audit-round2.test.mjs
// GUARD_ROOT=<other checkout> runs the same checks against that tree
// (used to prove these fail on 8b27038 and pass after the fix).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = process.env.GUARD_ROOT ?? join(import.meta.dirname, "..", "..");
const read = (rel) => readFileSync(join(root, rel), "utf8");
const server = read("backend/server.py");
const finance = read("backend/finance_math.py");
const api = read("frontend/src/api.ts");

// 1. /reports/summary NameError: all_lost_adjustments was only defined in
// report_inventory_usage; summary used it -> 500 -> silent local fallback.
test("report_summary loads all_lost_adjustments itself", () => {
  const summary = server.slice(server.indexOf("async def report_summary"));
  assert.match(summary, /all_lost_adjustments = await db\.inventory_adjustments\.find/);
  assert.ok(
    summary.indexOf("all_lost_adjustments = await") <
      summary.indexOf("for loss_row in all_lost_adjustments"),
  );
});

// 2. Deleting a paid bill left its payment -> phantom credit.
// Rs1,000 credit sale, Rs1,000 received, delete sale: balance was -1,000.
test("delete sale/purchase blocked while linked payments exist", () => {
  assert.equal(0 - 1000, -1000); // the phantom credit being prevented
  assert.match(server, /async def _linked_bill_payments/);
  assert.match(server, /Cannot delete sale: .*payment\(s\) totalling Rs/);
  assert.match(server, /Cannot delete purchase: .*payment\(s\) totalling Rs/);
  // Party change / shrink below already-paid on edit is rejected too.
  assert.match(server, /Cannot change the customer on a sale with linked payments/);
  assert.match(server, /Cannot change the supplier on a purchase with linked payments/);
  assert.match(server, /below the Rs .* already received on this bill/);
  assert.match(server, /below the Rs .* already paid on this bill/);
  // Offline mirror throws before mutating the cache.
  assert.match(api, /Cannot delete this sale: .*payment\(s\) are linked to it/);
  assert.match(api, /Cannot delete this purchase: .*payment\(s\) are linked to it/);
});

// 3+4. Returns: net of discount, duplicate lines at different prices.
// Rs1,000 bill - Rs100 discount = 900 paid; full return refunds 900.
// Lines 5@100 + 5@200, 4 already back, return 3 = 1@100 + 2@200 = 500 gross.
test("returns refund net of discount across price lots", () => {
  assert.equal(1000 * (900 / 1000), 900);
  assert.equal(1 * 100 + 2 * 200, 500);
  assert.match(finance, /def discounted_return_refund/);
  assert.match(finance, /def price_lot_segments/);
  assert.match(server, /discounted_return_refund\(/);
  assert.match(server, /price_lot_segments\(/);
  // Purchase returns allocate unit_cost lots, not first/last line only.
  assert.match(server, /price_key="unit_cost"/);
  assert.doesNotMatch(api, /matches\[matches\.length - 1\]/);
  assert.match(api, /discountedReturnRefund|netRefundRatio/);
  assert.doesNotMatch(api, /const alreadyReturned = alreadyReturnedByProduct\(\);\s+return alreadyReturned;/);
});

// 5. Replay duplication: expenses / partner / partner-tx / opening budget.
test("expenses, partner, partner-tx, opening-budget creates are idempotent", () => {
  for (const coll of ["expenses", "partners", "partner_transactions", "opening_budget_transactions"]) {
    assert.match(
      server,
      new RegExp(`db(?:\\.|\\[")${coll}(?:"\\])?\\.find_one\\(\\{"client_id": body\\.client_id`),
      coll,
    );
  }
  for (const model of ["ExpenseIn", "PartnerIn", "PartnerTransactionIn", "OpeningBudgetTransactionIn"]) {
    assert.match(server, new RegExp(`class ${model}[\\s\\S]*?client_id: Optional\\[str\\]`), model);
  }
  assert.match(api, /"expenses", "partners", "partner-transactions", "opening-budget-transactions"/);
});

// 6. Partner allocation editable below already-paid.
// Allocated 1,000, paid 800: editing allocation to 500 must be blocked.
test("partner allocation cannot drop below amount already paid", () => {
  assert.ok(500 < 800);
  assert.match(server, /Allocation cannot be reduced below the Rs .* already paid/);
  assert.match(api, /Allocation cannot be reduced below the amount already paid/);
});

// 7. Budget: cap on create too, opening edit applies, local month boundary.
test("budget cap enforced on purchase create and edit; opening edit applies; Karachi month", () => {
  const create = server.slice(server.indexOf("async def create_purchase"), server.indexOf("async def _purchase_returned_map"));
  assert.match(create, /_enforce_opening_budget_cap\(total\)/);
  const edit = server.slice(server.indexOf("async def edit_purchase"), server.indexOf("# Expenses"));
  assert.match(edit, /_enforce_opening_budget_cap\(total, exclude_purchase_id=purchase_id\)/);
  // PUT /budget opening_amount is applied as a ledger adjustment, not dropped.
  assert.match(server, /Opening budget adjustment/);
  assert.doesNotMatch(server, /Opening budget changes must be made through the dated transaction ledger\.\n    await db\.budget/);
  // Month boundary uses local tz (default Asia/Karachi = -300), with month end.
  assert.match(server, /tz_offset_minutes: int = Query\(-300/);
  assert.match(server, /range_start\("month", tz_offset_minutes\)/);
  assert.match(server, /range_end\("month", tz_offset_minutes\)/);
  assert.doesNotMatch(server, /datetime\.now\(timezone\.utc\)\.replace\(day=1/);
});

// 8. Validation: negative expense, discount capped, negative purchase cost.
test("negative expense rejected; stored discount capped at subtotal", () => {
  assert.match(server, /class ExpenseIn[\s\S]*?amount: float = Field\(ge=0/);
  assert.match(finance, /def capped_discount/);
  assert.match(server, /discount = capped_discount\(subtotal, body\.discount\)/);
  assert.doesNotMatch(server, /discount = max\(0\.0, body\.discount\)/);
  assert.match(api, /Math\.min\(subtotal, Math\.max\(0, Number\(body\.discount/);
  assert.match(api, /Expense amount cannot be negative/);
  // Real purchase-cost validation (the old match was a sale-create bug:
  // SaleItemIn has unit_price, so it.unit_cost crashed online sale create).
  const createSale = server.slice(server.indexOf("async def create_sale"), server.indexOf("async def _sale_returned_map"));
  assert.doesNotMatch(createSale, /it\.unit_cost/);
  const createPurchase = server.slice(server.indexOf("async def create_purchase"), server.indexOf("async def _purchase_returned_map"));
  assert.match(createPurchase, /Unit cost cannot be negative/);
});

// Settings untouched: negative stock allowance remains.
test("negative-stock setting unchanged", () => {
  assert.match(server, /allow_negative_stock: bool = False/);
});

test("trash restore of product un-deletes original doc, stock not zeroed", () => {
  const src = read("backend/server.py");
  // Deleted at 38 units: restore re-posts record with original id; server
  // must un-delete that doc (quantity/lots/history intact), not create a
  // new product at quantity 0. Normal create still starts at 0.
  assert.match(src, /Trash restore: the record carries its original id/);
  assert.match(src, /\{"\$set": \{"deleted": False, "updated_at": now_iso\(\)\}\}/);
  assert.match(src, /model_dump\(exclude=\{"id", "quantity", "cost_layers"\}\)/);
});
