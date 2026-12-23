/**
 * Pure report / BI / ledger arithmetic (math audit round 2).
 *
 * These mirror backend/finance_math.py exactly so online and offline
 * reports agree. Expense-bucket routing (user formula, finance_math.py):
 *   Net Profit        = Gross Profit - operating - personal (+ adjustments)
 *                       COGS expenses do NOT reduce Net Profit.
 *   Remaining Balance = Net Sales - Gross Profit - supplier payments
 *                       - COGS expenses + supplier refunds
 *                       + opening budget only (+ adjustments); monthly
 *                       expense budget removed 2026-12-19, ignored if passed
 *                       Operating expenses are cut from Gross Profit only
 *                       (user, 2026-12-15), never from Remaining Balance.
 *   Partner allocation cuts the profit it was taken from (user,
 *   2026-12-19): Gross-source cuts Gross (Net falls once through the
 *   formula), Net-source cuts Net only, Other cuts neither. Remaining
 *   Balance always uses pre-allocation Gross Profit.
 * No imports: guard tests load this file directly in Node.
 */

export function roundMoneyHalfUp(value: number): number {
  const v = Number(value ?? 0);
  if (!Number.isFinite(v)) return 0;
  // Epsilon-safe half-up to 2dp, matching Python Decimal ROUND_HALF_UP:
  // 2.675 -> 2.68, 1.005 -> 1.01, -2.675 -> -2.68 (away from zero).
  const sign = v < 0 ? -1 : 1;
  return (sign * Math.round((Math.abs(v) + 1e-9) * 100)) / 100;
}

export function netProfitFromGross(input: {
  grossProfit: number;
  operatingExpenses: number;
  personalExpenses: number;
  netProfitAdjustment?: number;
  lostDeduction?: number;
  profitAddition?: number;
}): number {
  return roundMoneyHalfUp(
    Number(input.grossProfit ?? 0)
    - Number(input.operatingExpenses ?? 0)
    - Number(input.personalExpenses ?? 0)
    - Number(input.lostDeduction ?? 0)
    + Number(input.profitAddition ?? 0)
    + Number(input.netProfitAdjustment ?? 0),
  );
}

export type PartnerAllocationRow = {
  kind?: string;
  source?: string;
  amount?: number;
  deleted?: boolean;
};

/**
 * Which profit an allocation cuts. Legacy allocations stored
 * source="gross_profit" but always meant Net Profit (that value only meant
 * Gross for cash in/out), so only the explicit new
 * "gross_profit_allocation" cuts Gross. Mirrors finance_math.py.
 */
export function partnerAllocationSource(row: PartnerAllocationRow): "gross" | "net" | "other" | null {
  if (row.kind !== "profit_allocation" || row.deleted === true) return null;
  if (row.source === "gross_profit_allocation") return "gross";
  if (row.source === "other") return "other";
  return "net";
}

export function partnerAllocationTotals(rows: PartnerAllocationRow[] = []) {
  const totals = { gross: 0, net: 0, other: 0 };
  const seen = new Set<string>();
  for (const row of rows ?? []) {
    const cid = String((row as any).client_id ?? "").trim();
    if (cid) { if (seen.has(cid)) continue; seen.add(cid); }
    const source = partnerAllocationSource(row);
    if (source) totals[source] += Number(row.amount ?? 0) || 0;
  }
  return {
    gross: roundMoneyHalfUp(totals.gross),
    net: roundMoneyHalfUp(totals.net),
    other: roundMoneyHalfUp(totals.other),
    total: roundMoneyHalfUp(totals.gross + totals.net),
  };
}

/**
 * Headline Gross/Net after partner allocation. Example: Gross Rs2,850,
 * operating Rs400, personal Rs200 => Net Rs2,250. Allocate Rs500 from Net
 * => Gross 2,850, Net 1,750. Allocate Rs500 from Gross => Gross 2,350,
 * Net 1,750 (cut once, not twice).
 */
export function profitAfterPartnerAllocation(input: {
  grossProfitBeforeAllocation: number;
  operatingExpenses: number;
  personalExpenses: number;
  netProfitAdjustment?: number;
  lostDeduction?: number;
  profitAddition?: number;
  allocations?: PartnerAllocationRow[];
}) {
  const allocation = partnerAllocationTotals(input.allocations ?? []);
  const grossBefore = roundMoneyHalfUp(Number(input.grossProfitBeforeAllocation ?? 0));
  const grossProfit = roundMoneyHalfUp(grossBefore - allocation.gross);
  const netBefore = netProfitFromGross({
    grossProfit: grossBefore,
    operatingExpenses: input.operatingExpenses,
    personalExpenses: input.personalExpenses,
    netProfitAdjustment: input.netProfitAdjustment,
    lostDeduction: input.lostDeduction,
    profitAddition: input.profitAddition,
  });
  const netProfit = roundMoneyHalfUp(netBefore - allocation.gross - allocation.net);
  return {
    grossProfitBeforeAllocation: grossBefore,
    grossProfit,
    netProfitBeforeAllocation: netBefore,
    netProfit,
    allocation,
  };
}

