import { useQuery, useQueryClient } from "@tanstack/react-query";
import { apiRequest } from "@/src/api";
import { storage } from "@/src/utils/storage";

/**
 * Stock adjustment / lost / added-product history.
 *
 * Adjustments ARE recorded: backend `inventory_adjustments` collection
 * (plain adjustment, lost_product and profit_product are one collection
 * with a signed `delta`), mirrored in the offline ["inventory-adjustments"]
 * cache, plus lost/profit local storage on the phone. They were simply
 * never shown in product history or Offline Tools, and the product-detail
 * history count ignored them — so a product adjusted +16 showed a false
 * red "Difference +16" (N/S 1000ml: bought 127 - sold 108 = 19 vs stock
 * 35). This module merges every recorded source, deduped, newest first.
 * Reversed/deleted rows are excluded (server GET excludes them; they are
 * not recoverable from the phone).
 */

export type AdjustmentRow = {
  id: string;
  client_id?: string | null;
  product_id: string;
  product_name?: string;
  delta: number;
  reason?: string;
  adjustment_type?: string;
  date?: string;
  created_at?: string;
  loss_cost?: number;
  profit_value?: number;
  pending?: boolean;
  deleted?: boolean;
};

export type TransferRow = {
  id: string;
  client_id?: string | null;
  from_product_id: string;
  to_product_id: string;
  quantity: number;
  reason?: string;
  created_at?: string;
  pending?: boolean;
  deleted?: boolean;
};

const LOST_KEY = "ssm.lost-products.v1";
const PROFIT_KEY = "ssm.profit-products.v1";

export function mergeAdjustmentRows(...lists: AdjustmentRow[][]): AdjustmentRow[] {
  const byKey = new Map<string, AdjustmentRow>();
  for (const list of lists) {
    for (const row of list ?? []) {
      if (!row || row.deleted || !row.product_id) continue;
      const key = String(row.client_id || row.id || "");
      if (!key) continue;
      const existing = byKey.get(key);
      // Prefer the server row (real id) over a pending local copy.
      if (!existing || (existing.pending && !row.pending)) byKey.set(key, row);
    }
  }
  return [...byKey.values()].sort((a, b) =>
    String(b.created_at || b.date || "").localeCompare(String(a.created_at || a.date || "")));
}

export function mergeTransferRows(...lists: TransferRow[][]): TransferRow[] {
  const byKey = new Map<string, TransferRow>();
  for (const list of lists) {
    for (const row of list ?? []) {
      if (!row || row.deleted) continue;
      const key = String(row.client_id || row.id || "");
      if (!key) continue;
      const existing = byKey.get(key);
      if (!existing || (existing.pending && !row.pending)) byKey.set(key, row);
    }
  }
  return [...byKey.values()].sort((a, b) =>
    String(b.created_at || "").localeCompare(String(a.created_at || "")));
}

/** Signed adjustment total for one product (lost -, added/adjustment +/-). */
export function adjustmentTotalFor(rows: AdjustmentRow[], productId: string): number {
  return rows
    .filter((row) => row.product_id === productId)
    .reduce((sum, row) => sum + Number(row.delta ?? 0), 0);
}

/** Net transfer total for one product (+in / -out). */
export function transferNetFor(rows: TransferRow[], productId: string): number {
  return rows.reduce((sum, row) => {
    if (row.to_product_id === productId) return sum + Number(row.quantity ?? 0);
    if (row.from_product_id === productId) return sum - Number(row.quantity ?? 0);
    return sum;
  }, 0);
}

/**
 * Full history count: every recorded stock movement.
 * bought - sold + customer returns - supplier returns
 * + adjustments (signed; lost is negative, added positive)
 * + transfers net.
 * N/S 1000ml: 127 - 108 + 0 - 0 + 16 + 0 = 35 = current stock.
 */
export function historyCount(input: {
  bought: number;
  sold: number;
  customerReturns: number;
  supplierReturns: number;
  adjustments: number;
  transfersNet: number;
}): number {
  return (
    Number(input.bought ?? 0)
    - Number(input.sold ?? 0)
    + Number(input.customerReturns ?? 0)
    - Number(input.supplierReturns ?? 0)
    + Number(input.adjustments ?? 0)
    + Number(input.transfersNet ?? 0)
  );
}

export function adjustmentLabel(row: AdjustmentRow): string {
  if (row.adjustment_type === "lost_product") return "Lost / damaged";
  if (row.adjustment_type === "profit_product") return "Added product";
  return Number(row.delta ?? 0) >= 0 ? "Stock added (adjustment)" : "Stock removed (adjustment)";
}

async function loadAdjustmentHistory(cached: AdjustmentRow[]): Promise<AdjustmentRow[]> {
  const [lost, profit] = await Promise.all([
    storage.getItem<AdjustmentRow[]>(LOST_KEY, []),
    storage.getItem<AdjustmentRow[]>(PROFIT_KEY, []),
  ]);
  let remote: AdjustmentRow[] = [];
  try {
    remote = await apiRequest<AdjustmentRow[]>("/inventory-adjustments");
  } catch {
    remote = [];
  }
  return mergeAdjustmentRows(remote ?? [], cached ?? [], lost ?? [], profit ?? []);
}

async function loadTransferHistory(cached: TransferRow[]): Promise<TransferRow[]> {
  // No GET /stock-transfers endpoint; /stock-movements synthesizes
  // transfer in/out rows with the transfer id as reference.
  let fromMovements: TransferRow[] = [];
  try {
    const movements = await apiRequest<any[]>("/stock-movements");
    const byRef = new Map<string, TransferRow>();
    for (const m of movements ?? []) {
      if (m.movement_type !== "stock_transfer_in" && m.movement_type !== "stock_transfer_out") continue;
      const ref = String(m.reference || m.id || "");
      const row = byRef.get(ref) ?? {
        id: ref,
        from_product_id: "",
        to_product_id: "",
        quantity: Math.abs(Number(m.quantity_delta ?? 0)),
        reason: m.note || "",
        created_at: m.created_at || "",
      };
      if (m.movement_type === "stock_transfer_out") row.from_product_id = m.product_id;
      else row.to_product_id = m.product_id;
      byRef.set(ref, row);
    }
    fromMovements = [...byRef.values()].filter((r) => r.from_product_id || r.to_product_id);
  } catch {
    fromMovements = [];
  }
  return mergeTransferRows(fromMovements, cached ?? []);
}

export function useAdjustmentHistory() {
  const queryClient = useQueryClient();
  return useQuery({
    queryKey: ["inventory-adjustments"],
    queryFn: async () => {
      const rows = await loadAdjustmentHistory(
        queryClient.getQueryData<AdjustmentRow[]>(["inventory-adjustments"]) ?? [],
      );
      return rows;
    },
  });
}

export function useTransferHistory() {
  const queryClient = useQueryClient();
  return useQuery({
    queryKey: ["stock-transfers"],
    queryFn: async () => {
      const rows = await loadTransferHistory(
        queryClient.getQueryData<TransferRow[]>(["stock-transfers"]) ?? [],
      );
      return rows;
    },
  });
}

export function newClientId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}
