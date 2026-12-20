// Deep profit + discount audit (user 2026-12-20 16:19 PKT). No definitions changed.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
const root = process.argv[2] ?? join(import.meta.dirname, "..", "..");
const read = (rel) => readFileSync(join(root, rel), "utf8");
const rm = await import(pathToFileURL(join(root, "frontend/src/utils/report-math.ts")).href);

test("discount capped at subtotal, effective discount, screenshot arithmetic", () => {
  assert.equal(rm.cappedDiscount(1000, 1500), 1000);
  assert.equal(rm.cappedDiscount(1000, -50), 0);
  assert.equal(rm.cappedDiscount(1000, 100.005), 100.01);
  assert.equal(rm.effectiveSaleDiscount({ subtotal: 50, discount: 80, total: 0 }), 50);
  assert.equal(rm.effectiveSaleDiscount({ total: 900, discount: 100 }), 100);
  // Screenshot: gross sales 643,069, revenue (net after discount+returns)
  // 625,269, difference 17,800 = discount + returns, not discount alone.
  assert.equal(643069 - 625269, 17800);
  assert.equal(rm.effectiveDiscountTotal([
    { subtotal: 643069, total: 630269, discount: 12800 },
  ]), 12800); // + returns 5,000 => revenue 625,269
  assert.equal(630269 - 5000, 625269);
  for (const rel of ["frontend/app/(tabs)/sell.tsx", "frontend/app/sale-edit.tsx",
    "frontend/src/api.ts", "frontend/src/offline.tsx"]) {
    assert.match(read(rel), /cappedDiscount\(subtotal/, rel);
  }
  assert.match(read("frontend/src/components/sales-list.tsx"), /effectiveSaleDiscount/);
});

test("sale/return/product profit after discount, previous balance excluded", () => {
  const sale = { id: "s1", subtotal: 1000, discount: 200, total: 800, cogs: 600,
    profit: 200, previous_balance: 300, combined_due: 1100, credit_applied: 0,
    items: [{ product_id: "p1", quantity: 10, unit_price: 100, purchase_price: 60, line_cogs: 600 }] };
  assert.equal(rm.saleProfit(sale), 200); // not 500 with previous, not 400 pre-discount
  assert.equal(rm.saleLineProfit(sale, sale.items[0]), 200);
  const ret = { id: "r1", sale_id: "s1", refund_total: 400, refund_cogs: 300, refund_profit: 100,
    items: [{ product_id: "p1", quantity: 5, unit_price: 100, line_total: 400, line_cogs: 300 }] };
  assert.equal(rm.returnProfit(ret), 100);
  assert.equal(rm.productSalesProfit([sale], [ret], "p1"), 100);
  // Legacy missing profit fallback total-cogs.
  assert.equal(rm.saleProfit({ total: 1500, cogs: 1000 }), 500);
  assert.equal(rm.returnProfit({ refund_total: 300, refund_cogs: 180 }), 120);
  const sell = read("frontend/app/(tabs)/sell.tsx");
  assert.match(sell, /Estimated item profit after discount/);
});

test("partner allocation gross/net/other, replay once", () => {
  const base = { grossProfitBeforeAllocation: 2850, operatingExpenses: 400, personalExpenses: 200 };
  const netAlloc = rm.profitAfterPartnerAllocation({ ...base,
    allocations: [{ kind: "profit_allocation", source: "net_profit", amount: 500, client_id: "a" },
      { kind: "profit_allocation", source: "net_profit", amount: 500, client_id: "a" }] });
  assert.equal(netAlloc.grossProfit, 2850); assert.equal(netAlloc.netProfit, 1750);
  const grossAlloc = rm.profitAfterPartnerAllocation({ ...base,
    allocations: [{ kind: "profit_allocation", source: "gross_profit_allocation", amount: 500 }] });
  assert.equal(grossAlloc.grossProfit, 2350); assert.equal(grossAlloc.netProfit, 1750);
  const other = rm.profitAfterPartnerAllocation({ ...base,
    allocations: [{ kind: "profit_allocation", source: "other", amount: 500 }] });
  assert.equal(other.grossProfit, 2850); assert.equal(other.netProfit, 2250);
  const legacy = rm.profitAfterPartnerAllocation({ ...base,
    allocations: [{ kind: "profit_allocation", source: "gross_profit", amount: 500 }] });
  assert.equal(legacy.grossProfit, 2850); assert.equal(legacy.netProfit, 1750);
  assert.match(read("backend/server.py"), /money_round\(body\.amount\) > available_net/);
});

test("wholesale profit/discount half-up, segment separate", () => {
  const wholesale = read("frontend/app/wholesale.tsx");
  assert.match(wholesale, /const profit = roundMoneyHalfUp\(net -/);
  assert.match(wholesale, /const discountValue = roundMoneyHalfUp/);
  assert.match(wholesale, /kept separate from retail/);
  // Item discount 10% of 333.33 = 33.33; cart 10% of 300 = 30; net 270.
  assert.equal(rm.roundMoneyHalfUp(333.33 * 0.1), 33.33);
});

test("profit overstatement: stale profit, bucket, zero-cost, FIFO tail", () => {
  assert.equal(rm.saleProfit({ total: 800, cogs: 600, profit: 400 }), 200);
  assert.equal(rm.returnProfit({ refund_total: 400, refund_cogs: 300, refund_profit: 250 }), 100);
  assert.equal(rm.expenseBucket({}), "operating");
  assert.equal(rm.expenseBucket({ bucket: "direct" }), "operating");
  assert.equal(rm.expenseBucket({ bucket: "cogs" }), "cogs");
  assert.deepEqual(rm.zeroCostAudit(
    [{ items: [{ quantity: 10, unit_price: 100,
      cost_layers_used: [{ quantity: 7, unit_cost: 60 }, { quantity: 3, unit_cost: 0 }] }] }],
    [{ quantity: 5, purchase_price: 0,
      cost_layers: [{ quantity: 2, unit_cost: 0 }, { quantity: 1, unit_cost: 50 }] }],
  ), { zero_cost_sold_quantity: 3, zero_cost_sales_value: 300, zero_cost_stock_quantity: 4 });
  // Excess layers keep newest tail online/offline, not old cheap head.
  assert.match(read("backend/server.py"), /for layer in reversed\(layers\)/);
  assert.match(read("frontend/src/api.ts"), /\[\.\.\.layers\]\.reverse\(\)/);
  assert.match(read("frontend/src/offline.tsx"), /reconcileCostLayers\(p\)/);
  assert.match(read("frontend/app/reports.tsx"), /Zero-cost check/);
  // Screenshot reconciliation: implied Gross 287,664.58, RB -2,118.08.
  assert.equal(Math.round((625269 - 519604.30 + 178100 + 1781.80 + 2118.08) * 100) / 100, 287664.58);
});
