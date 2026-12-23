// Offline-first layer for the Surgical Store app.
//
// Three responsibilities:
//   1. Persist the React Query cache to storage so all screens keep working
//      (read) with no connection, using the last data we saw online.
//   2. Detect connectivity (NetInfo) and expose it to the whole app.
//   3. An "outbox" that queues sales & purchases created while offline and
//      replays them against the backend the moment we are back online.

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { AppState, Modal, PanResponder, Pressable, ScrollView, Text, View, useWindowDimensions } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import NetInfo from "@react-native-community/netinfo";
import { hydrate } from "@tanstack/react-query";
import { MaterialDesignIcons } from "@react-native-vector-icons/material-design-icons";

import { ApiError, apiRequest, rawRequest, flushWriteQueue, flushOfflineLogo, getConnectionMode, getWriteQueueCount, getSalePurchaseOutbox, setSalePurchaseOutbox, withWriteQueueLock, withCacheRollback, resolveIdRefs, loadPersistedIdMap, savePersistedIdMap, hasQueuedWriteFor, SalePurchaseOutboxItem } from "@/src/api";
import { queryClient } from "@/src/query-client";
import { readPersistedQueryCache } from "@/src/cache-persistence";
import { qk } from "@/src/data";
import { Product, Purchase, Sale, StockMovement } from "@/src/models";
import { storage } from "@/src/utils/storage";
import { useToast } from "@/src/ui";
import { money, todayIsoDate } from "@/src/format";
import { makeStyles, useTheme } from "@/src/theme";
import { scheduleAutomaticGoogleDriveBackup, retryAutomaticGoogleDriveBackup, subscribeAutomaticBackupStatus, getAutomaticBackupStatus, persistLiveQueryCacheSafely, AutoBackupStatus } from "@/src/auto-backup";
import { cappedDiscount, roundMoneyHalfUp } from "./utils/report-math";
import { allocatePurchaseToPending, markNegativePending } from "./utils/negative-stock";

const LOCAL_SEQ_KEY = "ssm.localseq.v1";

export type OutboxKind = "sale" | "purchase";
type OutboxItem = SalePurchaseOutboxItem;

// ---------------------------------------------------------------------------
// Cache persistence (read offline)
// ---------------------------------------------------------------------------
async function restoreCache() {
  try {
    const raw = await readPersistedQueryCache();
    if (raw) hydrate(queryClient, JSON.parse(raw));
  } catch (error) {
    // A legacy oversized SQLite row is not allowed to block app startup.
    console.warn("[offline] Could not restore the persisted cache", error);
  }

}

function cacheDataSignature(): string {
  // Ignore observer/focus/navigation events and query timestamps. Only the
  // actual cached business data should trigger a Drive backup.
  const rows = queryClient.getQueryCache().getAll()
    .filter((q) => q.state.status === "success" && q.state.data !== undefined)
    .map((q) => [q.queryHash, q.state.data]);
  try { return JSON.stringify(rows); } catch { return String(rows.length); }
}

function startCachePersistence() {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastDataSignature = cacheDataSignature();

  const persistNow = async () => {
    if (timer) clearTimeout(timer);
    timer = null;
    const saved = await persistLiveQueryCacheSafely();
    if (!saved) return;
    const nextSignature = cacheDataSignature();
    if (nextSignature !== lastDataSignature) {
      lastDataSignature = nextSignature;
      scheduleAutomaticGoogleDriveBackup(7000);
    }
  };

  const scheduleSave = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void persistNow();
    }, 220);
  };

  const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
    if (event.type === "updated" && event.action.type === "success") scheduleSave();
  });
  const appStateSubscription = AppState.addEventListener("change", (state) => {
    if (state !== "active") void persistNow();
  });

  return () => {
    unsubscribe();
    appStateSubscription.remove();
    if (timer) clearTimeout(timer);
    timer = null;
    void persistNow();
  };
}

// ---------------------------------------------------------------------------
// Outbox helpers
// ---------------------------------------------------------------------------
async function getOutbox(): Promise<OutboxItem[]> {
  return getSalePurchaseOutbox();
}
async function setOutbox(list: OutboxItem[]): Promise<void> {
  await setSalePurchaseOutbox(list);
}
// Claim the next outbox item under the shared queue lock. While it is
// being replayed, an edit/delete of that sale/purchase no longer finds
// it in the outbox and is queued as a PUT/DELETE that flush resolves
// through the id map — instead of editing a body that is already on the
// wire and then being wiped when the flush cleared the box. A sale
// queued during the flush simply stays in the box for the next claim.
async function claimNextOutboxItem(): Promise<OutboxItem | null> {
  return withWriteQueueLock(async () => {
    const box = await getOutbox();
    if (!box.length) return null;
    await setOutbox(box.slice(1));
    return box[0];
  });
}
async function requeueOutboxItem(item: OutboxItem): Promise<void> {
  await withWriteQueueLock(async () => {
    const box = await getOutbox();
    if (!box.some((row) => row.local_id === item.local_id)) {
      await setOutbox([item, ...box]);
    }
  });
}
async function nextLocalSeq(): Promise<number> {
  const n = ((await storage.getItem<number>(LOCAL_SEQ_KEY, 0)) ?? 0) + 1;
  await storage.setItem(LOCAL_SEQ_KEY, n);
  return n;
}

// ---------------------------------------------------------------------------
// Build optimistic local records from cached products / parties
// ---------------------------------------------------------------------------
function products(): Product[] {
  return (queryClient.getQueryData<Product[]>(qk.products) ?? []) as Product[];
}
function partyName(id: string | null | undefined, type: "customer" | "supplier"): string {
  if (!id) return type === "customer" ? "Walk-in" : "—";
  const list = (queryClient.getQueryData(qk.parties(type)) as any[]) ?? [];
  return list.find((p) => p.id === id)?.name ?? (type === "customer" ? "Walk-in" : "—");
}