export type PaymentRow = { kind?: string; party_type?: string; amount?: number; client_id?: string | null; deleted?: boolean };
const SUPPLIER_PAYMENT_KINDS = new Set(["pay", "supplier_payment", "payment", "paid"]);
const SUPPLIER_REFUND_KINDS = new Set(["supplier_refund", "refund_from_supplier"]);
function isSupplierParty(row: PaymentRow): boolean {
  const t = String(row.party_type ?? "").trim().toLowerCase();
  return t === "" || t === "supplier";
}
/** All supplier cash payments cut Remaining Balance exactly once (mirrors finance_math.py). */
export function isSupplierPayment(row: PaymentRow): boolean {
  return row.deleted !== true && SUPPLIER_PAYMENT_KINDS.has(String(row.kind ?? "").trim().toLowerCase()) && isSupplierParty(row);
}
export function isSupplierRefund(row: PaymentRow): boolean {
  return row.deleted !== true && SUPPLIER_REFUND_KINDS.has(String(row.kind ?? "").trim().toLowerCase()) && isSupplierParty(row);
}
export function dedupePayments<T extends PaymentRow>(rows: T[] = []): T[] {
  const seen = new Set<string>(); const out: T[] = [];
  for (const row of rows ?? []) {
    const cid = String(row.client_id ?? "").trim();
    if (cid) { if (seen.has(cid)) continue; seen.add(cid); }
    out.push(row);
  }
  return out;
}
export function dedupeRows<T extends { client_id?: string | null }>(rows: T[] = []): T[] {
  const seen = new Set<string>(); const out: T[] = [];
  for (const row of rows ?? []) {
    const cid = String((row as any)?.client_id ?? "").trim();
    if (cid) { if (seen.has(cid)) continue; seen.add(cid); }
    out.push(row);
  }
  return out;
}
export type OpeningBudgetRow = {
  id?: string; _id?: string; client_id?: string | null; amount?: number;
  date?: string | null; deleted?: boolean;
};
/**
 * Opening budget counts ONLY ONCE and remains permanent (user,
 * 2026-12-20: "The opening budget count only one and it remain
 * permanent if i delete transaction of opening budget or add
 * transaction then amount change").
 * - An entry is Income In only in its own transaction period; in every
 *   later selected period it sits in opening carry, never In again.
 * - Delete removes exactly that entry once (a deleted tombstone wins
 *   over a replayed active copy with same client_id/id); add/edit move
 *   the balance by exactly the amount/delta, then carry permanently.
 * - Duplicate replay (same client_id or id) counts once.
 * - Legacy singleton amount counts once ONLY when no ledger row has
 *   ever existed; once any row exists (even deleted) the ledger is the
 *   truth, so deleting the last entry cannot resurrect the singleton,
 *   and ledger + Settings total never double-count.
 * - Dateless entries are permanent: carry before a selected period,
 *   In for all-time / to-date selections, never vanishing.
 * Mirrors opening_budget_movement in backend/finance_math.py.
 */
export function openingBudgetMovement(
  rows: OpeningBudgetRow[] = [],
  legacyAmount = 0,
  periodStart: string | null = null,
  periodEnd: string | null = null,
) {
  const raw = rows ?? [];
  const keyOf = (row: OpeningBudgetRow) =>
    String(row?.client_id ?? "").trim() || String(row?.id ?? row?._id ?? "").trim();
  const deletedKeys = new Set(raw.filter((r) => r?.deleted === true).map(keyOf).filter(Boolean));
  const seen = new Set<string>();
  const active: OpeningBudgetRow[] = [];
  for (const row of raw) {
    if (!row || row.deleted === true) continue;
    const key = keyOf(row);
    if (key && (deletedKeys.has(key) || seen.has(key))) continue;
    if (key) seen.add(key);
    active.push(row);
  }
  const dayOf = (row: OpeningBudgetRow): string | null => {
    const rawDay = String(row?.date ?? "").slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(rawDay)) return null;
    const d = new Date(rawDay + "T00:00:00Z");
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === rawDay ? rawDay : null;
  };
  let inPeriod = 0; let carryBefore = 0; let total = 0;
  const inPeriodRows: OpeningBudgetRow[] = [];
  const classify = (amount: number, day: string | null, row?: OpeningBudgetRow) => {
    total += amount;
    if (day && periodStart && day < periodStart) { carryBefore += amount; return; }
    if (day && periodEnd && day >= periodEnd) { total -= amount; return; }
    if (!day && periodStart) { carryBefore += amount; return; }
    inPeriod += amount;
    if (row) inPeriodRows.push(row);
  };
  for (const row of active) classify(num(row.amount), dayOf(row), row);
  const legacy = raw.length === 0 ? num(legacyAmount) : 0;
  if (legacy) classify(legacy, null);
  return {
    inPeriod: roundMoneyHalfUp(inPeriod),
    carryBefore: roundMoneyHalfUp(carryBefore),
    total: roundMoneyHalfUp(total),
    totalActive: roundMoneyHalfUp(active.reduce((n, r) => n + num(r.amount), 0) + legacy),
    legacyCounted: legacy !== 0,
    activeRows: active,
    inPeriodRows,
  };
}
/** Corrupt/non-numeric amount counts as 0 (backend _amount), never NaN-poisons a total. */
export function num(value: unknown): number {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
}
/** Sale profit = total after discount - COGS. Recompute when COGS is
 * present; a stored profit left stale by edit/restore (800 total, 600
 * cogs, stored 400) overstated Gross by 200. Stored is legacy fallback. */
