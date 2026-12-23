/**
 * Negative-stock pending cost (Option A, user cotton example 2026-12-23).
 * Mirrors backend/finance_math.py exactly.
 *
 * Stock 0, sell 6 cotton @ Rs200 with old buy price Rs150: provisional
 * profit +Rs300, stock -6. Buying 6 @ Rs250 to complete the negative
 * stock makes real COGS Rs1,500 and profit -Rs300. The negative portion
 * of a sale is saved as a pending segment; a later purchase allocates
 * to the oldest pending segments first and reprices sale COGS/profit.
 * Only purchase quantity above the pending deficit becomes a stock
 * layer. No imports: guard tests load this file directly in Node.
 */

export function roundMoneyHalfUp(value: number): number {
  const v = Number(value ?? 0);
  if (!Number.isFinite(v)) return 0;
  const sign = v < 0 ? -1 : 1;
  return (sign * Math.round((Math.abs(v) + 1e-9) * 100)) / 100;
}

const qtyOf = (seg: any) => Math.max(0, Number(seg?.quantity ?? 0) || 0);
const costOf = (seg: any) => Math.max(0, Number(seg?.unit_cost ?? 0) || 0);
export const isPendingSegment = (seg: any) => !!seg?.pending_negative_stock;
export const isAllocatedSegment = (seg: any) => !!seg?.allocated_negative_stock;

export function markNegativePending(usedLayers: any[], stockBefore: number, quantity: number, allowNegativeStock = false): any[] {
  // Checkbox ON: every unknown-cost unit is pending (0 stock, and low
  // stock whose lots are missing/unverified) so sale is not blocked;
  // direct restock reprices it. Checkbox OFF: only below-zero units.
  const unverifiedQty = (usedLayers ?? []).reduce((n, seg) => n + (seg?.cost_unverified ? qtyOf(seg) : 0), 0);
  const pendingQty = allowNegativeStock ? unverifiedQty : Math.max(0, Number(quantity || 0) - Math.max(0, Number(stockBefore || 0)));
  if (pendingQty <= 1e-9) return (usedLayers ?? []).map((s) => ({ ...s }));
  let remainingPending = pendingQty;
  const tail: any[] = [];
  for (const seg of [...(usedLayers ?? [])].reverse()) {
    const qty = qtyOf(seg);
    if (remainingPending > 1e-9 && seg?.cost_unverified) {
      const take = Math.min(qty, remainingPending);
      if (qty - take > 1e-9) tail.push({ ...seg, quantity: qty - take });
      tail.push({
        quantity: take,
        unit_cost: costOf(seg),
        provisional_unit_cost: costOf(seg),
        purchase_id: null,
        batch_number: "",
        expiry_date: null,
        non_expiring: false,
        pending_negative_stock: true,
      });
      remainingPending -= take;
    } else {
      tail.push({ ...seg });
    }
  }
  return tail.reverse();
}

function recomputeSaleTotals(sale: any) {
  let cogs = 0;
  for (const item of sale.items ?? []) {
    const segments = item.cost_layers_used ?? [];
    if (segments.length) {
      const lineCogs = roundMoneyHalfUp(segments.reduce((s: number, seg: any) => s + qtyOf(seg) * costOf(seg), 0));
      item.line_cogs = lineCogs;
      const qty = Number(item.quantity ?? 0);
      if (qty > 1e-9) item.purchase_price = lineCogs / qty;
    }
    cogs += Number(item.line_cogs ?? 0);
  }
  sale.cogs = roundMoneyHalfUp(cogs);
  sale.profit = roundMoneyHalfUp(Number(sale.total ?? 0) - sale.cogs);
}

const orderKey = (row: any) => `${String(row?.created_at ?? "")}|${String(row?._id ?? row?.id ?? "")}|${String(row?.client_id ?? "")}`;

function pendingQtyInItems(items: any[], productId: string): number {
  let total = 0;
  for (const item of items ?? []) {
    if (String(item?.product_id ?? "") !== String(productId)) continue;
    for (const seg of item.cost_layers_used ?? []) {
      if (isPendingSegment(seg)) total += qtyOf(seg);
    }
  }
  return total;
}

export function pendingExposure(sales: any[], returns: any[], productId: string): number {
  const salePending = (sales ?? []).filter((s) => !s.deleted)
    .reduce((sum, s) => sum + pendingQtyInItems(s.items, productId), 0);
  const returnPending = (returns ?? []).filter((r) => !r.deleted)
    .reduce((sum, r) => sum + pendingQtyInItems(r.items, productId), 0);
  return Math.max(0, salePending - returnPending);
}