function reconcileCostLayers(product: any): any[] {
  // Mirror backend _ensure_cost_layers without guessing missing costs.
  // A quantity mismatch is represented as an unverified layer; offline sales
  // must stop rather than use the latest product.purchase_price for old stock.
  const qty = Number(product?.quantity ?? 0);
  if (qty <= 0) return [];
  const layers: any[] = [];
  for (const raw of (Array.isArray(product?.cost_layers) ? product.cost_layers : [])) {
    const quantity = Number(raw?.quantity ?? 0);
    if (quantity <= 1e-9) continue;
    const layer = { ...raw, quantity };
    const match = layers.find((x: any) =>
      String(x?.purchase_id ?? "") === String(layer?.purchase_id ?? "") &&
      Math.abs(Number(x?.unit_cost ?? 0) - Number(layer?.unit_cost ?? 0)) <= 1e-8 &&
      String(x?.batch_number ?? "") === String(layer?.batch_number ?? "") &&
      String(x?.expiry_date ?? "") === String(layer?.expiry_date ?? "") &&
      !!x?.non_expiring === !!layer?.non_expiring &&
      !!x?.cost_unverified === !!layer?.cost_unverified &&
      String(x?.cost_issue ?? "") === String(layer?.cost_issue ?? ""));
    if (match) match.quantity = Number(match.quantity ?? 0) + quantity;
    else layers.push(layer);
  }
  const total = layers.reduce((n: number, x: any) => n + Number(x.quantity ?? 0), 0);
  if (Math.abs(total - qty) <= 1e-9) return layers;
  if (total < qty) {
    layers.push({
      quantity: qty - total,
      unit_cost: Number(product?.purchase_price ?? 0),
      purchase_id: null,
      batch_number: "",
      expiry_date: null,
      non_expiring: false,
      cost_unverified: true,
      cost_issue: "missing_cost_layer",
    });
    return layers;
  }
  const result: any[] = [];
  let remaining = qty;
  for (const layer of [...layers].reverse()) {
    if (remaining <= 1e-9) break;
    const take = Math.min(Number(layer.quantity ?? 0), remaining);
    if (take > 1e-9) result.push({ ...layer, quantity: take });
    remaining -= take;
  }
  return result.reverse();
}

async function buildLocalSale(body: any, cashierName: string): Promise<Sale> {
  const prods = products();
  const workingLayers = new Map<string, any[]>();
  const workingStock = new Map<string, number>();
  const items = (body.items ?? []).map((it: any) => {
    const p = prods.find((x) => x.id === it.product_id);
    if (!p) throw new Error("Cannot complete this offline sale: an item is missing from the cached product list. Reconnect and refresh products.");
    const layers = workingLayers.get(it.product_id) ?? reconcileCostLayers(p);
    let left = Math.max(0, Number(it.quantity) || 0), cogs = 0;
    const stockBefore = workingStock.get(it.product_id) ?? Number(p.quantity ?? 0);
    const cachedQty = layers.reduce((sum: number, layer: any) => sum + Math.max(0, Number(layer.quantity) || 0), 0);
    if (left > cachedQty + 1e-9 && !body.allow_negative_stock) {
      throw new Error(`Cannot complete this offline sale for ${p.name}: requested quantity exceeds verified cached stock.`);
    }
    const costLayersUsed: any[] = [];
    for (const layer of layers) {
      if (left <= 1e-9) break;
      const take = Math.min(left, Math.max(0, Number(layer.quantity) || 0));
      if (take > 1e-9) {
        const unitCost = Math.max(0, Number(layer.unit_cost) || 0);
        if (layer.cost_unverified === true && !body.allow_negative_stock) {
          throw new Error(`Cannot complete this offline sale for ${p.name}: the FIFO purchase cost is unverified. Enable "Allow out-of-stock / negative stock sale" or restock direct from sale.`);
        }
        costLayersUsed.push({ ...layer, quantity: take, unit_cost: unitCost });
        cogs += take * unitCost;
      }
      layer.quantity = Math.max(0, Number(layer.quantity) - take);
      left -= take;
    }
    if (left > 1e-9) {
      // Below-zero portion: pending at provisional old price, repriced
      // by the completing purchase (cotton +300 -> -300).
      const provisional = Math.max(0, Number(p.purchase_price ?? 0) || 0);
      costLayersUsed.push({ quantity: left, unit_cost: provisional, purchase_id: null, batch_number: "", expiry_date: null, non_expiring: false, cost_unverified: true, cost_issue: "stock_exceeds_known_cost_layers" });
      cogs += left * provisional;
      left = 0;
    }
    workingStock.set(it.product_id, stockBefore - Number(it.quantity || 0));
    workingLayers.set(it.product_id, layers);
    const markedLayers = markNegativePending(costLayersUsed, stockBefore, Number(it.quantity || 0), !!body.allow_negative_stock);
    return { product_id: it.product_id, name: p?.name ?? "Item", quantity: it.quantity, unit_price: it.unit_price, purchase_price: Number(it.quantity) > 0 ? cogs / Number(it.quantity) : 0, line_cogs: roundMoneyHalfUp(cogs), line_total: roundMoneyHalfUp(it.quantity * it.unit_price), cost_layers_used: markedLayers };
  });
  const subtotal = items.reduce((s: number, i: any) => s + i.line_total, 0);
  const discount = cappedDiscount(subtotal, Number(body.discount ?? 0));
  const total = roundMoneyHalfUp(Math.max(0, subtotal - discount));
  const cogs = items.reduce((s: number, i: any) => s + Number(i.line_cogs ?? (i.quantity * i.purchase_price)), 0);
  const customerBalanceSnapshot = Number(body.previous_balance ?? 0) || 0;
  const previousBalance = (body.include_previous_balance && customerBalanceSnapshot > 0) ||
    (body.apply_customer_credit && customerBalanceSnapshot < 0) ? customerBalanceSnapshot : 0;
  const creditApplied = body.apply_customer_credit && customerBalanceSnapshot < 0
    ? roundMoneyHalfUp(Math.min(total, Math.abs(customerBalanceSnapshot))) : 0;
  const amountDue = Math.max(0, roundMoneyHalfUp((total - creditApplied)));
  const combinedDue = previousBalance ? Math.max(0, roundMoneyHalfUp((total + previousBalance))) : amountDue;
  const seq = await nextLocalSeq();
  return {
    id: `local-sale-${seq}`,
    invoice_no: `OFFLINE-${String(seq).padStart(4, "0")}`,
    items,
    customer_id: body.customer_id ?? null,
    customer_name: partyName(body.customer_id, "customer"),
    subtotal: roundMoneyHalfUp(subtotal),
    discount,
    total: roundMoneyHalfUp(total),
    credit_applied: creditApplied,
    amount_due: amountDue,
    previous_balance: previousBalance,
    combined_due: combinedDue,
    cogs: roundMoneyHalfUp(cogs),
    profit: roundMoneyHalfUp((total - cogs)),
    note: body.note ?? "",
    cashier_name: cashierName,
    credit: !!body.credit,
    transaction_date: body.transaction_date || todayIsoDate(),
    created_at: new Date().toISOString(),
    pending: true,
  } as Sale;
}

