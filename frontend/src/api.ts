// Thin fetch wrapper around the FastAPI backend. Attaches the JWT bearer token
// (kept in a module variable, mirrored to persistent storage by auth.tsx).
//
// Offline-first writes: when a create/update/delete for a supported entity fails
// because the device is offline, the request is queued and the React Query cache
// is optimistically patched so the change shows immediately. The queue is
// replayed by offline.tsx when connectivity returns.

import NetInfo from "@react-native-community/netinfo";
import { Platform } from "react-native";

import { storage } from "@/src/utils/storage";
import { activeUniqueRows, cappedDiscount, expenseBucket, partnerAllocationTotals, returnProfit, roundMoneyHalfUp, saleProfit, uniqueAdjustmentRows } from "@/src/utils/report-math";
import { queryClient } from "@/src/query-client";
import { allocatePurchaseToPending, allocatedQuantity, deallocatePurchaseFromSales, isPendingSegment, markNegativePending } from "@/src/utils/negative-stock";
import { addToTrash, removeTrashEntry } from "@/src/trash";
import { todayIsoDate } from "@/src/format";
import { persistLiveQueryCacheSafely, scheduleAutomaticGoogleDriveBackup } from "@/src/auto-backup";

const RAW_BASE = process.env.EXPO_PUBLIC_BACKEND_URL;

export type ConnectionMode = "offline" | "online";
const CONNECTION_MODE_KEY = "ssm.connectionmode.v2";

export async function getConnectionMode(): Promise<ConnectionMode> {
  // Default to OFFLINE so the app is fully usable on-device with no server.
  // Switch to Online in More → Data mode once a backend/Supabase URL is set.
  return (await storage.getItem<ConnectionMode>(CONNECTION_MODE_KEY, "offline")) ?? "offline";
}

export async function setConnectionMode(mode: ConnectionMode): Promise<void> {
  await storage.setItem(CONNECTION_MODE_KEY, mode);
  if (mode === "online") {
    try { await flushWriteQueue(); } catch { /* keep the queue */ }
  }
  // Immediately refresh screens so switching modes takes effect without
  // restarting the app.
  await queryClient.invalidateQueries();
}

// Optional user-set server URL (Settings → "Server URL"). Overrides the build-time
// backend URL when present. Loaded from storage at startup by loadBaseOverride().
let baseOverride: string | null = null;
export function setApiBaseOverride(url: string | null) {
  const clean = (url ?? "").trim().replace(/\/+$/, "");
  baseOverride = clean ? clean : null;
}
export function getApiBaseOverride(): string | null {
  return baseOverride;
}
export async function loadBaseOverride() {
  const saved = await storage.getItem<string>("ssm.serverurl", "");
  if (saved) setApiBaseOverride(saved);
}
function base(): string {
  const b = baseOverride ?? RAW_BASE;
  if (!b) return "";
  return `${String(b).replace(/\/+$/, "")}/api`;
}
export function backendRoot(): string {
  return baseOverride ?? RAW_BASE ?? "";
}

let authToken: string | null = null;

export function setAuthToken(token: string | null) {
  authToken = token;
}
export function getAuthToken(): string | null {
  return authToken;
}

export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

async function parseError(res: Response): Promise<string> {
  try {
    const data = await res.json();
    if (typeof data?.detail === "string") return data.detail;
    if (Array.isArray(data?.detail) && data.detail[0]?.msg) return data.detail[0].msg;
    return "Something went wrong";
  } catch {
    return "Something went wrong";
  }
}

// ---------------------------------------------------------------------------
// Offline write queue (products / parties / expenses / payments)
// ---------------------------------------------------------------------------
const WRITE_OUTBOX = "ssm.writeq.v1";
const WRITE_SEQ = "ssm.writeseq.v1";

type WriteOp = { id: string; method: string; path: string; body: any; expected_updated_at?: string };

const QUEUEABLE = ["/opening-budget-transactions", "/products", "/parties", "/expenses", "/payments", "/returns", "/purchase-returns", "/budget", "/sales", "/purchases", "/users", "/settings", "/inventory-adjustments", "/stock-transfers", "/cash-shifts", "/attachments", "/partners", "/partner-transactions", "/customer-balance-transfers"];
function isQueueable(path: string): boolean {
  return QUEUEABLE.some((p) => path === p || path.startsWith(p + "/"));
}
function entityOf(path: string): "products" | "parties" | "expenses" | "payments" | "returns" | "purchase-returns" | "budget" | "sales" | "purchases" | "users" | "settings" | "inventory-adjustments" | "stock-transfers" | "cash-shifts" | "attachments" | "opening-budget-transactions" | "partners" | "partner-transactions" | "customer-balance-transfers" | null {
  if (path.startsWith("/opening-budget-transactions")) return "opening-budget-transactions";
  if (path.startsWith("/products")) return "products";
  if (path.startsWith("/parties")) return "parties";
  if (path.startsWith("/expenses")) return "expenses";
  if (path.startsWith("/payments")) return "payments";
  if (path.startsWith("/returns")) return "returns";
  if (path.startsWith("/purchase-returns")) return "purchase-returns";
  if (path.startsWith("/budget")) return "budget";
  if (path.startsWith("/sales")) return "sales";
  if (path.startsWith("/purchases")) return "purchases";
  if (path.startsWith("/users")) return "users";
  if (path.startsWith("/settings")) return "settings";
  if (path.startsWith("/inventory-adjustments")) return "inventory-adjustments";
  if (path.startsWith("/stock-transfers")) return "stock-transfers";
  if (path.startsWith("/cash-shifts")) return "cash-shifts";
  if (path.startsWith("/attachments")) return "attachments";
  if (path.startsWith("/partners")) return "partners";
  if (path.startsWith("/partner-transactions")) return "partner-transactions";
  if (path.startsWith("/customer-balance-transfers")) return "customer-balance-transfers";
  return null;
}
function idFromPath(path: string): string | null {
  const m = path.match(/^\/[a-z-]+\/(.+)$/);
  return m ? m[1] : null;
}

async function nextSeq(): Promise<number> {
  const n = ((await storage.getItem<number>(WRITE_SEQ, 0)) ?? 0) + 1;
  await storage.setItem(WRITE_SEQ, n);
  return n;
}
async function getWriteQueue(): Promise<WriteOp[]> {
  return (await storage.getItem<WriteOp[]>(WRITE_OUTBOX, [])) ?? [];
}
async function setWriteQueue(list: WriteOp[]) {
  await storage.setItem(WRITE_OUTBOX, list as any);
}
export async function getWriteQueueCount(): Promise<number> {
  return (await getWriteQueue()).length;
}

// Serialize every queue read-modify-write (write queue + sale/purchase
// outbox). Without this, parallel bulk deletes overwrote each other's
// queued ops (only the last writer survived) and a sale queued during a
// flush was wiped by the flush's final setWriteQueue([]).
let writeQueueChain: Promise<unknown> = Promise.resolve();
export function withWriteQueueLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = writeQueueChain.then(fn, fn);
  writeQueueChain = run.then(() => undefined, () => undefined);
  return run;
}

// Sale/purchase outbox (created in offline.tsx). Shared here so an
// edit/delete of a still-pending sale/purchase can rewrite/cancel the
// queued create instead of being queued as a PUT/DELETE against a
// local- id that the write queue then dropped on sync.
export const SALE_PURCHASE_OUTBOX_KEY = "ssm.outbox.v1";
export type SalePurchaseOutboxItem = { local_id: string; kind: "sale" | "purchase"; body: any; created_at: string };
export async function getSalePurchaseOutbox(): Promise<SalePurchaseOutboxItem[]> {
  return (await storage.getItem<SalePurchaseOutboxItem[]>(SALE_PURCHASE_OUTBOX_KEY, [])) ?? [];
}
export async function setSalePurchaseOutbox(list: SalePurchaseOutboxItem[]): Promise<void> {
  await storage.setItem(SALE_PURCHASE_OUTBOX_KEY, list as any);
}
export async function hasQueuedWriteFor(targetId: string): Promise<boolean> {
  const queue = await getWriteQueue();
  return queue.some((op) => idFromPath(op.path) === targetId && op.method !== "POST");
}
export async function hasPendingWrites(): Promise<boolean> {
  const [queue, outbox] = await Promise.all([getWriteQueue(), getSalePurchaseOutbox()]);
  return queue.length + outbox.length > 0;
}

// Local -> server id map, persisted so a product created offline still
// resolves in a queued purchase/sale after an app restart between the
// product sync and the transaction sync.
const ID_MAP_KEY = "ssm.idmap.v1";
export async function loadPersistedIdMap(): Promise<Record<string, string>> {
  return (await storage.getItem<Record<string, string>>(ID_MAP_KEY, {})) ?? {};
}
export async function savePersistedIdMap(map: Record<string, string>): Promise<void> {
  const entries = Object.entries(map);
  const capped = entries.length > 1000 ? Object.fromEntries(entries.slice(entries.length - 1000)) : map;
  await storage.setItem(ID_MAP_KEY, capped as any);
}
export function resolveIdRefs(value: any, idMap: Record<string, string>): any {
  if (typeof value === "string") return idMap[value] ?? value;
  if (Array.isArray(value)) return value.map((entry) => resolveIdRefs(entry, idMap));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolveIdRefs(v, idMap)]));
  }
  return value;
}
function bodyReferencesId(value: any, id: string): boolean {
  if (typeof value === "string") return value === id;
  if (Array.isArray(value)) return value.some((entry) => bodyReferencesId(entry, id));
  if (value && typeof value === "object") return Object.values(value).some((entry) => bodyReferencesId(entry, id));
  return false;
}