type CostSnapshotLine = { quantity?: number; line_cogs?: number | null; purchase_price?: number | null };
function itemCostTotal(items?: CostSnapshotLine[]): number | null {
  if (!Array.isArray(items) || !items.length) return null;
  const hasCost = items.some((item) => item.line_cogs != null || item.purchase_price != null);
  if (!hasCost) return null;
  return roundMoneyHalfUp(items.reduce((total, item) => {
    const quantity = Math.max(0, num(item.quantity));
    return total + (item.line_cogs != null
      ? num(item.line_cogs)
      : quantity * Math.max(0, num(item.purchase_price)));
  }, 0));
}
export function saleProfit(row: { profit?: number; total?: number; cogs?: number | null; items?: CostSnapshotLine[] }): number {
  if (row.cogs != null) return num(row.total) - num(row.cogs);
  const itemCost = itemCostTotal(row.items);
  if (itemCost != null) return num(row.total) - itemCost;
  return row.profit != null ? num(row.profit) : num(row.total);
}
export function returnProfit(row: { refund_profit?: number; refund_total?: number; refund_cogs?: number | null; items?: CostSnapshotLine[] }): number {
  if (row.refund_cogs != null) return num(row.refund_total) - num(row.refund_cogs);
  const itemCost = itemCostTotal(row.items);
  if (itemCost != null) return num(row.refund_total) - itemCost;
  return row.refund_profit != null ? num(row.refund_profit) : num(row.refund_total);
}
/** Missing/unknown legacy expense bucket displays as operating, so it
 * must also cut Net Profit as operating (was excluded, Net too high). */
export function expenseBucket(row: { bucket?: string }): "cogs" | "operating" | "personal" {
  const bucket = String(row?.bucket ?? "").trim().toLowerCase();
  return bucket === "cogs" || bucket === "personal" ? bucket : "operating";
}
/** Diagnostic only: zero-cost units sold count as pure profit. */
export function zeroCostAudit(sales: any[] = [], products: any[] = []) {
  let soldQty = 0; let soldValue = 0;
  for (const sale of sales ?? []) {
    if (sale?.deleted === true) continue;
    for (const item of sale?.items ?? []) {
      const qty = Math.max(0, num(item?.quantity));
      if (qty <= 0) continue;
      const lots = Array.isArray(item?.cost_layers_used) ? item.cost_layers_used : [];
      let zeroQty = 0;
      if (lots.length) {
        zeroQty = Math.min(qty, lots.filter((lot: any) => num(lot?.unit_cost) <= 0)
          .reduce((n: number, lot: any) => n + Math.max(0, num(lot?.quantity)), 0));
      } else {
        const unitCost = item?.line_cogs != null ? num(item.line_cogs) / qty : num(item?.purchase_price);
        zeroQty = unitCost <= 0 ? qty : 0;
      }
      soldQty += zeroQty;
      soldValue += zeroQty * Math.max(0, num(item?.unit_price));
    }
  }
  let stockQty = 0;
  for (const product of products ?? []) {
    if (product?.deleted === true) continue;
    const onHand = Math.max(0, num(product?.quantity));
    if (onHand <= 0) continue;
    const layers = (Array.isArray(product?.cost_layers) ? product.cost_layers : [])
      .filter((lot: any) => num(lot?.quantity) > 0);
    if (layers.length) {
      let zeroQty = layers.filter((lot: any) => num(lot?.unit_cost) <= 0)
        .reduce((n: number, lot: any) => n + num(lot?.quantity), 0);
      const layerQty = layers.reduce((n: number, lot: any) => n + num(lot?.quantity), 0);
      if (layerQty < onHand && num(product?.purchase_price) <= 0) zeroQty += onHand - layerQty;
      stockQty += Math.min(onHand, zeroQty);
    } else if (num(product?.purchase_price) <= 0) stockQty += onHand;
  }
  return {
    zero_cost_sold_quantity: Math.round(soldQty * 1e8) / 1e8,
    zero_cost_sales_value: roundMoneyHalfUp(soldValue),
    zero_cost_stock_quantity: Math.round(stockQty * 1e8) / 1e8,
  };
}
export function supplierPaymentsTotal(rows: PaymentRow[] = []): number {
  return roundMoneyHalfUp(dedupePayments(rows).filter(isSupplierPayment).reduce((n, p) => n + (Number(p.amount ?? 0) || 0), 0));
}
export function supplierRefundsTotal(rows: PaymentRow[] = []): number {
  return roundMoneyHalfUp(dedupePayments(rows).filter(isSupplierRefund).reduce((n, p) => n + (Number(p.amount ?? 0) || 0), 0));
}