async function buildLocalPurchase(body: any, userName: string): Promise<Purchase> {
  const prods = products();
  const items = (body.items ?? []).map((it: any) => {
    const p = prods.find((x) => x.id === it.product_id);
    return {
      product_id: it.product_id,
      name: p?.name ?? "Item",
      quantity: it.quantity,
      unit_cost: it.unit_cost,
      line_total: roundMoneyHalfUp(it.quantity * it.unit_cost),
      batch_number: it.batch_number ?? "",
      expiry_date: it.expiry_date ?? null,
      non_expiring: !!it.non_expiring,
    };
  });
  const total = items.reduce((s: number, i: any) => s + i.line_total, 0);
  const seq = await nextLocalSeq();
  return {
    id: `local-purchase-${seq}`,
    ref_no: `OFFLINE-PO-${String(seq).padStart(4, "0")}`,
    items,
    supplier_id: body.supplier_id ?? null,
    supplier_name: partyName(body.supplier_id, "supplier"),
    total: roundMoneyHalfUp(total),
    paid_amount: Math.min(roundMoneyHalfUp(total), Math.max(0, Number(body.paid_amount ?? 0) || 0)),
    note: body.note ?? "",
    user_name: userName,
    transaction_date: body.transaction_date || todayIsoDate(),
    created_at: new Date().toISOString(),
    pending: true,
  } as Purchase;
}

function applyStockDelta(items: any[], sign: 1 | -1, purchaseId: any = null) {
  queryClient.setQueryData<Product[]>(qk.products, (old) =>
    (old ?? []).map((p) => {
      // Aggregate duplicate lines for the same product: deducting/adding
      // only the first line (items.find) left local stock wrong whenever
      // one sale/purchase contained the same product twice.
      const lines = items.filter((i) => i.product_id === p.id);
      if (!lines.length) return p;
      const line = lines[0];
      const qty = lines.reduce((sum, i) => sum + Number(i.quantity ?? 0), 0);
      const currentQty = Number(p.quantity ?? 0);
      const layers = (Array.isArray(p.cost_layers) ? p.cost_layers : [])
        .filter((x: any) => Number(x?.quantity ?? 0) > 1e-9)
        .map((x: any) => ({ ...x, quantity: Number(x.quantity ?? 0) }));
      if (sign > 0) {
        for (const entry of lines) {
          const sales = JSON.parse(JSON.stringify(queryClient.getQueryData<any[]>(qk.sales) ?? []));
          const returns = JSON.parse(JSON.stringify(queryClient.getQueryData<any[]>(["returns"]) ?? []));
          const allocated = allocatePurchaseToPending(sales, returns, {
            productId: String(p.id), quantity: Number(entry.quantity ?? 0),
            unitCost: Number(entry.unit_cost ?? p.purchase_price ?? 0), purchaseId,
            batchNumber: entry.batch_number ?? "", expiryDate: entry.expiry_date ?? null, nonExpiring: !!entry.non_expiring,
          });
          if (allocated > 1e-9) {
            for (const sale of sales) delete sale._pending_reallocated;
            queryClient.setQueryData<any[]>(qk.sales, sales);
          }
          const residual = Math.max(0, Number(entry.quantity ?? 0) - allocated);
          if (residual > 1e-9) {
            layers.push({ quantity: residual, unit_cost: Number(entry.unit_cost ?? p.purchase_price ?? 0), purchase_id: purchaseId, batch_number: entry.batch_number ?? "", expiry_date: entry.expiry_date ?? null, non_expiring: !!entry.non_expiring });
          }
        }
      } else {
        let remaining = Math.min(qty, Math.max(0, currentQty));
        for (let i = 0; i < layers.length && remaining > 1e-9; i += 1) {
          const take = Math.min(Number(layers[i].quantity ?? 0), remaining);
          layers[i].quantity = Number(layers[i].quantity ?? 0) - take;
          remaining -= take;
        }
      }
      const nextQty = currentQty + sign * qty;
      return { ...p, quantity: nextQty, purchase_price: sign > 0 ? Number(line.unit_cost ?? p.purchase_price ?? 0) : p.purchase_price, cost_layers: nextQty > 0 ? layers.filter((x: any) => Number(x.quantity ?? 0) > 1e-9) : [] };
    }),
  );
}

function recordLocalStockMovements(
  items: any[],
  movementType: "purchase" | "sale",
  reference: string,
  userName: string,
) {
  const productRows = products();
  for (const item of items ?? []) {
    const product = productRows.find((row) => row.id === item.product_id);
    const lots = movementType === "purchase"
      ? [{
          quantity: Number(item.quantity ?? 0),
          batch_number: item.batch_number ?? "",
          expiry_date: item.expiry_date ?? null,
          non_expiring: !!item.non_expiring,
        }]
      : (Array.isArray(item.cost_layers_used) && item.cost_layers_used.length
          ? item.cost_layers_used
          : [{ quantity: Number(item.quantity ?? 0), batch_number: "", expiry_date: null, non_expiring: false }]);
    for (const [index, lot] of lots.entries()) {
      const quantity = Math.max(0, Number(lot.quantity ?? 0));
      if (quantity <= 0) continue;
      const movement: StockMovement = {
        id: `offline-${movementType}-${reference}-${item.product_id}-${index}`,
        product_id: item.product_id,
        product_name: item.name ?? product?.name ?? "Item",
        movement_type: movementType,
        quantity_delta: movementType === "purchase" ? quantity : -quantity,
        reference,
        created_at: new Date().toISOString(),
        user_name: userName || "Staff",
        note: "Saved offline; synced when connection returns",
        batch_number: lot.batch_number ?? "",
        expiry_date: lot.expiry_date ?? undefined,
        non_expiring: !!lot.non_expiring,
      };
      queryClient.setQueryData<StockMovement[]>(qk.stockMovements(item.product_id), (old) => [movement, ...(old ?? [])]);
    }
  }
}

// ---------------------------------------------------------------------------
// Context
// ---------------------------------------------------------------------------
type OfflineState = {
  online: boolean;
  pending: number;
  syncing: boolean;
  // Create a sale: try the network, otherwise queue it. Returns the sale
  // (real or optimistic) plus whether it was queued for later.
  createSale: (body: any, cashierName: string) => Promise<{ sale: Sale; queued: boolean }>;
  createPurchase: (body: any, userName: string) => Promise<{ purchase: Purchase; queued: boolean }>;
  flush: () => Promise<void>;
};

const OfflineContext = createContext<OfflineState | undefined>(undefined);