/** Mutates copies passed in; returns allocated quantity. */
export function allocatePurchaseToPending(
  sales: any[], returns: any[],
  opts: { productId: string; quantity: number; unitCost: number; purchaseId: any;
          batchNumber?: string; expiryDate?: any; nonExpiring?: boolean; legacyUnverified?: boolean },
): number {
  let remaining = Math.max(0, Number(opts.quantity || 0));
  if (remaining <= 1e-9) return 0;
  const cost = Math.max(0, Number(opts.unitCost || 0));
  const candidate = (seg: any) => isPendingSegment(seg)
    || !!(opts.legacyUnverified && seg?.cost_unverified && !seg?.purchase_id);
  const returnedPending = new Map<string, number>();
  for (const ret of returns ?? []) {
    if (ret.deleted) continue;
    const qty = pendingQtyInItems(ret.items, opts.productId);
    if (qty > 1e-9) returnedPending.set(String(ret.sale_id ?? ""), (returnedPending.get(String(ret.sale_id ?? "")) ?? 0) + qty);
  }
  let allocated = 0;
  const ordered = [...(sales ?? [])].filter((s) => !s.deleted)
    .sort((a, b) => orderKey(a).localeCompare(orderKey(b)));
  for (const sale of ordered) {
    if (remaining <= 1e-9) break;
    let cancel = returnedPending.get(String(sale._id ?? sale.id ?? "")) ?? 0;
    let changed = false;
    for (const item of sale.items ?? []) {
      if (remaining <= 1e-9) break;
      if (String(item?.product_id ?? "") !== String(opts.productId)) continue;
      const newSegments: any[] = [];
      for (const seg of item.cost_layers_used ?? []) {
        let qty = qtyOf(seg);
        if (remaining > 1e-9 && candidate(seg)) {
          const exposure = Math.max(0, qty - cancel);
          cancel = Math.max(0, cancel - qty);
          const take = Math.min(exposure, remaining);
          if (take > 1e-9) {
            const provisional = Math.max(0, Number(seg.provisional_unit_cost ?? seg.unit_cost ?? 0) || 0);
            newSegments.push({
              quantity: take, unit_cost: cost, provisional_unit_cost: provisional,
              purchase_id: opts.purchaseId, batch_number: String(opts.batchNumber ?? ""),
              expiry_date: opts.expiryDate ?? null, non_expiring: !!opts.nonExpiring,
              allocated_negative_stock: true,
            });
            allocated += take;
            remaining -= take;
            changed = true;
            qty -= take;
          }
          if (qty > 1e-9) {
            const rest = { ...seg, quantity: qty, pending_negative_stock: true,
              provisional_unit_cost: Math.max(0, Number(seg.provisional_unit_cost ?? seg.unit_cost ?? 0) || 0) };
            delete rest.cost_unverified;
            delete rest.cost_issue;
            newSegments.push(rest);
            changed = true;
          }
          continue;
        }
        newSegments.push(seg);
      }
      item.cost_layers_used = newSegments;
    }
    if (changed) {
      recomputeSaleTotals(sale);
      sale._pending_reallocated = true;
    }
  }
  return allocated;
}

export function deallocatePurchaseFromSales(
  sales: any[], returns: any[],
  opts: { purchaseId: any; productId?: string; quantity?: number | null; unitCost?: number | null },
): number {
  let remaining: number | null = opts.quantity == null ? null : Math.max(0, Number(opts.quantity || 0));
  if (remaining !== null && remaining <= 1e-9) return 0;
  const matches = (seg: any, item: any) => isAllocatedSegment(seg)
    && String(seg.purchase_id ?? "") === String(opts.purchaseId ?? "")
    && (!opts.productId || String(item?.product_id ?? "") === String(opts.productId))
    && (opts.unitCost == null || Math.abs(costOf(seg) - Number(opts.unitCost)) <= 1e-6);
  const returnAllocated = new Map<string, number>();
  for (const ret of returns ?? []) {
    if (ret.deleted) continue;
    for (const item of ret.items ?? []) {
      for (const seg of item.cost_layers_used ?? []) {
        if (matches(seg, item)) {
          const key = String(ret.sale_id ?? "");
          returnAllocated.set(key, (returnAllocated.get(key) ?? 0) + qtyOf(seg));
        }
      }
    }
  }
  let deallocated = 0;
  const ordered = [...(sales ?? [])].filter((s) => !s.deleted)
    .sort((a, b) => orderKey(b).localeCompare(orderKey(a)));
  for (const sale of ordered) {
    if (remaining !== null && remaining <= 1e-9) break;
    let cancel = returnAllocated.get(String(sale._id ?? sale.id ?? "")) ?? 0;
    let changed = false;
    for (const item of sale.items ?? []) {
      const newSegments: any[] = [];
      for (const seg of item.cost_layers_used ?? []) {
        let qty = qtyOf(seg);
        if (matches(seg, item) && (remaining === null || remaining > 1e-9)) {
          const exposure = Math.max(0, qty - cancel);
          cancel = Math.max(0, cancel - qty);
          const take = remaining === null ? exposure : Math.min(exposure, remaining);
          if (take > 1e-9) {
            const provisional = Math.max(0, Number(seg.provisional_unit_cost ?? seg.unit_cost ?? 0) || 0);
            newSegments.push({
              quantity: take, unit_cost: provisional, provisional_unit_cost: provisional,
              purchase_id: null, batch_number: "", expiry_date: null, non_expiring: false,
              pending_negative_stock: true,
            });
            deallocated += take;
            if (remaining !== null) remaining -= take;
            changed = true;
            qty -= take;
          }
          if (qty > 1e-9) newSegments.push({ ...seg, quantity: qty });
          continue;
        }
        newSegments.push(seg);
      }
      item.cost_layers_used = newSegments;
    }
    if (changed) {
      recomputeSaleTotals(sale);
      sale._pending_reallocated = true;
    }
  }
  return deallocated;
}

export function allocatedQuantity(
  sales: any[], returns: any[],
  opts: { purchaseId: any; productId?: string; unitCost?: number | null },
): number {
  const total = (rows: any[]) => {
    let qty = 0;
    for (const row of rows ?? []) {
      if (row.deleted) continue;
      for (const item of row.items ?? []) {
        if (opts.productId && String(item?.product_id ?? "") !== String(opts.productId)) continue;
        for (const seg of item.cost_layers_used ?? []) {
          if (!isAllocatedSegment(seg)) continue;
          if (String(seg.purchase_id ?? "") !== String(opts.purchaseId ?? "")) continue;
          if (opts.unitCost != null && Math.abs(costOf(seg) - Number(opts.unitCost)) > 1e-6) continue;
          qty += qtyOf(seg);
        }
      }
    }
    return qty;
  };
  return Math.max(0, total(sales) - total(returns));
}