export function remainingBalanceFromReport(input: {
  revenue: number;
  grossProfit: number;
  supplierPayments: number;
  cogsExpenses: number;
  supplierRefunds?: number;
  openingBudget?: number;
  monthlyBudget?: number;
  remainingBalanceAdjustment?: number;
}): number {
  // A corrupt non-numeric component must count as 0 (backend _amount),
  // not poison the whole balance to NaN -> Rs0.
  const n = (value: unknown) => {
    const num = Number(value ?? 0);
    return Number.isFinite(num) ? num : 0;
  };
  // User correction 2026-12-20: RB shows Total Sell - Gross Profit
  // before partner allocation, NOT direct revenue. grossProfit input
  // must be the BEFORE-allocation gross; allocation never moves RB.
  return roundMoneyHalfUp(
    n(input.revenue)
    - n(input.grossProfit)
    - n(input.supplierPayments)
    - n(input.cogsExpenses)
    + n(input.supplierRefunds)
    + n(input.openingBudget)
    + n(input.remainingBalanceAdjustment),
  );
}

/**
 * Signed effect of a payment on the party balance (positive = party owes
 * more / we owe supplier more). Settling (pay/receive) reduces the balance
 * by cash + non-cash adjustment; a refund hands cash back and increases it
 * by cash - adjustment. Mirrors backend _party_balances.
 * BI statement rows use this so the statement total equals the balance:
 * Rs1,000 sale + Rs1,000 receipt = +1000 - 1000 = Rs0.
 */
export function paymentBalanceEffect(
  kind: string,
  amount: number,
  adjustment: number = 0,
): number {
  const amt = Number(amount ?? 0);
  const adj = Number(adjustment ?? 0);
  const k = String(kind ?? "").trim().toLowerCase();
  if (k === "receive" || SUPPLIER_PAYMENT_KINDS.has(k)) return -(amt + adj);
  if (k === "customer_refund" || SUPPLIER_REFUND_KINDS.has(k)) return amt - adj;
  return 0;
}

export type BillDueInput = { id: string; baseDue: number; date?: string };
export type BillPaymentInput = {
  kind: string;
  amount: number;
  adjustment?: number;
  billId?: string | null;
};

/**
 * Remaining due per bill, net of ALL settled money for the party — not only
 * payments allocated to that bill. Unallocated receipts/payments and any
 * excess over a bill's due settle the oldest remaining bills first (FIFO);
 * adjustments settle like cash; refunds increase what is owed again.
 */
export function allocateBillDues(
  bills: BillDueInput[],
  payments: BillPaymentInput[],
): Record<string, number> {
  const ordered = [...bills].sort((a, b) =>
    String(a.date ?? "").localeCompare(String(b.date ?? "")) || a.id.localeCompare(b.id));
  const due: Record<string, number> = {};
  for (const bill of ordered) due[bill.id] = Number(bill.baseDue ?? 0);
  let pool = 0;
  for (const payment of payments) {
    const settled = -paymentBalanceEffect(payment.kind, payment.amount, payment.adjustment ?? 0);
    if (payment.billId && payment.billId in due) due[payment.billId] -= settled;
    else pool += settled;
  }
  // Excess allocated to a bill spills into the pool for the other bills.
  for (const bill of ordered) {
    if (due[bill.id] < 0) {
      pool += -due[bill.id];
      due[bill.id] = 0;
    }
  }
  if (pool > 0) {
    for (const bill of ordered) {
      if (pool <= 0) break;
      const take = Math.min(due[bill.id], pool);
      due[bill.id] -= take;
      pool -= take;
    }
  } else if (pool < 0 && ordered.length) {
    // Net refunds handed back with no bill allocation: owed again on the
    // oldest bill so the dues still add up to the party balance.
    due[ordered[0].id] += -pool;
  }
  for (const bill of ordered) due[bill.id] = roundMoneyHalfUp(Math.max(0, due[bill.id]));
  return due;
}

/**
 * Day-close net collected = cash actually collected: cash sales (amount due
 * after any stored credit applied; credit sales excluded) + customer
 * receipts - customer refunds. Adjustments are non-cash and excluded; a
 * sale return only leaves the till when recorded as a customer refund.
 */
export function dayCloseNetCollected(
  sales: Array<{ credit?: boolean; total?: number; amount_due?: number; credit_applied?: number }>,
  payments: Array<{ kind: string; amount?: number }>,
): number {
  const cashSales = sales
    .filter((s) => !s.credit)
    .reduce((sum, s) => sum + Math.max(0, Number(
      s.amount_due ?? (Number(s.total ?? 0) - Number(s.credit_applied ?? 0)),
    )), 0);
  const receipts = payments
    .filter((p) => p.kind === "receive")
    .reduce((sum, p) => sum + Number(p.amount ?? 0), 0);
  const refunds = payments
    .filter((p) => p.kind === "customer_refund")
    .reduce((sum, p) => sum + Number(p.amount ?? 0), 0);
  return roundMoneyHalfUp(cashSales + receipts - refunds);
}