type SyncedRow = { no: string; total: number };
type SyncSummary = { sales: SyncedRow[]; purchases: SyncedRow[]; others: number; dropped: number };

export function OfflineProvider({ children }: { children: React.ReactNode }) {
  const toast = useToast();
  const [online, setOnline] = useState(true);
  const [pending, setPending] = useState(0);
  const [syncing, setSyncing] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [hydrated, setHydrated] = useState(false);
  const [syncSummary, setSyncSummary] = useState<SyncSummary | null>(null);
  const flushing = useRef(false);
  const wasOnline = useRef(true);

  const refreshPending = useCallback(async () => {
    const box = await getOutbox();
    const writes = await getWriteQueueCount();
    setPending(box.length + writes);
  }, []);

  const flush = useCallback(async () => {
    if (flushing.current) return;
    const state = await NetInfo.fetch();
    if (!(state.isConnected && state.isInternetReachable !== false)) return;
    flushing.current = true;
    setSyncing(true);
    setSyncError(null);
    try {
      // Sales/purchases are synced first because returns can reference them.
      // We then pass the local->server ID map to the generic write queue so
      // offline returns can safely reference a sale/purchase created offline.
      const idMap: Record<string, string> = await loadPersistedIdMap();
      // Sync generic records first so products created directly from
      // Purchase/Sell exist before their queued transactions are replayed.
      // Their local->server ids land in idMap (and are persisted), so a
      // queued sale/purchase referencing local-products-N is replayed
      // with the real product id instead of sticking the queue.
      const preWriteRes = await flushWriteQueue(idMap);
      let dropped = preWriteRes.dropped;
      const syncedSales: SyncedRow[] = [];
      const syncedPurchases: SyncedRow[] = [];
      let hadBox = false;
      for (;;) {
        const item = await claimNextOutboxItem();
        if (!item) break;
        hadBox = true;
        const path = item.kind === "sale" ? "/sales" : "/purchases";
        try {
          const res = await rawRequest<any>(path, { method: "POST", body: resolveIdRefs(item.body, idMap) });
          if (res?.id && item.local_id) {
            idMap[item.local_id] = res.id;
            await savePersistedIdMap(idMap);
          }
          // An edit/delete queued while this create was on the wire is
          // replayed by the write-queue flush below; keep the edited
          // local row (or its absence) instead of overwriting it with
          // the just-created original.
          const supersededLocally = await hasQueuedWriteFor(item.local_id);
          if (item.kind === "sale") {
            syncedSales.push({ no: res?.invoice_no ?? "—", total: res?.total ?? 0 });
            if (!supersededLocally) {
              queryClient.setQueryData(qk.sale(item.local_id), res);
              queryClient.setQueryData<Sale[]>(qk.sales, (old) =>
                (old ?? []).filter((row) => row.id !== res?.id).map((row) => row.id === item.local_id ? res : row));
            }
          } else {
            syncedPurchases.push({ no: res?.ref_no ?? "—", total: res?.total ?? 0 });
            if (!supersededLocally) {
              queryClient.setQueryData(qk.purchase(item.local_id), res);
              queryClient.setQueryData<Purchase[]>(qk.purchases, (old) =>
                (old ?? []).filter((row) => row.id !== res?.id).map((row) => row.id === item.local_id ? res : row));
            }
          }
        } catch (e) {
          // Keep the failed operation (and everything queued behind or
          // during it) instead of silently deleting it.
          await requeueOutboxItem(item);
          setSyncError(e instanceof Error ? e.message : "A queued transaction could not be synced and remains saved on this phone.");
          await refreshPending();
          return;
        }
      }
      await queryClient.invalidateQueries({ queryKey: qk.products });
      const writeRes = await flushWriteQueue(idMap);
      dropped += writeRes.dropped;
      // Settings logo uploads use multipart/form-data and therefore have their
      // own small offline queue. Flush it after normal JSON writes.
      await flushOfflineLogo();
      if (!hadBox && writeRes.synced === 0 && writeRes.dropped === 0 && preWriteRes.dropped === 0) {
        await refreshPending();
        return;
      }
      if (!hadBox) {
        await refreshPending();
        if (preWriteRes.synced > 0 || writeRes.synced > 0 || dropped > 0) {
          setSyncSummary({ sales: [], purchases: [], others: preWriteRes.synced + writeRes.synced, dropped });
        }
        if (dropped > 0) setSyncError(dropped + " queued change(s) could not be applied and need review.");
        const remaining = (await getOutbox()).length + await getWriteQueueCount();
        if (remaining === 0 && dropped === 0) setSyncError(null);
        return;
      }

      await refreshPending();
      await queryClient.invalidateQueries();
      const synced = syncedSales.length + syncedPurchases.length + writeRes.synced;
      if (synced > 0) {
        // Queued sales/purchases just reached the server. Schedule a
        // Drive backup directly instead of depending on the refetch
        // changing cached data.
        scheduleAutomaticGoogleDriveBackup(7000);
      }
      if (synced > 0 || dropped > 0) {
        setSyncSummary({ sales: syncedSales, purchases: syncedPurchases, others: writeRes.synced, dropped });
      }
      if (dropped > 0) setSyncError(dropped + " queued change(s) could not be applied and need review.");
      const remainingBox = await getOutbox();
      const remainingWrites = await getWriteQueueCount();
      if (remainingBox.length + remainingWrites === 0 && dropped === 0) setSyncError(null);
    } catch (error) {
      setSyncError(error instanceof Error ? error.message : "Sync failed. Pending changes remain saved on this phone.");
      await refreshPending();
    } finally {
      flushing.current = false;
      setSyncing(false);
    }
  }, [refreshPending]);

  // Boot: restore cache + outbox count, then subscribe to persistence & network.
  useEffect(() => {
    let unsub: (() => void) | undefined;
    (async () => {
      await restoreCache();
      await refreshPending();
      unsub = startCachePersistence();
      // Older app versions persisted truncated collection responses. Mark all
      // cached queries stale so an online launch refreshes complete datasets.
      await queryClient.invalidateQueries();
      setHydrated(true);
    })();
    return () => unsub?.();
  }, [refreshPending]);

  useEffect(() => {
    if (hydrated) {
      void flush();
    }
  }, [hydrated, flush]);

  useEffect(() => {
    const unsubscribe = NetInfo.addEventListener((state) => {
      const isUp = !!(state.isConnected && state.isInternetReachable !== false);
      setOnline(isUp);
      if (isUp && !wasOnline.current) {
        // Refresh complete online lists after offline mode, then sync pending writes.
        void queryClient.invalidateQueries();
        void flush();
        retryAutomaticGoogleDriveBackup();
      }
      wasOnline.current = isUp;
    });
    const appStateSubscription = AppState.addEventListener("change", (state) => {
      if (state === "active" && hydrated) void flush();
    });
    return () => {
      unsubscribe();
      appStateSubscription.remove();
    };
  }, [flush, hydrated]);

  const createSale = useCallback<OfflineState["createSale"]>(async (rawBody, cashierName) => {
    // Stable idempotency id for this sale attempt: if the online POST
    // commits on the server but the response is lost, the queued replay
    // carries the same client_id and the server returns the original
    // sale instead of deducting stock a second time.
    const body = { ...rawBody, client_id: rawBody?.client_id ?? `sale-${Date.now()}-${Math.random().toString(36).slice(2, 10)}` };
    const state = await NetInfo.fetch();
    const mode = await getConnectionMode();
    const isUp = mode === "online" && !!(state.isConnected && state.isInternetReachable !== false);
    if (isUp) {
      try {
        const sale = await apiRequest<Sale>("/sales", { method: "POST", body });
        // The server sale must land in the local cache AND schedule a
        // Drive backup right here. Previously this returned the server
        // sale without touching the cache, so the auto-backup only fired
        // if a later refetch happened to change cached data — and if
        // the screen moved on or the refetch failed, no backup was ever
        // scheduled. (apiRequest also schedules a backup for the write;
        // putting the sale in the cache makes sure the snapshot taken
        // 7 s later actually contains this sale.)
        if (sale?.id) {
          queryClient.setQueryData<Sale[]>(qk.sales, (old) => {
            const rows = old ?? [];
            return rows.some((row) => row.id === sale.id) ? rows : [sale, ...rows];
          });
          queryClient.setQueryData(qk.sale(sale.id), sale);
        }
        scheduleAutomaticGoogleDriveBackup(7000);
        return { sale, queued: false };
      } catch (e) {
        if (e instanceof ApiError) throw e; // real validation error -> surface
        // otherwise network dropped -> fall through and queue
      }
    }
    // Serialized with every other queue mutation and rolled back as one
    // unit: stock, balance and the queued create move together or not
    // at all, and a concurrent flush/edit cannot lose this sale.
    return withWriteQueueLock(() => withCacheRollback(async () => {
      const local = await buildLocalSale(body, cashierName);
      applyStockDelta(local.items, -1);
      recordLocalStockMovements(local.items, "sale", local.invoice_no, cashierName);
      queryClient.setQueryData<Sale[]>(qk.sales, (old) => [local, ...(old ?? [])]);
      queryClient.setQueryData(qk.sale(local.id), local);
      if (local.customer_id) {
        // Credit sale adds the gross total; a cash sale consumes the
        // stored customer credit it applied (balance -1000, sale 600
        // with credit -> -400), matching the backend ledger. Previously
        // cash sales left the credit untouched and reusable.
        const balanceDelta = local.credit ? Number(local.total ?? 0) : Number(local.credit_applied ?? 0);
        if (balanceDelta) {
          for (const key of [qk.parties("customer"), ["parties", "all"] as const] as const) {
            queryClient.setQueryData<any[]>(key, (old) => (old ?? []).map((p) =>
              p.id === local.customer_id ? { ...p, balance: Number(p.balance ?? 0) + balanceDelta } : p
            ));
          }
        }
      }
      const box = await getOutbox();
      await setOutbox([...box, { local_id: local.id, kind: "sale", body, created_at: local.created_at }]);
      await refreshPending();
      queryClient.invalidateQueries({ queryKey: ["report"] });
      queryClient.invalidateQueries({ queryKey: ["customers"] });
      queryClient.invalidateQueries({ queryKey: ["day-close"] });
      return { sale: local, queued: true };
    }));
  }, [refreshPending]);

  const createPurchase = useCallback<OfflineState["createPurchase"]>(async (rawBody, userName) => {
    const body = { ...rawBody, client_id: rawBody?.client_id ?? `purchase-${Date.now()}-${Math.random().toString(36).slice(2, 10)}` };
    const state = await NetInfo.fetch();
    const mode = await getConnectionMode();
    const isUp = mode === "online" && !!(state.isConnected && state.isInternetReachable !== false);
    if (isUp) {
      try {
        const purchase = await apiRequest<Purchase>("/purchases", { method: "POST", body });
        // Same as createSale: the server purchase must land in the local
        // cache and schedule a Drive backup directly, not depend on a
        // later refetch changing cached data.
        if (purchase?.id) {
          queryClient.setQueryData<Purchase[]>(qk.purchases, (old) => {
            const rows = old ?? [];
            return rows.some((row) => row.id === purchase.id) ? rows : [purchase, ...rows];
          });
          queryClient.setQueryData(qk.purchase(purchase.id), purchase);
        }
        queryClient.invalidateQueries({ queryKey: qk.payments() });
        queryClient.invalidateQueries({ queryKey: ["report"] });
        scheduleAutomaticGoogleDriveBackup(7000);
        return { purchase, queued: false };
      } catch (e) {
        if (e instanceof ApiError) throw e;
      }
    }
    return withWriteQueueLock(() => withCacheRollback(async () => {
      const local = await buildLocalPurchase(body, userName);
      applyStockDelta(local.items, 1, local.id);
      recordLocalStockMovements(local.items, "purchase", local.ref_no, userName);
      queryClient.setQueryData<Purchase[]>(qk.purchases, (old) => [local, ...(old ?? [])]);
      queryClient.setQueryData(qk.purchase(local.id), local);
      const paidNow = Math.max(0, Number((local as any).paid_amount ?? 0) || 0);
      if (paidNow > 0 && local.supplier_id) {
        const payRec = { id: `${local.id}-paid`, party_id: local.supplier_id, party_name: local.supplier_name, party_type: "supplier", kind: "pay", amount: paidNow, adjustment: 0, note: "Paid at purchase", sale_id: null, purchase_id: local.id, bill_ref: local.ref_no, transaction_date: local.transaction_date || todayIsoDate(), client_id: body.client_id ? `${body.client_id}:paid` : null, user_name: userName, created_at: local.created_at, pending: true };
        queryClient.setQueryData<any[]>(qk.payments(), (old) => [payRec, ...(old ?? []).filter((p: any) => p.id !== payRec.id)]);
        queryClient.setQueryData<any[]>(qk.payments(local.supplier_id), (old) => [payRec, ...(old ?? []).filter((p: any) => p.id !== payRec.id)]);
      }
      if (local.supplier_id) {
        for (const key of [qk.parties("supplier"), ["parties", "all"] as const] as const) {
          queryClient.setQueryData<any[]>(key, (old) => (old ?? []).map((p) =>
            p.id === local.supplier_id ? { ...p, balance: Number(p.balance ?? 0) + Number(local.total ?? 0) - paidNow } : p
          ));
        }
      }
      const box = await getOutbox();
      await setOutbox([...box, { local_id: local.id, kind: "purchase", body, created_at: local.created_at }]);
      await refreshPending();
      queryClient.invalidateQueries({ queryKey: ["report"] });
      queryClient.invalidateQueries({ queryKey: ["customers"] });
      queryClient.invalidateQueries({ queryKey: ["day-close"] });
      return { purchase: local, queued: true };
    }));
  }, [refreshPending]);

  const value = useMemo(
    () => ({ online, pending, syncing, createSale, createPurchase, flush }),
    [online, pending, syncing, createSale, createPurchase, flush],
  );

  if (!hydrated) return null;

  return (
    <OfflineContext.Provider value={value}>
      {children}
      <StatusIndicators online={online} pending={pending} syncing={syncing} error={syncError} onSyncNow={flush} />
      <SyncSummaryModal summary={syncSummary} onClose={() => setSyncSummary(null)} />
    </OfflineContext.Provider>
  );
}

