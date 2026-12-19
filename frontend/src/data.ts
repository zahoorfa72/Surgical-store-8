// React Query hooks + query keys for all backend collections.
// Offline-first reads: when the device is offline, never call fetch. Return
// the last persisted cache (or an empty safe value on a fresh install).

import { useQuery } from "@tanstack/react-query";
import NetInfo from "@react-native-community/netinfo";

import { apiRequest, getConnectionMode, getSettings, hasPendingWrites, StoreSettings } from "@/src/api";
import { queryClient } from "@/src/query-client";
import {
  Budget, CustomerBalanceTransfer, CustomerRow, DayClose, Expense, ExpenseBucket, Party, PartyType,
  Payment, Product, Purchase, ReportSummary, ReturnRecord, Sale, StockMovement, InventoryUsageRow,
} from "@/src/models";
import { AppUser } from "@/src/api";
import { notifyLowStock } from "@/src/low-stock-notifications";
import { storage } from "@/src/utils/storage";
import { getTrashEntries } from "@/src/trash";
import {
  dayCloseNetCollected, effectiveDiscountTotal, inventoryValue as inventoryValueOf,
  netProfitFromGross, partnerAllocationTotals, profitAfterPartnerAllocation,
  remainingBalanceFromReport, roundMoneyHalfUp, supplierPaymentsTotal, supplierRefundsTotal, unitsSoldNet,
} from "@/src/utils/report-math";

export const qk = {
  products: ["products"] as const,
  parties: (type?: PartyType) => ["parties", type ?? "all"] as const,
  sales: ["sales"] as const,
  sale: (id: string) => ["sale", id] as const,
  purchase: (id: string) => ["purchase", id] as const,
  expenses: (bucket?: ExpenseBucket) => ["expenses", bucket ?? "all"] as const,
  purchases: ["purchases"] as const,
  payments: (partyId?: string) => ["payments", partyId ?? "all"] as const,
  customerBalanceTransfers: ["customer-balance-transfers"] as const,
  stockMovements: (productId?: string) => ["stock-movements", productId ?? "all"] as const,
  budget: ["budget"] as const,
  returns: ["returns"] as const,
  purchaseReturns: ["purchase-returns"] as const,
  users: ["users"] as const,
  report: (range: string) => ["report", range] as const,
  customers: (range: string) => ["customers", range] as const,
  dayClose: (range: string) => ["day-close", range] as const,
  settings: ["settings"] as const,
  inventoryUsage: (range: string) => ["inventory-usage", range] as const,
};

async function online(): Promise<boolean> {
  const state = await NetInfo.fetch();
  return !!(state.isConnected && state.isInternetReachable !== false);
}

async function localOrFetch<T>(key: readonly unknown[], fetcher: () => Promise<T>, fallback: T): Promise<T> {
  if ((await getConnectionMode()) === "offline") {
    return (queryClient.getQueryData<T>(key) ?? fallback) as T;
  }
  if (!(await online())) return (queryClient.getQueryData<T>(key) ?? fallback) as T;
  // Never let a server refetch overwrite pending optimistic deltas: the
  // server does not have them yet, so its stock/balances/history would
  // erase unsynced sales, purchases and edits (and a Drive backup taken
  // in that window would store the inconsistent state). Serve the local
  // cache until the queues drain; sync then invalidates and refetches.
  const cached = queryClient.getQueryData<T>(key);
  if (cached !== undefined && await hasPendingWrites()) return cached;
  try {
    const fetched = await fetcher();
    // A write queued while the fetch was in flight must not be wiped by
    // the now-stale response either.
    if (cached !== undefined && await hasPendingWrites()) {
      return (queryClient.getQueryData<T>(key) ?? cached) as T;
    }
    return fetched;
  } catch {
    return (queryClient.getQueryData<T>(key) ?? fallback) as T;
  }
}

function startOfRange(range: string): Date | null {
  const now = new Date();
  if (range === "today" || range === "day") return new Date(now.getFullYear(), now.getMonth(), now.getDate());
  if (range === "month") return new Date(now.getFullYear(), now.getMonth(), 1);
  if (range === "year") return new Date(now.getFullYear(), 0, 1);
  if (range === "week") {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const day = d.getDay();
    const diff = day === 0 ? 6 : day - 1;
    d.setDate(d.getDate() - diff);
    return d;
  }
  return null;
}

