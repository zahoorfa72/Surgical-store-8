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
  dedupeRows, num, saleProfit, returnProfit, isSupplierPayment, isSupplierRefund, openingBudgetMovement,
  activeUniqueRows, businessDay, uniqueAdjustmentRows, validIsoDay, expenseBucket, zeroCostAudit,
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
  // Valid calendar date only; invalid transaction_date falls back to
  // created_at like backend local_business_date (2026-13-01 must not
  // vanish offline while online counts it in December).
  const validDay = (value: unknown): Date | null => {
    const raw = String(value ?? "").slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return null;
    const d = new Date(raw + "T00:00:00");
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === raw || (!Number.isNaN(d.getTime()) && `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}-${String(d.getDate()).padStart(2,"0")}` === raw) ? d : null;
  };
  const rowDay = (row: any, ...keys: string[]): Date | null => {
    for (const key of keys) {
      if (key === "created_at") continue;
      const d = validDay(row?.[key]);
      if (d) return d;
    }
    const created = row?.created_at ? new Date(row.created_at) : null;
    return created && !Number.isNaN(created.getTime()) ? new Date(created.getFullYear(), created.getMonth(), created.getDate()) : null;
  };
  const periodStart: Date | null = exactStart || fromStart || monthStart || yearStart || startOfRange(range);
  const periodEnd: Date | null = exactEnd || toEnd || monthEnd || yearEnd || (periodStart ? (() => { const e = new Date(periodStart); if (range === "today" || range === "day") e.setDate(e.getDate()+1); else if (range === "week") e.setDate(e.getDate()+7); else if (range === "month") e.setMonth(e.getMonth()+1); else if (range === "year") e.setFullYear(e.getFullYear()+1); else return null; return e; })() : null);
  const inPeriodDay = (d: Date | null) => {
    if (!periodStart && !periodEnd) return true;
    if (!d) return false;
    return (!periodStart || d >= periodStart) && (!periodEnd || d < periodEnd);
  };
  const active = (rows: any[]): any[] => (rows ?? []).filter(r => r?.deleted !== true);
  const filterRows = (rows: any[]): any[] => active(rows).filter(r => inPeriodDay(rowDay(r, "created_at")));
  const saleRows = dedupeRows(active(queryClient.getQueryData<Sale[]>(qk.sales) ?? []) as any[]);
  const sales = saleRows.filter((sale: any) => inPeriodDay(rowDay(sale, "transaction_date")));
  const purchaseRows = dedupeRows(active(queryClient.getQueryData<Purchase[]>(qk.purchases) ?? []) as any[]);
  const purchases = purchaseRows.filter((purchase: any) => inPeriodDay(rowDay(purchase, "transaction_date")));
  const returnRowsAll = dedupeRows(active(queryClient.getQueryData<ReturnRecord[]>(qk.returns) ?? []) as any[]);
  const returns = returnRowsAll.filter((r: any) => inPeriodDay(rowDay(r, "created_at")));
  const purchaseReturnRows = activeUniqueRows(queryClient.getQueryData<any[]>(qk.purchaseReturns) ?? []);
  const purchaseReturns = purchaseReturnRows.filter((r: any) => inPeriodDay(rowDay(r, "created_at")));
  const expenseRows = dedupeRows(active(queryClient.getQueryData<Expense[]>(qk.expenses(undefined)) ?? []) as any[]);
  const expenses = expenseRows.filter((expense: any) => inPeriodDay(rowDay(expense, "transaction_date")));
  // Dedupe payments before period filtering (same as backend).
  const paymentRows = dedupeRows(active(queryClient.getQueryData<Payment[]>(qk.payments()) ?? []) as any[]);
  const payments = paymentRows.filter((p: any) => inPeriodDay(rowDay(p, "transaction_date")));
  const products = activeUniqueRows(queryClient.getQueryData<Product[]>(qk.products) ?? []);
  const budget = queryClient.getQueryData<Budget>(qk.budget) ?? { monthly_amount: 0, opening_amount: 0, opening_transactions: [], spent_this_month: 0 };
  // Opening budget counts only once and remains permanent (user,
  // 2026-12-20): In only in its transaction period, opening carry in
  // every later period; delete/add/edit move it exactly once; legacy
  // singleton only when no ledger row ever existed (deleted last entry
  // must not resurrect it, ledger + Settings total never double).
  const openingDay = (row: any) => validDay(row.date) || rowDay(row, "created_at");
  const isoDay = (d: Date | null) => d ? `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}-${String(d.getDate()).padStart(2,"0")}` : null;
  const openingMovement = openingBudgetMovement(
    ((budget.opening_transactions ?? []) as any[]).map((row: any) => ({ ...row, date: isoDay(openingDay(row)) })),
    num((budget as any).opening_amount),
    isoDay(periodStart),
    isoDay(periodEnd),
  );
  const openingRows = openingMovement.activeRows as any[];
  const openingBudgetForRange = openingMovement.inPeriod;

  const grossRevenue = sales.reduce((n, s) => n + num(s.subtotal ?? s.total ?? 0), 0);
  const salesRevenue = sales.reduce((n, s) => n + num(s.total ?? 0), 0);
  const returnsTotal = returns.reduce((n, r) => n + num(r.refund_total ?? 0), 0);
  const allAdjustmentRows = uniqueAdjustmentRows(queryClient.getQueryData<any[]>(["inventory-adjustments"]) ?? []);
  const periodAdjustments = allAdjustmentRows.filter((row: any) => inPeriodDay(validDay(row.date) || rowDay(row, "created_at")));
  // Match Sell exactly: use the stored profit on each sale and reverse
  // returned profit. This keeps offline Remaining Balance identical to Sell.
  // Partner allocations dated in the selected period cut that period's
  // Gross/Net Profit, matching the backend report (user, 2026-12-19).
  const partnerAllocations = activeUniqueRows(queryClient.getQueryData<any[]>(["partner-transactions"]) ?? [])
    .filter((row: any) => row.kind === "profit_allocation")
    .filter((row) => {
      const raw = String(row.transaction_date || row.created_at || "");
      if (!raw) return range === "all" && !customPeriod;
      const iso = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw + "T00:00:00" : raw;
      return customPeriod ? matchesDate(iso) : inRange(iso, range);
    });
  const storedSaleProfit = sales.reduce((n: number, s: any) => n + saleProfit(s), 0);
  const storedReturnProfit = returns.reduce((n: number, r: any) => n + returnProfit(r), 0);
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
  const lostProductsNetProfitDeduction = automaticLostRows.reduce((sum, row) => sum + Math.max(0, num(row.loss_cost ?? 0)), 0);
  const profitProductsNetProfitAddition = automaticProfitRows.reduce((sum, row) => sum + Math.max(0, num(row.loss_cost ?? row.profit_value ?? 0)), 0);
  const stockAdjustmentDetail = (row: any, isLoss: boolean) => {
    const amount = roundMoneyHalfUp(Math.max(0, num(row.loss_cost ?? row.profit_value ?? 0)));
    const product = products.find((item) => item.id === String(row.product_id || ""));
    return {
      product_id: String(row.product_id || ""),
      product_name: product?.name ?? row.product_name ?? "Product",
      date: String(row.date || row.created_at || "").slice(0, 10),
      quantity: Math.abs(num(row.delta ?? 0)),
      reason: String(row.reason || ""),
      purchase_cost: amount,
      net_profit_change: isLoss ? -amount : amount,
    };
  };
  const lostProductsNetProfitDetails = automaticLostRows.map((row) => stockAdjustmentDetail(row, true));
  const profitProductsNetProfitDetails = automaticProfitRows.map((row) => stockAdjustmentDetail(row, false));
  const cogsGoods = sales.reduce((n, s) => n + num(s.cogs ?? 0), 0) - returns.reduce((n, r) => n + num(r.refund_cogs ?? 0), 0);
  const cogsExpenses = expenses.filter(e => expenseBucket(e) === "cogs").reduce((n, e) => n + num(e.amount ?? 0), 0);
  const personal = expenses.filter(e => expenseBucket(e) === "personal").reduce((n, e) => n + num(e.amount ?? 0), 0);
  const operating = expenses.filter(e => expenseBucket(e) === "operating").reduce((n, e) => n + num(e.amount ?? 0), 0);
  const lostProductsCost = periodAdjustments.filter((row) => row.adjustment_type === "lost_product").reduce((sum, row) => sum + Math.max(0, num(row.loss_cost ?? 0)), 0);
  const profitProductsValue = periodAdjustments.filter((row) => row.adjustment_type === "profit_product").reduce((sum, row) => sum + Math.max(0, num(row.loss_cost ?? row.profit_value ?? 0)), 0);
  // Route each field independently. Ignore stale values in the non-selected
  // destination on legacy rows so the offline result matches the server exactly.
  const netProfitAdjustment = periodAdjustments
    .filter((row) => ["net_profit", "both", "split_50_50", "net_profit_to_remaining_balance"].includes(String(row.accounting_target ?? "none")))
    .reduce((sum, row) => sum + num(row.net_profit_adjustment ?? 0), 0);
  const remainingBalanceAdjustment = periodAdjustments
    .filter((row) => ["remaining_balance", "both", "split_50_50", "net_profit_to_remaining_balance"].includes(String(row.accounting_target ?? "none")))
    .reduce((sum, row) => sum + num(row.remaining_balance_adjustment ?? 0), 0);
  const revenue = salesRevenue - returnsTotal;
  // Cash movement is the actual amount field only. Adjustment is a
  // non-cash settlement/discount and must not be counted as money in hand.
  const supplierPayments = supplierPaymentsTotal(payments as any);
  const customerReceipts = payments.filter(p => p.kind === "receive").reduce((n, p) => n + num(p.amount ?? 0), 0);
  const supplierRefunds = supplierRefundsTotal(payments as any);
  const customerRefunds = payments.filter(p => p.kind === "customer_refund").reduce((n, p) => n + num(p.amount ?? 0), 0);
  const purchaseGross = purchases.reduce((n, p) => n + num(p.total ?? 0), 0);
  const purchaseReturnsTotal = purchaseReturns.reduce((n, r) => n + num(r.refund_total ?? 0), 0);
  const purchaseTotal = purchaseGross - purchaseReturnsTotal;
  const inventoryValue = inventoryValueOf(products as any);

  // Selected-date closing Remaining Balance: opening carry + period
  // In - period Out. In = Total Sell - Gross Profit before partner
  // allocation (user correction 2026-12-20, NOT direct revenue) +
  // refunds + opening + positive adjustment. Customer receipts are
  // collection info, not double-counted.
  const rbMovement = (rows: { sales: any[]; returns: any[]; expenses: any[]; payments: any[]; adjustments: any[]; opening: number }) => {
    const inn = rows.sales.reduce((n, r) => n + num(r.total) - saleProfit(r), 0)
      - rows.returns.reduce((n, r) => n + num(r.refund_total) - returnProfit(r), 0)
      + supplierRefundsTotal(rows.payments as any) + rows.opening
      + rows.adjustments.filter((r) => ["remaining_balance","both","split_50_50","net_profit_to_remaining_balance"].includes(String(r.accounting_target ?? "none"))).reduce((n, r) => n + Math.max(0, num(r.remaining_balance_adjustment)), 0);
    const out = supplierPaymentsTotal(rows.payments as any)
      + rows.expenses.filter((e) => expenseBucket(e) === "cogs").reduce((n, e) => n + num(e.amount), 0)
      + rows.adjustments.filter((r) => ["remaining_balance","both","split_50_50","net_profit_to_remaining_balance"].includes(String(r.accounting_target ?? "none"))).reduce((n, r) => n + Math.max(0, -num(r.remaining_balance_adjustment)), 0);
    return { income_in: roundMoneyHalfUp(inn), income_out: roundMoneyHalfUp(out), net: roundMoneyHalfUp(inn - out) };
  };
  const beforePeriod = (d: Date | null) => !!periodStart && (!d || d < periodStart);
  const openingBefore = openingMovement.carryBefore;
  const rbOpeningCarry = periodStart ? rbMovement({
    sales: saleRows.filter((r: any) => beforePeriod(rowDay(r, "transaction_date"))),
    returns: returnRowsAll.filter((r: any) => beforePeriod(rowDay(r, "created_at"))),
    expenses: expenseRows.filter((r: any) => beforePeriod(rowDay(r, "transaction_date"))),
    payments: paymentRows.filter((r: any) => beforePeriod(rowDay(r, "transaction_date"))),
    adjustments: allAdjustmentRows.filter((r: any) => beforePeriod(validDay(r.date) || rowDay(r, "created_at"))),
    opening: openingBefore,
  }).net : 0;
  const periodMovement = rbMovement({ sales, returns, expenses, payments, adjustments: periodAdjustments, opening: openingBudgetForRange });
  const incomeIn = periodMovement.income_in;
  const incomeOut = periodMovement.income_out;
  const closingRemainingBalance = roundMoneyHalfUp(rbOpeningCarry + periodMovement.net);
  // Date-by-date + monthly comparison rows for selected period.
  const dailyMap = new Map<string, { date: string; income_in: number; income_out: number }>();
  const addDay = (d: Date | null, inn = 0, out = 0) => {
    const key = d ? `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}-${String(d.getDate()).padStart(2,"0")}` : "No date";
    const row = dailyMap.get(key) ?? { date: key, income_in: 0, income_out: 0 };
    row.income_in += inn; row.income_out += out; dailyMap.set(key, row);
  };
  sales.forEach((r: any) => addDay(rowDay(r, "transaction_date"), num(r.total) - saleProfit(r)));
  returns.forEach((r: any) => addDay(rowDay(r, "created_at"), -(num(r.refund_total) - returnProfit(r))));
  payments.forEach((r: any) => { if (isSupplierPayment(r)) addDay(rowDay(r, "transaction_date"), 0, num(r.amount)); else if (isSupplierRefund(r)) addDay(rowDay(r, "transaction_date"), num(r.amount)); });
  expenses.filter((e: any) => expenseBucket(e) === "cogs").forEach((r: any) => addDay(rowDay(r, "transaction_date"), 0, num(r.amount)));
  // Daily/monthly: opening is In only on its transaction date (later
  // months show it in closing carry, never as In again). Legacy
  // singleton has no transaction date: No-date row, counted once.
  (openingMovement.inPeriodRows as any[]).forEach((r: any) => addDay(r.date ? new Date(r.date + "T00:00:00") : null, num(r.amount)));
  if (openingMovement.legacyCounted && openingMovement.inPeriod) addDay(null, num((budget as any).opening_amount));
  periodAdjustments.filter((r: any) => ["remaining_balance","both","split_50_50","net_profit_to_remaining_balance"].includes(String(r.accounting_target ?? "none"))).forEach((r: any) => { const adj = num(r.remaining_balance_adjustment); addDay(validDay(r.date) || rowDay(r, "created_at"), Math.max(0, adj), Math.max(0, -adj)); });
  let runningBalance = rbOpeningCarry;
  const rbDaily = [...dailyMap.values()].sort((a, b) => (a.date === "No date" ? -1 : b.date === "No date" ? 1 : a.date.localeCompare(b.date))).map((row) => {
    const net = roundMoneyHalfUp(row.income_in - row.income_out);
    runningBalance = roundMoneyHalfUp(runningBalance + net);
    return { date: row.date, income_in: roundMoneyHalfUp(row.income_in), income_out: roundMoneyHalfUp(row.income_out), net, closing_balance: runningBalance };
  });
  const monthlyMap = new Map<string, any>();
  rbDaily.forEach((row) => {
    const key = row.date === "No date" ? "No date" : row.date.slice(0, 7);
    const m = monthlyMap.get(key) ?? { month: key, income_in: 0, income_out: 0, net: 0, closing_balance: row.closing_balance };
    m.income_in += row.income_in; m.income_out += row.income_out; m.net += row.net; m.closing_balance = row.closing_balance;
    monthlyMap.set(key, m);
  });
  const rbMonthly = [...monthlyMap.values()].map((m) => ({ month: m.month, income_in: roundMoneyHalfUp(m.income_in), income_out: roundMoneyHalfUp(m.income_out), net: roundMoneyHalfUp(m.net), closing_balance: m.closing_balance }));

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
    remaining_balance: closingRemainingBalance,
    remaining_balance_opening_carry: rbOpeningCarry,
    income_in: incomeIn,
    income_out: incomeOut,
    sales_income: roundMoneyHalfUp(revenue - grossProfitBeforeLostStock),
    total_sell: roundMoneyHalfUp(revenue),
    total_sell_minus_gross_profit_before_partner_allocation: roundMoneyHalfUp(revenue - grossProfitBeforeLostStock),
    rb_daily: rbDaily,
    rb_monthly: rbMonthly,
    units_sold: unitsSoldNet(sales, returns),
    net_profit: profitAfterPartnerAllocation({
      grossProfitBeforeAllocation: grossProfitBeforeLostStock,
      operatingExpenses: operating, personalExpenses: personal,
      lostDeduction: lostProductsNetProfitDeduction,
      profitAddition: profitProductsNetProfitAddition,
      netProfitAdjustment, allocations: partnerAllocations,
    }).netProfit,
    transactions: sales.length, purchase_total: roundMoneyHalfUp(purchaseTotal), purchase_gross: roundMoneyHalfUp(purchaseGross), purchase_returns_total: roundMoneyHalfUp(purchaseReturnsTotal), inventory_value: inventoryValue,
    ...zeroCostAudit(sales as any, products as any),
    product_count: products.length,
    low_stock: products.filter(p => num(p.quantity ?? 0) <= num(p.low_stock_threshold ?? 0)),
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
async function loadReportCaches(): Promise<void> {
  // Reports/Offline Tools may open before Overview ever loaded the
  // ledgers localReport sums; missing cache silently dropped opening
  // budget / supplier payments / adjustments offline. Fill missing
  // caches only (localOrFetch never overwrites pending optimistic data).
  const jobs: Array<[readonly unknown[], string, any]> = [
    [qk.sales, "/sales", []], [qk.purchases, "/purchases", []],
    [qk.returns, "/returns", []], [qk.purchaseReturns, "/purchase-returns", []],
    [qk.expenses(undefined), "/expenses", []], [qk.payments(), "/payments", []],
    [qk.products, "/products", []],
    [qk.budget, "/budget", { monthly_amount: 0, opening_amount: 0, opening_transactions: [], spent_this_month: 0 }],
    [["partner-transactions"], "/partner-transactions", []],
  ];
  await Promise.all(jobs.map(async ([key, path, fallback]) => {
    if (queryClient.getQueryData(key as any) !== undefined) return;
    try {
      const value = await localOrFetch(key as any, () => apiRequest<any>(path), fallback);
      if (queryClient.getQueryData(key as any) === undefined) queryClient.setQueryData(key as any, value);
    } catch { /* offline fresh install: localReport uses what exists */ }
  }));
  await loadLocalStockAdjustments();
}