export function useOffline(): OfflineState {
  const ctx = useContext(OfflineContext);
  if (!ctx) throw new Error("useOffline must be used within OfflineProvider");
  return ctx;
}

// ---------------------------------------------------------------------------
// Compact status dots. Tap either dot to see its current state and details.
// ---------------------------------------------------------------------------
function StatusIndicators({
  online,
  pending,
  syncing,
  error,
  onSyncNow,
}: {
  online: boolean;
  pending: number;
  syncing: boolean;
  error: string | null;
  onSyncNow: () => void;
}) {
  const styles = useStyles();
  const insets = useSafeAreaInsets();
  const { width, height } = useWindowDimensions();
  const dockWidth = 60;
  const dockHeight = 26;
  const topMin = insets.top + 8;
  const topMax = Math.max(topMin, height - insets.bottom - dockHeight - 8);
  const defaultPosition = {
    left: Math.max(8, width - dockWidth - 12),
    top: Math.min(insets.top + 100, topMax),
  };
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null);
  const dockPosition = position
    ? {
        left: Math.max(8, Math.min(width - dockWidth - 8, position.left)),
        top: Math.max(topMin, Math.min(topMax, position.top)),
      }
    : defaultPosition;
  const positionRef = useRef(dockPosition);
  positionRef.current = dockPosition;
  const dragOrigin = useRef<{ left: number; top: number } | null>(null);
  const viewportRef = useRef({ width, height, topInset: insets.top, bottomInset: insets.bottom });
  viewportRef.current = { width, height, topInset: insets.top, bottomInset: insets.bottom };

  const panResponder = useMemo(() => PanResponder.create({
    onStartShouldSetPanResponder: () => false,
    onMoveShouldSetPanResponderCapture: (_event, gesture) =>
      Math.abs(gesture.dx) > 5 || Math.abs(gesture.dy) > 5,
    onMoveShouldSetPanResponder: (_event, gesture) =>
      Math.abs(gesture.dx) > 5 || Math.abs(gesture.dy) > 5,
    onPanResponderGrant: () => {
      const start = positionRef.current;
      dragOrigin.current = { left: start.left, top: start.top };
    },
    onPanResponderMove: (_event, gesture) => {
      const start = dragOrigin.current;
      if (!start) return;
      const viewport = viewportRef.current;
      const minTop = viewport.topInset + 8;
      const maxTop = Math.max(minTop, viewport.height - viewport.bottomInset - dockHeight - 8);
      const next = {
        left: Math.max(8, Math.min(viewport.width - dockWidth - 8, start.left + gesture.dx)),
        top: Math.max(minTop, Math.min(maxTop, start.top + gesture.dy)),
      };
      positionRef.current = next;
      setPosition(next);
    },
    onPanResponderRelease: () => { dragOrigin.current = null; },
    onPanResponderTerminate: () => { dragOrigin.current = null; },
  }), []);

  return (
    <View
      {...panResponder.panHandlers}
      pointerEvents="auto"
      style={[styles.statusDock, { left: dockPosition.left, top: dockPosition.top }]}
    >
      <SyncStatusDot online={online} pending={pending} syncing={syncing} error={error} onSyncNow={onSyncNow} />
      <DriveBackupDot online={online} />
    </View>
  );
}