function inRange(iso: string | undefined, range: string): boolean {
  // A dateless row belongs to all-time only. Counting it in every period
  // offline (old behaviour) disagreed with the backend, which excludes
  // rows with no date from day/week/month/year reports.
  if (!iso) return range === "all" || range === "custom";
  const start = startOfRange(range);
  if (!start) return true;
  const end = new Date(start);
  if (range === "today" || range === "day") end.setDate(end.getDate() + 1);
  else if (range === "week") end.setDate(end.getDate() + 7);
  else if (range === "month") end.setMonth(end.getMonth() + 1);
  else if (range === "year") end.setFullYear(end.getFullYear() + 1);
  const date = new Date(iso);
  return !Number.isNaN(date.getTime()) && date >= start && date < end;
}

function uniqueStockAdjustmentRows<T extends {
  id?: string;
  client_id?: string;
  product_id?: string;
  date?: string;
  delta?: number;
  reason?: string;
  loss_cost?: number;
  profit_value?: number;
  created_at?: string;
  edited_at?: string;
}>(rows: T[]): T[] {
  // Prefer the newest version of a record when server cache and local history
  // both contain it. This keeps an old cached adjustment from shadowing edits.
  const newestFirst = [...rows].sort((a, b) => {
    const time = (row: T) => new Date(row.edited_at || row.created_at || row.date || 0).getTime() || 0;
    return time(b) - time(a);
  });
  const result: T[] = [];
  const ids = new Set<string>();
  const clientIds = new Set<string>();
  const fallbackKeys = new Set<string>();
  for (const row of newestFirst) {
    const id = String(row.id || "");
    const clientId = String(row.client_id || "");
    const fallback = !id && !clientId
      ? [row.product_id, row.date, row.delta, row.reason, row.loss_cost ?? row.profit_value].join("|")
      : "";
    if ((id && ids.has(id)) || (clientId && clientIds.has(clientId)) || (fallback && fallbackKeys.has(fallback))) continue;
    result.push(row);
    if (id) ids.add(id);
    if (clientId) clientIds.add(clientId);
    if (fallback) fallbackKeys.add(fallback);
  }
  return result.reverse();
}

async function loadLocalStockAdjustments(): Promise<void> {
  const key = ["inventory-adjustments"] as const;
  const trashEntries = await getTrashEntries();
  const trashedAdjustmentRefs = new Set<string>();
  for (const entry of trashEntries) {
    if (entry.path !== "/inventory-adjustments") continue;
    for (const value of [entry.recordId, entry.record?.id, entry.record?.client_id]) {
      const ref = String(value ?? "");
      if (ref) trashedAdjustmentRefs.add(ref);
    }
  }
  const isActive = (row: any) => {
    if (!row || row.deleted === true) return false;
    return ![row.id, row.client_id].some((value) => {
      const ref = String(value ?? "");
      return !!ref && trashedAdjustmentRefs.has(ref);
    });
  };
  const cached = (queryClient.getQueryData<any[]>(key) ?? []).filter(isActive);
  const [lostRows, profitRows] = await Promise.all([
    storage.getItem<any[]>("ssm.lost-products.v1", []),
    storage.getItem<any[]>("ssm.profit-products.v1", []),
  ]);
  const activeLocalRows = [...(lostRows ?? []), ...(profitRows ?? [])].filter(isActive);
  queryClient.setQueryData(key, uniqueStockAdjustmentRows([...cached, ...activeLocalRows]));
}