export function unitsSoldNet(
  sales: Array<{ items?: Array<{ quantity?: number }> }>,
  returns: Array<{ items?: Array<{ quantity?: number }> }>,
): number {
  const sold = sales.reduce(
    (n, s) => n + (s.items ?? []).reduce((m, i) => m + Number(i.quantity ?? 0), 0), 0);
  const returned = returns.reduce(
    (n, r) => n + (r.items ?? []).reduce((m, i) => m + Number(i.quantity ?? 0), 0), 0);
  return sold - returned;
}

/**
 * Inventory value: current stock quantity is authoritative for units on
 * hand; FIFO layers only set the weighted-average unit cost. (Summing layer
 * quantities instead understated value whenever layers drifted from stock:
 * stock 10, layers 5 @ Rs100 showed Rs500 instead of Rs1,000.)
 * Negative stock contributes Rs0 (display choice, flagged to user).
 */
export function inventoryValue(
  products: Array<{
    quantity?: number;
    purchase_price?: number;
    cost_layers?: Array<{ quantity?: number; unit_cost?: number }>;
  }>,
): number {
  const total = products.reduce((sum, p) => {
    const onHand = Math.max(0, Number(p.quantity ?? 0));
    if (!onHand) return sum;
    const validLayers = (Array.isArray(p.cost_layers) ? p.cost_layers : []).filter((layer) =>
      Number.isFinite(Number(layer.quantity)) && Number(layer.quantity) > 0
      && Number.isFinite(Number(layer.unit_cost)) && Number(layer.unit_cost) >= 0);
    const layerQuantity = validLayers.reduce((s, layer) => s + Number(layer.quantity), 0);
    const weightedUnitCost = layerQuantity > 0
      ? validLayers.reduce((s, layer) => s + Number(layer.quantity) * Number(layer.unit_cost), 0) / layerQuantity
      : Number(p.purchase_price ?? 0);
    const unitCost = Number.isFinite(weightedUnitCost) && weightedUnitCost >= 0
      ? weightedUnitCost
      : Math.max(0, Number(p.purchase_price ?? 0));
    return sum + onHand * unitCost;
  }, 0);
  return roundMoneyHalfUp(total);
}

/**
 * Discount actually given: subtotal - total per sale. A stored discount
 * larger than the subtotal floors the total at 0, so the excess is not
 * discount given (Rs80 discount on a Rs50 bill = Rs50 given).
 */
/** Discount stored/displayed: half-up, never below 0 or above subtotal. */
export function cappedDiscount(subtotal: number, discount: number): number {
  const sub = Number.isFinite(Number(subtotal)) ? Math.max(0, Number(subtotal)) : 0;
  const disc = Number.isFinite(Number(discount)) ? Math.max(0, Number(discount)) : 0;
  return roundMoneyHalfUp(Math.min(sub, disc));
}
export function effectiveSaleDiscount(sale: { subtotal?: number; discount?: number; total?: number }): number {
  const subtotal = Number(sale?.subtotal ?? (Number(sale?.total ?? 0) + Number(sale?.discount ?? 0)));
  if (sale?.total != null && Number.isFinite(Number(sale.total))) {
    return roundMoneyHalfUp(Math.max(0, subtotal - Number(sale.total)));
  }
  return cappedDiscount(subtotal, Number(sale?.discount ?? 0));
}
export function effectiveDiscountTotal(
  sales: Array<{ subtotal?: number; discount?: number; total?: number }>,
): number {
  const total = sales.reduce((sum, s) => sum + effectiveSaleDiscount(s), 0);
  return roundMoneyHalfUp(total);
}

/** Valid YYYY-MM-DD calendar day, or null for empty/invalid values. */
export function validIsoDay(value: unknown): string | null {
  const raw = String(value ?? "").trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return null;
  const [year, month, day] = raw.split("-").map(Number);
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day
    ? raw
    : null;
}