function SyncStatusDot({
  online,
  pending,
  syncing,
  error,
  onSyncNow,
}: {
  online: boolean;
  pending: number;
  syncing: boolean;
  error: string | null;
  onSyncNow: () => void;
}) {
  const styles = useStyles();
  const { colors } = useTheme();
  const [open, setOpen] = useState(false);
  const label = error
    ? "Sync needs attention"
    : !online
      ? pending > 0 ? "Offline · changes saved on this phone" : "Offline"
      : syncing
        ? "Syncing changes"
        : pending > 0
          ? "Changes waiting to sync"
          : "All changes synced";
  const dotColor = error
    ? colors.error
    : !online
      ? colors.muted
      : syncing
        ? colors.info
        : pending > 0
          ? colors.warning
          : colors.success;

  return (
    <>
      <Pressable
        testID="sync-status-dot"
        accessibilityRole="button"
        accessibilityLabel={label + ". Open online sync details"}
        onPress={() => setOpen(true)}
        style={styles.statusDotButton}
        hitSlop={4}
      >
        <View style={[styles.statusDot, { backgroundColor: dotColor }]} />
      </Pressable>
      <Modal visible={open} transparent animationType="fade" onRequestClose={() => setOpen(false)}>
        <View style={styles.summaryScrim}>
          <View style={styles.statusModalCard} testID="sync-status-details">
            <View style={styles.statusModalHead}>
              <View style={[styles.statusDotLarge, { backgroundColor: dotColor }]} />
              <Text style={styles.statusModalTitle}>Online sync</Text>
            </View>
            <Text style={styles.statusModalState}>{label}</Text>
            <Text style={styles.statusModalText}>
              Connection: {online ? "Internet connection available" : "Offline"}
            </Text>
            <Text style={styles.statusModalText}>
              Pending changes: {pending}
            </Text>
            {pending > 0 && (
              <Text style={styles.statusModalText}>
                {online
                  ? "These changes are waiting to reach the server. Keep the app open while syncing."
                  : "Your changes remain saved on this phone and will sync when the connection returns."}
              </Text>
            )}
            {!!error && <Text style={styles.statusModalError}>Sync error: {error}</Text>}
            <View style={styles.statusModalActions}>
              <Pressable
                testID="sync-status-retry"
                disabled={!online || syncing || pending === 0}
                onPress={() => { setOpen(false); onSyncNow(); }}
                style={[styles.statusPrimaryButton, (!online || syncing || pending === 0) && styles.statusButtonDisabled]}
              >
                <Text style={styles.statusPrimaryText}>{syncing ? "Syncing…" : "Sync now"}</Text>
              </Pressable>
              <Pressable onPress={() => setOpen(false)} style={styles.statusSecondaryButton}>
                <Text style={styles.statusSecondaryText}>Close</Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>
    </>
  );
}