function localReport(range: string): ReportSummary {
  const exactDate = range.startsWith("date:") ? range.slice(5) : null;
  const dateRange = range.startsWith("date-range:") ? range.slice(11).split(":") : null;
  const monthValue = range.startsWith("month:") ? range.slice(6) : null;
  const yearValue = range.startsWith("year:") ? range.slice(5) : null;
  const exactStart = exactDate ? new Date(exactDate + "T00:00:00") : null;
  const exactEnd = exactStart ? new Date(exactStart.getTime() + 86400000) : null;
  const fromStart = dateRange?.[0] ? new Date(dateRange[0] + "T00:00:00") : null;
  const toEnd = dateRange?.[1] ? new Date(new Date(dateRange[1] + "T00:00:00").getTime() + 86400000) : null;
  const monthStart = monthValue && /^\d{4}-\d{2}$/.test(monthValue) ? new Date(monthValue + "-01T00:00:00") : null;
  const monthEnd = monthStart ? new Date(monthStart.getFullYear(), monthStart.getMonth() + 1, 1) : null;
  const yearStart = yearValue && /^\d{4}$/.test(yearValue) ? new Date(yearValue + "-01-01T00:00:00") : null;
  const yearEnd = yearStart ? new Date(yearStart.getFullYear() + 1, 0, 1) : null;
  const matchesDate = (iso?: string) => {
    if (!iso) return false;
    // Date-only values (opening-budget / adjustment entries) are local
    // calendar days; new Date("2026-12-15") is UTC midnight and shifts
    // the entry a day in negative-offset timezones.
    const d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(iso) ? iso + "T00:00:00" : iso);
    if (exactStart) return d >= exactStart && d < exactEnd!;
    if (fromStart && toEnd) return d >= fromStart && d < toEnd;
    if (fromStart) return d >= fromStart;
    if (toEnd) return d < toEnd;
    if (monthStart && monthEnd) return d >= monthStart && d < monthEnd;
    if (yearStart && yearEnd) return d >= yearStart && d < yearEnd;
    return inRange(iso, range);
  };
  const customPeriod = !!(exactStart || fromStart || toEnd || (monthStart && monthEnd) || (yearStart && yearEnd));
  const active = <T extends { deleted?: boolean }>(rows: T[]) => rows.filter(r => (r as any).deleted !== true);
  const filterRows = <T extends { created_at?: string }>(rows: T[]) => active(rows).filter(r => customPeriod ? matchesDate(r.created_at) : inRange(r.created_at, range));
  const saleRows = active(queryClient.getQueryData<Sale[]>(qk.sales) ?? []);
  const sales = customPeriod
    ? saleRows.filter((sale) => matchesDate(sale.transaction_date || sale.created_at))
    : saleRows.filter((sale) => inRange(sale.transaction_date || sale.created_at, range));
  const purchaseRows = active(queryClient.getQueryData<Purchase[]>(qk.purchases) ?? []);
  const purchases = customPeriod
    ? purchaseRows.filter((purchase) => matchesDate(purchase.transaction_date || purchase.created_at))
    : purchaseRows.filter((purchase) => inRange(purchase.transaction_date || purchase.created_at, range));
  const returns = filterRows(queryClient.getQueryData<ReturnRecord[]>(qk.returns) ?? []);
  const purchaseReturns = filterRows(queryClient.getQueryData<any[]>(qk.purchaseReturns) ?? []);
  const expenseRows = active(queryClient.getQueryData<Expense[]>(qk.expenses(undefined)) ?? []);
  const expenses = customPeriod
    ? expenseRows.filter((expense) => matchesDate(expense.transaction_date || expense.created_at))
    : expenseRows.filter((expense) => inRange(expense.transaction_date || expense.created_at, range));
  const paymentRows = active(queryClient.getQueryData<Payment[]>(qk.payments()) ?? []);
  const payments = paymentRows.filter((p: any) => customPeriod ? matchesDate(p.transaction_date || p.created_at) : inRange(p.transaction_date || p.created_at, range));
  const products = active(queryClient.getQueryData<Product[]>(qk.products) ?? []);
  const budget = queryClient.getQueryData<Budget>(qk.budget) ?? { monthly_amount: 0, opening_amount: 0, opening_transactions: [], spent_this_month: 0 };
  const openingBudgetForRange = (budget.opening_transactions ?? []).filter((row) => {
    if ((row as any).deleted === true) return false;
    // Backend skips opening entries with no/invalid date in every range,
    // including all-time; counting them offline inflated Remaining
    // Balance by the full entry amount vs online.
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(row.date ?? ""))) return false;
    if (customPeriod) return matchesDate(row.date);
    if (range === "all" || range === "custom") return true;
    const start = startOfRange(range);
    if (!start) return true;
    const end = new Date(start);
    if (range === "today" || range === "day") end.setDate(end.getDate() + 1);
    else if (range === "week") end.setDate(end.getDate() + 7);
    else if (range === "month") end.setMonth(end.getMonth() + 1);
    else if (range === "year") end.setFullYear(end.getFullYear() + 1);
    const date = new Date(row.date + "T00:00:00");
    return date >= start && date < end;
  }).reduce((sum, row) => sum + Number(row.amount ?? 0), 0);

  const grossRevenue = sales.reduce((n, s) => n + Number(s.subtotal ?? s.total ?? 0), 0);
  const salesRevenue = sales.reduce((n, s) => n + Number(s.total ?? 0), 0);
  const returnsTotal = returns.reduce((n, r) => n + Number(r.refund_total ?? 0), 0);
  const periodAdjustments = uniqueStockAdjustmentRows(filterRows((queryClient.getQueryData<any[]>(["inventory-adjustments"]) ?? [])
    .filter((row) => row && row.deleted !== true)
    // Invalid adjustment date falls back to created_at, matching backend
    // local_business_date (was excluded from every offline period).
    .map((row) => ({ ...row, created_at: /^\d{4}-\d{2}-\d{2}$/.test(String(row.date ?? "")) ? String(row.date) + "T00:00:00" : row.created_at }))));
  // Match Sell exactly: use the stored profit on each sale and reverse
  // returned profit. This keeps offline Remaining Balance identical to Sell.
  // Partner allocations dated in the selected period cut that period's
  // Gross/Net Profit, matching the backend report (user, 2026-12-19).
  const partnerAllocations = active(queryClient.getQueryData<any[]>(["partner-transactions"]) ?? [])
    .filter((row) => row.kind === "profit_allocation")
    .filter((row) => {
      const raw = String(row.transaction_date || row.created_at || "");
      if (!raw) return range === "all" && !customPeriod;
      const iso = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw + "T00:00:00" : raw;
      return customPeriod ? matchesDate(iso) : inRange(iso, range);
    });
  const storedSaleProfit = sales.reduce((n, s) => n + Number(s.profit ?? 0), 0);
  const storedReturnProfit = returns.reduce((n, r) => n + Number(r.refund_profit ?? 0), 0);
  const grossProfitBeforeLostStock = storedSaleProfit - storedReturnProfit;
  // Lost/profit stock movements do not rewrite Gross Profit. Any admin-selected
  // effect is routed only through its explicitly selected Net Profit and/or
  // Remaining Balance adjustment fields below.
  const lostStockTransfers: any[] = [];
  const lostStockGrossProfitTransfer = 0;
  const allocationTotals = partnerAllocationTotals(partnerAllocations);
  const grossProfit = grossProfitBeforeLostStock - allocationTotals.gross;
  // None and Inventory only are strictly inventory quantity/value adjustments.
  // Do not add found-stock value to Net Profit or deduct lost-stock value from it.
  const automaticLostRows: any[] = [];
  const automaticProfitRows: any[] = [];
  const lostProductsNetProfitDeduction = automaticLostRows.reduce((sum, row) => sum + Math.max(0, Number(row.loss_cost ?? 0)), 0);
  const profitProductsNetProfitAddition = automaticProfitRows.reduce((sum, row) => sum + Math.max(0, Number(row.loss_cost ?? row.profit_value ?? 0)), 0);
  const stockAdjustmentDetail = (row: any, isLoss: boolean) => {
    const amount = Math.round(Math.max(0, Number(row.loss_cost ?? row.profit_value ?? 0)) * 100) / 100;
    const product = products.find((item) => item.id === String(row.product_id || ""));
    return {
      product_id: String(row.product_id || ""),
      product_name: product?.name ?? row.product_name ?? "Product",
      date: String(row.date || row.created_at || "").slice(0, 10),
      quantity: Math.abs(Number(row.delta ?? 0)),
      reason: String(row.reason || ""),
      purchase_cost: amount,
      net_profit_change: isLoss ? -amount : amount,
    };
  };
  const lostProductsNetProfitDetails = automaticLostRows.map((row) => stockAdjustmentDetail(row, true));
  const profitProductsNetProfitDetails = automaticProfitRows.map((row) => stockAdjustmentDetail(row, false));
  const cogsGoods = sales.reduce((n, s) => n + Number(s.cogs ?? 0), 0) - returns.reduce((n, r) => n + Number(r.refund_cogs ?? 0), 0);
  const cogsExpenses = expenses.filter(e => e.bucket === "cogs").reduce((n, e) => n + Number(e.amount ?? 0), 0);
  const personal = expenses.filter(e => e.bucket === "personal").reduce((n, e) => n + Number(e.amount ?? 0), 0);
  const operating = expenses.filter(e => e.bucket === "operating").reduce((n, e) => n + Number(e.amount ?? 0), 0);
  const lostProductsCost = periodAdjustments.filter((row) => row.adjustment_type === "lost_product").reduce((sum, row) => sum + Math.max(0, Number(row.loss_cost ?? 0)), 0);
  const profitProductsValue = periodAdjustments.filter((row) => row.adjustment_type === "profit_product").reduce((sum, row) => sum + Math.max(0, Number(row.loss_cost ?? row.profit_value ?? 0)), 0);
  // Route each field independently. Ignore stale values in the non-selected
  // destination on legacy rows so the offline result matches the server exactly.
  const netProfitAdjustment = periodAdjustments
    .filter((row) => ["net_profit", "both", "split_50_50", "net_profit_to_remaining_balance"].includes(String(row.accounting_target ?? "none")))
    .reduce((sum, row) => sum + Number(row.net_profit_adjustment ?? 0), 0);
  const remainingBalanceAdjustment = periodAdjustments
    .filter((row) => ["remaining_balance", "both", "split_50_50", "net_profit_to_remaining_balance"].includes(String(row.accounting_target ?? "none")))
    .reduce((sum, row) => sum + Number(row.remaining_balance_adjustment ?? 0), 0);
  const revenue = salesRevenue - returnsTotal;
  // Cash movement is the actual amount field only. Adjustment is a
  // non-cash settlement/discount and must not be counted as money in hand.
  const supplierPayments = supplierPaymentsTotal(payments as any);
  const customerReceipts = payments.filter(p => p.kind === "receive").reduce((n, p) => n + Number(p.amount ?? 0), 0);
  const supplierRefunds = supplierRefundsTotal(payments as any);
  const customerRefunds = payments.filter(p => p.kind === "customer_refund").reduce((n, p) => n + Number(p.amount ?? 0), 0);
  const purchaseGross = purchases.reduce((n, p) => n + Number(p.total ?? 0), 0);
  const purchaseReturnsTotal = purchaseReturns.reduce((n, r) => n + Number(r.refund_total ?? 0), 0);
  const purchaseTotal = purchaseGross - purchaseReturnsTotal;
  const inventoryValue = inventoryValueOf(products as any);

  return {
    range, revenue: roundMoneyHalfUp(revenue), gross_revenue: roundMoneyHalfUp(grossRevenue),
    discount_total: effectiveDiscountTotal(sales),
    returns_total: roundMoneyHalfUp(returnsTotal), returns_count: returns.length,
    cogs_goods: roundMoneyHalfUp(cogsGoods), cogs_expenses: roundMoneyHalfUp(cogsExpenses), cogs_total: roundMoneyHalfUp(cogsGoods + cogsExpenses),
    personal_expenses: roundMoneyHalfUp(personal), gross_profit: roundMoneyHalfUp(grossProfit),
    gross_profit_before_partner_allocation: roundMoneyHalfUp(grossProfitBeforeLostStock),
    net_profit_before_partner_allocation: netProfitFromGross({
      grossProfit: grossProfitBeforeLostStock, operatingExpenses: operating,
      personalExpenses: personal, lostDeduction: lostProductsNetProfitDeduction,
      profitAddition: profitProductsNetProfitAddition, netProfitAdjustment,
    }),
    partner_allocation_gross_profit: allocationTotals.gross,
    partner_allocation_net_profit: allocationTotals.net,
    partner_allocation_other: allocationTotals.other,
    partner_allocation_total: allocationTotals.total, gross_profit_before_lost_stock: grossProfitBeforeLostStock, lost_stock_gross_profit_transfer: lostStockGrossProfitTransfer, lost_stock_remaining_balance_addition: lostStockGrossProfitTransfer, lost_stock_transfers: lostStockTransfers, operating_expenses: roundMoneyHalfUp(operating), lost_products_cost: lostProductsCost, profit_products_value: profitProductsValue, lost_products_net_profit_deduction: lostProductsNetProfitDeduction, profit_products_net_profit_addition: profitProductsNetProfitAddition, lost_products_net_profit_details: lostProductsNetProfitDetails, profit_products_net_profit_details: profitProductsNetProfitDetails,
    total_expenses: roundMoneyHalfUp(cogsExpenses + operating + personal + lostProductsNetProfitDeduction),
    supplier_payments: roundMoneyHalfUp(supplierPayments), customer_receipts: roundMoneyHalfUp(customerReceipts),
    supplier_refunds: roundMoneyHalfUp(supplierRefunds), customer_refunds: roundMoneyHalfUp(customerRefunds),
    // Budget components of Remaining Balance, returned like the backend so
    // the Overview statement rows add up to the headline offline too.
    opening_purchase_budget: roundMoneyHalfUp(openingBudgetForRange),
    // Monthly expense budget removed from calculations (user, 2026-12-19);
    // stored monthly_amount ignored. Opening budget (Settings) only.
    monthly_expenses_budget: 0,
    net_profit_adjustment: roundMoneyHalfUp(netProfitAdjustment),
    remaining_balance_adjustment: roundMoneyHalfUp(remainingBalanceAdjustment),
    // Expense buckets mirror backend/finance_math.py exactly (online =
    // offline): COGS expenses route to Remaining Balance only; operating
    // and personal reduce Net Profit only. Operating is cut from Gross
    // Profit only (user, 2026-12-15), never from Remaining Balance.
    remaining_balance: remainingBalanceFromReport({
      // Pre-allocation Gross: allocation is a profit share, not cash in,
      // so it must not inflate Remaining Balance.
      // Backend rounds each component before the formula; passing
      // unrounded sums made offline headline differ from its own
      // displayed rows (and online) by a cent on sub-cent data.
      revenue: roundMoneyHalfUp(revenue),
      grossProfit: roundMoneyHalfUp(grossProfitBeforeLostStock),
      supplierPayments: roundMoneyHalfUp(supplierPayments),
      cogsExpenses: roundMoneyHalfUp(cogsExpenses),
      supplierRefunds: roundMoneyHalfUp(supplierRefunds),
      openingBudget: roundMoneyHalfUp(openingBudgetForRange),
      remainingBalanceAdjustment: roundMoneyHalfUp(remainingBalanceAdjustment),
    }),
    units_sold: unitsSoldNet(sales, returns),
    net_profit: profitAfterPartnerAllocation({
      grossProfitBeforeAllocation: grossProfitBeforeLostStock,
      operatingExpenses: operating, personalExpenses: personal,
      lostDeduction: lostProductsNetProfitDeduction,
      profitAddition: profitProductsNetProfitAddition,
      netProfitAdjustment, allocations: partnerAllocations,
    }).netProfit,
    transactions: sales.length, purchase_total: roundMoneyHalfUp(purchaseTotal), purchase_gross: roundMoneyHalfUp(purchaseGross), purchase_returns_total: roundMoneyHalfUp(purchaseReturnsTotal), inventory_value: inventoryValue,
    product_count: products.length,
    low_stock: products.filter(p => Number(p.quantity ?? 0) <= Number(p.low_stock_threshold ?? 0)),
  };
}

