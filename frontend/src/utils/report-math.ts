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
/** Legacy sale profit fallback: total - cogs when profit is missing. */
export function saleProfit(row: { profit?: number; total?: number; cogs?: number }): number {
  return row.profit == null ? num(row.total) - num(row.cogs) : num(row.profit);
}
export function returnProfit(row: { refund_profit?: number; refund_total?: number; refund_cogs?: number }): number {
  return row.refund_profit == null ? num(row.refund_total) - num(row.refund_cogs) : num(row.refund_profit);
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
export function effectiveDiscountTotal(
  sales: Array<{ subtotal?: number; discount?: number; total?: number }>,
): number {
  const total = sales.reduce((sum, s) => {
    const subtotal = Number(s.subtotal ?? (Number(s.total ?? 0) + Number(s.discount ?? 0)));
    return sum + Math.max(0, subtotal - Number(s.total ?? 0));
  }, 0);
  return roundMoneyHalfUp(total);
}