function DriveBackupDot({ online }: { online: boolean }) {
  const styles = useStyles();
  const { colors } = useTheme();
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<AutoBackupStatus>("idle");
  const [lastAt, setLastAt] = useState<string | null>(null);
  // Last time a Drive backup actually succeeded, kept even after new
  // changes arrive (2026-12-10: the popup read "Not recorded yet" the
  // moment anything changed, because it only showed the time while
  // status was "backed_up"). Whether the in-flight upload is stale
  // (past the attempt deadline) — Retry stays enabled for a stale
  // upload and disabled only for a fresh one.
  const [lastSuccessfulAt, setLastSuccessfulAt] = useState<string | null>(null);
  const [uploadStale, setUploadStale] = useState(false);
  const [pendingChanges, setPendingChanges] = useState(0);
  const [backupError, setBackupError] = useState<string | null>(null);
  const [backupTarget, setBackupTarget] = useState<string>("");

  useEffect(() => {
    let active = true;
    const refresh = async () => {
      const value = await getAutomaticBackupStatus();
      if (!active) return;
      setStatus(value.status);
      setPendingChanges(value.pendingChanges);
      setBackupError(value.error);
      setBackupTarget(value.backupTarget);
      if (value.lastSuccessfulAt) setLastSuccessfulAt(value.lastSuccessfulAt);
      setUploadStale(value.uploadStale);
      // Keep the last status-change time for every status, not just
      // "backed_up": the popup shows when this error was recorded, so
      // an old failure (e.g. 09:25) can never be mistaken for a fresh
      // one after a rebuild.
      if (value.at) setLastAt(value.at);
    };
    const unsubscribe = subscribeAutomaticBackupStatus(() => { void refresh(); });
    void refresh();
    const timer = setInterval(() => void refresh(), 2500);
    return () => {
      active = false;
      unsubscribe();
      clearInterval(timer);
    };
  }, []);

  const dotColor = status === "backed_up"
    ? colors.success
    : status === "error"
      ? colors.error
      : status === "uploading"
        ? colors.info
        : status === "pending"
          ? colors.warning
          : colors.muted;
  const label = status === "uploading"
    ? "Drive backup uploading"
    : status === "pending"
      ? `Drive backup pending · ${pendingChanges} change(s)`
      : status === "error"
        ? "Drive backup failed"
        : status === "backed_up"
          ? "Drive backup complete"
          : "No Drive backup status yet";

  return (
    <>
      <Pressable
        testID="drive-backup-status-dot"
        accessibilityRole="button"
        accessibilityLabel={label + ". Open backup details"}
        onPress={() => setOpen(true)}
        style={styles.statusDotButton}
        hitSlop={4}
      >
        <View style={[styles.statusDot, { backgroundColor: dotColor }]} />
      </Pressable>
      <Modal visible={open} transparent animationType="fade" onRequestClose={() => setOpen(false)}>
        <View style={styles.summaryScrim}>
          <View style={styles.statusModalCard} testID="drive-backup-status-details">
            <View style={styles.statusModalHead}>
              <View style={[styles.statusDotLarge, { backgroundColor: dotColor }]} />
              <Text style={styles.statusModalTitle}>Google Drive backup</Text>
            </View>
            <Text style={styles.statusModalState}>{label}</Text>
            <Text style={styles.statusModalText}>Status: {status.replace("_", " ")}</Text>
            <Text style={styles.statusModalText}>Unuploaded changes: {pendingChanges}</Text>
            {!!backupTarget && (
              <Text style={styles.statusModalText}>Drive file: {backupTarget}</Text>
            )}
            <Text style={styles.statusModalText}>
              Last successful backup: {lastSuccessfulAt ? new Date(lastSuccessfulAt).toLocaleString() : "Not recorded yet"}
            </Text>
            {status !== "backed_up" && lastAt && (
              <Text style={styles.statusModalText}>
                Last update: {new Date(lastAt).toLocaleString()}
              </Text>
            )}
            {!!backupError && <Text style={styles.statusModalError}>Backup error: {backupError}</Text>}
            {!online && status !== "backed_up" && (
              <Text style={styles.statusModalText}>The phone is offline. The backup will retry when internet returns.</Text>
            )}
            <View style={styles.statusModalActions}>
              <Pressable
                testID="drive-backup-retry"
                // Retry is enabled for pending/error and for a stale
                // upload (past the attempt deadline) — a stuck upload
                // used to leave the button disabled forever, so the
                // user could not retry from the UI at all. It stays
                // disabled only while a fresh upload is actually in
                // flight, and when there is nothing to retry.
                disabled={!online || status === "idle" || status === "backed_up" || (status === "uploading" && !uploadStale)}
                onPress={() => { setOpen(false); retryAutomaticGoogleDriveBackup(); }}
                style={[styles.statusPrimaryButton, (!online || status === "idle" || status === "backed_up" || (status === "uploading" && !uploadStale)) && styles.statusButtonDisabled]}
              >
                <Text style={styles.statusPrimaryText}>{status === "uploading" ? "Uploading…" : "Retry backup"}</Text>
              </Pressable>
              <Pressable onPress={() => setOpen(false)} style={styles.statusSecondaryButton}>
                <Text style={styles.statusSecondaryText}>Close</Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>
    </>
  );
}