export function useProducts() {
  return useQuery({
    queryKey: qk.products,
    queryFn: async () => {
      const products = await localOrFetch(qk.products, () => apiRequest<Product[]>("/products"), []);
      void notifyLowStock(products).catch(() => {});
      return products;
    },
  });
}
export function useParties(type?: PartyType) {
  return useQuery({ queryKey: qk.parties(type), queryFn: () => localOrFetch(qk.parties(type), () => apiRequest<Party[]>(`/parties${type ? `?type=${type}` : ""}`), []) });
}
export function useSales() {
  return useQuery({ queryKey: qk.sales, queryFn: () => localOrFetch(qk.sales, () => apiRequest<Sale[]>("/sales"), []) });
}
export function useSale(id: string) {
  return useQuery({
    queryKey: qk.sale(id), enabled: !!id,
    queryFn: () => {
      if (id.startsWith("local-")) {
        const cached = queryClient.getQueryData<Sale>(qk.sale(id));
        if (cached) return Promise.resolve(cached);
      }
      return localOrFetch(qk.sale(id), () => apiRequest<Sale>(`/sales/${id}`), queryClient.getQueryData<Sale>(qk.sale(id)) as Sale);
    },
  });
}
export function useExpenses(bucket?: ExpenseBucket) {
  return useQuery({ queryKey: qk.expenses(bucket), queryFn: () => localOrFetch(qk.expenses(bucket), () => apiRequest<Expense[]>(`/expenses${bucket ? `?bucket=${bucket}` : ""}`), []) });
}
export function usePurchases() {
  return useQuery({ queryKey: qk.purchases, queryFn: () => localOrFetch(qk.purchases, () => apiRequest<Purchase[]>("/purchases"), []) });
}
export function usePurchase(id: string) {
  return useQuery({
    queryKey: qk.purchase(id), enabled: !!id,
    queryFn: () => localOrFetch(qk.purchase(id), () => apiRequest<Purchase>(`/purchases/${id}`), queryClient.getQueryData<Purchase[]>(qk.purchases)?.find((p: Purchase) => p.id === id) as Purchase),
  });
}
export function usePayments(partyId?: string) {
  return useQuery({ queryKey: qk.payments(partyId), queryFn: () => localOrFetch(qk.payments(partyId), () => apiRequest<Payment[]>(`/payments${partyId ? `?party_id=${partyId}` : ""}`), []) });
}
export function useCustomerBalanceTransfers() {
  return useQuery({
    queryKey: qk.customerBalanceTransfers,
    queryFn: () => localOrFetch(
      qk.customerBalanceTransfers,
      () => apiRequest<CustomerBalanceTransfer[]>("/customer-balance-transfers"),
      [],
    ),
  });
}
export function useStockMovements(productId?: string) {
  return useQuery({
    enabled: !!productId,
    queryKey: qk.stockMovements(productId),
    queryFn: () => localOrFetch(
      qk.stockMovements(productId),
      () => apiRequest<StockMovement[]>(`/stock-movements?product_id=${encodeURIComponent(productId || "")}`),
      [],
    ),
  });
}
export function useBudget() {
  return useQuery({ queryKey: qk.budget, queryFn: () => localOrFetch(qk.budget, () => apiRequest<Budget>("/budget"), { monthly_amount: 0, opening_amount: 0, opening_transactions: [], spent_this_month: 0 }) });
}
export function useUsers() {
  return useQuery({ queryKey: qk.users, queryFn: () => localOrFetch(qk.users, () => apiRequest<AppUser[]>("/users"), []) });
}
export function useReport(range: string, enabled = true) {
  const exactDate = range.startsWith("date:") ? range.slice(5) : null;
  const cacheRange = exactDate ? `date:${exactDate}` : range;
  return useQuery({ enabled, queryKey: qk.report(cacheRange), queryFn: async () => {
    if ((await getConnectionMode()) === "offline") {
      await loadLocalStockAdjustments();
      return localReport(range);
    }
    if (!(await online()) || await hasPendingWrites()) {
      // Pending writes are only in the local cache; a server report
      // would silently exclude them.
      await loadLocalStockAdjustments();
      return localReport(range);
    }
    try {
      const tzOffsetMinutes = new Date().getTimezoneOffset();
      const url = exactDate
        ? `/reports/summary?range=today&date=${encodeURIComponent(exactDate)}&tz_offset_minutes=${tzOffsetMinutes}`
        : `/reports/summary?range=${encodeURIComponent(range)}&tz_offset_minutes=${tzOffsetMinutes}`;
      return await apiRequest<ReportSummary>(url);
    } catch {
      await loadLocalStockAdjustments();
      return localReport(range);
    }
  }});
}
export function useCustomers(range: string) {
  return useQuery({
    queryKey: qk.customers(range),
    queryFn: () => {
      const tzOffsetMinutes = new Date().getTimezoneOffset();
      return localOrFetch(
        qk.customers(range),
        () => apiRequest<CustomerRow[]>(`/reports/customers?range=${encodeURIComponent(range)}&tz_offset_minutes=${tzOffsetMinutes}`),
        [],
      );
    },
  });
}
export function useReturns() {
  return useQuery({ queryKey: qk.returns, queryFn: () => localOrFetch(qk.returns, () => apiRequest<ReturnRecord[]>("/returns"), []) });
}
export function usePurchaseReturns() {
  return useQuery({ queryKey: qk.purchaseReturns, queryFn: () => localOrFetch(qk.purchaseReturns, () => apiRequest<any[]>("/purchase-returns"), []) });
}
function localDayClose(range: string, user: { id?: string; name?: string; role?: string } | null): DayClose {
  const sales = (queryClient.getQueryData<Sale[]>(qk.sales) ?? [])
    .filter((s) => inRange(s.transaction_date ?? s.created_at, range));
  const payments = (queryClient.getQueryData<Payment[]>(qk.payments()) ?? [])
    .filter((p) => inRange(p.created_at, range));
  const returns = (queryClient.getQueryData<ReturnRecord[]>(qk.returns) ?? [])
    .filter((r) => inRange(r.created_at, range));
  // Offline rows carry no cashier/user name; on a single device they belong
  // to the signed-in user. Named rows match by cashier id or user name.
  const mine = (cashierId?: string, name?: string) =>
    (!cashierId && !name) || cashierId === user?.id || (!!name && name === user?.name);
  const summarize = (saleRows: Sale[], paymentRows: Payment[], returnRows: ReturnRecord[]) => ({
    transactions: saleRows.length,
    units: unitsSoldNet(saleRows, returnRows),
    gross_sales: roundMoneyHalfUp(saleRows.reduce((n, s) => n + Number(s.total ?? 0), 0)),
    discount: effectiveDiscountTotal(saleRows),
    cash_sales: roundMoneyHalfUp(saleRows.filter((s) => !s.credit)
      .reduce((n, s) => n + Math.max(0, Number(s.amount_due ?? (Number(s.total ?? 0) - Number(s.credit_applied ?? 0)))), 0)),
    receipts: roundMoneyHalfUp(paymentRows.filter((p) => p.kind === "receive")
      .reduce((n, p) => n + Number(p.amount ?? 0), 0)),
    refunds: roundMoneyHalfUp(paymentRows.filter((p) => p.kind === "customer_refund")
      .reduce((n, p) => n + Number(p.amount ?? 0), 0)),
    net_collected: dayCloseNetCollected(saleRows, paymentRows),
  });
  const me = {
    user_name: user?.name ?? "", range,
    ...summarize(
      sales.filter((s) => mine((s as any).cashier_id, s.cashier_name)),
      payments.filter((p) => mine(undefined, p.user_name)),
      returns.filter((r) => mine(undefined, r.user_name)),
    ),
  };
  let byUser: DayClose["by_user"] = null;
  if (user?.role === "admin" || user?.role === "partner") {
    const names = new Set<string>([
      ...sales.map((s) => s.cashier_name || user?.name || "Unknown"),
      ...payments.map((p) => p.user_name || user?.name || "Unknown"),
    ]);
    byUser = [...names].map((name) => ({
      user_name: name,
      ...summarize(
        sales.filter((s) => (s.cashier_name || user?.name || "Unknown") === name),
        payments.filter((p) => (p.user_name || user?.name || "Unknown") === name),
        returns.filter((r) => (r.user_name || user?.name || "Unknown") === name),
      ),
    })).sort((a, b) => b.gross_sales - a.gross_sales);
  }
  return { me, by_user: byUser };
}