function now() {
  return new Date().toISOString();
}
function ensureCostLayers(product: any): any[] {
  const qty = Number(product?.quantity ?? 0);
  if (qty <= 0) return [];
  const rawLayers = (Array.isArray(product?.cost_layers) ? product.cost_layers : [])
    .filter((x: any) => Number(x?.quantity ?? 0) > 1e-9)
    .map((x: any) => ({ ...x, quantity: Number(x.quantity ?? 0) }));
  const layers: any[] = [];
  for (const layer of rawLayers) {
    const match = layers.find((x: any) =>
      String(x?.purchase_id ?? "") === String(layer?.purchase_id ?? "") &&
      Math.abs(Number(x?.unit_cost ?? 0) - Number(layer?.unit_cost ?? 0)) <= 1e-8 &&
      String(x?.batch_number ?? "") === String(layer?.batch_number ?? "") &&
      String(x?.expiry_date ?? "") === String(layer?.expiry_date ?? "") &&
      !!x?.non_expiring === !!layer?.non_expiring
    );
    if (match) match.quantity = Number(match.quantity ?? 0) + Number(layer.quantity ?? 0);
    else layers.push({ ...layer });
  }
  const total = layers.reduce((sum: number, x: any) => sum + Number(x.quantity ?? 0), 0);
  if (Math.abs(total - qty) <= 1e-9) return layers;
  if (total < qty) {
    layers.push({ quantity: qty - total, unit_cost: Number(product?.purchase_price ?? 0), purchase_id: null });
    return layers;
  }
  // Layers exceed stock: missing consumption was oldest FIFO, keep the
  // newest tail (stock 5, layers 5@60+5@100 -> 5@100, not cheap 5@60).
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

function appendCostLayer(layers: any[], quantity: number, unitCost: number, purchaseId: string | null = null, batchNumber = "", expiryDate: string | null = null, nonExpiring = false): any[] {
  const qty = Number(quantity), cost = Number(unitCost);
  if (!Number.isFinite(qty) || qty <= 0) return layers;
  const wantedId = String(purchaseId ?? "");
  const index = layers.findIndex((layer: any) =>
    String(layer?.purchase_id ?? "") === wantedId &&
    Math.abs(Number(layer?.unit_cost ?? 0) - cost) <= 1e-8 &&
    String(layer?.batch_number ?? "") === String(batchNumber ?? "") &&
    String(layer?.expiry_date ?? "") === String(expiryDate ?? "") &&
    !!layer?.non_expiring === !!nonExpiring
  );
  if (index >= 0) {
    return layers.map((layer: any, i: number) => i === index
      ? { ...layer, quantity: Number(layer.quantity ?? 0) + qty, unit_cost: cost, purchase_id: purchaseId, batch_number: batchNumber, expiry_date: expiryDate, non_expiring: nonExpiring }
      : layer);
  }
  return [...layers, { quantity: qty, unit_cost: cost, purchase_id: purchaseId, batch_number: batchNumber, expiry_date: expiryDate, non_expiring: nonExpiring }];
}

function consumeCostLayersMatching(layers: any[], quantity: number, unitCost: number): { layers: any[]; totalCost: number } {
  let remaining = Math.max(0, Number(quantity) || 0), totalCost = 0;
  const work = layers.map((x) => ({ ...x, quantity: Math.max(0, Number(x?.quantity ?? 0) || 0) }));
  // First remove the exact purchase cost, then other available lots. Old
  // cached inventory may not perfectly match purchase history; never let this
  // optimistic/offline cache calculation abort a purchase edit.
  for (let pass = 0; pass < 2 && remaining > 1e-9; pass += 1) {
    for (let i = 0; i < work.length && remaining > 1e-9; i += 1) {
      const layer = work[i], q = Number(layer.quantity ?? 0);
      if (q <= 0 || (pass === 0 && Math.abs(Number(layer?.unit_cost ?? 0) - Number(unitCost)) > 1e-6)) continue;
      const take = Math.min(q, remaining);
      totalCost += take * Number(layer.unit_cost ?? 0);
      layer.quantity = q - take;
      remaining -= take;
    }
  }
  // If historical layers are missing, the caller reconciles the final layers
  // to authoritative product quantity below. Missing legacy lots must not
  // throw and prevent a valid edit from being saved.
  return { layers: work.filter((x) => Number(x.quantity ?? 0) > 1e-9), totalCost };
}

function consumeCostLayers(
  layers: any[],
  quantity: number,
  fallbackUnitCost = 0,
  stockBefore?: number,
  allowNegativeStock = false,
): { layers: any[]; totalCost: number; usedLayers: any[] } {
  let remaining = Math.max(0, Number(quantity) || 0);
  let totalCost = 0;
  const next: any[] = [];
  const usedLayers: any[] = [];
  for (let index = 0; index < layers.length; index += 1) {
    const layer = layers[index];
    const q = Math.max(0, Number(layer?.quantity ?? 0));
    if (q <= 1e-9) continue;
    const take = Math.min(q, remaining);
    const unitCost = Math.max(0, Number(layer?.unit_cost ?? 0));
    if (take > 1e-9) {
      usedLayers.push({ ...layer, quantity: take, unit_cost: unitCost, purchase_id: layer?.purchase_id ?? null });
      totalCost += take * unitCost;
    }
    const left = q - take;
    if (left > 1e-9) next.push({ ...layer, quantity: left });
    remaining -= take;
    if (remaining <= 1e-9) {
      next.push(...layers.slice(index + 1));
      break;
    }
  }
  // Match the backend's permitted negative-stock treatment: value any units
  // beyond available FIFO lots at the product's current purchase-price fallback.
  if (remaining > 1e-9) {
    const unitCost = Math.max(0, Number(fallbackUnitCost) || 0);
    usedLayers.push({ quantity: remaining, unit_cost: unitCost, purchase_id: null, batch_number: "", expiry_date: null, non_expiring: false, cost_unverified: true, cost_issue: "stock_exceeds_known_cost_layers" });
    totalCost += remaining * unitCost;
  }
  const marked = stockBefore === undefined ? usedLayers : markNegativePending(usedLayers, stockBefore, Number(quantity || 0), allowNegativeStock);
  return { layers: next, totalCost, usedLayers: marked };
}

function sliceCostLayers(layers: any[], skipQuantity: number, quantity: number): any[] {
  let skip = Math.max(0, Number(skipQuantity) || 0);
  let remaining = Math.max(0, Number(quantity) || 0);
  const result: any[] = [];
  for (const layer of layers ?? []) {
    const layerQty = Math.max(0, Number(layer?.quantity ?? 0));
    const skipped = Math.min(layerQty, skip);
    skip -= skipped;
    const available = layerQty - skipped;
    const take = Math.min(available, remaining);
    if (take > 1e-9) {
      result.push({
        ...layer,
        quantity: take,
        unit_cost: Math.max(0, Number(layer?.unit_cost ?? 0)),
        purchase_id: layer?.purchase_id ?? null,
        batch_number: layer?.batch_number ?? "",
        expiry_date: layer?.expiry_date ?? null,
        non_expiring: !!layer?.non_expiring,
      });
      remaining -= take;
    }
    if (remaining <= 1e-9) break;
  }
  return result;
}

function removePurchaseLot(layers: any[], quantity: number, purchaseId: string): any[] {
  let remaining = Math.max(0, Number(quantity) || 0);
  const work = (layers ?? []).map((layer: any) => ({ ...layer, quantity: Math.max(0, Number(layer?.quantity ?? 0)) }));
  for (const layer of work) {
    if (remaining <= 1e-9) break;
    if (String(layer.purchase_id ?? "") !== String(purchaseId ?? "")) continue;
    const take = Math.min(Number(layer.quantity ?? 0), remaining);
    layer.quantity = Number(layer.quantity ?? 0) - take;
    remaining -= take;
  }
  if (remaining > 1e-9) throw new Error("The original purchase stock lot is no longer available. The operation was not applied.");
  return work.filter((layer: any) => Number(layer.quantity ?? 0) > 1e-9);
}

function removeCostLayerComposition(layers: any[], usedLayers: any[]): any[] {
  const work = (layers ?? []).map((layer: any) => ({ ...layer, quantity: Math.max(0, Number(layer?.quantity ?? 0)) }));
  for (const used of usedLayers ?? []) {
    if (isPendingSegment(used)) continue;
    let remaining = Math.max(0, Number(used?.quantity ?? 0));
    const cost = Math.max(0, Number(used?.unit_cost ?? 0));
    const purchaseId = String(used?.purchase_id ?? "");
    for (const layer of work) {
      if (remaining <= 1e-9) break;
      if (String(layer.purchase_id ?? "") !== purchaseId) continue;
      if (Math.abs(Number(layer.unit_cost ?? 0) - cost) > 1e-6) continue;
      if (used?.batch_number != null && String(layer.batch_number ?? "") !== String(used.batch_number)) continue;
      if (used?.expiry_date != null && String(layer.expiry_date ?? "") !== String(used.expiry_date)) continue;
      if (used?.non_expiring != null && !!layer.non_expiring !== !!used.non_expiring) continue;
      const take = Math.min(Number(layer.quantity ?? 0), remaining);
      layer.quantity = Number(layer.quantity ?? 0) - take;
      remaining -= take;
    }
    if (remaining > 1e-9) throw new Error("The returned stock lot has already been used. The operation was not applied.");
  }
  return work.filter((layer: any) => Number(layer.quantity ?? 0) > 1e-9);
}


// Report/customers/day-close are derived from the base collections by data.ts.
// After any local write we must mark them stale so the dashboard recomputes.
function invalidateDerivedReports() {
  queryClient.invalidateQueries({ queryKey: ["report"] });
  queryClient.invalidateQueries({ queryKey: ["customers"] });
  queryClient.invalidateQueries({ queryKey: ["day-close"] });
}

// Snapshot/rollback for optimistic cache writes. applyOptimistic touches
// several cache keys (history, products, party balances); a throw halfway
// (e.g. a returned lot already used) used to leave the earlier keys
// mutated with the op never queued, so a retry double-applied stock/money.
// Cached values are treated immutably by the optimistic engine (every
// write replaces rows/arrays), so keeping references is a valid snapshot.
function snapshotQueryCache(): Map<string, { queryKey: readonly unknown[]; data: unknown }> {
  const snapshot = new Map<string, { queryKey: readonly unknown[]; data: unknown }>();
  for (const query of queryClient.getQueryCache().getAll()) {
    snapshot.set(query.queryHash, { queryKey: query.queryKey, data: query.state.data });
  }
  return snapshot;
}
function restoreQueryCache(snapshot: Map<string, { queryKey: readonly unknown[]; data: unknown }>) {
  for (const query of queryClient.getQueryCache().getAll()) {
    if (!snapshot.has(query.queryHash)) {
      queryClient.removeQueries({ queryKey: query.queryKey, exact: true });
    }
  }
  for (const { queryKey, data } of snapshot.values()) {
    if (queryClient.getQueryData(queryKey as any) !== data) {
      queryClient.setQueryData(queryKey as any, data as any);
    }
  }
}
export async function withCacheRollback<T>(fn: () => Promise<T>): Promise<T> {
  const snapshot = snapshotQueryCache();
  try {
    return await fn();
  } catch (error) {
    restoreQueryCache(snapshot);
    throw error;
  }
}
function applyOptimistic(method: string, path: string, body: any, tempId: string) {
  const snapshot = snapshotQueryCache();
  try {
    applyOptimisticInner(method, path, body, tempId);
  } catch (error) {
    restoreQueryCache(snapshot);
    throw error;
  }
}


// Negative-stock pending allocation against cached sales/returns.
// Cotton: buy 6 @250 against -6 pending allocates 6 (profit +300 ->
// -300), residual 0 becomes no stock layer.
function cloneRows(rows: any[] | undefined): any[] {
  return JSON.parse(JSON.stringify(rows ?? []));
}
function allocateCachedStockIn(productId: string, quantity: number, unitCost: number, purchaseId: any, batchNumber = "", expiryDate: any = null, nonExpiring = false): number {
  const sales = cloneRows(queryClient.getQueryData<any[]>(["sales"]));
  const returns = cloneRows(queryClient.getQueryData<any[]>(["returns"]));
  const allocated = allocatePurchaseToPending(sales, returns, {
    productId: String(productId), quantity, unitCost, purchaseId,
    batchNumber, expiryDate, nonExpiring,
  });
  if (allocated > 1e-9) {
    for (const sale of sales) delete sale._pending_reallocated;
    queryClient.setQueryData<any[]>(["sales"], sales);
    for (const sale of sales) queryClient.setQueryData<any>(["sale", sale.id], sale);
  }
  return Math.max(0, Number(quantity || 0) - allocated);
}
function deallocateCachedStockIn(purchaseId: any, productId = "", quantity: number | null = null, unitCost: number | null = null): number {
  const sales = cloneRows(queryClient.getQueryData<any[]>(["sales"]));
  const returns = cloneRows(queryClient.getQueryData<any[]>(["returns"]));
  const deallocated = deallocatePurchaseFromSales(sales, returns, { purchaseId, productId, quantity, unitCost });
  if (deallocated > 1e-9) {
    for (const sale of sales) delete sale._pending_reallocated;
    queryClient.setQueryData<any[]>(["sales"], sales);
    for (const sale of sales) queryClient.setQueryData<any>(["sale", sale.id], sale);
  }
  return deallocated;
}
function cachedAllocatedQty(purchaseId: any, productId = "", unitCost: number | null = null): number {
  return allocatedQuantity(
    queryClient.getQueryData<any[]>(["sales"]) ?? [],
    queryClient.getQueryData<any[]>(["returns"]) ?? [],
    { purchaseId, productId, unitCost },
  );
}

// Optimistically patch the cache so offline changes appear right away.
function applyOptimisticInner(method: string, path: string, body: any, tempId: string) {
  const entity = entityOf(path);
  const id = idFromPath(path);

  if (entity === "products") {
    if (method === "POST") {
      // A normal create carries no quantity (starts at 0). A trash restore
      // carries the deleted product's exact quantity and FIFO lots under
      // its original id (body.id wins over tempId): keep them, or the
      // restored product showed stock 0 and its history stayed orphaned.
      const rec = { id: tempId, ...body, quantity: Number.isFinite(Number(body?.quantity)) ? Number(body.quantity) : 0, cost_layers: Array.isArray(body?.cost_layers) ? body.cost_layers : [], created_at: body?.created_at ?? now(), updated_at: now(), pending: true };
      queryClient.setQueryData<any[]>(["products"], (old) => [rec, ...(old ?? []).filter((p) => p.id !== rec.id)]);
    } else if (method === "PUT" && id) {
      queryClient.setQueryData<any[]>(["products"], (old) => (old ?? []).map((p) => p.id === id ? { ...p, ...body, updated_at: now(), pending: true } : p));
    } else if (method === "DELETE" && id) {
      queryClient.setQueryData<any[]>(["products"], (old) => (old ?? []).filter((p) => p.id !== id));
    }
  } else if (entity === "parties") {
    if (method === "POST") {
      const rec = { id: tempId, name: body.name, type: body.type, phone: body.phone ?? "", address: body.address ?? "", created_at: now(), balance: 0, pending: true };
      queryClient.setQueryData<any[]>(["parties", body.type], (old) => [rec, ...(old ?? [])]);
    } else if (method === "PUT" && id) {
      ["customer", "supplier", "all"].forEach((t) => queryClient.setQueryData<any[]>(["parties", t], (old) => (old ?? []).map((p) => p.id === id ? { ...p, ...body, pending: true } : p)));
    } else if (method === "DELETE" && id) {
      ["customer", "supplier", "all"].forEach((t) => queryClient.setQueryData<any[]>(["parties", t], (old) => (old ?? []).filter((p) => p.id !== id)));
    }
  } else if (entity === "customer-balance-transfers" && method === "POST") {
    const customers = queryClient.getQueryData<any[]>(["parties", "customer"]) ?? [];
    const source = customers.find((party) => String(party.id) === String(body.from_party_id));
    const destination = customers.find((party) => String(party.id) === String(body.to_party_id));
    const amount = Number(body.amount);
    if (!source || !destination || source.id === destination.id) {
      throw new Error("Both customers must be available locally before transferring a balance.");
    }
    if (!Number.isFinite(amount) || amount <= 0 || amount > Math.abs(Number(source.balance ?? 0)) + 0.004) {
      throw new Error("Transfer amount exceeds the source customer's locally available balance or credit.");
    }
    const sourceBefore = Number(source.balance ?? 0);
    const destinationBefore = Number(destination.balance ?? 0);
    const signedAmount = sourceBefore > 0 ? amount : -amount;
    const record = {
      id: tempId,
      client_id: body.client_id,
      from_party_id: source.id,
      to_party_id: destination.id,
      from_party_name: source.name,
      to_party_name: destination.name,
      amount: roundMoneyHalfUp(amount),
      balance_amount: roundMoneyHalfUp(signedAmount),
      balance_type: signedAmount > 0 ? "receivable" : "customer_credit",
      source_balance_before: sourceBefore,
      source_balance_after: roundMoneyHalfUp((sourceBefore - signedAmount)),
      destination_balance_before: destinationBefore,
      destination_balance_after: roundMoneyHalfUp((destinationBefore + signedAmount)),
      note: String(body.note ?? ""),
      user_name: "",
      created_at: now(),
      pending: true,
    };
    for (const key of [["parties", "customer"], ["parties", "all"]] as const) {
      queryClient.setQueryData<any[]>(key, (rows) => (rows ?? []).map((party) =>
        party.id === source.id ? { ...party, balance: sourceBefore - signedAmount, pending: true }
          : party.id === destination.id ? { ...party, balance: destinationBefore + signedAmount, pending: true }
          : party
      ));
    }
    queryClient.setQueryData<any[]>(["customer-balance-transfers"], (rows) => [record, ...(rows ?? [])]);
  } else if (entity === "expenses") {
    if ((method === "POST" || method === "PUT") && Number(body.amount ?? 0) < 0) {
      throw new Error("Expense amount cannot be negative.");
    }
    const keys = [["expenses", "all"], ["expenses", "cogs"], ["expenses", "operating"], ["expenses", "personal"]];
    if (method === "POST") {
      const rec = { id: tempId, client_id: body.client_id ?? null, title: body.title, category: body.category ?? "Other", bucket: body.bucket ?? "operating", amount: roundMoneyHalfUp(Number(body.amount ?? 0)), note: body.note ?? "", user_name: "", transaction_date: body.transaction_date || todayIsoDate(), created_at: now(), pending: true };
      queryClient.setQueryData<any[]>(["expenses", "all"], (old) => [rec, ...(old ?? [])]);
      queryClient.setQueryData<any[]>(["expenses", rec.bucket], (old) => [rec, ...(old ?? [])]);
    } else if (method === "PUT" && id) {
      const editBody = { ...body, amount: body.amount != null ? roundMoneyHalfUp(Number(body.amount)) : body.amount };
      const all = (queryClient.getQueryData<any[]>(["expenses", "all"]) ?? [])
        .map((e) => e.id === id ? { ...e, ...editBody, pending: true } : e);
      queryClient.setQueryData<any[]>(["expenses", "all"], all);
      for (const bucket of ["cogs", "operating", "personal"]) {
        queryClient.setQueryData<any[]>(["expenses", bucket], all.filter((e) => e.bucket === bucket));
      }
    } else if (method === "DELETE" && id) {
      keys.forEach((k) => queryClient.setQueryData<any[]>(k, (old) => (old ?? []).filter((e) => e.id !== id)));
    }
  } else if (entity === "partners") {
    if (method === "POST") {
      const rec = { id: tempId, ...body, created_at: now(), balance: Number(body.opening_balance ?? 0), pending: true };
      queryClient.setQueryData<any[]>(["partners"], (old) => [rec, ...(old ?? [])]);
      const opening = Number(body.opening_balance ?? 0);
      if (opening) {
        const openingRow = {
          id: `${tempId}-opening`, partner_id: tempId, partner_name: body.name,
          kind: opening > 0 ? "cash_in" : "cash_out", amount: Math.abs(opening),
          transaction_date: todayIsoDate(), note: "Opening balance", created_at: now(), pending: true,
        };
        queryClient.setQueryData<any[]>(["partner-transactions"], (old) => [openingRow, ...(old ?? [])]);
      }
    } else if (method === "PUT" && id) {
      queryClient.setQueryData<any[]>(["partners"], (old) => (old ?? []).map((p) => p.id === id ? { ...p, ...body, pending: true } : p));
    } else if (method === "DELETE" && id) {
      queryClient.setQueryData<any[]>(["partners"], (old) => (old ?? []).filter((p) => p.id !== id));
      queryClient.setQueryData<any[]>(["partner-transactions"], (old) => (old ?? []).filter((row) => String(row.partner_id) !== id));
    }
  } else if (entity === "partner-transactions") {
    if (method === "POST") {
      const partner = (queryClient.getQueryData<any[]>(["partners"]) ?? []).find((p) => p.id === body.partner_id);
      const rec = { id: tempId, ...body, partner_name: partner?.name ?? "", created_at: now(), pending: true };
      queryClient.setQueryData<any[]>(["partner-transactions"], (old) => [rec, ...(old ?? [])]);
      queryClient.setQueryData<any[]>(["partners"], (old) => (old ?? []).map((p) => p.id === body.partner_id
        ? { ...p, balance: Number(p.balance ?? 0) + (body.kind === "cash_in" || body.kind === "profit_allocation" ? Number(body.amount) : -Number(body.amount)) }
        : p));
    } else if (method === "PUT" && id) {
      const rows = queryClient.getQueryData<any[]>(["partner-transactions"]) ?? [];
      const previous = rows.find((row) => row.id === id);
      if (previous && (previous.kind === "profit_allocation" || body.kind === "profit_allocation")) {
        // Allocated 1,000, paid 800: editing allocation to 500 strands 300.
        const allocatedAfter = rows
          .filter((row) => String(row.partner_id) === String(previous.partner_id) && row.kind === "profit_allocation" && row.id !== id)
          .reduce((sum, row) => sum + Number(row.amount ?? 0), 0)
          + (body.kind === "profit_allocation" ? Number(body.amount ?? 0) : 0);
        const paidTotal = rows
          .filter((row) => String(row.partner_id) === String(previous.partner_id) && row.kind === "profit_payment" && row.id !== id)
          .reduce((sum, row) => sum + Number(row.amount ?? 0), 0);
        if (allocatedAfter + 0.005 < paidTotal) {
          throw new Error("Allocation cannot be reduced below the amount already paid to this partner. Reverse the profit payment first.");
        }
      }
      if (previous) {
        const effect = (kind: string, amount: number) => kind === "cash_in" || kind === "profit_allocation" ? amount : -amount;
        const delta = effect(body.kind, Number(body.amount)) - effect(previous.kind, Number(previous.amount));
        queryClient.setQueryData<any[]>(["partner-transactions"], rows.map((row) => row.id === id ? { ...row, ...body, pending: true } : row));
        queryClient.setQueryData<any[]>(["partners"], (old) => (old ?? []).map((p) => p.id === previous.partner_id
          ? { ...p, balance: Number(p.balance ?? 0) + delta }
          : p));
      }
    } else if (method === "DELETE" && id) {
      const rows = queryClient.getQueryData<any[]>(["partner-transactions"]) ?? [];
      const removed = rows.find((row) => row.id === id);
      queryClient.setQueryData<any[]>(["partner-transactions"], rows.filter((row) => row.id !== id));
      if (removed) queryClient.setQueryData<any[]>(["partners"], (old) => (old ?? []).map((p) => p.id === removed.partner_id
        ? { ...p, balance: Number(p.balance ?? 0) - (removed.kind === "cash_in" || removed.kind === "profit_allocation" ? Number(removed.amount) : -Number(removed.amount)) }
        : p));
    }
  } else if (entity === "returns") {
    const allReturns = queryClient.getQueryData<any[]>(["returns"]) ?? [];
    const old = (method === "PUT" || method === "DELETE") && id ? allReturns.find((r) => r.id === id) : undefined;
    const sale = body.sale_id
      ? (queryClient.getQueryData<any>(["sale", body.sale_id]) ??
         (queryClient.getQueryData<any[]>(["sales"]) ?? []).find((row) => row.id === body.sale_id))
      : (old?.sale_id ? (queryClient.getQueryData<any>(["sale", old.sale_id]) ?? (queryClient.getQueryData<any[]>(["sales"]) ?? []).find((row) => row.id === old.sale_id)) : null);
    const saleId = String(body.sale_id ?? old?.sale_id ?? "");
    const syncSaleReturnSummary = () => {
      if (!saleId) return;
      const rows = queryClient.getQueryData<any[]>(["returns"]) ?? [];
      const returned_items: Record<string, number> = {};
      let returned_total = 0;
      for (const row of rows) {
        if (String(row.sale_id) !== saleId || row.deleted) continue;
        returned_total += Number(row.refund_total ?? 0);
        for (const item of row.items ?? []) {
          const pid = String(item.product_id);
          returned_items[pid] = (returned_items[pid] ?? 0) + Number(item.quantity ?? 0);
        }
      }
      const apply = (saleRow: any) => saleRow && saleRow.id === saleId
        ? { ...saleRow, returned_items, returned_total: roundMoneyHalfUp(returned_total) }
        : saleRow;
      queryClient.setQueryData<any>(["sale", saleId], apply);
      queryClient.setQueryData<any[]>(["sales"], (salesRows) => (salesRows ?? []).map((saleRow) => apply(saleRow)));
    };

    // Original-position pricing: only returns created BEFORE the edited
    // one consume earlier price lots (no-op edit of first return must not
    // re-price it from later lots). Cap/completion count every return.
    const returnOrder = (row: any) => `${String(row?.created_at ?? "")}|${String(row?.id ?? "")}`;
    const already: Record<string, number> = {};
    const alreadyAll: Record<string, number> = {};
    for (const row of allReturns) {
      if (row.sale_id !== saleId || row.id === id || row.deleted) continue;
      for (const item of row.items ?? []) {
        const pid = String(item.product_id);
        alreadyAll[pid] = (alreadyAll[pid] ?? 0) + Number(item.quantity ?? 0);
        if (!old || returnOrder(row) < returnOrder(old)) {
          already[pid] = (already[pid] ?? 0) + Number(item.quantity ?? 0);
        }
      }
    }

    const usedInThisReturn: Record<string, number> = {};
    // Duplicate sale lines at different prices are price lots consumed in
    // bill order: 5 @ 100 + 5 @ 200, 4 already back, returning 3 more is
    // 1x100 + 2x200 = 500 gross. Refund is then net of the bill discount:
    // Rs1,000 bill - Rs100 discount = 900 paid, full return refunds 900.
    const grossItems = (body.items ?? []).filter((it: any) => Number(it.quantity ?? 0) > 0).flatMap((it: any) => {
      const saleLines = (sale?.items ?? []).filter((x: any) => x.product_id === it.product_id);
      if (!saleLines.length) throw new Error("This product is not part of the selected sale.");
      const qty = Number(it.quantity ?? 0);
      const pid = String(it.product_id);
      const soldQty = saleLines.reduce((sum: number, x: any) => sum + Number(x.quantity ?? 0), 0);
      const skip = (already[pid] ?? 0) + (usedInThisReturn[pid] ?? 0);
      const returnable = Math.max(0, soldQty - (alreadyAll[pid] ?? 0) - (usedInThisReturn[pid] ?? 0));
      if (qty > returnable + 1e-9) throw new Error(`Only ${returnable} unit(s) remain available to return.`);
      const originalLayers = saleLines.flatMap((x: any) => Array.isArray(x.cost_layers_used) && x.cost_layers_used.length
        ? x.cost_layers_used
        : [{ quantity: Number(x.quantity ?? 0), unit_cost: Number(x.purchase_price ?? 0), purchase_id: null }]);
      const segments: any[] = [];
      let skipRemaining = skip;
      let remainingQty = qty;
      let segmentOffset = skip;
      for (const line of saleLines) {
        if (remainingQty <= 1e-9) break;
        const lineQty = Number(line.quantity ?? 0);
        const skipped = Math.min(lineQty, skipRemaining);
        skipRemaining -= skipped;
        const take = Math.min(lineQty - skipped, remainingQty);
        if (take <= 1e-9) continue;
        const unitPrice = Number(line.unit_price ?? it.unit_price ?? 0);
        const costLayersUsed = sliceCostLayers(originalLayers, segmentOffset, take);
        segmentOffset += take;
        const coveredQty = costLayersUsed.reduce((sum: number, layer: any) => sum + Number(layer.quantity ?? 0), 0);
        if (Math.abs(coveredQty - take) > 1e-6) throw new Error("The sale's original cost lots cannot cover this return. No stock was changed.");
        const lineCogs = Math.round(costLayersUsed.reduce(
          (sum: number, layer: any) => sum + Number(layer.quantity ?? 0) * Number(layer.unit_cost ?? 0), 0,
        ) * 100) / 100;
        segments.push({
          ...it,
          name: line.name ?? it.name ?? "Item",
          quantity: take,
          unit_price: unitPrice,
          purchase_price: take > 0 ? lineCogs / take : 0,
          cost_layers_used: costLayersUsed,
          line_cogs: lineCogs,
          gross_line_total: roundMoneyHalfUp(take * unitPrice),
        });
        remainingQty -= take;
      }
      usedInThisReturn[pid] = (usedInThisReturn[pid] ?? 0) + qty;
      return segments;
    });
    const gross_total = Math.round(grossItems.reduce((sum: number, it: any) => sum + Number(it.gross_line_total ?? 0), 0) * 100) / 100;
    const billSubtotal = Number(sale?.subtotal ?? 0) || (sale?.items ?? []).reduce(
      (sum: number, x: any) => sum + Number(x.quantity ?? 0) * Number(x.unit_price ?? 0), 0);
    const billTotal = Number(sale?.total ?? 0);
    const netRefundRatio = billSubtotal > 0 ? Math.min(1, billTotal / billSubtotal) : 0;
    const priorRefundTotal = allReturns
      .filter((row: any) => String(row.sale_id) === saleId && row.id !== id && !row.deleted)
      .reduce((sum: number, row: any) => sum + Number(row.refund_total ?? 0), 0);
    const soldByProduct: Record<string, number> = {};
    for (const line of sale?.items ?? []) {
      const pid = String(line.product_id);
      soldByProduct[pid] = (soldByProduct[pid] ?? 0) + Number(line.quantity ?? 0);
    }
    const completesBill = !!sale && Object.entries(soldByProduct).every(
      ([pid, sold]) => Math.abs((alreadyAll[pid] ?? 0) + (usedInThisReturn[pid] ?? 0) - sold) <= 1e-9);
    const refund_total = completesBill
      ? roundMoneyHalfUp(Math.max(0, billTotal - priorRefundTotal))
      : Math.round(Math.min(Math.max(0, billTotal - priorRefundTotal), gross_total * netRefundRatio) * 100) / 100;
    let allocatedNet = 0;
    const items = grossItems.map((item: any, index: number) => {
      const line_total = index === grossItems.length - 1
        ? roundMoneyHalfUp((refund_total - allocatedNet))
        : Math.round((gross_total > 0 ? refund_total * Number(item.gross_line_total ?? 0) / gross_total : 0) * 100) / 100;
      allocatedNet += line_total;
      return { ...item, line_total };
    });
    const refund_cogs = Math.round(items.reduce((sum: number, it: any) => sum + Number(it.line_cogs ?? 0), 0) * 100) / 100;
    const refund_profit = roundMoneyHalfUp((refund_total - refund_cogs));

    if (method === "PUT" && id) {
      // Reverse the old return's exact stock lots, then add the replacement
      // return's lots. This mirrors the server's return edit calculation.
      const oldQty: Record<string, number> = {};
      for (const item of old?.items ?? []) {
        const pid = String(item.product_id);
        oldQty[pid] = (oldQty[pid] ?? 0) + Number(item.quantity ?? 0);
      }
      const newQty: Record<string, number> = {};
      for (const item of items) {
        const pid = String(item.product_id);
        newQty[pid] = (newQty[pid] ?? 0) + Number(item.quantity ?? 0);
      }
      const nextProducts = (queryClient.getQueryData<any[]>(["products"]) ?? []).map((product: any) => {
        const pid = String(product.id);
        if (!(pid in oldQty) && !(pid in newQty)) return product;
        let layers = ensureCostLayers(product);
        for (const oldItem of (old?.items ?? []).filter((x: any) => String(x.product_id) === pid)) {
          const oldLayers = Array.isArray(oldItem.cost_layers_used) && oldItem.cost_layers_used.length
            ? oldItem.cost_layers_used
            : [{ quantity: Number(oldItem.quantity ?? 0), unit_cost: Number(oldItem.purchase_price ?? 0), purchase_id: null }];
          layers = removeCostLayerComposition(layers, oldLayers);
        }
        for (const newItem of items.filter((x: any) => String(x.product_id) === pid)) {
          const newLayers = newItem.cost_layers_used?.length
            ? newItem.cost_layers_used
            : [{ quantity: Number(newItem.quantity ?? 0), unit_cost: Number(newItem.purchase_price ?? 0), purchase_id: null }];
          for (const lot of newLayers) {
            if (isPendingSegment(lot)) continue;
            layers = appendCostLayer(layers, Number(lot.quantity ?? 0), Number(lot.unit_cost ?? 0), lot.purchase_id ?? null, lot.batch_number ?? "", lot.expiry_date ?? null, !!lot.non_expiring);
          }
        }
        return {
          ...product,
          quantity: Number(product.quantity ?? 0) - (oldQty[pid] ?? 0) + (newQty[pid] ?? 0),
          cost_layers: layers,
          updated_at: now(),
          pending: true,
        };
      });
      queryClient.setQueryData<any[]>(["products"], nextProducts);
      const next = {
        ...(old ?? {}), ...body, id, sale_id: saleId, items,
        refund_total, refund_cogs, refund_profit,
        customer_id: sale?.customer_id ?? old?.customer_id ?? null,
        credit: !!(sale?.credit ?? old?.credit),
        created_at: old?.created_at ?? now(),
        pending: true,
      };
      queryClient.setQueryData<any[]>(["returns"], (rows) => (rows ?? []).map((row) => row.id === id ? next : row));
      syncSaleReturnSummary();
      if (next.customer_id) { // backend ledger: every customer return reduces the balance
        const delta = refund_total - Number(old?.refund_total ?? 0);
        queryClient.setQueryData<any[]>(["parties", "customer"], (rows) => (rows ?? []).map((party) =>
          party.id === next.customer_id ? { ...party, balance: Number(party.balance ?? 0) - delta } : party
        ));
      }
    } else if (method === "POST") {
      const rec = {
        id: tempId,
        ref_no: `OFFLINE-RET-${tempId.split("-").pop()}`,
        sale_id: body.sale_id,
        customer_id: sale?.customer_id ?? null,
        credit: !!sale?.credit,
        invoice_no: sale?.invoice_no ?? "—",
        customer_name: sale?.customer_name ?? "Walk-in",
        items,
        refund_total,
        refund_cogs,
        refund_profit,
        reason: body.reason ?? "",
        user_name: "",
        created_at: now(),
        pending: true,
      };
      queryClient.setQueryData<any[]>(["returns"], (rows) => [rec, ...(rows ?? [])]);
      syncSaleReturnSummary();
      queryClient.setQueryData<any[]>(["products"], (rows) => (rows ?? []).map((product: any) => {
        const matching = items.filter((it: any) => String(it.product_id) === String(product.id));
        if (!matching.length) return product;
        let layers = ensureCostLayers(product);
        let qty = 0;
        for (const it of matching) {
          qty += Number(it.quantity ?? 0);
          for (const lot of it.cost_layers_used ?? []) {
            if (isPendingSegment(lot)) continue;
            layers = appendCostLayer(layers, Number(lot.quantity ?? 0), Number(lot.unit_cost ?? 0), lot.purchase_id ?? null, lot.batch_number ?? "", lot.expiry_date ?? null, !!lot.non_expiring);
          }
        }
        return { ...product, quantity: Number(product.quantity ?? 0) + qty, cost_layers: layers, updated_at: now(), pending: true };
      }));
      if (sale?.customer_id) { // cash-sale return restores/creates customer credit, as on the server
        queryClient.setQueryData<any[]>(["parties", "customer"], (rows) => (rows ?? []).map((party) =>
          party.id === sale.customer_id ? { ...party, balance: Number(party.balance ?? 0) - refund_total } : party
        ));
      }
    } else if (method === "DELETE" && id) {
      const row = old;
      queryClient.setQueryData<any[]>(["returns"], (rows) => (rows ?? []).filter((entry) => entry.id !== id));
      syncSaleReturnSummary();
      if (row) {
        const rowQty: Record<string, number> = {};
        queryClient.setQueryData<any[]>(["products"], (rows) => (rows ?? []).map((product: any) => {
          const matching = (row.items ?? []).filter((it: any) => String(it.product_id) === String(product.id));
          if (!matching.length) return product;
          let layers = ensureCostLayers(product);
          let qty = 0;
          for (const it of matching) {
            qty += Number(it.quantity ?? 0);
            const usedLayers = Array.isArray(it.cost_layers_used) && it.cost_layers_used.length
              ? it.cost_layers_used
              : [{ quantity: Number(it.quantity ?? 0), unit_cost: Number(it.purchase_price ?? 0), purchase_id: null }];
            layers = removeCostLayerComposition(layers, usedLayers);
          }
          rowQty[String(product.id)] = qty;
          return { ...product, quantity: Number(product.quantity ?? 0) - qty, cost_layers: layers, updated_at: now(), pending: true };
        }));
        if (row.customer_id) {
          queryClient.setQueryData<any[]>(["parties", "customer"], (rows) => (rows ?? []).map((party) =>
            party.id === row.customer_id ? { ...party, balance: Number(party.balance ?? 0) + Number(row.refund_total ?? 0) } : party
          ));
        }
      }
    }
  } else if (entity === "purchase-returns") {
    const existingRows = queryClient.getQueryData<any[]>(["purchase-returns"]) ?? [];
    const old = method === "PUT" && id ? existingRows.find((row) => row.id === id) : undefined;
    const purchaseId = String(body.purchase_id ?? old?.purchase_id ?? "");
    const purchase = purchaseId
      ? (queryClient.getQueryData<any>(["purchase", purchaseId]) ??
         (queryClient.getQueryData<any[]>(["purchases"]) ?? []).find((row) => row.id === purchaseId))
      : null;
    const alreadyReturnedByProduct = () => {
      const alreadyReturned: Record<string, number> = {};
      for (const row of existingRows) {
        if (String(row.purchase_id) !== purchaseId || row.id === id || row.deleted) continue;
        for (const item of row.items ?? []) {
          const pid = String(item.product_id);
          alreadyReturned[pid] = (alreadyReturned[pid] ?? 0) + Number(item.quantity ?? 0);
        }
      }
      return alreadyReturned;
    };
    // Duplicate purchase lines at different costs are price lots in bill
    // order: 5 @ 80 + 5 @ 120, first lot already returned, returning 2
    // more credits 2x120 = 240 (last-line-only also broke partial lots).
    const makeItems = (input: any[]) => {
      // Original-position lots, like returns: later purchase returns must
      // not re-price an edit of an earlier one. Validation still caps
      // against every other return (alreadyReturnedByProduct).
      const orderOf = (row: any) => `${String(row?.created_at ?? "")}|${String(row?.id ?? "")}`;
      const running: Record<string, number> = {};
      for (const row of existingRows) {
        if (String(row.purchase_id) !== purchaseId || row.id === id || row.deleted) continue;
        if (old && orderOf(row) >= orderOf(old)) continue;
        for (const item of row.items ?? []) {
          const pid = String(item.product_id);
          running[pid] = (running[pid] ?? 0) + Number(item.quantity ?? 0);
        }
      }
      return (input ?? [])
        .filter((item: any) => Number(item.quantity ?? 0) > 0)
        .flatMap((inputItem: any) => {
          const pid = String(inputItem.product_id);
          const lines = (purchase?.items ?? []).filter((item: any) => String(item.product_id) === pid);
          const qty = Number(inputItem.quantity ?? 0);
          const segments: any[] = [];
          let skipRemaining = running[pid] ?? 0;
          let remainingQty = qty;
          for (const line of lines) {
            if (remainingQty <= 1e-9) break;
            const lineQty = Number(line.quantity ?? 0);
            const skipped = Math.min(lineQty, skipRemaining);
            skipRemaining -= skipped;
            const take = Math.min(lineQty - skipped, remainingQty);
            if (take <= 1e-9) continue;
            const unitCost = Math.max(0, Number(line.unit_cost ?? inputItem.unit_cost ?? 0));
            segments.push({
              ...inputItem,
              name: line.name ?? inputItem.name ?? "Item",
              quantity: take,
              unit_cost: unitCost,
              purchase_id: purchaseId || null,
              batch_number: line.batch_number ?? "",
              expiry_date: line.expiry_date ?? null,
              non_expiring: !!line.non_expiring,
              cost_layers_used: [{
                quantity: take,
                unit_cost: unitCost,
                purchase_id: purchaseId || null,
                batch_number: line.batch_number ?? "",
                expiry_date: line.expiry_date ?? null,
                non_expiring: !!line.non_expiring,
              }],
              line_total: roundMoneyHalfUp(take * unitCost),
            });
            remainingQty -= take;
          }
          if (remainingQty > 1e-9) {
            throw new Error("Only the remaining quantity from this purchase can be returned.");
          }
          running[pid] = (running[pid] ?? 0) + qty;
          return segments;
        });
    };
    const validatePurchaseReturnQuantities = (inputItems: any[]) => {
      if (!purchase) throw new Error("The original purchase is not available offline.");
      const alreadyReturned = alreadyReturnedByProduct();
      const purchased: Record<string, number> = {};
      for (const item of purchase.items ?? []) {
        const pid = String(item.product_id);
        purchased[pid] = (purchased[pid] ?? 0) + Number(item.quantity ?? 0);
      }
      const requested: Record<string, number> = {};
      for (const item of inputItems ?? []) {
        const pid = String(item.product_id);
        requested[pid] = (requested[pid] ?? 0) + Number(item.quantity ?? 0);
      }
      for (const [pid, qty] of Object.entries(requested)) {
        const remaining = Math.max(0, Number(purchased[pid] ?? 0) - Number(alreadyReturned[pid] ?? 0));
        if (qty > remaining + 1e-9) throw new Error(`Only ${remaining} unit(s) from this purchase remain returnable.`);
      }
    };
    const quantityTotals = (rows: any[]) => (rows ?? []).reduce((totals: Record<string, number>, item: any) => {
      const pid = String(item.product_id);
      totals[pid] = (totals[pid] ?? 0) + Number(item.quantity ?? 0);
      return totals;
    }, {});
    const updatePurchaseReturnedQuantities = (previousItems: any[], nextItems: any[]) => {
      const previousTotals = quantityTotals(previousItems);
      const nextTotals = quantityTotals(nextItems);
      const ids = new Set([...Object.keys(previousTotals), ...Object.keys(nextTotals)]);
      const apply = (row: any) => {
        if (!row || row.id !== purchaseId) return row;
        const returnedItems = { ...(row.returned_items ?? {}) };
        for (const pid of ids) {
          const next = Number(returnedItems[pid] ?? 0)
            - Number(previousTotals[pid] ?? 0)
            + Number(nextTotals[pid] ?? 0);
          if (next > 1e-9) returnedItems[pid] = next;
          else delete returnedItems[pid];
        }
        return { ...row, returned_items: returnedItems, pending: true };
      };
      queryClient.setQueryData<any>(["purchase", purchaseId], (row) => apply(row));
      queryClient.setQueryData<any[]>(["purchases"], (rows) => (rows ?? []).map((row: any) => apply(row)));
    };
    if (method === "PUT" && id) {
      validatePurchaseReturnQuantities(body.items ?? []);
      const items = makeItems(body.items ?? []);
      const refund_total = Math.round(items.reduce((sum: number, item: any) => sum + Number(item.line_total ?? 0), 0) * 100) / 100;
      const previousItems = old?.items ?? [];
      const oldTotals = quantityTotals(previousItems);
      const newTotals = quantityTotals(items);
      const touchedIds = new Set([...Object.keys(oldTotals), ...Object.keys(newTotals)]);
      const products = queryClient.getQueryData<any[]>(["products"]) ?? [];
      const nextProducts = products.map((product: any) => {
        const pid = String(product.id);
        if (!touchedIds.has(pid)) return product;
        let layers = ensureCostLayers(product);
        for (const oldItem of previousItems.filter((item: any) => String(item.product_id) === pid)) {
          const oldLayers = Array.isArray(oldItem.cost_layers_used) && oldItem.cost_layers_used.length
            ? oldItem.cost_layers_used
            : [{
                quantity: Number(oldItem.quantity ?? 0),
                unit_cost: Number(oldItem.unit_cost ?? 0),
                purchase_id: oldItem.purchase_id ?? purchaseId,
              }];
          for (const lot of oldLayers) {
            layers = appendCostLayer(
              layers,
              Number(lot.quantity ?? 0),
              Number(lot.unit_cost ?? 0),
              lot.purchase_id ?? purchaseId,
              lot.batch_number ?? "", lot.expiry_date ?? null, !!lot.non_expiring,
            );
          }
        }
        for (const nextItem of items.filter((item: any) => String(item.product_id) === pid)) {
          const oldDealloc = previousItems.filter((item: any) => String(item.product_id) === pid)
            .reduce((a: number, item: any) => a + Number(item.deallocated_negative_qty ?? 0), 0);
          const lotQty = layers.filter((l: any) => String(l.purchase_id ?? "") === String(purchaseId) && Math.abs(Number(l.unit_cost ?? 0) - Number(nextItem.unit_cost ?? 0)) <= 1e-6)
            .reduce((a: number, l: any) => a + Number(l.quantity ?? 0), 0);
          const segmentDealloc = Math.min(Number(nextItem.quantity ?? 0), Math.max(0, Number(nextItem.quantity ?? 0) - Math.max(0, lotQty - oldDealloc)));
          nextItem.deallocated_negative_qty = segmentDealloc;
          const layersToRemove = nextItem.cost_layers_used?.length
            ? nextItem.cost_layers_used
            : [{
                quantity: Number(nextItem.quantity ?? 0),
                unit_cost: Number(nextItem.unit_cost ?? 0),
                purchase_id: purchaseId,
              }];
          layers = removeCostLayerComposition(layers, layersToRemove.map((l: any) => ({ ...l, quantity: Math.min(Number(l.quantity ?? 0), lotQty) })));
          // Reconcile allocation delta vs the old return.
          const deltaDealloc = segmentDealloc - oldDealloc;
          if (deltaDealloc > 1e-9) deallocateCachedStockIn(purchaseId, pid, deltaDealloc, Number(nextItem.unit_cost ?? 0));
          else if (deltaDealloc < -1e-9) allocateCachedStockIn(pid, -deltaDealloc, Number(nextItem.unit_cost ?? 0), purchaseId);
          if (deltaDealloc > 1e-9) {
            try { layers = removeCostLayerComposition(layers, [{ quantity: deltaDealloc, unit_cost: Number(nextItem.unit_cost ?? 0), purchase_id: purchaseId }]); } catch { /* phantom already gone */ }
          }
        }
        const oldQty = Number(oldTotals[pid] ?? 0);
        const newQty = Number(newTotals[pid] ?? 0);
        const nextQty = Number(product.quantity ?? 0) + oldQty - newQty;
        return {
          ...product,
          quantity: nextQty,
          cost_layers: ensureCostLayers({ ...product, quantity: nextQty, cost_layers: layers }),
          updated_at: now(),
          pending: true,
        };
      });
      queryClient.setQueryData<any[]>(["products"], nextProducts);
      const next = {
        ...(old ?? {}),
        ...body,
        id,
        purchase_id: purchaseId,
        items,
        refund_total,
        supplier_id: purchase?.supplier_id ?? old?.supplier_id ?? null,
        supplier_name: purchase?.supplier_name ?? old?.supplier_name ?? "—",
        created_at: old?.created_at ?? now(),
        pending: true,
      };
      queryClient.setQueryData<any[]>(["purchase-returns"], (rows) => (rows ?? []).map((row) => row.id === id ? next : row));
      updatePurchaseReturnedQuantities(previousItems, items);
      if (next.supplier_id) {
        const delta = refund_total - Number(old?.refund_total ?? 0);
        queryClient.setQueryData<any[]>(["parties", "supplier"], (rows) => (rows ?? []).map((party) =>
          party.id === next.supplier_id ? { ...party, balance: Number(party.balance ?? 0) - delta } : party
        ));
      }
    } else if (method === "POST") {
      validatePurchaseReturnQuantities(body.items ?? []);
      const items = makeItems(body.items ?? []);
      const refund_total = Math.round(items.reduce((sum: number, item: any) => sum + Number(item.line_total ?? 0), 0) * 100) / 100;
      const rec = {
        id: tempId,
        ref_no: `OFFLINE-PRET-${tempId.split("-").pop()}`,
        purchase_id: purchaseId,
        po_ref: purchase?.ref_no ?? "—",
        supplier_id: purchase?.supplier_id ?? null,
        supplier_name: purchase?.supplier_name ?? "—",
        items,
        refund_total,
        reason: body.reason ?? "",
        user_name: "",
        created_at: now(),
        pending: true,
      };
      queryClient.setQueryData<any[]>(["purchase-returns"], (rows) => [rec, ...(rows ?? [])]);
      updatePurchaseReturnedQuantities([], items);
      const returnedByProduct = quantityTotals(items);
      queryClient.setQueryData<any[]>(["products"], (rows) => (rows ?? []).map((product: any) => {
        const pid = String(product.id);
        const qty = Number(returnedByProduct[pid] ?? 0);
        if (!qty) return product;
        let layers = ensureCostLayers(product);
        for (const item of items.filter((entry: any) => String(entry.product_id) === pid)) {
          const lotQty = layers.filter((l: any) => String(l.purchase_id ?? "") === String(purchaseId) && Math.abs(Number(l.unit_cost ?? 0) - Number(item.unit_cost ?? 0)) <= 1e-6)
            .reduce((a: number, l: any) => a + Number(l.quantity ?? 0), 0);
          const deallocQty = Math.max(0, Number(item.quantity ?? 0) - lotQty);
          if (deallocQty > 1e-9) {
            item.deallocated_negative_qty = deallocateCachedStockIn(purchaseId, pid, deallocQty, Number(item.unit_cost ?? 0));
          }
          layers = removeCostLayerComposition(layers, (item.cost_layers_used ?? []).map((l: any) => ({ ...l, quantity: Math.min(Number(l.quantity ?? 0), lotQty) })));
        }
        const nextQty = Number(product.quantity ?? 0) - qty;
        return {
          ...product,
          quantity: nextQty,
          cost_layers: ensureCostLayers({ ...product, quantity: nextQty, cost_layers: layers }),
          updated_at: now(),
          pending: true,
        };
      }));
      if (rec.supplier_id) {
        queryClient.setQueryData<any[]>(["parties", "supplier"], (rows) => (rows ?? []).map((party) =>
          party.id === rec.supplier_id ? { ...party, balance: Number(party.balance ?? 0) - refund_total } : party
        ));
      }
    } else if (method === "DELETE" && id) {
      const row = existingRows.find((entry) => entry.id === id);
      queryClient.setQueryData<any[]>(["purchase-returns"], (rows) => (rows ?? []).filter((entry) => entry.id !== id));
      if (row) {
        const items = row.items ?? [];
        const restoredByProduct = quantityTotals(items);
        queryClient.setQueryData<any[]>(["products"], (rows) => (rows ?? []).map((product: any) => {
          const pid = String(product.id);
          const qty = Number(restoredByProduct[pid] ?? 0);
          if (!qty) return product;
          let layers = ensureCostLayers(product);
          for (const item of items.filter((entry: any) => String(entry.product_id) === pid)) {
            const deallocQty = Number(item.deallocated_negative_qty ?? 0);
            if (deallocQty > 1e-9) allocateCachedStockIn(pid, deallocQty, Number(item.unit_cost ?? 0), item.purchase_id ?? row.purchase_id ?? null);
            const restoreLayers = Array.isArray(item.cost_layers_used) && item.cost_layers_used.length
              ? item.cost_layers_used
              : [{
                  quantity: Number(item.quantity ?? 0),
                  unit_cost: Number(item.unit_cost ?? 0),
                  purchase_id: item.purchase_id ?? row.purchase_id ?? null,
                }];
            let residualRestore = Math.max(0, Number(item.quantity ?? 0) - deallocQty);
            for (const lot of restoreLayers) {
              const lotQty = Math.min(Number(lot.quantity ?? 0), residualRestore);
              residualRestore -= lotQty;
              if (lotQty <= 1e-9) continue;
              layers = appendCostLayer(
                layers,
                lotQty,
                Number(lot.unit_cost ?? 0),
                lot.purchase_id ?? row.purchase_id ?? null,
                lot.batch_number ?? "", lot.expiry_date ?? null, !!lot.non_expiring,
              );
            }
          }
          const nextQty = Number(product.quantity ?? 0) + qty;
          return {
            ...product,
            quantity: nextQty,
            cost_layers: ensureCostLayers({ ...product, quantity: nextQty, cost_layers: layers }),
            updated_at: now(),
            pending: true,
          };
        }));
        updatePurchaseReturnedQuantities(items, []);
        if (row.supplier_id) {
          queryClient.setQueryData<any[]>(["parties", "supplier"], (rows) => (rows ?? []).map((party) =>
            party.id === row.supplier_id ? { ...party, balance: Number(party.balance ?? 0) + Number(row.refund_total ?? 0) } : party
          ));
        }
      }
    }
  } else if (entity === "budget") {
    if (method === "PUT") {
      const old = queryClient.getQueryData<any>(["budget"]) ?? {};
      const transactions = [...(old.opening_transactions ?? [])];
      if (body.opening_amount != null) {
        // Mirror the server: an opening-budget edit is a dated ledger
        // delta, and reports sum the ledger. Updating opening_amount
        // alone left Remaining Balance unchanged offline until sync
        // (Rs1,000 -> Rs1,500 must add +Rs500 today immediately).
        const target = Math.max(0, Number(body.opening_amount) || 0);
        const current = transactions.reduce((sum: number, row: any) => sum + Number(row.amount ?? 0), 0);
        const delta = roundMoneyHalfUp((target - current));
        if (Math.abs(delta) >= 0.005) {
          const nowDate = new Date();
          const today = nowDate.getFullYear() + "-" + String(nowDate.getMonth() + 1).padStart(2, "0") + "-" + String(nowDate.getDate()).padStart(2, "0");
          transactions.unshift({
            id: "local-opening-budget-" + Date.now(),
            amount: delta,
            date: today,
            note: "Opening budget adjustment",
            created_at: nowDate.toISOString(),
            pending: true,
          });
        }
      }
      queryClient.setQueryData(["budget"], { ...old, monthly_amount: Number(body.monthly_amount ?? old.monthly_amount ?? 0), opening_amount: body.opening_amount != null ? Math.max(0, Number(body.opening_amount) || 0) : Number(old.opening_amount ?? 0), opening_transactions: transactions, pending: true });
    }
  } else if (entity === "sales") {
    if (method === "POST") {
      const products = queryClient.getQueryData<any[]>(["products"]) ?? [];
      const workingLayers = new Map<string, any[]>();
      const workingStock = new Map<string, number>();
      const soldByProduct = new Map<string, number>();
      let exactCogs = 0;
      const items = (body.items ?? []).map((it: any) => {
        const product = products.find((p: any) => p.id === it.product_id);
        const pid = String(it.product_id);
        const qty = Number(it.quantity ?? 0);
        const unitPrice = Number(it.unit_price ?? 0);
        const layers = workingLayers.get(pid) ?? ensureCostLayers(product);
        const stockBefore = workingStock.get(pid) ?? Number(product?.quantity ?? 0);
        const consumed = consumeCostLayers(layers, qty, Number(product?.purchase_price ?? 0), stockBefore, !!body.allow_negative_stock);
        workingStock.set(pid, stockBefore - qty);
        workingLayers.set(pid, consumed.layers);
        soldByProduct.set(pid, (soldByProduct.get(pid) ?? 0) + qty);
        exactCogs += consumed.totalCost;
        return {
          ...it,
          name: product?.name ?? "Item",
          purchase_price: qty > 0 ? consumed.totalCost / qty : 0,
          line_cogs: roundMoneyHalfUp(consumed.totalCost),
          cost_layers_used: consumed.usedLayers,
          _line_cogs_exact: consumed.totalCost,
          line_total: roundMoneyHalfUp(qty * unitPrice),
        };
      });
      const subtotal = roundMoneyHalfUp(items.reduce((sum: number, it: any) => sum + Number(it.line_total ?? 0), 0));
      const discount = cappedDiscount(subtotal, Number(body.discount ?? 0));
      const total = roundMoneyHalfUp(Math.max(0, subtotal - discount));
      const cogs = roundMoneyHalfUp(exactCogs);
      const customer = body.customer_id ? (queryClient.getQueryData<any[]>(["parties", "customer"]) ?? []).find((p: any) => p.id === body.customer_id) : null;
      // Customer credit: a cash sale that applies stored credit consumes
      // it (balance -1000, sale 600 -> -400, matching the backend ledger
      // which adds credit_applied). Leaving the balance untouched made
      // the same credit reusable on the next sale. A trash-restored sale
      // already carries its exact credit_applied; keep it.
      const creditSnapshot = Number(body.previous_balance ?? customer?.balance ?? 0) || 0;
      const creditApplied = Number.isFinite(Number(body.credit_applied))
        ? Math.max(0, Number(body.credit_applied))
        : (body.apply_customer_credit && creditSnapshot < 0
            ? Math.round(Math.min(total, Math.abs(creditSnapshot)) * 100) / 100 : 0);
      const previousBalance = Number.isFinite(Number(body.previous_balance)) && body.previous_balance !== undefined
        ? Number(body.previous_balance)
        : ((body.include_previous_balance && creditSnapshot > 0) || (body.apply_customer_credit && creditSnapshot < 0) ? creditSnapshot : 0);
      const amountDue = Math.max(0, roundMoneyHalfUp((total - creditApplied)));
      const rec = { id: tempId, invoice_no: body.invoice_no ?? `OFFLINE-INV-${tempId.split("-").pop()}`, items,
        customer_id: body.customer_id ?? null, customer_name: customer?.name ?? body.customer_name ?? "Walk-in",
        subtotal, discount, total, cogs, profit: roundMoneyHalfUp((total - cogs)), note: body.note ?? "",
        credit_applied: creditApplied, amount_due: amountDue, previous_balance: previousBalance,
        combined_due: previousBalance ? Math.max(0, roundMoneyHalfUp((total + previousBalance))) : amountDue,
        credit: !!(body.credit && body.customer_id), cashier_name: body.cashier_name ?? "", transaction_date: body.transaction_date || todayIsoDate(), created_at: body.created_at ?? now(), pending: true };
      queryClient.setQueryData<any[]>(["sales"], (old) => [rec, ...(old ?? [])]);
      queryClient.setQueryData<any>(["sale", tempId], rec);
      queryClient.setQueryData<any[]>(["products"], (old) => (old ?? []).map((p: any) => {
        const qty = soldByProduct.get(String(p.id)) ?? 0;
        if (!qty) return p;
        return {
          ...p,
          quantity: Number(p.quantity ?? 0) - qty,
          cost_layers: workingLayers.get(String(p.id)) ?? ensureCostLayers(p),
          updated_at: now(),
          pending: true,
        };
      }));
      if (rec.customer_id) {
        // Credit sale adds the gross total (consuming any credit inside
        // it); cash sale adds only the credit it applied.
        const balanceDelta = rec.credit ? total : creditApplied;
        if (balanceDelta) {
          for (const key of [["parties", "customer"], ["parties", "all"]] as const) {
            queryClient.setQueryData<any[]>(key, (old) => (old ?? []).map((p: any) =>
              p.id === rec.customer_id ? { ...p, balance: Number(p.balance ?? 0) + balanceDelta } : p));
          }
        }
      }
    } else if (method === "PUT" && id) {
      const oldSale = (queryClient.getQueryData<any[]>(["sales"]) ?? []).find((x) => x.id === id);
      const products = queryClient.getQueryData<any[]>(["products"]) ?? [];
      if (oldSale) {
        const linkedPayments = (queryClient.getQueryData<any[]>(["payments", "all"]) ?? [])
          .filter((row: any) => String(row.sale_id ?? "") === String(id) && !row.deleted);
        if (linkedPayments.length && (String(body.customer_id ?? "") !== String(oldSale.customer_id ?? "") || !(body.credit && body.customer_id))) {
          throw new Error("Cannot change the customer on a sale with linked payments or make it a cash sale. Delete/reverse those payments first.");
        }
        const oldItems = oldSale.items ?? [];
        const requestedItems = body.items ?? [];
        const quantityMap = (items: any[]) => items.reduce((map: Record<string, number>, item: any) => {
          const pid = String(item.product_id);
          map[pid] = (map[pid] ?? 0) + Number(item.quantity ?? 0);
          return map;
        }, {});
        const oldQuantities = quantityMap(oldItems);
        const newQuantities = quantityMap(requestedItems);
        const allProductIds = new Set([...Object.keys(oldQuantities), ...Object.keys(newQuantities)]);
        const sameInventory = [...allProductIds].every((pid) =>
          Math.abs((oldQuantities[pid] ?? 0) - (newQuantities[pid] ?? 0)) <= 1e-9
        );
        let newItems: any[] = [];
        let newCogsExact = Number(oldSale.cogs ?? 0);
        if (sameInventory) {
          // A price/discount/customer-only edit must not restore and re-consume
          // stock or recalculate historic cost layers.
          const oldCostByProduct = oldItems.reduce((map: Record<string, number>, item: any) => {
            const pid = String(item.product_id);
            const qty = Number(item.quantity ?? 0);
            const cost = Number(item.line_cogs ?? (qty * Number(item.purchase_price ?? 0)));
            map[pid] = (map[pid] ?? 0) + cost;
            return map;
          }, {});
          const oldLayersByProduct: Record<string, any[]> = {};
          for (const item of oldItems) {
            const pid = String(item.product_id);
            const original = Array.isArray(item.cost_layers_used) && item.cost_layers_used.length
              ? item.cost_layers_used
              : [{ quantity: Number(item.quantity ?? 0), unit_cost: Number(item.purchase_price ?? 0), purchase_id: null }];
            oldLayersByProduct[pid] = [...(oldLayersByProduct[pid] ?? []), ...original];
          }
          const usedByProduct: Record<string, number> = {};
          newItems = requestedItems.map((it: any) => {
            const product = products.find((p: any) => p.id === it.product_id);
            const qty = Number(it.quantity ?? 0);
            const pid = String(it.product_id);
            const oldQty = oldQuantities[pid] ?? 0;
            const unitCost = oldQty > 0 ? Number(oldCostByProduct[pid] ?? 0) / oldQty : 0;
            const price = Number(it.unit_price ?? 0);
            const costLayersUsed = sliceCostLayers(oldLayersByProduct[pid] ?? [], usedByProduct[pid] ?? 0, qty);
            usedByProduct[pid] = (usedByProduct[pid] ?? 0) + qty;
            return {
              ...it,
              name: product?.name ?? "Item",
              purchase_price: unitCost,
              line_cogs: roundMoneyHalfUp(qty * unitCost),
              cost_layers_used: costLayersUsed,
              line_total: roundMoneyHalfUp(qty * price),
            };
          });
        } else {
          newCogsExact = 0;
          // Restore the original sold FIFO layers, then consume the replacement
          // cart in order. This mirrors the backend even when the sale used
          // multiple purchase lots or the same product appears on several lines.
          const updatedProducts = products.map((product: any) => {
            const pid = String(product.id);
            const oldForProduct = oldItems.filter((x: any) => String(x.product_id) === pid);
            const newForProduct = requestedItems.filter((x: any) => String(x.product_id) === pid);
            if (!oldForProduct.length && !newForProduct.length) return product;
            let layers = ensureCostLayers(product);
            let oldQty = 0;
            for (const oldItem of oldForProduct) {
              const restored = Array.isArray(oldItem.cost_layers_used) && oldItem.cost_layers_used.length
                ? oldItem.cost_layers_used
                : [{ quantity: Number(oldItem.quantity ?? 0), unit_cost: Number(oldItem.purchase_price ?? 0), purchase_id: null }];
              for (const lot of restored) {
                if (isPendingSegment(lot)) continue;
                layers = appendCostLayer(layers, Number(lot.quantity ?? 0), Number(lot.unit_cost ?? 0), lot.purchase_id ?? null, lot.batch_number ?? "", lot.expiry_date ?? null, !!lot.non_expiring);
              }
              oldQty += Number(oldItem.quantity ?? 0);
            }
            let newQty = 0;
            for (const newItem of newForProduct) {
              const qty = Number(newItem.quantity ?? 0);
              const price = Number(newItem.unit_price ?? 0);
              const stockBefore = Number(product.quantity ?? 0) + oldQty - newQty;
              const consumed = consumeCostLayers(layers, qty, Number(product.purchase_price ?? 0), stockBefore, !!body.allow_negative_stock);
              layers = consumed.layers;
              newQty += qty;
              newCogsExact += consumed.totalCost;
              newItems.push({
                ...newItem,
                name: product?.name ?? "Item",
                purchase_price: qty > 0 ? consumed.totalCost / qty : 0,
                line_cogs: roundMoneyHalfUp(consumed.totalCost),
                cost_layers_used: consumed.usedLayers,
                line_total: roundMoneyHalfUp(qty * price),
              });
            }
            return {
              ...product,
              quantity: Number(product.quantity ?? 0) + oldQty - newQty,
              cost_layers: layers,
              updated_at: now(),
              pending: true,
            };
          });
          queryClient.setQueryData<any[]>(["products"], updatedProducts);
        }
        const subtotal = newItems.reduce((a:number,x:any)=>a+Number(x.line_total||0),0);
        const discount = cappedDiscount(subtotal, Number(body.discount ?? 0));
        const total = roundMoneyHalfUp(Math.max(0, subtotal - discount));
        const credit = !!(body.credit && body.customer_id);
        const oldCredit = !!oldSale.credit;
        const oldCustomer = oldSale.customer_id;
        const newCustomer = body.customer_id;
        // Previous balance already included on this sale is a snapshot
        // (700 bill + 300 previous = 1000). Editing items to 800 must give
        // combined 1100, not leave the old combined_due at 1000.
        const partiesBeforeEdit = (queryClient.getQueryData<any[]>(["parties", "customer"]) ?? []);
        const newCustomerRow = newCustomer ? partiesBeforeEdit.find((p: any) => p.id === newCustomer) : null;
        const balanceBeforeEdit = newCustomer
          ? Number(newCustomerRow?.balance ?? 0) - (oldCustomer === newCustomer ? (oldCredit ? Number(oldSale.total ?? 0) : Number(oldSale.credit_applied ?? 0)) : 0)
          : 0;
        const savedPreviousBalance = oldCustomer === newCustomer ? Math.max(0, Number(oldSale.previous_balance ?? 0)) : 0;
        const previousBalance = body.include_previous_balance
          ? (savedPreviousBalance > 0 ? savedPreviousBalance : Math.max(0, Number(body.previous_balance ?? balanceBeforeEdit) || 0))
          : (body.apply_customer_credit && balanceBeforeEdit < 0 ? balanceBeforeEdit : 0);
        const creditApplied = body.apply_customer_credit
          ? Math.round(Math.min(total, Math.max(0, -balanceBeforeEdit)) * 100) / 100
          : 0;
        const amountDue = Math.max(0, roundMoneyHalfUp((total - creditApplied)));
        const combinedDue = previousBalance ? Math.max(0, roundMoneyHalfUp((total + previousBalance))) : amountDue;
        const oldEffect = oldCredit ? Number(oldSale.total ?? 0) : Number(oldSale.credit_applied ?? 0);
        const newEffect = credit ? total : creditApplied;
        if (oldCustomer && oldEffect) queryClient.setQueryData<any[]>(["parties","customer"], rows => (rows??[]).map((p:any)=>p.id===oldCustomer?{...p,balance:Number(p.balance??0)-oldEffect}:p));
        if (newCustomer && newEffect) queryClient.setQueryData<any[]>(["parties","customer"], rows => (rows??[]).map((p:any)=>p.id===newCustomer?{...p,balance:Number(p.balance??0)+newEffect}:p));
        // Keep the selected customer's name in the optimistic/offline sale too.
        // Otherwise the UI can continue showing the previous customer until a server refresh.
        const selectedCustomer = newCustomer
          ? (queryClient.getQueryData<any[]>(["parties", "customer"]) ?? []).find((p: any) => p.id === newCustomer)
          : null;
        const updated = {
          ...oldSale,
          ...body,
          customer_id: newCustomer ?? null,
          customer_name: selectedCustomer?.name ?? (newCustomer ? (body.customer_name ?? "Selected customer") : "Walk-in"),
          items: newItems,
          subtotal,
          discount,
          total,
          credit_applied: creditApplied,
          amount_due: amountDue,
          previous_balance: previousBalance,
          combined_due: combinedDue,
          cogs: roundMoneyHalfUp(newCogsExact),
          profit: roundMoneyHalfUp(total - roundMoneyHalfUp(newCogsExact)),
          credit,
          pending: true,
        };
        queryClient.setQueryData<any[]>(["sales"], rows => (rows??[]).map((x:any)=>x.id===id?updated:x));
        queryClient.setQueryData<any>(["sale",id],updated);
      }
    } else if (method === "DELETE" && id) {
      const linkedPayments = (queryClient.getQueryData<any[]>(["payments", "all"]) ?? [])
        .filter((row: any) => String(row.sale_id ?? "") === String(id) && !row.deleted);
      if (linkedPayments.length) {
        throw new Error(`Cannot delete this sale: ${linkedPayments.length} payment(s) are linked to it. Delete/reverse those payments first, otherwise the customer keeps a phantom credit.`);
      }
      const sale = (queryClient.getQueryData<any[]>(["sales"]) ?? []).find((s) => s.id === id);
      // Cascade: a sale's returns/refunds are removed together with the sale.
      const linkedReturns = (queryClient.getQueryData<any[]>(["returns"]) ?? []).filter((r: any) => r.sale_id === id);
      const returnedQty: Record<string, number> = {};
      let refundSum = 0;
      for (const r of linkedReturns) {
        refundSum += Number(r.refund_total ?? 0);
        for (const it of (r.items ?? [])) returnedQty[it.product_id] = (returnedQty[it.product_id] ?? 0) + Number(it.quantity ?? 0);
      }
      if (sale) {
        // Restore only the net units still out and their exact original FIFO lots.
        // Returned units were already put back into stock, so do not add those lots twice.
        queryClient.setQueryData<any[]>(["products"], (rows) => (rows ?? []).map((product: any) => {
          const pid = String(product.id);
          const saleItems = (sale.items ?? []).filter((item: any) => String(item.product_id) === pid);
          if (!saleItems.length) return product;
          const returnedItems = linkedReturns.flatMap((row: any) =>
            (row.items ?? []).filter((item: any) => String(item.product_id) === pid)
          );
          const soldQty = saleItems.reduce((sum: number, item: any) => sum + Number(item.quantity ?? 0), 0);
          const returned = Math.min(soldQty, Number(returnedQty[pid] ?? 0));
          const restoreQty = Math.max(0, soldQty - returned);
          if (restoreQty <= 1e-9) return product;

          let originalLots: any[] = [];
          for (const item of saleItems) {
            const lots = Array.isArray(item.cost_layers_used) && item.cost_layers_used.length
              ? item.cost_layers_used
              : [{ quantity: Number(item.quantity ?? 0), unit_cost: Number(item.purchase_price ?? 0), purchase_id: null }];
            originalLots.push(...lots);
          }
          for (const returnedItem of returnedItems) {
            const returnedLots = Array.isArray(returnedItem.cost_layers_used) && returnedItem.cost_layers_used.length
              ? returnedItem.cost_layers_used
              : [{ quantity: Number(returnedItem.quantity ?? 0), unit_cost: Number(returnedItem.purchase_price ?? 0), purchase_id: null }];
            try {
              originalLots = removeCostLayerComposition(originalLots, returnedLots);
            } catch {
              // Lot identity drifted (legacy data): slice the returned
              // quantity off the original lots instead. Restored quantity
              // must stay exact even if lot identity is lost.
              originalLots = sliceCostLayers(originalLots, Number(returnedItem.quantity ?? 0), Number.MAX_SAFE_INTEGER);
            }
          }
          const remainingLots = originalLots.length
            ? originalLots
            : [{ quantity: restoreQty, unit_cost: Number(saleItems[0]?.purchase_price ?? 0), purchase_id: null }];
          let layers = ensureCostLayers(product);
          for (const lot of remainingLots) {
            if (isPendingSegment(lot)) continue;
            layers = appendCostLayer(
              layers,
              Number(lot.quantity ?? 0),
              Number(lot.unit_cost ?? 0),
              lot.purchase_id ?? null,
              lot.batch_number ?? "", lot.expiry_date ?? null, !!lot.non_expiring,
            );
          }
          const nextQty = Number(product.quantity ?? 0) + restoreQty;
          return {
            ...product,
            quantity: nextQty,
            cost_layers: ensureCostLayers({ ...product, quantity: nextQty, cost_layers: layers }),
            updated_at: now(),
            pending: true,
          };
        }));
        if (sale.customer_id) {
          // Reverse the sale's balance effect (credit: gross total;
          // cash: only the customer credit it consumed, given back
          // exactly once) and the cascaded returns' refunds, which the
          // backend ledger subtracts for cash and credit sales alike.
          let delta = -(sale.credit ? Number(sale.total ?? 0) : Number(sale.credit_applied ?? 0)) + refundSum;
          if (delta) queryClient.setQueryData<any[]>(["parties","customer"], rows => (rows??[]).map((p:any)=>p.id===sale.customer_id?{...p,balance:Number(p.balance??0)+delta}:p));
        }
      }
      // Remove history only AFTER stock restore succeeded: removing it
      // first meant a lot error left history gone but stock unrestored.
      queryClient.setQueryData<any[]>(["returns"], (old) => (old ?? []).filter((r: any) => r.sale_id !== id));
      queryClient.setQueryData<any[]>(["sales"], (old) => (old ?? []).filter((s) => s.id !== id));
      queryClient.removeQueries({ queryKey: ["sale", id] });
    }
  } else if (entity === "purchases") {
    if (method === "POST") {
      const supplierId = body.supplier_id ?? null;
      const products = queryClient.getQueryData<any[]>(["products"]) ?? [];
      const items = (body.items ?? []).map((it: any) => {
        const product = products.find((p: any) => p.id === it.product_id);
        const qty = Number(it.quantity ?? 0);
        const unitCost = Number(it.unit_cost ?? 0);
        return { ...it, name: product?.name ?? "Item", line_total: roundMoneyHalfUp(qty * unitCost) };
      });
      const total = items.reduce((s: number, it: any) => s + Number(it.line_total ?? 0), 0);
      // Opening budget never blocks a purchase (screenshot 2026-12-23:
      // Cotton 6 @250 = Rs1,500 blocked at remaining budget 0.00).
      const supplier = supplierId ? (queryClient.getQueryData<any[]>(["parties", "supplier"]) ?? []).find((p: any) => p.id === supplierId) : null;
      const rec = { id: tempId, ref_no: `OFFLINE-PO-${tempId.split("-").pop()}`,
        items, supplier_id: supplierId, supplier_name: supplier?.name ?? "—",
        total, note: body.note ?? "", user_name: "", transaction_date: body.transaction_date || todayIsoDate(), created_at: now(), pending: true };
      queryClient.setQueryData<any[]>(["purchases"], (old) => [rec, ...(old ?? [])]);
      queryClient.setQueryData<any>(["purchase", tempId], rec);
      queryClient.setQueryData<any[]>(["products"], (old) => (old ?? []).map((p: any) => {
        const matching = items.filter((x: any) => String(x.product_id) === String(p.id));
        if (!matching.length) return p;
        let layers = ensureCostLayers(p);
        let addedQty = 0;
        for (const it of matching) {
          const qty = Number(it.quantity ?? 0);
          const residual = allocateCachedStockIn(String(p.id), qty, Number(it.unit_cost ?? 0), tempId, it.batch_number ?? "", it.expiry_date ?? null, !!it.non_expiring);
          layers = appendCostLayer(layers, residual, Number(it.unit_cost ?? 0), tempId, it.batch_number ?? "", it.expiry_date ?? null, !!it.non_expiring);
          addedQty += qty;
        }
        return { ...p, quantity: Number(p.quantity ?? 0) + addedQty,
          purchase_price: Number(matching[matching.length - 1].unit_cost ?? p.purchase_price ?? 0),
          cost_layers: layers, updated_at: now(), pending: true };
      }));
      const paidNow = Math.min(total, Math.max(0, Number(body.paid_amount ?? 0) || 0));
      if (paidNow > 0 && supplierId) {
        const payRec = { id: `${tempId}-paid`, party_id: supplierId, party_name: supplier?.name ?? "", party_type: "supplier", kind: "pay", amount: paidNow, adjustment: 0, note: "Paid at purchase", sale_id: null, purchase_id: tempId, bill_ref: rec.ref_no, transaction_date: body.transaction_date || todayIsoDate(), client_id: body.client_id ? `${body.client_id}:paid` : null, user_name: "", created_at: now(), pending: true };
        queryClient.setQueryData<any[]>(["payments", "all"], (old) => [payRec, ...(old ?? []).filter((p: any) => p.id !== payRec.id)]);
        queryClient.setQueryData<any[]>(["payments", supplierId], (old) => [payRec, ...(old ?? []).filter((p: any) => p.id !== payRec.id)]);
      }
      if (supplierId) {
        queryClient.setQueryData<any[]>(["parties", "supplier"], (old) => (old ?? []).map((p: any) =>
          p.id === supplierId ? { ...p, balance: Number(p.balance ?? 0) + total - paidNow } : p));
      }
    } else if (method === "PUT" && id) {
      const oldPurchase = (queryClient.getQueryData<any[]>(["purchases"]) ?? []).find((x)=>x.id===id);
      const products = queryClient.getQueryData<any[]>(["products"]) ?? [];
      if (oldPurchase) {
        const linkedPayments = (queryClient.getQueryData<any[]>(["payments", "all"]) ?? [])
          .filter((row: any) => String(row.purchase_id ?? "") === String(id) && !row.deleted);
        if (linkedPayments.length && String(body.supplier_id ?? "") !== String(oldPurchase.supplier_id ?? "")) {
          throw new Error("Cannot change the supplier on a purchase with linked payments. Delete/reverse those payments first.");
        }
        // Opening budget never blocks a purchase edit either.
        const oldItems=oldPurchase.items??[];
        const newItems=(body.items??[]).map((it:any)=>{const p=products.find((x:any)=>x.id===it.product_id); const qty=Number(it.quantity??0),cost=Number(it.unit_cost??0); return {...it,name:p?.name??"Item",line_total:qty*cost};});
        // If part of the original lot was already sold, reversing it would
        // throw and block the whole edit -- even when the user only ADDED
        // another product. In that case apply only the additions/increases
        // as a stock delta; reducing/changing an original line still errors.
        const lotKey = (x:any) => [x.product_id, Number(x.unit_cost||0), String(x.batch_number??"").trim(), String(x.expiry_date??"").trim(), !!x.non_expiring].join("|");
        const remainingByKey = new Map<string, number>();
        for (const ni of newItems) remainingByKey.set(lotKey(ni), (remainingByKey.get(lotKey(ni)) ?? 0) + Number(ni.quantity || 0));
        let additionsOnly = true;
        for (const oi of oldItems) {
          const left = (remainingByKey.get(lotKey(oi)) ?? 0) - Number(oi.quantity || 0);
          if (left < -1e-9) additionsOnly = false;
          remainingByKey.set(lotKey(oi), Math.max(0, left));
        }
        const additionItems: any[] = [];
        if (additionsOnly) {
          for (const ni of newItems) {
            const qty = Math.min(Number(ni.quantity || 0), Math.max(0, remainingByKey.get(lotKey(ni)) ?? 0));
            if (qty > 1e-9) { additionItems.push({ ...ni, quantity: qty }); remainingByKey.set(lotKey(ni), (remainingByKey.get(lotKey(ni)) ?? 0) - qty); }
          }
        }
        const fullLotAvailable = products.every((p:any) => {
          const oldQty = oldItems.filter((x:any)=>x.product_id===p.id).reduce((a:number,x:any)=>a+Number(x.quantity||0),0);
          if (!oldQty) return true;
          const lotQty = ensureCostLayers(p).filter((l:any)=>String(l.purchase_id??"")===String(id)).reduce((a:number,l:any)=>a+Number(l.quantity||0),0);
          const allocated = cachedAllocatedQty(id, String(p.id));
          return lotQty + allocated + 1e-9 >= oldQty && Number(p.quantity ?? 0) + allocated + 1e-9 >= oldQty;
        });
        if (!fullLotAvailable && !additionsOnly) {
          throw new Error("Cannot edit purchase: stock from this purchase has already been used, so its original items cannot be reduced or changed. Adding other products is allowed.");
        }
        queryClient.setQueryData<any[]>(["products"],rows=>(rows??[]).map((p:any)=>{
          const oldForProduct=oldItems.filter((x:any)=>x.product_id===p.id);
          const newForProduct=newItems.filter((x:any)=>x.product_id===p.id);
          if(!oldForProduct.length && !newForProduct.length) return p;
          let layers=ensureCostLayers(p);
          const oldQty=oldForProduct.reduce((a:number,x:any)=>a+Number(x.quantity||0),0);
          const newQty=newForProduct.reduce((a:number,x:any)=>a+Number(x.quantity||0),0);
          if (!fullLotAvailable) {
            // Delta only: untouched original lot stays exactly as it is.
            let addedQty = 0;
            for(const ni of additionItems.filter((x:any)=>x.product_id===p.id)) {
              const residual = allocateCachedStockIn(String(p.id), Number(ni.quantity || 0), Number(ni.unit_cost || 0), id, ni.batch_number ?? "", ni.expiry_date ?? null, !!ni.non_expiring);
              layers = appendCostLayer(layers, residual, Number(ni.unit_cost || 0), id, ni.batch_number ?? "", ni.expiry_date ?? null, !!ni.non_expiring);
              addedQty += Number(ni.quantity || 0);
            }
            if (!addedQty) return p;
            const nextQty = Number(p.quantity ?? 0) + addedQty;
            return {...p,quantity:nextQty,cost_layers:ensureCostLayers({ ...p, quantity: nextQty, cost_layers: layers }),purchase_price:Number(newForProduct[newForProduct.length-1]?.unit_cost ?? p.purchase_price)};
          }
          const lotQty = layers.filter((l:any)=>String(l.purchase_id??"")===String(id)).reduce((a:number,l:any)=>a+Number(l.quantity||0),0);
          deallocateCachedStockIn(id, String(p.id), Math.max(0, oldQty - lotQty));
          layers = removePurchaseLot(layers, Math.min(oldQty, lotQty), id);
          for(const ni of newForProduct) {
            const residual = allocateCachedStockIn(String(p.id), Number(ni.quantity || 0), Number(ni.unit_cost || 0), id, ni.batch_number ?? "", ni.expiry_date ?? null, !!ni.non_expiring);
            layers = appendCostLayer(layers, residual, Number(ni.unit_cost || 0), id, ni.batch_number ?? "", ni.expiry_date ?? null, !!ni.non_expiring);
          }
          const nextQty = Number(p.quantity ?? 0) + newQty - oldQty; // no clamp: negative stock must not be erased
          layers = ensureCostLayers({ ...p, quantity: nextQty, cost_layers: layers });
          return {...p,quantity:nextQty,cost_layers:layers,purchase_price:newForProduct.length?Number(newForProduct[newForProduct.length-1].unit_cost):p.purchase_price};
        }));
        const total=newItems.reduce((a:number,x:any)=>a+Number(x.line_total||0),0);
        if(oldPurchase.supplier_id) queryClient.setQueryData<any[]>(["parties","supplier"],rows=>(rows??[]).map((p:any)=>p.id===oldPurchase.supplier_id?{...p,balance:Number(p.balance??0)-Number(oldPurchase.total??0)}:p));
        if(body.supplier_id) queryClient.setQueryData<any[]>(["parties","supplier"],rows=>(rows??[]).map((p:any)=>p.id===body.supplier_id?{...p,balance:Number(p.balance??0)+total}:p));
        const updated={...oldPurchase,...body,items:newItems,total,pending:true};
        queryClient.setQueryData<any[]>(["purchases"],rows=>(rows??[]).map((x:any)=>x.id===id?updated:x));
        queryClient.setQueryData<any>(["purchase",id],updated);
      }
    } else if (method === "DELETE" && id) {
      const linkedPayments = (queryClient.getQueryData<any[]>(["payments", "all"]) ?? [])
        .filter((row: any) => String(row.purchase_id ?? "") === String(id) && !row.deleted);
      if (linkedPayments.length) {
        throw new Error(`Cannot delete this purchase: ${linkedPayments.length} payment(s) are linked to it. Delete/reverse those payments first, otherwise the supplier balance keeps a phantom credit.`);
      }
      const purchase = (queryClient.getQueryData<any[]>(["purchases"]) ?? []).find((p) => p.id === id);
      // Cascade: a purchase's supplier returns are removed together with it.
      const linkedReturns = (queryClient.getQueryData<any[]>(["purchase-returns"]) ?? []).filter((r: any) => r.purchase_id === id);
      const returnedQty: Record<string, number> = {};
      let refundSum = 0;
      for (const r of linkedReturns) {
        refundSum += Number(r.refund_total ?? 0);
        for (const it of (r.items ?? [])) returnedQty[it.product_id] = (returnedQty[it.product_id] ?? 0) + Number(it.quantity ?? 0);
      }
      if (purchase) {
        // Pre-block like backend: bought 10, stock -5 must not optimistic-
        // delete to -15 then fail sync. Lot/stock guard protects FIFO.
        const productsNow = queryClient.getQueryData<any[]>(["products"]) ?? [];
        const boughtByProduct: Record<string, number> = {};
        for (const it of purchase.items ?? []) boughtByProduct[it.product_id] = (boughtByProduct[it.product_id] ?? 0) + Number(it.quantity ?? 0);
        for (const [productId, bought] of Object.entries(boughtByProduct)) {
          const required = Math.max(0, bought - Number(returnedQty[productId] ?? 0));
          if (required <= 0) continue;
          const prod = productsNow.find((x: any) => String(x.id) === String(productId));
          const allocated = cachedAllocatedQty(id, String(productId));
          if (!prod || Number(prod.quantity ?? 0) + allocated + 1e-9 < required) {
            throw new Error("Cannot delete purchase: stock has already been used");
          }
          const lotQty = ensureCostLayers(prod).filter((l: any) => String(l.purchase_id ?? "") === String(id))
            .reduce((a: number, l: any) => a + Number(l.quantity ?? 0), 0);
          if (lotQty + allocated + 1e-9 < required) {
            throw new Error("Cannot delete purchase safely: its original stock lot has been used or cannot be reconciled. Other lots were left untouched.");
          }
        }
        if (purchase.supplier_id) {
          const delta = -Number(purchase.total ?? 0) + refundSum;
          if (delta) queryClient.setQueryData<any[]>(["parties","supplier"], (old) => (old ?? []).map((p) => p.id === purchase.supplier_id ? { ...p, balance: Number(p.balance ?? 0) + delta } : p));
        }
        // Remove only the net stock still in inventory (bought − returned to supplier).
        queryClient.setQueryData<any[]>(["products"], (old) => (old ?? []).map((p) => {
          const bought = (purchase.items ?? []).filter((x:any)=>x.product_id===p.id).reduce((a:number,x:any)=>a+Number(x.quantity||0),0);
          const back = Number(returnedQty[p.id] ?? 0);
          const net = Math.max(0, bought - back);
          if (!net) return p;
          let layers: any[];
          const lotQtyNow = ensureCostLayers(p).filter((l: any) => String(l.purchase_id ?? "") === String(id))
            .reduce((a: number, l: any) => a + Number(l.quantity ?? 0), 0);
          deallocateCachedStockIn(id, String(p.id), Math.max(0, net - lotQtyNow));
          try {
            layers = removePurchaseLot(ensureCostLayers(p), Math.min(net, lotQtyNow), id);
          } catch {
            // Lot identity drifted: consume FIFO instead so the exact net
            // quantity still leaves stock and history stays consistent.
            layers = consumeCostLayers(ensureCostLayers(p), Math.min(net, Math.max(0, Number(p.quantity ?? 0)))).layers;
          }
          const nextQty = Number(p.quantity ?? 0) - net;
          return {
            ...p,
            quantity: nextQty,
            cost_layers: ensureCostLayers({ ...p, quantity: nextQty, cost_layers: layers }),
            updated_at: now(),
            pending: true,
          };
        }));
      }
      // History removed only after stock removal succeeded (see sale delete).
      queryClient.setQueryData<any[]>(["purchase-returns"], (old) => (old ?? []).filter((r: any) => r.purchase_id !== id));
      queryClient.setQueryData<any[]>(["purchases"], (old) => (old ?? []).filter((p) => p.id !== id));
      queryClient.removeQueries({ queryKey: ["purchase", id] });
    }
  } else if (entity === "payments") {
    // How a payment shifts a party balance:
    //   pay / receive     -> settles what is owed        => balance decreases
    //   supplier_refund /  -> cash that clears the credit a return created
    //   customer_refund       (balance was negative)     => balance increases
    const balanceEffect = (kind: string, amount: number, adjustment: number) => {
      const k = String(kind ?? "").trim().toLowerCase();
      if (k === "receive" || ["pay", "supplier_payment", "payment", "paid"].includes(k)) return -(Number(amount || 0) + Number(adjustment || 0));
      if (k === "customer_refund" || ["supplier_refund", "refund_from_supplier"].includes(k)) return Number(amount || 0) - Number(adjustment || 0);
      return 0;
    };
    const applyBalance = (type: string, partyId: string, delta: number) => {
      if (!delta || !partyId) return;
      queryClient.setQueryData<any[]>(["parties", type], (old) => (old ?? []).map((p) =>
        p.id === partyId ? { ...p, balance: Number(p.balance ?? 0) + delta } : p));
    };
    if (method === "PUT" && id) {
      const existing = (queryClient.getQueryData<any[]>(["payments", "all"]) ?? []).find((p) => p.id === id);
      if (existing) {
        const nextType = (body.kind === "pay" || body.kind === "supplier_refund") ? "supplier" : "customer";
        const nextPartyId = String(body.party_id ?? existing.party_id);
        const oldEffect = balanceEffect(existing.kind, existing.amount, existing.adjustment);
        const newEffect = balanceEffect(body.kind, body.amount, body.adjustment);

        // Reverse the old entry from its original party, then apply it to the
        // new party. Changing the payment's party/type must not strand balances.
        applyBalance(existing.party_type, existing.party_id, -oldEffect);
        applyBalance(nextType, nextPartyId, newEffect);

        const updated = {
          ...existing,
          ...body,
          party_id: nextPartyId,
          party_type: nextType,
          amount: Number(body.amount ?? 0),
          adjustment: Number(body.adjustment ?? 0),
          pending: true,
        };
        queryClient.setQueryData<any[]>(["payments", "all"], (rows) => (rows ?? []).map((p) => p.id === id ? updated : p));
        queryClient.setQueryData<any[]>(["payments", existing.party_id], (rows) => (rows ?? []).filter((p) => p.id !== id));
        queryClient.setQueryData<any[]>(["payments", nextPartyId], (rows) => [updated, ...(rows ?? []).filter((p) => p.id !== id)]);
      }
    } else if (method === "POST") {
      const type = (body.kind === "pay" || body.kind === "supplier_refund") ? "supplier" : "customer";
      const list = (queryClient.getQueryData<any[]>(["parties", type]) ?? []) as any[];
      const party = list.find((p) => p.id === body.party_id);
      const rec = { id: tempId, party_id: body.party_id, party_name: party?.name ?? "", party_type: type, kind: body.kind, amount: body.amount ?? 0, adjustment: body.adjustment ?? 0, note: body.note ?? "", sale_id: body.sale_id ?? null, purchase_id: body.purchase_id ?? null, bill_ref: body.bill_ref ?? null, transaction_date: body.transaction_date || todayIsoDate(), client_id: body.client_id ?? null, user_name: "", created_at: now(), pending: true };
      queryClient.setQueryData<any[]>(["payments", "all"], (old) => [rec, ...(old ?? [])]);
      queryClient.setQueryData<any[]>(["payments", body.party_id], (old) => [rec, ...(old ?? [])]);
      applyBalance(type, body.party_id, balanceEffect(body.kind, body.amount, body.adjustment));
    } else if (method === "DELETE" && id) {
      const list = (queryClient.getQueryData<any[]>(["payments", "all"]) ?? []) as any[];
      const pay = list.find((p) => p.id === id);
      queryClient.setQueryData<any[]>(["payments", "all"], (old) => (old ?? []).filter((p) => p.id !== id));
      if (pay) {
        queryClient.setQueryData<any[]>(["payments", pay.party_id], (old) => (old ?? []).filter((p) => p.id !== id));
        // Removing a payment reverses its balance effect.
        applyBalance(pay.party_type, pay.party_id, -balanceEffect(pay.kind, pay.amount, pay.adjustment));
      }
    }
  } else if (entity === "users") {
    if (method === "POST") {
      const rec = {
        id: tempId, email: String(body.email ?? "").toLowerCase(), name: body.name ?? "",
        role: body.role ?? "cashier", disabled: false, pending: true, created_at: now()
      };
      queryClient.setQueryData<any[]>(["users"], (old) => [rec, ...(old ?? [])]);
    } else if (method === "PUT" && id) {
      queryClient.setQueryData<any[]>(["users"], (old) => (old ?? []).map((u) => u.id === id ? { ...u, ...body, pending: true } : u));
    } else if (method === "DELETE" && id) {
      queryClient.setQueryData<any[]>(["users"], (old) => (old ?? []).filter((u) => u.id !== id));
    }
  } else if (entity === "settings") {
    if (method === "PUT") {
      const old = queryClient.getQueryData<any>(["settings"]) ?? {};
      queryClient.setQueryData(["settings"], { ...old, ...body, pending: true });
    }
  } else if (entity === "inventory-adjustments") {
    // Apply inventory adjustments optimistically so offline edits/reversals also
    // update stock and the FIFO layer cache, not just the history list.
    const records = queryClient.getQueryData<any[]>(["inventory-adjustments"]) ?? [];
    const previous = id ? records.find((row: any) => row.id === id || (!!body?.client_id && String(row?.client_id ?? "") === String(body.client_id))) : undefined;
    const applyDelta = (
      pid: string,
      delta: number,
      unitCost?: number,
      restoreLayers?: Array<{ quantity: number; unit_cost: number; purchase_id?: string | null }>,
      matchCostOnRemoval = false,
    ) => {
      queryClient.setQueryData<any[]>(["products"], (rows) => (rows ?? []).map((p: any) => {
        if (p.id !== pid || !Number.isFinite(delta) || Math.abs(delta) < 1e-9) return p;
        let layers = ensureCostLayers(p);
        let quantity = Number(p.quantity ?? 0);
        if (delta < 0) {
          // Deduct the FULL delta even below zero (negative stock is the
          // user's setting): clamping at available/0 made stock disagree
          // with the adjustment history (lost 8 from stock 5 showed 0,
          // history says -3; profit +3 into stock -5 showed 0, not -2).
          const take = Math.min(Math.max(0, quantity), Math.abs(delta));
          if (take > 0) {
            layers = matchCostOnRemoval && unitCost !== undefined
              ? consumeCostLayersMatching(layers, take, unitCost).layers
              : consumeCostLayers(layers, take).layers;
          }
          quantity += delta;
        } else {
          // Reversing a lost-stock adjustment must restore the exact FIFO lot
          // composition originally removed, not an averaged synthetic layer.
          if (restoreLayers?.length) {
            for (const used of restoreLayers) {
              layers = appendCostLayer(
                layers,
                Number(used.quantity ?? 0),
                Math.max(0, Number(used.unit_cost ?? 0)),
                used.purchase_id ?? null,
                used.batch_number ?? "", used.expiry_date ?? null, !!used.non_expiring,
              );
            }
          } else {
            const cost = Math.max(0, Number(unitCost ?? p.purchase_price ?? 0));
            const residual = allocateCachedStockIn(String(p.id), delta, cost, body?.client_id ? `adjustment:${body.client_id}` : null);
            layers = appendCostLayer(layers, residual, cost, null);
          }
          quantity += delta;
        }
        return { ...p, quantity, cost_layers: layers, updated_at: now(), pending: true };
      }));
    };
    if ((method === "PUT" || method === "DELETE") && previous) {
      const oldDelta = Number(previous.delta ?? 0);
      const oldCost = Math.max(0, Number(previous.loss_cost ?? 0));
      if (oldDelta < 0) {
        // Undoing lost stock restores original FIFO lots exactly when available.
        applyDelta(
          String(previous.product_id ?? ""),
          -oldDelta,
          Math.abs(oldDelta) > 1e-9 ? oldCost / Math.abs(oldDelta) : undefined,
          previous.cost_layers_used,
        );
      } else {
        // Undoing added stock removes its original cost layer before a replacement.
        applyDelta(
          String(previous.product_id ?? ""),
          -oldDelta,
          Math.abs(oldDelta) > 1e-9 ? oldCost / Math.abs(oldDelta) : undefined,
          undefined,
          true,
        );
      }
    }
    if (method === "POST" || method === "PUT") {
      const delta = Number(body?.delta ?? 0);
      const pid = String(body?.product_id ?? "");
      if (pid && Number.isFinite(delta) && Math.abs(delta) > 1e-9) {
        const unitCost = Number(body?.loss_cost ?? 0) > 0 && Math.abs(delta) > 1e-9
          ? Number(body.loss_cost) / Math.abs(delta) : undefined;
        applyDelta(pid, delta, unitCost);
      }
      const row = { ...(previous ?? {}), ...(body ?? {}), id: method === "POST" ? tempId : id, pending: true };
      // Online POSTs receive the authoritative adjustment from the server and
      // the screen inserts it after the request; do not leave a fake "server" row.
      if (method !== "POST" || tempId !== "server") {
        queryClient.setQueryData<any[]>(["inventory-adjustments"], (old) => method === "POST" ? [row, ...(old ?? []).filter((x: any) => x.id !== row.id && (!row.client_id || x.client_id !== row.client_id))] : (old ?? []).map((x: any) => x.id === id || (!!body?.client_id && String(x.client_id ?? "") === String(body.client_id)) ? row : x));
      }
    } else if (method === "DELETE" && id) {
      queryClient.setQueryData<any[]>(["inventory-adjustments"], (old) => (old ?? []).filter((x: any) => x.id !== id && (!body?.client_id || String(x.client_id ?? "") !== String(body.client_id))));
    }
  } else if (entity === "stock-transfers") {
    if (method === "POST") {
      const fromId = String(body.from_product_id ?? "");
      const toId = String(body.to_product_id ?? "");
      const qty = Math.max(0, Number(body.quantity ?? 0));
      if (!fromId || !toId || fromId === toId || qty <= 0) return;
      const rows = queryClient.getQueryData<any[]>(["products"]) ?? [];
      const source = rows.find((p: any) => p.id === fromId);
      const target = rows.find((p: any) => p.id === toId);
      if (!source || !target || qty > Number(source.quantity ?? 0)) return;
      const consumed = consumeCostLayers(ensureCostLayers(source), qty);
      const original = ensureCostLayers(source);
      let remaining = qty;
      const moved: any[] = [];
      for (const layer of original) {
        if (remaining <= 1e-9) break;
        const take = Math.min(Number(layer.quantity ?? 0), remaining);
        if (take > 0) moved.push({ ...layer, quantity: take, purchase_id: null });
        remaining -= take;
      }
      queryClient.setQueryData<any[]>(["products"], rows.map((p: any) => {
        if (p.id === fromId) return { ...p, quantity: Number(p.quantity ?? 0) - qty, cost_layers: consumed.layers, updated_at: now(), pending: true };
        if (p.id === toId) {
          const residualMoved = moved.map((layer: any) => ({ ...layer, quantity: allocateCachedStockIn(toId, Number(layer.quantity ?? 0), Number(layer.unit_cost ?? 0), body.client_id ? `transfer:${body.client_id}` : null, layer.batch_number ?? "", layer.expiry_date ?? null, !!layer.non_expiring) }))
            .filter((layer: any) => Number(layer.quantity ?? 0) > 1e-9);
          return { ...p, quantity: Number(p.quantity ?? 0) + qty, cost_layers: [...ensureCostLayers(p), ...residualMoved], updated_at: now(), pending: true };
        }
        return p;
      }));
    }
  }
}

const AUDIT_KEY = "ssm.auditlog.v1";
let auditChain: Promise<unknown> = Promise.resolve();
function recordLocalAudit(method: string, path: string, status?: number, body?: any): Promise<void> {
  const run = auditChain.then(
    () => recordLocalAuditLocked(method, path, status, body),
    () => recordLocalAuditLocked(method, path, status, body),
  );
  auditChain = run.then(() => undefined, () => undefined);
  return run;
}
async function recordLocalAuditLocked(method: string, path: string, status?: number, body?: any) {
  try {
    if (method === "GET") return;
    const current = (await storage.getItem<any[]>(AUDIT_KEY, [])) ?? [];
    const safeBody = body && typeof body === "object"
      ? Object.fromEntries(Object.entries(body).map(([key, value]) => {
          const k = key.toLowerCase();
          return [key, /(password|token|secret|authorization)/i.test(k) ? "[redacted]" : value];
        }))
      : body;
    const user = await storage.getItem<any>("ssm.user", null);
    const row = {
      id: `audit-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      method,
      path,
      status,
      body: safeBody,
      user_name: user?.name ?? user?.email ?? "",
      created_at: now(),
    };
    await storage.setItem(AUDIT_KEY, [row, ...current] as any);
  } catch {
    // Audit logging must never block a business transaction.
  }
}

async function persistLiveCache() {
  try {
    await persistLiveQueryCacheSafely();
    // Every successful cache persistence represents local business changes;
    // queue a debounced Drive snapshot when a connection is configured.
    scheduleAutomaticGoogleDriveBackup();
  } catch {
    // Cache persistence is best-effort and must never block a write.
  }
}

async function queueWrite(method: string, path: string, body: any, expectedUpdatedAt?: string): Promise<any> {
  return withWriteQueueLock(() => queueWriteLocked(method, path, body, expectedUpdatedAt));
}

async function queueWriteLocked(method: string, path: string, body: any, expectedUpdatedAt?: string): Promise<any> {
  // If persisting the queued op fails after the optimistic cache write,
  // roll the cache back too: stock/money must never move without a
  // queued op that will replay the same move on the server.
  return withCacheRollback(async () => {
  const seq = await nextSeq();
  const tempId = `local-${entityOf(path)}-${seq}`;
  // Stable idempotency id for every queued create whose replay could
  // double-apply stock/money (returns, purchase-returns, payments,
  // transfers, balance transfers, expenses, partners, partner
  // transactions, opening-budget transactions). Sales/purchases already
  // carry one.
  const idempotentCreate = method === "POST" && ["customer-balance-transfers", "returns", "purchase-returns", "payments", "stock-transfers", "expenses", "partners", "partner-transactions", "opening-budget-transactions"].includes(entityOf(path) ?? "");
  const queuedBody = idempotentCreate
    ? { ...(body ?? {}), client_id: body?.client_id ?? `offline-${entityOf(path)}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}-${seq}` }
    : body;
  applyOptimistic(method, path, queuedBody, tempId);
  invalidateDerivedReports();
  const queue = await getWriteQueue();
  const targetId = idFromPath(path);
  if (method !== "POST" && targetId?.startsWith("local-")) {
    // Pending offline sale/purchase: its create lives in the sale/purchase
    // outbox, not this queue. Rewrite/cancel that queued create so the
    // server receives the final state exactly once. Previously the
    // PUT/DELETE was queued against the local- id and dropped on sync
    // while the outbox replayed the ORIGINAL sale/purchase.
    const outbox = await getSalePurchaseOutbox();
    const outboxIndex = outbox.findIndex((item) => item.local_id === targetId);
    if (outboxIndex >= 0) {
      if (method === "PUT") {
        outbox[outboxIndex] = { ...outbox[outboxIndex], body: { ...outbox[outboxIndex].body, ...(body ?? {}), client_id: outbox[outboxIndex].body?.client_id } };
      } else if (method === "DELETE") {
        outbox.splice(outboxIndex, 1);
        // Returns against a sale/purchase that will now never exist on
        // the server were already cascaded out of the local cache by
        // the delete; cancel their queued creates too instead of
        // replaying them against a local- id.
        for (let index = queue.length - 1; index >= 0; index--) {
          const op = queue[index];
          if ((entityOf(op.path) === "returns" || entityOf(op.path) === "purchase-returns") && bodyReferencesId(op.body, targetId)) {
            queue.splice(index, 1);
          }
        }
        await setWriteQueue(queue);
      }
      await setSalePurchaseOutbox(outbox);
      await persistLiveCache();
      return { id: targetId, ...(body ?? {}), pending: true };
    }
    const postIndex = queue.findIndex((op) => op.method === "POST" && op.path === path.split("/").slice(0, 2).join("/") && op.id === targetId);
    if (postIndex >= 0) {
      if (method === "PUT") {
        queue[postIndex] = { ...queue[postIndex], body: { ...(queue[postIndex].body ?? {}), ...(body ?? {}), client_id: queue[postIndex].body?.client_id ?? body?.client_id } };
      } else if (method === "DELETE") {
        queue.splice(postIndex, 1);
        // If an unsynced partner is removed, also cancel its queued ledger
        // entries. Otherwise they would replay with a partner ID that was
        // deliberately never created on the server.
        if (entityOf(path) === "partners") {
          for (let index = queue.length - 1; index >= 0; index--) {
            const op = queue[index];
            if (entityOf(op.path) === "partner-transactions" && String(op.body?.partner_id ?? "") === targetId) {
              queue.splice(index, 1);
            }
          }
        }
        if (entityOf(path) === "sales" || entityOf(path) === "purchases") {
          for (let index = queue.length - 1; index >= 0; index--) {
            const op = queue[index];
            if ((entityOf(op.path) === "returns" || entityOf(op.path) === "purchase-returns") && bodyReferencesId(op.body, targetId)) {
              queue.splice(index, 1);
            }
          }
        }
      }
      await setWriteQueue(queue);
      await persistLiveCache();
      return { id: targetId, ...(body ?? {}), pending: true };
    }
    // Not in either queue: the create is being replayed right now (claimed
    // by flush) or already synced. Queue the edit/delete as-is; flush
    // resolves the local- id through the persisted id map and replays it
    // against the server id, so the final state still lands exactly once.
  }
  // Consolidate repeated offline edits to the same existing server record.
  // This prevents repeated replays from using an obsolete timestamp after the
  // first local edit and keeps only the latest intended state.
  if ((method === "PUT" || method === "DELETE") && targetId && !targetId.startsWith("local-")) {
    const existingIndex = queue.findIndex((op) => op.path === path && (op.method === "PUT" || op.method === "DELETE"));
    if (existingIndex >= 0) {
      const existingExpected = queue[existingIndex].expected_updated_at ?? expectedUpdatedAt;
      if (method === "PUT") {
        queue[existingIndex] = {
          ...queue[existingIndex],
          method: "PUT",
          body,
          expected_updated_at: existingExpected,
        };
      } else {
        queue.splice(existingIndex, 1);
        queue.push({ id: tempId, method, path, body, expected_updated_at: existingExpected });
      }
      await setWriteQueue(queue);
      await persistLiveCache();
      return { id: targetId, ...(body ?? {}), pending: true };
    }
  }
  queue.push({ id: tempId, method, path, body: queuedBody, expected_updated_at: expectedUpdatedAt });
  await setWriteQueue(queue);
  await persistLiveCache();
  return { id: tempId, ...(body ?? {}), pending: true };
  });
}

// Replay queued writes when back online. Returns how many synced / were dropped.
export async function flushWriteQueue(idMap: Record<string, string> = {}): Promise<{ synced: number; dropped: number }> {
  return withWriteQueueLock(() => flushWriteQueueLocked(idMap));
}

async function flushWriteQueueLocked(idMap: Record<string, string>): Promise<{ synced: number; dropped: number }> {
  const state = await NetInfo.fetch();
  if (!(state.isConnected && state.isInternetReachable !== false)) return { synced: 0, dropped: 0 };
  // Merge mappings persisted by earlier syncs (e.g. a product created
  // offline synced before an app restart; its queued purchase must still
  // resolve local-products-N to the server id).
  Object.assign(idMap, await loadPersistedIdMap(), idMap);
  let queue = await getWriteQueue();
  if (!queue.length) return { synced: 0, dropped: 0 };
  const outboxLocalIds = new Set((await getSalePurchaseOutbox()).map((item) => item.local_id));
  let synced = 0;
  let dropped = 0;
  let i = 0;
  for (; i < queue.length; i++) {
    const op = queue[i];
    try {
      const resolvedPath = resolveIdRefs(op.path, idMap);
      const resolvedBody = resolveIdRefs(op.body, idMap);
      const targetId = idFromPath(resolvedPath);
      if (op.method !== "POST" && targetId && targetId.startsWith("local-")) {
        const stillPendingInOutbox = outboxLocalIds.has(targetId);
        if (stillPendingInOutbox) {
          // Depends on a sale/purchase that has not synced yet. Keep this
          // and every later op queued (order preserved); the outbox sync
          // runs next and the following write-queue flush resolves it.
          await setWriteQueue(queue.slice(i));
          if (synced || dropped) await queryClient.invalidateQueries();
          return { synced, dropped };
        }
        // The create was cancelled before sync, so this edit/delete has
        // nothing to apply to on the server.
        dropped++;
        continue;
      }
      const result = await rawRequest<any>(resolvedPath, {
        method: op.method,
        body: resolvedBody,
        headers: op.expected_updated_at ? { "x-expected-updated-at": op.expected_updated_at } : undefined,
      });
      // Keep a local->server ID map for every generic POST. This is important
      // when an offline record is created and then edited/deleted before sync,
      // and when later ops reference a locally created product/party.
      if (op.method === "POST" && result?.id) {
        if (op.id?.startsWith("local-")) idMap[op.id] = result.id;
        // Trash restore re-posts the original record id; map it too so
        // queued ops referencing the original id reach the new server row.
        if (typeof op.body?.id === "string" && op.body.id !== result.id) idMap[op.body.id] = result.id;
        await savePersistedIdMap(idMap);
      }
      synced++;
    } catch (e) {
      // A queued DELETE replayed after its first attempt already committed
      // (response lost) gets 404 from several endpoints. The record is
      // gone, which is the delete's goal: count it synced instead of
      // blocking every later queued write forever.
      if (op.method === "DELETE" && e instanceof ApiError && e.status === 404) {
        synced++;
        continue;
      }
      // Never silently delete a queued business transaction. Validation,
      // authorization, duplicate, and server errors remain queued so the user
      // can retry after the underlying problem is fixed.
      await setWriteQueue(queue.slice(i));
      if (synced || dropped) await queryClient.invalidateQueries();
      return { synced, dropped };
    }
  }
  await setWriteQueue([]);
  if (synced > 0) {
    // A drained queue is a real change that reached the server. Persist
    // the cache and schedule a Drive backup directly: previously this
    // relied on a later refetch changing cached data, so a flushed
    // offline sale could sit un-backed-up if the refetch never ran.
    await persistLiveCache();
  }
  await queryClient.invalidateQueries();
  return { synced, dropped };
}

// A fetch that never queues (used for reads, auth, and queue replay).
export async function rawRequest<T = any>(
  path: string,
  options: { method?: string; body?: any; headers?: Record<string, string> } = {},
): Promise<T> {
  const root = base();
  if (!root) {
    throw new ApiError(
      "Server URL is not configured. Open More → Settings and set Server URL, or stay in Offline mode.",
      0,
    );
  }
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (authToken) headers.Authorization = `Bearer ${authToken}`;
  Object.assign(headers, options.headers ?? {});
  const res = await fetch(`${root}${path}`, {
    method: options.method ?? "GET",
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  if (!res.ok) throw new ApiError(await parseError(res), res.status);
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

function findLocalPartyDuplicate(body: any): any | null {
  if (!body || body.type !== "customer" && body.type !== "supplier") return null;
  const rows = queryClient.getQueryData<any[]>(["parties", body.type]) ?? [];
  const normalizeName = (v: any) => String(v ?? "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "");
  const normalizePhone = (v: any) => String(v ?? "").replace(/[^0-9]/g, "");
  const nameKey = normalizeName(body.name);
  const phoneKey = normalizePhone(body.phone);
  return rows.find((p: any) => {
    const samePhone = !!phoneKey && !!normalizePhone(p.phone) && phoneKey === normalizePhone(p.phone);
    const sameName = !!nameKey && nameKey === normalizeName(p.name);
    return samePhone || sameName;
  }) ?? null;
}

function findRecordForDelete(path: string, clientId?: string): any | null {
  const match = path.match(/^\/(products|sales|purchases|parties|payments|expenses|returns|purchase-returns|users|inventory-adjustments|stock-transfers|cash-shifts|attachments)\/([^/?]+)/);
  if (!match) return null;
  const [, entity, id] = match;
  const keys: any[][] = entity === "sales" ? [["sales"], ["sale", id]]
    : entity === "purchases" ? [["purchases"], ["purchase", id]]
    : entity === "products" ? [["products"]]
    : entity === "parties" ? [["parties", "all"], ["parties", "supplier"], ["parties", "customer"]]
    : entity === "expenses" ? [["expenses", "all"], ["expenses", "operating"], ["expenses", "personal"], ["expenses", "cogs"]]
    : entity === "payments" ? [["payments", "all"], ["payments", id]]
    : entity === "returns" ? [["returns"]]
    : entity === "purchase-returns" ? [["purchase-returns"]]
    : entity === "users" ? [["users"]]
    : [[entity]];
  for (const key of keys) {
    const value = queryClient.getQueryData<any>(key);
    if (Array.isArray(value)) {
      const found = value.find((row) => String(row?.id) === id || (!!clientId && String(row?.client_id ?? "") === clientId));
      if (found) return found;
    } else if (value && String(value.id) === id) return value;
  }
  return null;
}

export async function apiRequest<T = any>(
  path: string,
  options: { method?: string; body?: any } = {},
): Promise<T> {
  const method = options.method ?? "GET";
  // Capture the exact pre-delete record before either online deletion or
  // offline queueing. If the delete then fails (validation error, or the
  // optimistic engine throws and nothing is queued), remove the trash
  // entry again: restoring it would duplicate a record that never left.
  let trashEntryId: string | null = null;
  if (method === "DELETE") {
    const record = findRecordForDelete(path, options.body?.client_id ? String(options.body.client_id) : undefined);
    if (record) {
      const collectionPath = path.split("?")[0].replace(/\/[^/]+$/, "");
      trashEntryId = (await addToTrash(collectionPath, record))?.id ?? null;
    }
  }
  try {
    return await apiRequestInner<T>(path, options);
  } catch (error) {
    if (trashEntryId) {
      try { await removeTrashEntry(trashEntryId); } catch { /* keep original error */ }
    }
    throw error;
  }
}

async function apiRequestInner<T = any>(
  path: string,
  options: { method?: string; body?: any } = {},
): Promise<T> {
  const method = options.method ?? "GET";
  const mode = await getConnectionMode();
  const expectedUpdatedAt = (method === "PUT" || method === "DELETE") ? getCachedUpdatedAt(path) : undefined;
  if (method === "GET" && mode === "online" && await hasPendingWrites()) {
    // Same refetch guard as data.ts localOrFetch, for screens that call
    // apiRequest directly (partners, adjustments, ...): a server response
    // must not overwrite pending optimistic deltas it does not have yet.
    const local = localCacheForPath(path);
    if (local !== undefined) return local as T;
  }

  // Customer/supplier creation is idempotent locally as well as on the server.
  // This covers every creation entry point, including Purchase and Sell.
  if (method === "POST" && path === "/parties") {
    const duplicate = findLocalPartyDuplicate(options.body);
    if (duplicate) return { ...duplicate, existing: true } as T;
  }

  // Manual Offline mode: never touch the server. Writes are queued locally;
  // reads are served from the React Query cache populated by local persistence.
  if (mode === "offline") {
    if (method !== "GET" && isQueueable(path)) {
      const queued = await queueWrite(method, path, options.body, expectedUpdatedAt);
      await recordLocalAudit(method, path, undefined, options.body);
      return queued as T;
    }
    if (method === "GET") {
      const local = localCacheForPath(path);
      if (local !== undefined) return local as T;
      throw new Error("Offline mode: this data is not available locally yet.");
    }
  }

  // Idempotent creates must carry their client_id on the FIRST attempt:
  // screens send none for payment/expense/return/opening-budget, so a
  // timeout-after-commit queued a replay with a newly invented id and
  // the server inserted a second row (supplier payment Rs1,000 cut
  // Remaining Balance twice). Same body is reused for queue fallback.
  const idempotentCreate = method === "POST" && ["customer-balance-transfers", "returns", "purchase-returns", "payments", "stock-transfers", "expenses", "partners", "partner-transactions", "opening-budget-transactions"].includes(entityOf(path) ?? "");
  const writeBody = idempotentCreate && !options.body?.client_id
    ? { ...(options.body ?? {}), client_id: `offline-${entityOf(path)}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}` }
    : options.body;
  try {
    const result = await rawRequest<T>(path, { ...options, body: writeBody, headers: expectedUpdatedAt ? { "x-expected-updated-at": expectedUpdatedAt } : undefined });
    // Every successful online write must schedule a Drive backup.
    // Previously only inventory-adjustments and stock-transfers did:
    // a normal online sale, purchase, product, party, expense, payment
    // or return returned here with no cache update and no backup
    // scheduled, so the upload only happened if a later refetch
    // happened to change the cached data. persistLiveCache() persists
    // the live cache and schedules the debounced Drive snapshot.
    let persistedAfterWrite = false;
    // Inventory adjustments must stay reversible in both online and offline
    // modes. PUT reverses the previous ledger row before applying its replacement;
    // DELETE removes the old ledger contribution and reverses the stock movement.
    if (
      (path === "/inventory-adjustments" || path.startsWith("/inventory-adjustments/")) &&
      ["POST", "PUT", "DELETE"].includes(method)
    ) {
      applyOptimistic(method, path, writeBody, method === "POST" ? "server" : "");
      await persistLiveCache();
      persistedAfterWrite = true;
      if (method === "POST" && path === "/inventory-adjustments") {
        const row = (result as any)?.adjustment;
        if (row?.id && (row.adjustment_type === "lost_product" || row.adjustment_type === "profit_product")) {
          queryClient.setQueryData<any[]>(["inventory-adjustments"], (old = []) => [
            row,
            ...old.filter((item: any) => item.id !== row.id && (!row.client_id || item.client_id !== row.client_id)),
          ]);
          const historyKey = row.adjustment_type === "lost_product" ? "ssm.lost-products.v1" : "ssm.profit-products.v1";
          const history = await storage.getItem<any[]>(historyKey, []);
          await storage.setItem(historyKey, [
            row,
            ...(history ?? []).filter((item: any) => item.id !== row.id && (!row.client_id || item.client_id !== row.client_id)),
          ] as any);
        }
      }
      await queryClient.invalidateQueries({ queryKey: ["products"] });
      invalidateDerivedReports();
    }
    if (method === "POST" && path === "/stock-transfers") {
      applyOptimistic(method, path, writeBody, "server");
      await persistLiveCache();
      persistedAfterWrite = true;
      await queryClient.invalidateQueries({ queryKey: ["products"] });
    }
    if (method !== "GET") {
      // Every online write can move Remaining Balance / profit (supplier
      // payment, COGS expense, budget, return, sale...). Screens only
      // invalidated their own lists, so Overview kept showing the stale
      // cached report (30s staleTime, no focus refetch) after e.g. a
      // supplier payment. Invalidate derived reports centrally, exactly
      // like the offline queue path does.
      invalidateDerivedReports();
    }
    if (method !== "GET" && !persistedAfterWrite) {
      await persistLiveCache();
    }
    await recordLocalAudit(method, path, 200, writeBody);
    return result;
  } catch (e) {
    if (e instanceof ApiError) throw e;
    // Partner account screens are usable without a server connection when
    // their previously synchronized local ledger is available.
    if (method === "GET" && (path.startsWith("/partners") || path.startsWith("/partner-transactions"))) {
      const local = localCacheForPath(path);
      if (local !== undefined) return local as T;
    }
    if (method !== "GET" && isQueueable(path)) {
      const queued = await queueWrite(method, path, writeBody, expectedUpdatedAt);
      await recordLocalAudit(method, path, undefined, writeBody);
      return queued as T;
    }
    throw e;
  }
}

function getCachedUpdatedAt(path: string): string | undefined {
  const match = path.match(/^\/(products|sales|purchases|parties|payments|expenses|returns|purchase-returns|users)\/([^?]+)/);
  if (!match) return undefined;
  const [, entity, id] = match;
  const candidates: any[] = [];
  if (entity === "sales") candidates.push(queryClient.getQueryData(["sale", id]), ...(queryClient.getQueryData<any[]>(["sales"]) ?? []));
  else if (entity === "purchases") candidates.push(queryClient.getQueryData(["purchase", id]), ...(queryClient.getQueryData<any[]>(["purchases"]) ?? []));
  else if (entity === "products") candidates.push(...(queryClient.getQueryData<any[]>(["products"]) ?? []));
  else if (entity === "users") candidates.push(...(queryClient.getQueryData<any[]>(["users"]) ?? []));
  else if (entity === "payments") candidates.push(...(queryClient.getQueryData<any[]>(["payments", "all"]) ?? []));
  else if (entity === "expenses") candidates.push(...(queryClient.getQueryData<any[]>(["expenses", "all"]) ?? []));
  else if (entity === "returns") candidates.push(...(queryClient.getQueryData<any[]>(["returns"]) ?? []));
  else if (entity === "purchase-returns") candidates.push(...(queryClient.getQueryData<any[]>(["purchase-returns"]) ?? []));
  else if (entity === "parties") {
    candidates.push(...(queryClient.getQueryData<any[]>(["parties", "all"]) ?? []));
    candidates.push(...(queryClient.getQueryData<any[]>(["parties", "supplier"]) ?? []));
    candidates.push(...(queryClient.getQueryData<any[]>(["parties", "customer"]) ?? []));
  }
  const found = candidates.find((row) => String(row?.id ?? "") === id);
  return found?.updated_at ? String(found.updated_at) : undefined;
}

function cachedPartnerTransactions(): any[] {
  const cached = queryClient.getQueriesData<any[]>({ queryKey: ["partner-transactions"] });
  const unique = new Map<string, any>();
  for (const [, rows] of cached) {
    for (const row of rows ?? []) unique.set(String(row.id), row);
  }
  return [...unique.values()];
}

function localCacheForPath(path: string): any {
  const route = path.split("?")[0];
  if (route === "/partners") return queryClient.getQueryData(["partners"]);
  if (route === "/partner-transactions") {
    const cachedRows = cachedPartnerTransactions();
    if (!cachedRows.length && queryClient.getQueriesData({ queryKey: ["partner-transactions"] }).length === 0) return undefined;
    const rows = cachedRows;
    const partnerId = new URLSearchParams(path.split("?")[1] ?? "").get("partner_id");
    return partnerId ? rows.filter((row) => String(row.partner_id) === partnerId) : rows;
  }
  if (route === "/partners/summary") {
    const partners = activeUniqueRows(queryClient.getQueryData<any[]>(["partners"]) ?? []);
    const transactions = activeUniqueRows(cachedPartnerTransactions());
    const sales = activeUniqueRows(queryClient.getQueryData<any[]>(["sales"]) ?? []);
    const returns = activeUniqueRows(queryClient.getQueryData<any[]>(["returns"]) ?? []);
    const expenses = activeUniqueRows(queryClient.getQueryData<any[]>(["expenses", "all"]) ?? []);
    const adjustments = uniqueAdjustmentRows(queryClient.getQueryData<any[]>(["inventory-adjustments"]) ?? []);
    const gross_profit = roundMoneyHalfUp(sales.reduce((n, row) => n + saleProfit(row), 0) - returns.reduce((n, row) => n + returnProfit(row), 0));
    const personal = expenses.filter((row) => expenseBucket(row) === "personal").reduce((n, row) => n + Number(row.amount ?? 0), 0);
    const operating = expenses.filter((row) => expenseBucket(row) === "operating").reduce((n, row) => n + Number(row.amount ?? 0), 0);
    const net_profit_adjustment = adjustments.filter((row) => ["net_profit", "both", "split_50_50", "net_profit_to_remaining_balance"].includes(String(row.accounting_target ?? "none"))).reduce((n, row) => n + Number(row.net_profit_adjustment ?? 0), 0);
    // finance_math.py: COGS expenses route to Remaining Balance only and do
    // not reduce Net Profit (offline partner pool must match online).
    // Headline Gross/Net are after allocation; available is profit before
    // allocation minus allocations recorded, never double-cut. Mirrors
    // backend /partners/summary.
    const net_profit_before = gross_profit - personal - operating + net_profit_adjustment;
    const allocated = partnerAllocationTotals(transactions);
    return {
      gross_profit: gross_profit - allocated.gross,
      gross_profit_before_partner_allocation: gross_profit,
      net_profit: net_profit_before - allocated.gross - allocated.net,
      net_profit_before_partner_allocation: net_profit_before,
      allocated_profit: allocated.gross + allocated.net + allocated.other,
      allocated_gross_profit: allocated.gross,
      allocated_net_profit: allocated.net,
      allocated_other: allocated.other,
      available_net_profit: net_profit_before - allocated.gross - allocated.net,
      available_gross_profit: Math.min(
        gross_profit - allocated.gross,
        net_profit_before - allocated.gross - allocated.net,
      ),
      partners,
    };
  }
  if (path === "/products") return queryClient.getQueryData(["products"]);
  if (path.startsWith("/parties")) {
    const type = new URLSearchParams(path.split("?")[1] ?? "").get("type");
    return queryClient.getQueryData(["parties", type ?? "all"]);
  }
  if (path === "/sales") return queryClient.getQueryData(["sales"]);
  if (path === "/purchases") return queryClient.getQueryData(["purchases"]);
  if (path === "/returns") return queryClient.getQueryData(["returns"]);
  if (path === "/purchase-returns") return queryClient.getQueryData(["purchase-returns"]);
  if (path === "/expenses") return queryClient.getQueryData(["expenses", "all"]);
  if (path.startsWith("/payments")) return queryClient.getQueryData(["payments", "all"]);
  if (path === "/customer-balance-transfers") return queryClient.getQueryData(["customer-balance-transfers"]);
  if (path === "/budget") return queryClient.getQueryData(["budget"]);
  if (path === "/opening-budget-transactions") return queryClient.getQueryData(["opening-budget-transactions"]);
  if (path === "/users") return queryClient.getQueryData(["users"]);
  if (path === "/settings") return queryClient.getQueryData(["settings"]);
  if (path.startsWith("/sales/")) return queryClient.getQueryData(["sale", path.split("/")[2]]);
  if (path.startsWith("/purchases/")) return queryClient.getQueryData(["purchase", path.split("/")[2]]);
  if (path.startsWith("/expenses")) {
    const bucket = new URLSearchParams(path.split("?")[1] ?? "").get("bucket");
    return queryClient.getQueryData(["expenses", bucket ?? "all"]);
  }
  if (path.startsWith("/payments/")) return queryClient.getQueryData(["payments", path.split("/")[2]]);
  if (path.startsWith("/reports/summary")) return queryClient.getQueryData(["report", new URLSearchParams(path.split("?")[1] ?? "").get("range") ?? "month"]);
  if (path.startsWith("/reports/customers")) return queryClient.getQueryData(["customers", new URLSearchParams(path.split("?")[1] ?? "").get("range") ?? "month"]);
  if (path.startsWith("/reports/day-close")) return queryClient.getQueryData(["day-close", new URLSearchParams(path.split("?")[1] ?? "").get("range") ?? "today"]);
  return undefined;
}

export async function loginRequest(email: string, password: string) {
  const body = new URLSearchParams({ username: email, password });
  const res = await fetch(`${base()}/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
  if (!res.ok) throw new ApiError(await parseError(res), res.status);
  return (await res.json()) as {
    access_token: string;
    token_type: string;
    user: AppUser;
  };
}

// ---------------------------------------------------------------------------
// Auth self-service + store settings
// ---------------------------------------------------------------------------
export function signupRequest(email: string, name: string, password: string) {
  return rawRequest("/auth/signup", { method: "POST", body: { email, name, password } });
}
export function forgotPasswordRequest(email: string) {
  return rawRequest("/auth/forgot-password", { method: "POST", body: { email } });
}
export function resetPasswordRequest(email: string, code: string, new_password: string) {
  return rawRequest("/auth/reset-password", { method: "POST", body: { email, code, new_password } });
}

export type StoreSettings = { store_name: string; has_logo: boolean; logo_version: number; search_to_add_enabled: boolean; product_categories?: string[]; pending_logo_uri?: string | null };

export function getSettings() {
  return apiRequest<StoreSettings>("/settings");
}
export function updateSettingsRequest(store_name?: string, search_to_add_enabled?: boolean) {
  const body: { store_name?: string; search_to_add_enabled?: boolean } = {};
  if (store_name !== undefined) body.store_name = store_name;
  if (search_to_add_enabled !== undefined) body.search_to_add_enabled = search_to_add_enabled;
  return apiRequest<StoreSettings>("/settings", { method: "PUT", body });
}
export function logoUrl(version: number): string {
  return `${base()}/settings/logo?v=${version}`;
}
const PENDING_LOGO_KEY = "ssm.pending-logo.v1";

export async function uploadLogo(uri: string, name: string, type: string) {
  const queueLocal = async () => {
    await storage.setItem(PENDING_LOGO_KEY, { uri, name, type } as any);
    const old = queryClient.getQueryData<StoreSettings>(["settings"]) ?? { store_name: "Surgical Store", has_logo: false, logo_version: 0 };
    queryClient.setQueryData(["settings"], { ...old, has_logo: true, logo_version: Date.now(), pending_logo_uri: uri, pending: true });
    await persistLiveCache();
    return { ok: true, logo_version: Date.now(), queued: true };
  };

  const mode = await getConnectionMode();
  const state = await NetInfo.fetch();
  const reachable = !!(state.isConnected && state.isInternetReachable !== false);
  if (mode === "offline" || !reachable) return queueLocal();

  try {
    const result = await uploadLogoOnline(uri, name, type);
    const old = queryClient.getQueryData<StoreSettings>(["settings"]) ?? { store_name: "Surgical Store", has_logo: false, logo_version: 0 };
    queryClient.setQueryData(["settings"], { ...old, has_logo: true, logo_version: result.logo_version, pending_logo_uri: uri });
    await storage.removeItem(PENDING_LOGO_KEY);
    await persistLiveCache();
    return result;
  } catch (e) {
    if (e instanceof ApiError) throw e;
    return queueLocal();
  }
}

export async function flushOfflineLogo() {
  const pending = await storage.getItem<{ uri: string; name: string; type: string } | null>(PENDING_LOGO_KEY, null);
  if (!pending) return false;
  try {
    await uploadLogoOnline(pending.uri, pending.name, pending.type);
    await storage.removeItem(PENDING_LOGO_KEY);
    queryClient.setQueryData<StoreSettings>(["settings"], (old) => old ? { ...old, pending_logo_uri: null, has_logo: true } : old);
    await queryClient.invalidateQueries({ queryKey: ["settings"] });
    return true;
  } catch {
    return false;
  }
}

async function uploadLogoOnline(uri: string, name: string, type: string) {
  const form = new FormData();
  if (Platform.OS === "web") {
    const blob = await (await fetch(uri)).blob();
    form.append("file", blob, name);
  } else {
    form.append("file", { uri, name, type } as any);
  }
  const headers: Record<string, string> = {};
  if (authToken) headers.Authorization = `Bearer ${authToken}`;
  const res = await fetch(`${base()}/settings/logo`, { method: "POST", headers, body: form as any });
  if (!res.ok) throw new ApiError(await parseError(res), res.status);
  return (await res.json()) as { ok: boolean; logo_version: number };
}

export type Role = "admin" | "partner" | "cashier";

export type AppUser = {
  id: string;
  email: string;
  name: string;
  role: Role;
  disabled: boolean;
  pending?: boolean;
  created_at?: string;
};