// ---------------------------------------------------------------------------
// Sync summary: a note shown after reconnecting listing exactly what synced.
// ---------------------------------------------------------------------------
function SyncSummaryModal({
  summary,
  onClose,
}: {
  summary: SyncSummary | null;
  onClose: () => void;
}) {
  const styles = useStyles();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const visible = !!summary;
  const sales = summary?.sales ?? [];
  const purchases = summary?.purchases ?? [];
  const others = summary?.others ?? 0;
  const dropped = summary?.dropped ?? 0;
  const count = sales.length + purchases.length + others;

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <View style={styles.summaryScrim}>
        <View style={[styles.summaryCard, { paddingBottom: insets.bottom + 16 }]} testID="sync-summary-modal">
          <View style={styles.summaryHead}>
            <View style={styles.summaryIcon}>
              <MaterialDesignIcons name="cloud-check-outline" size={24} color={colors.success} />
            </View>
            <View style={{ flex: 1 }}>
              <Text style={styles.summaryTitle}>Back online — synced</Text>
              <Text style={styles.summarySubtitle}>
                {count} offline change{count === 1 ? "" : "s"} saved to the server
              </Text>
            </View>
          </View>

          <ScrollView style={styles.summaryList} contentContainerStyle={{ gap: 8 }}>
            {sales.length > 0 && <Text style={styles.summarySection}>Sales ({sales.length})</Text>}
            {sales.map((r, idx) => (
              <View key={`s-${idx}`} style={styles.summaryRow} testID={`sync-sale-${idx}`}>
                <MaterialDesignIcons name="receipt-text-outline" size={18} color={colors.brandPrimary} />
                <Text style={styles.summaryRowNo}>{r.no}</Text>
                <Text style={styles.summaryRowAmt}>{money(r.total)}</Text>
              </View>
            ))}

            {purchases.length > 0 && (
              <Text style={styles.summarySection}>Purchases ({purchases.length})</Text>
            )}
            {purchases.map((r, idx) => (
              <View key={`p-${idx}`} style={styles.summaryRow} testID={`sync-purchase-${idx}`}>
                <MaterialDesignIcons name="truck-outline" size={18} color={colors.warning} />
                <Text style={styles.summaryRowNo}>{r.no}</Text>
                <Text style={styles.summaryRowAmt}>{money(r.total)}</Text>
              </View>
            ))}

            {others > 0 && (
              <View style={styles.summaryRow} testID="sync-others">
                <MaterialDesignIcons name="database-sync-outline" size={18} color={colors.info} />
                <Text style={styles.summaryRowNo}>Other updates</Text>
                <Text style={styles.summaryRowAmt}>{others}</Text>
              </View>
            )}

            {dropped > 0 && (
              <View style={styles.summaryDropped} testID="sync-dropped-note">
                <MaterialDesignIcons name="alert-circle-outline" size={18} color={colors.error} />
                <Text style={styles.summaryDroppedText}>
                  {dropped} change{dropped === 1 ? "" : "s"} could not sync (stock may have changed).
                </Text>
              </View>
            )}
          </ScrollView>

          <Pressable testID="sync-summary-done" style={styles.summaryDone} onPress={onClose}>
            <Text style={styles.summaryDoneText}>Done</Text>
          </Pressable>
        </View>
      </View>
    </Modal>
  );
}

const useStyles = makeStyles((colors) => ({
  statusDock: {
    position: "absolute",
    zIndex: 100,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  statusDotButton: {
    width: 26,
    height: 26,
    borderRadius: 13,
    borderWidth: 1,
    borderColor: colors.border,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "transparent",
  },
  statusDot: {
    width: 10,
    height: 10,
    borderRadius: 5,
    borderWidth: 0.5,
    borderColor: colors.surface,
  },
  statusDotLarge: { width: 16, height: 16, borderRadius: 8 },
  statusModalCard: { width: "100%", maxWidth: 390, backgroundColor: colors.surface, borderRadius: 18, padding: 18, gap: 11 },
  statusModalHead: { flexDirection: "row", alignItems: "center", gap: 9 },
  statusModalTitle: { fontSize: 18, fontWeight: "900", color: colors.onSurface },
  statusModalState: { fontSize: 14, fontWeight: "800", color: colors.onSurface },
  statusModalText: { fontSize: 13, lineHeight: 19, color: colors.onSurfaceSecondary },
  statusModalError: { fontSize: 12, lineHeight: 18, color: colors.error, fontWeight: "700" },
  statusModalActions: { flexDirection: "row", gap: 9, marginTop: 5 },
  statusPrimaryButton: { flex: 1, minHeight: 44, borderRadius: 11, backgroundColor: colors.brandPrimary, alignItems: "center", justifyContent: "center" },
  statusPrimaryText: { color: colors.onBrandPrimary, fontSize: 13, fontWeight: "900" },
  statusSecondaryButton: { minWidth: 85, minHeight: 44, borderRadius: 11, borderWidth: 1, borderColor: colors.border, alignItems: "center", justifyContent: "center" },
  statusSecondaryText: { color: colors.onSurface, fontSize: 13, fontWeight: "800" },
  statusButtonDisabled: { opacity: 0.45 },
  summaryScrim: {
    flex: 1,
    backgroundColor: "rgba(15, 23, 42, 0.45)",
    alignItems: "center",
    justifyContent: "center",
    padding: 24,
  },
  summaryCard: {
    width: "100%",
    maxHeight: "80%",
    backgroundColor: colors.surface,
    borderRadius: 20,
    padding: 20,
    gap: 14,
  },
  summaryHead: { flexDirection: "row", alignItems: "center", gap: 12 },
  summaryIcon: {
    width: 44,
    height: 44,
    borderRadius: 12,
    backgroundColor: colors.success + "1A",
    alignItems: "center",
    justifyContent: "center",
  },
  summaryTitle: { fontSize: 18, fontWeight: "800", color: colors.onSurface },
  summarySubtitle: { fontSize: 13, color: colors.muted, marginTop: 2 },
  summaryList: { flexGrow: 0 },
  summarySection: {
    fontSize: 12,
    fontWeight: "800",
    color: colors.muted,
    textTransform: "uppercase",
    letterSpacing: 0.4,
    marginTop: 6,
  },
  summaryRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    backgroundColor: colors.surfaceSecondary,
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  summaryRowNo: { flex: 1, fontSize: 14, fontWeight: "700", color: colors.onSurface },
  summaryRowAmt: { fontSize: 14, fontWeight: "800", color: colors.brandPrimary },
  summaryDropped: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    backgroundColor: colors.error + "12",
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 10,
    marginTop: 6,
  },
  summaryDroppedText: { flex: 1, fontSize: 13, color: colors.error, fontWeight: "600" },
  summaryDone: {
    minHeight: 52,
    borderRadius: 14,
    backgroundColor: colors.brandPrimary,
    alignItems: "center",
    justifyContent: "center",
  },
  summaryDoneText: { color: colors.onBrandPrimary, fontSize: 16, fontWeight: "800" },
}));