export function useDayClose(range: string) {
  return useQuery({ queryKey: qk.dayClose(range), queryFn: async () => {
    const user = await storage.getItem<any>("ssm.user", null).catch(() => null);
    if ((await getConnectionMode()) === "offline" || !(await online())) return localDayClose(range, user);
    try {
      const tzOffsetMinutes = new Date().getTimezoneOffset();
      return await apiRequest<DayClose>(`/reports/day-close?range=${range}&tz_offset_minutes=${tzOffsetMinutes}`);
    } catch {
      return localDayClose(range, user);
    }
  }});
}
export function useInventoryUsage(range: "month" | "year" | "all") {
  return useQuery({
    queryKey: qk.inventoryUsage(range),
    queryFn: async () => {
      const fallback = localInventoryUsage(range);
      if ((await getConnectionMode()) === "offline" || !(await online())) return fallback;
      try {
        const tzOffsetMinutes = new Date().getTimezoneOffset();
        return await apiRequest<InventoryUsageRow[]>(
          `/reports/inventory-usage?range=${range}&tz_offset_minutes=${tzOffsetMinutes}`,
        );
      } catch {
        return fallback;
      }
    },
  });
}

function localInventoryUsage(range: "month" | "year" | "all"): InventoryUsageRow[] {
  const now = new Date();
  const start = range === "month"
    ? new Date(now.getFullYear(), now.getMonth(), 1)
    : range === "year"
      ? new Date(now.getFullYear(), 0, 1)
      : null;
  const products = queryClient.getQueryData<Product[]>(qk.products) ?? [];
  const sales = queryClient.getQueryData<Sale[]>(qk.sales) ?? [];
  const returns = queryClient.getQueryData<ReturnRecord[]>(qk.returns) ?? [];
  const usage = new Map<string, { name: string; quantity: number }>();

  for (const product of products) {
    usage.set(product.id, { name: product.name, quantity: 0 });
  }
  for (const sale of sales) {
    const saleBusinessDate = sale.transaction_date
      ? new Date(sale.transaction_date + "T00:00:00")
      : new Date(sale.created_at);
    if (start && saleBusinessDate < start) continue;
    for (const item of sale.items ?? []) {
      const row = usage.get(item.product_id) ?? { name: item.name, quantity: 0 };
      row.quantity += Math.max(0, Number(item.quantity ?? 0));
      usage.set(item.product_id, row);
    }
  }
  for (const ret of returns) {
    if (start && new Date(ret.created_at) < start) continue;
    for (const item of ret.items ?? []) {
      const row = usage.get(item.product_id) ?? { name: item.name, quantity: 0 };
      row.quantity -= Math.max(0, Number(item.quantity ?? 0));
      usage.set(item.product_id, row);
    }
  }

  const rows = Array.from(usage.entries()).map(([product_id, value]) => ({
    product_id,
    name: value.name,
    quantity: Math.max(0, Math.floor(value.quantity)),
    rank: 0,
    level: "Low" as const,
  }));
  const active = rows.filter(row => row.quantity > 0);
  const average = active.length
    ? active.reduce((sum, row) => sum + row.quantity, 0) / active.length
    : 0;
  rows.sort((a, b) => b.quantity - a.quantity || a.name.localeCompare(b.name));
  return rows.map((row, index) => ({
    ...row,
    rank: index + 1,
    level: row.quantity <= 0
      ? "Low"
      : average > 0 && row.quantity >= average * 1.5
        ? "High"
        : average > 0 && row.quantity <= average * 0.5
          ? "Low"
          : "Medium",
  }));
}

export function useSettings() {
  return useQuery({ queryKey: qk.settings, queryFn: () => localOrFetch(qk.settings, () => getSettings(), { store_name: "Surgical Store", has_logo: false, logo_version: 0, search_to_add_enabled: true }) });
}
export type { StoreSettings };