export function useReport(range: string, enabled = true) {
  const exactDate = range.startsWith("date:") ? range.slice(5) : null;
  const cacheRange = exactDate ? `date:${exactDate}` : range;
  // staleTime 0: a cached period report must never be shown after a
  // supplier payment / period switch (30s default made Remaining
  // Balance look unchanged in every period).
  return useQuery({ enabled, staleTime: 0, queryKey: qk.report(cacheRange), queryFn: async () => {
    if ((await getConnectionMode()) === "offline") {
      await loadReportCaches();
      return localReport(range);
    }
    if (!(await online()) || await hasPendingWrites()) {
      // Pending writes are only in the local cache; a server report
      // would silently exclude them.
      await loadReportCaches();
      return localReport(range);
    }
    try {
      const tzOffsetMinutes = new Date().getTimezoneOffset();
      const url = exactDate
        ? `/reports/summary?range=today&date=${encodeURIComponent(exactDate)}&tz_offset_minutes=${tzOffsetMinutes}`
        : `/reports/summary?range=${encodeURIComponent(range)}&tz_offset_minutes=${tzOffsetMinutes}`;
      return await apiRequest<ReportSummary>(url);
    } catch {
      await loadReportCaches();
      return localReport(range);
    }
  }});
}
function localCustomers(range: string): CustomerRow[] {
  const sales = activeUniqueRows(queryClient.getQueryData<Sale[]>(qk.sales) ?? [])
    .filter((r: any) => { const d = businessDay(r, "transaction_date"); return d ? inRange(d + "T12:00:00", range) : range === "all"; });
  const returns = activeUniqueRows(queryClient.getQueryData<ReturnRecord[]>(qk.returns) ?? [])
    .filter((r: any) => { const d = businessDay(r, "created_at"); return d ? inRange(d + "T12:00:00", range) : range === "all"; });
  const agg = new Map<string, any>();
  for (const sale of sales as any[]) {
    const key = sale.customer_id || "walkin";
    const row = agg.get(key) ?? { customer_id: sale.customer_id, name: sale.customer_name || "Walk-in", orders: 0, total: 0, units: 0 };
    row.orders += 1; row.total += num(sale.total);
    row.units += (sale.items ?? []).reduce((n: number, i: any) => n + num(i.quantity), 0);
    agg.set(key, row);
  }
  for (const ret of returns as any[]) {
    const key = ret.customer_id || "walkin";
    const row = agg.get(key) ?? { customer_id: ret.customer_id, name: ret.customer_name || "Walk-in", orders: 0, total: 0, units: 0 };
    row.total -= num(ret.refund_total);
    row.units -= (ret.items ?? []).reduce((n: number, i: any) => n + num(i.quantity), 0);
    agg.set(key, row);
  }
  return [...agg.values()].map((r) => ({ ...r, total: roundMoneyHalfUp(r.total), units: Math.round(r.units * 1e8) / 1e8 }))
    .sort((a, b) => b.total - a.total);
}
export function useCustomers(range: string) {
  return useQuery({
    queryKey: qk.customers(range), staleTime: 0,
    queryFn: async () => {
      if ((await getConnectionMode()) === "offline" || !(await online()) || await hasPendingWrites()) {
        await loadReportCaches(); return localCustomers(range);
      }
      try {
        const tzOffsetMinutes = new Date().getTimezoneOffset();
        return await apiRequest<CustomerRow[]>(`/reports/customers?range=${encodeURIComponent(range)}&tz_offset_minutes=${tzOffsetMinutes}`);
      } catch { await loadReportCaches(); return localCustomers(range); }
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
  const inDayRange = (row: any, key: string) => { const d = businessDay(row, key); return d ? inRange(d + "T12:00:00", range) : range === "all"; };
  const sales = activeUniqueRows(queryClient.getQueryData<Sale[]>(qk.sales) ?? [])
    .filter((s: any) => inDayRange(s, "transaction_date")) as Sale[];
  const payments = activeUniqueRows(queryClient.getQueryData<Payment[]>(qk.payments()) ?? [])
    .filter((p: any) => inDayRange(p, "transaction_date")) as Payment[];
  const returns = activeUniqueRows(queryClient.getQueryData<ReturnRecord[]>(qk.returns) ?? [])
    .filter((r: any) => inDayRange(r, "created_at")) as ReturnRecord[];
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
      payments.filter((p: any) => mine(p.user_id, p.user_name)),
      returns.filter((r: any) => mine(r.user_id, r.user_name)),
    ),
  };
  let byUser: DayClose["by_user"] = null;
  if (user?.role === "admin" || user?.role === "partner") {
    const groups = new Map<string, any>();
    const group = (id: any, name: any) => {
      const key = id ? `id:${id}` : `name:${name || user?.name || "Unknown"}`;
      const g = groups.get(key) ?? { user_name: name || user?.name || "Unknown", sales: [], payments: [], returns: [] };
      groups.set(key, g); return g;
    };
    sales.forEach((r: any) => group(r.cashier_id || r.user_id, r.cashier_name || r.user_name).sales.push(r));
    payments.filter((p) => p.kind === "receive" || p.kind === "customer_refund")
      .forEach((r: any) => group(r.user_id, r.user_name).payments.push(r));
    returns.forEach((r: any) => group(r.user_id, r.user_name).returns.push(r));
    byUser = [...groups.values()].map((g) => ({
      user_name: g.user_name, ...summarize(g.sales, g.payments, g.returns),
    })).sort((a, b) => b.gross_sales - a.gross_sales);
  }
  return { me, by_user: byUser };
}

export function useDayClose(range: string) {
  return useQuery({ queryKey: qk.dayClose(range), queryFn: async () => {
    const user = await storage.getItem<any>("ssm.user", null).catch(() => null);
    if ((await getConnectionMode()) === "offline" || !(await online()) || await hasPendingWrites()) {
      await loadReportCaches(); return localDayClose(range, user);
    }
    try {
      const tzOffsetMinutes = new Date().getTimezoneOffset();
      return await apiRequest<DayClose>(`/reports/day-close?range=${range}&tz_offset_minutes=${tzOffsetMinutes}`);
    } catch {
      await loadReportCaches(); return localDayClose(range, user);
    }
  }});
}
export function useInventoryUsage(range: "month" | "year" | "all") {
  return useQuery({
    queryKey: qk.inventoryUsage(range),
    queryFn: async () => {
      if ((await getConnectionMode()) === "offline" || !(await online()) || await hasPendingWrites()) {
        await loadReportCaches(); return localInventoryUsage(range);
      }
      try {
        const tzOffsetMinutes = new Date().getTimezoneOffset();
        return await apiRequest<InventoryUsageRow[]>(
          `/reports/inventory-usage?range=${range}&tz_offset_minutes=${tzOffsetMinutes}`,
        );
      } catch {
        await loadReportCaches(); return localInventoryUsage(range);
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
  const end = range === "month" && start ? new Date(start.getFullYear(), start.getMonth() + 1, 1)
    : range === "year" && start ? new Date(start.getFullYear() + 1, 0, 1) : null;
  const products = activeUniqueRows(queryClient.getQueryData<Product[]>(qk.products) ?? []);
  const sales = activeUniqueRows(queryClient.getQueryData<Sale[]>(qk.sales) ?? []);
  const returns = activeUniqueRows(queryClient.getQueryData<ReturnRecord[]>(qk.returns) ?? []);
  const usage = new Map<string, { name: string; quantity: number }>();

  for (const product of products) {
    usage.set(product.id, { name: product.name, quantity: 0 });
  }
  for (const sale of sales as any[]) {
    const day = businessDay(sale, "transaction_date");
    if ((start || end) && !day) continue;
    const saleBusinessDate = day ? new Date(day + "T12:00:00") : null;
    if (start && saleBusinessDate && saleBusinessDate < start) continue;
    if (end && saleBusinessDate && saleBusinessDate >= end) continue;
    for (const item of sale.items ?? []) {
      const row = usage.get(item.product_id) ?? { name: item.name, quantity: 0 };
      row.quantity += Math.max(0, Number(item.quantity ?? 0));
      usage.set(item.product_id, row);
    }
  }
  for (const ret of returns as any[]) {
    const day = businessDay(ret, "created_at");
    if ((start || end) && !day) continue;
    const d = day ? new Date(day + "T12:00:00") : null;
    if (start && d && d < start) continue;
    if (end && d && d >= end) continue;
    for (const item of ret.items ?? []) {
      const row = usage.get(item.product_id) ?? { name: item.name, quantity: 0 };
      row.quantity -= Math.max(0, Number(item.quantity ?? 0));
      usage.set(item.product_id, row);
    }
  }

  const rows = Array.from(usage.entries()).map(([product_id, value]) => ({
    product_id,
    name: value.name,
    quantity: Math.max(0, Math.round(value.quantity * 1e8) / 1e8),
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