function localIsoDay(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

/**
 * Business calendar day for a ledger row. A valid transaction/date field
 * wins; an invalid or empty one falls back to the local calendar day of
 * created_at. Dateless rows return null instead of inventing today, so a
 * period filter cannot silently move them into the current period.
 */
export function businessDay(row: any, ...keys: string[]): string | null {
  const fields = keys.length ? keys : ["transaction_date"];
  for (const key of fields) {
    if (key === "created_at") continue;
    const day = validIsoDay(row?.[key]);
    if (day) return day;
  }
  const created = row?.created_at;
  const createdDay = validIsoDay(created);
  if (createdDay && String(created).trim().length <= 10) return createdDay;
  if (!created) return null;
  const parsed = new Date(created);
  return Number.isNaN(parsed.getTime()) ? null : localIsoDay(parsed);
}

function rowOrderKey(row: any): string {
  return [
    String(row?.created_at ?? ""),
    String(row?.id ?? row?._id ?? ""),
    String(row?.client_id ?? ""),
  ].join("\u0000");
}

/**
 * Active rows with replay duplicates removed before any period/carry split.
 * Deterministic earliest-created copy wins online and offline; the same
 * client_id (or same record id) can therefore never count in two periods.
 */
export function activeUniqueRows<T extends Record<string, any>>(rows: T[] = []): T[] {
  const sorted = [...(rows ?? [])]
    .filter((row) => row && row.deleted !== true)
    .sort((a, b) => rowOrderKey(a).localeCompare(rowOrderKey(b)));
  const seenClientIds = new Set<string>();
  const seenIds = new Set<string>();
  const out: T[] = [];
  for (const row of sorted) {
    const clientId = String(row.client_id ?? "").trim();
    const id = String(row.id ?? row._id ?? "").trim();
    if ((clientId && seenClientIds.has(clientId)) || (id && seenIds.has(id))) continue;
    if (clientId) seenClientIds.add(clientId);
    if (id) seenIds.add(id);
    out.push(row);
  }
  return out;
}

/**
 * Stock adjustments are edited in place, so the newest edited copy of a
 * replayed adjustment is authoritative. Period and carry must both be
 * derived from this one globally-uniqued list.
 */
export function uniqueAdjustmentRows<T extends Record<string, any>>(rows: T[] = []): T[] {
  const active = (rows ?? []).filter((row) => row && row.deleted !== true);
  const newestFirst = [...active].sort((a, b) => {
    const time = (row: any) => {
      const parsed = new Date(row.edited_at || row.created_at || row.date || 0).getTime();
      return Number.isFinite(parsed) ? parsed : 0;
    };
    return time(b) - time(a) || rowOrderKey(b).localeCompare(rowOrderKey(a));
  });
  const seenClientIds = new Set<string>();
  const seenIds = new Set<string>();
  const seenFallback = new Set<string>();
  const out: T[] = [];
  for (const row of newestFirst) {
    const clientId = String(row.client_id ?? "").trim();
    const id = String(row.id ?? row._id ?? "").trim();
    const fallback = !clientId && !id
      ? [row.product_id, row.date, row.delta, row.reason, row.adjustment_type,
        row.loss_cost, row.profit_value, row.accounting_target,
        row.net_profit_adjustment, row.remaining_balance_adjustment].join("|")
      : "";
    if ((clientId && seenClientIds.has(clientId))
      || (id && seenIds.has(id))
      || (fallback && seenFallback.has(fallback))) continue;
    if (clientId) seenClientIds.add(clientId);
    if (id) seenIds.add(id);
    if (fallback) seenFallback.add(fallback);
    out.push(row);
  }
  return out.sort((a, b) => rowOrderKey(a).localeCompare(rowOrderKey(b)));
}

/** Gross value of a return quantity allocated across bill price lots in order. */
export function priceLotGross(
  lines: Array<Record<string, any>> = [],
  alreadyReturnedQty: number,
  returnQty: number,
  priceKey = "unit_price",
): number {
  let skip = Math.max(0, num(alreadyReturnedQty));
  let remaining = Math.max(0, num(returnQty));
  let gross = 0;
  for (const line of lines ?? []) {
    if (remaining <= 1e-9) break;
    const lineQty = Math.max(0, num(line.quantity));
    const skipped = Math.min(lineQty, skip);
    skip -= skipped;
    const take = Math.min(lineQty - skipped, remaining);
    if (take > 1e-9) {
      gross += take * Math.max(0, num(line[priceKey]));
      remaining -= take;
    }
  }
  return roundMoneyHalfUp(gross);
}

/** Net refund after spreading the bill discount proportionally. */
export function discountedReturnRefund(input: {
  grossRefund: number;
  subtotal: number;
  total: number;
  priorRefundTotal?: number;
  completesBill?: boolean;
}): number {
  const subtotal = Math.max(0, num(input.subtotal));
  const total = Math.max(0, num(input.total));
  const remainingNet = roundMoneyHalfUp(Math.max(0, total - Math.max(0, num(input.priorRefundTotal))));
  if (input.completesBill) return remainingNet;
  if (subtotal <= 1e-9) return 0;
  const ratio = Math.min(1, total / subtotal);
  return roundMoneyHalfUp(Math.min(remainingNet, Math.max(0, num(input.grossRefund)) * ratio));
}

function returnOrderKey(row: any): string {
  return `${String(row?.created_at ?? "")}\u0000${String(row?.id ?? row?._id ?? "")}`;
}

function quantitiesByProduct(rows: Array<Record<string, any>>): Record<string, number> {
  const totals: Record<string, number> = {};
  for (const row of rows) {
    for (const item of row.items ?? []) {
      const productId = String(item.product_id ?? "");
      if (productId) totals[productId] = (totals[productId] ?? 0) + Math.max(0, num(item.quantity));
    }
  }
  return totals;
}

/**
 * Exact customer-return preview: price lots in bill order, original
 * position when editing, prior-refund cap, bill-discount ratio and the
 * completion true-up. This is the same amount the save paths store.
 */
export function customerReturnPreviewRefund(input: {
  sale: Record<string, any>;
  returns?: Array<Record<string, any>>;
  quantitiesByProduct: Record<string, number>;
  editingReturnId?: string | null;
}): number {
  const sale = input.sale ?? {};
  const allReturns = activeUniqueRows(input.returns ?? [])
    .filter((row) => !sale.id || String(row.sale_id ?? "") === String(sale.id));
  const editing = input.editingReturnId
    ? allReturns.find((row) => String(row.id ?? row._id ?? "") === String(input.editingReturnId))
    : undefined;
  const otherReturns = allReturns.filter((row) => row !== editing);
  const pricingReturns = editing
    ? otherReturns.filter((row) => returnOrderKey(row) < returnOrderKey(editing))
    : otherReturns;
  const pricingQty = quantitiesByProduct(pricingReturns);
  const alreadyAllQty = quantitiesByProduct(otherReturns);
  const soldQty: Record<string, number> = {};
  const linesByProduct: Record<string, Array<Record<string, any>>> = {};
  for (const line of sale.items ?? []) {
    const productId = String(line.product_id ?? "");
    if (!productId) continue;
    soldQty[productId] = (soldQty[productId] ?? 0) + Math.max(0, num(line.quantity));
    (linesByProduct[productId] ??= []).push(line);
  }
  let gross = 0;
  for (const [productId, requestedRaw] of Object.entries(input.quantitiesByProduct ?? {})) {
    const remaining = Math.max(0, (soldQty[productId] ?? 0) - (alreadyAllQty[productId] ?? 0));
    const requested = Math.min(Math.max(0, num(requestedRaw)), remaining);
    gross += priceLotGross(linesByProduct[productId] ?? [], pricingQty[productId] ?? 0, requested, "unit_price");
  }
  const lineSubtotal = (sale.items ?? []).reduce(
    (sum: number, line: any) => sum + Math.max(0, num(line.quantity)) * Math.max(0, num(line.unit_price)),
    0,
  );
  const subtotal = num(sale.subtotal) > 0 ? num(sale.subtotal) : lineSubtotal;
  const completesBill = Object.entries(soldQty).every(([productId, sold]) => {
    const remaining = Math.max(0, sold - (alreadyAllQty[productId] ?? 0));
    const requested = Math.min(Math.max(0, num(input.quantitiesByProduct?.[productId])), remaining);
    return Math.abs((alreadyAllQty[productId] ?? 0) + requested - sold) <= 1e-9;
  });
  return discountedReturnRefund({
    grossRefund: gross,
    subtotal,
    total: num(sale.total),
    priorRefundTotal: otherReturns.reduce((sum, row) => sum + Math.max(0, num(row.refund_total)), 0),
    completesBill,
  });
}

/** Exact purchase-return preview using purchase price lots in bill order. */
export function purchaseReturnPreviewTotal(input: {
  purchase: Record<string, any>;
  returns?: Array<Record<string, any>>;
  quantitiesByProduct: Record<string, number>;
  editingReturnId?: string | null;
}): number {
  const purchase = input.purchase ?? {};
  const allReturns = activeUniqueRows(input.returns ?? [])
    .filter((row) => !purchase.id || String(row.purchase_id ?? "") === String(purchase.id));
  const editing = input.editingReturnId
    ? allReturns.find((row) => String(row.id ?? row._id ?? "") === String(input.editingReturnId))
    : undefined;
  const otherReturns = allReturns.filter((row) => row !== editing);
  const pricingReturns = editing
    ? otherReturns.filter((row) => returnOrderKey(row) < returnOrderKey(editing))
    : otherReturns;
  const pricingQty = quantitiesByProduct(pricingReturns);
  const alreadyAllQty = quantitiesByProduct(otherReturns);
  const boughtQty: Record<string, number> = {};
  const linesByProduct: Record<string, Array<Record<string, any>>> = {};
  for (const line of purchase.items ?? []) {
    const productId = String(line.product_id ?? "");
    if (!productId) continue;
    boughtQty[productId] = (boughtQty[productId] ?? 0) + Math.max(0, num(line.quantity));
    (linesByProduct[productId] ??= []).push(line);
  }
  let total = 0;
  for (const [productId, requestedRaw] of Object.entries(input.quantitiesByProduct ?? {})) {
    const remaining = Math.max(0, (boughtQty[productId] ?? 0) - (alreadyAllQty[productId] ?? 0));
    const requested = Math.min(Math.max(0, num(requestedRaw)), remaining);
    total += priceLotGross(linesByProduct[productId] ?? [], pricingQty[productId] ?? 0, requested, "unit_cost");
  }
  return roundMoneyHalfUp(total);
}

/** Sale-line revenue after allocating the bill discount proportionally. */
export function saleLineNetRevenue(sale: Record<string, any>, line: Record<string, any>): number {
  const gross = line.unit_price != null
    ? Math.max(0, num(line.quantity)) * Math.max(0, num(line.unit_price))
    : Math.max(0, num(line.line_total));
  const lineSubtotal = (sale?.items ?? []).reduce(
    (sum: number, item: any) => sum + (item.unit_price != null
      ? Math.max(0, num(item.quantity)) * Math.max(0, num(item.unit_price))
      : Math.max(0, num(item.line_total))),
    0,
  );
  const subtotal = num(sale?.subtotal) > 0 ? num(sale.subtotal) : lineSubtotal;
  if (subtotal <= 1e-9 || sale?.total == null) return roundMoneyHalfUp(gross);
  return roundMoneyHalfUp(gross * Math.min(1, Math.max(0, num(sale.total)) / subtotal));
}

export function saleLineCogs(line: Record<string, any>): number {
  if (line.line_cogs != null && Number.isFinite(Number(line.line_cogs))) {
    return roundMoneyHalfUp(Math.max(0, num(line.line_cogs)));
  }
  const layers = Array.isArray(line.cost_layers_used) ? line.cost_layers_used : [];
  if (layers.length) {
    return roundMoneyHalfUp(layers.reduce(
      (sum: number, layer: any) => sum + Math.max(0, num(layer.quantity)) * Math.max(0, num(layer.unit_cost)),
      0,
    ));
  }
  return roundMoneyHalfUp(Math.max(0, num(line.quantity)) * Math.max(0, num(line.purchase_price)));
}

export function saleLineProfit(sale: Record<string, any>, line: Record<string, any>): number {
  return roundMoneyHalfUp(saleLineNetRevenue(sale, line) - saleLineCogs(line));
}

export function returnLineProfit(line: Record<string, any>): number {
  const revenue = line.line_total != null
    ? num(line.line_total)
    : Math.max(0, num(line.quantity)) * Math.max(0, num(line.unit_price));
  const cogs = line.line_cogs != null && Number.isFinite(Number(line.line_cogs))
    ? Math.max(0, num(line.line_cogs))
    : Math.max(0, num(line.quantity)) * Math.max(0, num(line.purchase_price));
  return roundMoneyHalfUp(revenue - cogs);
}

/** Product profit net of bill discount and customer returns. */
export function productSalesProfit(
  sales: Array<Record<string, any>> = [],
  returns: Array<Record<string, any>> = [],
  productId: string,
): number {
  const sold = activeUniqueRows(sales).reduce((sum, sale) => sum + (sale.items ?? [])
    .filter((line: any) => String(line.product_id ?? "") === String(productId))
    .reduce((lineSum: number, line: any) => lineSum + saleLineProfit(sale, line), 0), 0);
  const returned = activeUniqueRows(returns).reduce((sum, row) => sum + (row.items ?? [])
    .filter((line: any) => String(line.product_id ?? "") === String(productId))
    .reduce((lineSum: number, line: any) => lineSum + returnLineProfit(line), 0), 0);
  return roundMoneyHalfUp(sold - returned);
}

/** Retail inventory value; negative stock contributes zero display value. */
export function inventoryRetailValue(products: Array<Record<string, any>> = []): number {
  return roundMoneyHalfUp(activeUniqueRows(products).reduce(
    (sum, product) => sum + Math.max(0, num(product.quantity)) * Math.max(0, num(product.sale_price)),
    0,
  ));
}

/**
 * Signed supplier balance from the ledger. A supplier refund increases the
 * amount owed again; advance payment / unrefunded returns stay negative
 * supplier credit instead of being floored to "Settled".
 */
export function supplierBalanceFromLedger(input: {
  partyId: string;
  purchases?: Array<Record<string, any>>;
  purchaseReturns?: Array<Record<string, any>>;
  payments?: Array<Record<string, any>>;
}): number {
  const purchases = activeUniqueRows(input.purchases ?? [])
    .filter((row) => String(row.supplier_id ?? "") === String(input.partyId));
  const purchaseIds = new Set(purchases.map((row) => String(row.id ?? row._id ?? "")));
  const purchaseTotal = purchases.reduce((sum, row) => {
    if (row.total != null && Number.isFinite(Number(row.total))) return sum + num(row.total);
    return sum + (row.items ?? []).reduce(
      (lineSum: number, line: any) => lineSum + Math.max(0, num(line.quantity)) * Math.max(0, num(line.unit_cost)),
      0,
    );
  }, 0);
  const returnsTotal = activeUniqueRows(input.purchaseReturns ?? [])
    .filter((row) => String(row.supplier_id ?? "") === String(input.partyId)
      || purchaseIds.has(String(row.purchase_id ?? "")))
    .reduce((sum, row) => sum + num(row.refund_total), 0);
  const paymentEffect = activeUniqueRows(input.payments ?? [])
    .filter((row) => String(row.party_id ?? "") === String(input.partyId)
      && (isSupplierPayment(row as PaymentRow) || isSupplierRefund(row as PaymentRow)))
    .reduce((sum, row) => sum + paymentBalanceEffect(row.kind, num(row.amount), num(row.adjustment)), 0);
  return roundMoneyHalfUp(purchaseTotal - returnsTotal + paymentEffect);
}
