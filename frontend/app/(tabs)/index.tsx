import { useCallback, useEffect, useRef, useState } from "react";
import { AppState } from "react-native";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Modal, Pressable, RefreshControl, ScrollView, Text, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useFocusEffect, useRouter } from "expo-router";
import { MaterialDesignIcons } from "@react-native-vector-icons/material-design-icons";
import { getAppNotifications } from "@/src/notification-center";
import { notifyLowStock } from "@/src/low-stock-notifications";

import { useAuth } from "@/src/auth";
import { apiRequest } from "@/src/api";
import { useDayClose, useReport, useSales, usePurchases, usePayments, useExpenses, useReturns, useProducts, useBudget } from "@/src/data";
import { Badge, Card, ChipRow, IconButton, Loader, ScreenHeader, StatTile, money } from "@/src/ui";
import { makeStyles, useTheme } from "@/src/theme";
import { useFakeFinanceDisplay, fakeDisplayAmount, fakeReportRevenue, fakeReportProfit, fakeReportNetProfit, getFinanceDetailDrilldown, setFakeFinanceDisplay, notifyFakeFinanceDisplay } from "@/src/utils/finance-display";
import { useProfitVisibility, updateProfitVisibilityCache } from "@/src/security/finance-security";
import { ProfitVisibilityToggle } from "@/src/components/profit-visibility-toggle";
import { activeUniqueRows, businessDay, isSupplierPayment, isSupplierRefund, returnProfit, saleProfit, supplierPaymentsTotal, supplierRefundsTotal, openingBudgetMovement, uniqueAdjustmentRows, expenseBucket } from "@/src/utils/report-math";

const displayFinanceAmount = (value: unknown, fake: boolean) => fake ? fakeDisplayAmount(value) : Number(value ?? 0) || 0;
// Remaining Balance statement rows: a negative component flips the sign
// shown ("- Rs -500" for a loss period was wrong/ambiguous).
const minusRow = (value: number) => (value >= 0 ? "- " : "+ ") + money(Math.abs(value));
const plusRow = (value: number) => (value >= 0 ? "+ " : "- ") + money(Math.abs(value));

// Date-only values are local calendar days. new Date("2026-12-15") is UTC
// midnight, which shifts opening-budget/partner entries a day earlier in
// negative-offset timezones and disagrees with the backend report.
const parseLocalDate = (iso: string) => new Date(/^\d{4}-\d{2}-\d{2}$/.test(iso) ? iso + "T00:00:00" : iso);


function isoToDisplay(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  return m ? m[3] + "-" + m[2] + "-" + m[1] : "";
}

function saleBusinessDateLabel(sale: any): string {
  const day = businessDay(sale ?? {}, "transaction_date") || "";
  const date = day ? new Date(day + "T12:00:00") : new Date(sale?.created_at || Date.now());
  const dateLabel = Number.isNaN(date.getTime()) ? "" : date.toLocaleDateString();
  const created = sale?.created_at ? new Date(sale.created_at) : null;
  const timeLabel = created && !Number.isNaN(created.getTime())
    ? created.toLocaleTimeString()
    : "";
  return [dateLabel, timeLabel].filter(Boolean).join(", ");
}

function displayToIso(value: string): string {
  const m = /^(\d{2})-(\d{2})-(\d{4})$/.exec(value.trim());
  if (!m) return "";
  const d = new Date(Number(m[3]), Number(m[2]) - 1, Number(m[1]));
  if (d.getFullYear() !== Number(m[3]) || d.getMonth() !== Number(m[2]) - 1 || d.getDate() !== Number(m[1])) return "";
  return m[3] + "-" + m[2] + "-" + m[1];
}

function DateCalendarModal({ visible, initialIso, mode, onSelect, onClose }: { visible: boolean; initialIso: string; mode: "day" | "month" | "year"; onSelect: (iso: string) => void; onClose: () => void }) {
  const { colors } = useTheme();
  const initial = /^\d{4}-\d{2}-\d{2}$/.test(initialIso) ? new Date(initialIso + "T12:00:00") : new Date();
  const [cursor, setCursor] = useState(new Date(initial.getFullYear(), initial.getMonth(), 1));
  const [view, setView] = useState<"days" | "months" | "years">(mode === "month" ? "months" : mode === "year" ? "years" : "days");

  useEffect(() => {
    if (visible) {
      const d = /^\d{4}-\d{2}-\d{2}$/.test(initialIso) ? new Date(initialIso + "T12:00:00") : new Date();
      setCursor(new Date(d.getFullYear(), d.getMonth(), 1));
      setView(mode === "month" ? "months" : mode === "year" ? "years" : "days");
    }
  }, [visible, initialIso, mode]);

  if (!visible) return null;
  const y = cursor.getFullYear();
  const m = cursor.getMonth();
  const days = new Date(y, m + 1, 0).getDate();
  const first = new Date(y, m, 1).getDay();
  const cells = Array.from({ length: first + days }, (_, i) => i < first ? null : i - first + 1);
  const chooseDay = (day: number) => {
    const iso = y + "-" + String(m + 1).padStart(2, "0") + "-" + String(day).padStart(2, "0");
    onSelect(iso); onClose();
  };
  const chooseMonth = (monthIndex: number) => {
    const iso = y + "-" + String(monthIndex + 1).padStart(2, "0") + "-01";
    if (mode === "month") { onSelect(iso); onClose(); }
    else { setCursor(new Date(y, monthIndex, 1)); setView("days"); }
  };
  const chooseYear = (year: number) => {
    const iso = year + "-" + String(m + 1).padStart(2, "0") + "-01";
    if (mode === "year") { onSelect(iso); onClose(); }
    else { setCursor(new Date(year, m, 1)); setView(mode === "month" ? "months" : "days"); }
  };
  const monthNames = Array.from({ length: 12 }, (_, i) => new Date(2000, i, 1).toLocaleString(undefined, { month: "short" }));
  const yearStart = Math.floor(y / 12) * 12 - 6;
  const years = Array.from({ length: 18 }, (_, i) => yearStart + i);

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <Pressable onPress={onClose} style={{ flex: 1, backgroundColor: "rgba(0,0,0,0.45)", justifyContent: "center", padding: 20 }}>
        <Pressable onPress={(e) => e.stopPropagation()} style={{ backgroundColor: colors.surface, borderRadius: 20, padding: 18 }}>
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginBottom: 12 }}>
            <Pressable onPress={() => view === "years" ? setCursor(new Date(y - 12, m, 1)) : view === "months" ? setCursor(new Date(y - 1, m, 1)) : setCursor(new Date(y, m - 1, 1))} style={{ padding: 8 }}>
              <MaterialDesignIcons name="chevron-left" size={26} color={colors.brandPrimary} />
            </Pressable>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <Pressable onPress={() => setView("months")} style={{ paddingVertical: 6, paddingHorizontal: 8 }}>
                <Text style={{ fontSize: 17, fontWeight: "900", color: colors.brandPrimary }}>{cursor.toLocaleString(undefined, { month: "long" })}</Text>
              </Pressable>
              <Pressable onPress={() => setView("years")} style={{ paddingVertical: 6, paddingHorizontal: 8 }}>
                <Text style={{ fontSize: 17, fontWeight: "900", color: colors.brandPrimary }}>{y}</Text>
              </Pressable>
            </View>
            <Pressable onPress={() => view === "years" ? setCursor(new Date(y + 12, m, 1)) : view === "months" ? setCursor(new Date(y + 1, m, 1)) : setCursor(new Date(y, m + 1, 1))} style={{ padding: 8 }}>
              <MaterialDesignIcons name="chevron-right" size={26} color={colors.brandPrimary} />
            </Pressable>
          </View>
          {view === "days" && (
            <View style={{ flexDirection: "row", flexWrap: "wrap" }}>
              {["Su","Mo","Tu","We","Th","Fr","Sa"].map((d) => <Text key={d} style={{ width: "14.2857%", textAlign: "center", fontSize: 11, fontWeight: "800", color: colors.muted, paddingVertical: 6 }}>{d}</Text>)}
              {cells.map((day, i) => day == null ? <View key={"b" + i} style={{ width: "14.2857%", aspectRatio: 1 }} /> : <Pressable key={day} onPress={() => chooseDay(day)} style={{ width: "14.2857%", aspectRatio: 1, alignItems: "center", justifyContent: "center" }}><Text style={{ fontSize: 14, fontWeight: "800", color: colors.onSurface }}>{day}</Text></Pressable>)}
            </View>
          )}
          {view === "months" && (
            <View style={{ flexDirection: "row", flexWrap: "wrap" }}>
              {monthNames.map((name, i) => <Pressable key={name} onPress={() => chooseMonth(i)} style={{ width: "25%", paddingVertical: 16, alignItems: "center" }}><Text style={{ fontSize: 14, fontWeight: "800", color: colors.onSurface }}>{name}</Text></Pressable>)}
            </View>
          )}
          {view === "years" && (
            <View style={{ flexDirection: "row", flexWrap: "wrap" }}>
              {years.map((year) => <Pressable key={year} onPress={() => chooseYear(year)} style={{ width: "25%", paddingVertical: 14, alignItems: "center" }}><Text style={{ fontSize: 14, fontWeight: year === y ? "900" : "700", color: year === y ? colors.brandPrimary : colors.onSurface }}>{year}</Text></Pressable>)}
            </View>
          )}
          {mode === "day" && view === "days" && (
            <Pressable onPress={() => { const d = new Date(); onSelect(d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0")); onClose(); }} style={{ alignSelf: "center", marginTop: 10, padding: 8 }}>
              <Text style={{ color: colors.brandPrimary, fontWeight: "900" }}>Today</Text>
            </Pressable>
          )}
        </Pressable>
      </Pressable>
    </Modal>
  );
}
const RANGES = [
  { key: "day", label: "Day" },
  { key: "week", label: "This Week" },
  { key: "month", label: "Month" },
  { key: "year", label: "Year" },
  { key: "custom", label: "From / To" },
  { key: "all", label: "All Time" },
] as const;

export default function Dashboard() {
  const styles = useStyles();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const queryClient = useQueryClient();
  const fakeFinanceDisplay = useFakeFinanceDisplay();
  const profitTapState = useRef<{ kind: "gross" | "net"; count: number; lastTapAt: number }>({ kind: "gross", count: 0, lastTapAt: 0 });
  const handleProfitTileTap = useCallback((kind: "gross" | "net") => {
    const now = Date.now();
    const previous = profitTapState.current;
    const count = previous.kind === kind && now - previous.lastTapAt <= 1200 ? previous.count + 1 : 1;
    profitTapState.current = { kind, count, lastTapAt: now };
    if (count >= 3) {
      profitTapState.current = { kind, count: 0, lastTapAt: 0 };
      if (!fakeFinanceDisplay) {
        void setFakeFinanceDisplay(true).then(() => notifyFakeFinanceDisplay(queryClient, true)).catch(() => {});
      }
      return true;
    }
    return false;
  }, [fakeFinanceDisplay, queryClient]);
  const { grossHidden, netHidden } = useProfitVisibility();
  const { user } = useAuth();
  const hideDashboardProfits = useCallback(() => {
    void Promise.all([updateProfitVisibilityCache(queryClient, "gross", true), updateProfitVisibilityCache(queryClient, "net", true)]);
  }, [queryClient]);
  useFocusEffect(useCallback(() => {
    const sub = AppState.addEventListener("change", (state) => { if (state !== "active") hideDashboardProfits(); });
    return () => { sub.remove(); hideDashboardProfits(); };
  }, [hideDashboardProfits]));
  const cashier = user?.role === "cashier";

  const now = new Date();
  const localDay = now.getFullYear() + "-" + String(now.getMonth() + 1).padStart(2, "0") + "-" + String(now.getDate()).padStart(2, "0");
  const localMonth = now.getFullYear() + "-" + String(now.getMonth() + 1).padStart(2, "0");
  const localYear = String(now.getFullYear());
  const [range, setRange] = useState<string>("day");
  const [date, setDate] = useState(isoToDisplay(localDay));
  const [month, setMonth] = useState(String(now.getMonth() + 1).padStart(2, "0") + "-" + String(now.getFullYear()));
  const [year, setYear] = useState(localYear);
  const [fromDate, setFromDate] = useState("");
  const [toDate, setToDate] = useState("");
  const [calendarTarget, setCalendarTarget] = useState<"day" | "month" | "year" | "from" | "to" | null>(null);
  const [financeDetailsOpen, setFinanceDetailsOpen] = useState<"revenue" | "net" | "balance" | "units" | "purchases" | "inventory" | "products" | null>(null);
  const [financeDetailDrilldown, setFinanceDetailDrilldown] = useState(true);
  const [detailFromDate, setDetailFromDate] = useState("");
  const [detailToDate, setDetailToDate] = useState("");
  const [detailCalendarTarget, setDetailCalendarTarget] = useState<"from" | "to" | null>(null);
  const [balanceDetailDate, setBalanceDetailDate] = useState(localDay);
  const [balanceFromDate, setBalanceFromDate] = useState(localDay);
  const [balanceToDate, setBalanceToDate] = useState(localDay);
  const [balanceCalendarTarget, setBalanceCalendarTarget] = useState<"from" | "to" | null>(null);
  const exactDate = displayToIso(date);
  const monthMatch = /^(\d{2})-(\d{4})$/.exec(month.trim());
  const validMonth = monthMatch && Number(monthMatch[1]) >= 1 && Number(monthMatch[1]) <= 12 ? monthMatch[2] + "-" + monthMatch[1] : "";
  const validYear = /^\d{4}$/.test(year.trim()) ? year.trim() : "";
  const validFrom = displayToIso(fromDate);
  const validTo = displayToIso(toDate);
  const reportRange =
    range === "day" && exactDate ? "date:" + exactDate :
    range === "month" && validMonth ? "month:" + validMonth :
    range === "year" && validYear ? "year:" + validYear :
    range === "custom" && validFrom && validTo ? "date-range:" + validFrom + ":" + validTo :
    range === "custom" && validFrom ? "date-range:" + validFrom + ":" :
    range === "custom" && validTo ? "date-range::" + validTo :
    range === "custom" ? "all" :
    range === "day" ? "today" : range;
  const { data, isLoading, refetch, isRefetching } = useReport(reportRange, !cashier);
  const { data: allTimeReport, refetch: refetchAllTimeReport } = useReport("all", !cashier);
  // Loads partner allocations into cache so the offline report can cut
  // Gross/Net Profit exactly like the backend report.
  const { data: partnerLedger = [] } = useQuery({
    queryKey: ["partner-transactions"],
    queryFn: () => apiRequest<any[]>("/partner-transactions"),
    enabled: !cashier,
    staleTime: 0,
  });
  void partnerLedger;
  // Load stock adjustments into cache so the Remaining Balance modal
  // fallback (while the period report loads) includes the admin-selected
  // adjustment instead of showing a headline short by that amount.
  const { data: adjustmentLedger = [] } = useQuery({
    queryKey: ["inventory-adjustments"],
    queryFn: () => apiRequest<any[]>("/inventory-adjustments"),
    enabled: !cashier,
    staleTime: 0,
  });
  const balanceDetailReportRange = balanceFromDate && balanceToDate
    ? `date-range:${balanceFromDate}:${balanceToDate}`
    : balanceFromDate ? `date-range:${balanceFromDate}:`
    : balanceToDate ? `date-range::${balanceToDate}`
    : "all";
  const { data: balanceDetailReport } = useReport(
    balanceDetailReportRange,
    financeDetailsOpen === "balance" && !cashier,
  );
  const { data: dayClose, isLoading: dayCloseLoading, refetch: refetchDayClose, isRefetching: dayCloseRefreshing } = useDayClose(range);
  const { data: rawSales = [], refetch: refetchSales } = useSales(); const sales = activeUniqueRows(rawSales);
  const { data: rawPurchases = [], refetch: refetchPurchases } = usePurchases(); const purchases = activeUniqueRows(rawPurchases);
  const { data: rawPayments = [], refetch: refetchPayments } = usePayments(); const payments = activeUniqueRows(rawPayments);
  const { data: rawExpenses = [], refetch: refetchExpenses } = useExpenses(); const expenses = activeUniqueRows(rawExpenses);
  const { data: rawReturns = [], refetch: refetchReturns } = useReturns(); const returns = activeUniqueRows(rawReturns);
  const { data: rawProducts = [], refetch: refetchProducts } = useProducts(); const products = activeUniqueRows(rawProducts);
  const { data: budget } = useBudget();
  const [unreadNotifications, setUnreadNotifications] = useState(0);
  useFocusEffect(useCallback(() => {
    let active = true;
    void getAppNotifications().then(rows => { if (active) setUnreadNotifications(rows.filter(row => !row.read).length); });
    return () => { active = false; };
  }, []));
  useEffect(() => { if (products.length) void notifyLowStock(products).catch(() => {}); }, [products]);
  // Returning from Payments/Purchase must show the supplier payment cut
  // immediately: tab screens stay mounted, staleTime is 30s and focus
  // refetch is off, so a cached report could keep the old balance.
  useFocusEffect(useCallback(() => {
    if (!cashier) { void refetch(); void refetchAllTimeReport(); }
  }, [cashier, refetch, refetchAllTimeReport]));
  useEffect(() => { void getFinanceDetailDrilldown().then(setFinanceDetailDrilldown); }, []);

  const selectedBalanceFrom = balanceFromDate || "";
  const selectedBalanceTo = balanceToDate || "";
  const balanceStart = selectedBalanceFrom ? new Date(selectedBalanceFrom + "T00:00:00") : null;
  const balanceEnd = selectedBalanceTo ? new Date(selectedBalanceTo + "T00:00:00") : null;
  if (balanceEnd) balanceEnd.setDate(balanceEnd.getDate() + 1);
  const inBalanceRange = (iso?: string) => {
    if (!iso) return false;
    const d = parseLocalDate(iso);
    if (balanceStart && d < balanceStart) return false;
    if (balanceEnd && d >= balanceEnd) return false;
    return true;
  };
  const balanceDaySales = sales.filter((s: any) => { const d = businessDay(s, "transaction_date"); return !!d && inBalanceRange(d + "T12:00:00"); });
  const balanceDayPayments = payments.filter((p: any) => { const d = businessDay(p, "transaction_date"); return !!d && inBalanceRange(d + "T12:00:00"); });
  const balanceDayExpenses = expenses.filter((e: any) => { const d = businessDay(e, "transaction_date"); return !!d && inBalanceRange(d + "T12:00:00"); });
  const balanceDayReturns = returns.filter((r: any) => { const d = businessDay(r, "created_at"); return !!d && inBalanceRange(d + "T12:00:00"); });
  const balanceDayRevenue =
    balanceDaySales.reduce((n: number, s: any) => n + Number(s.total ?? 0), 0) -
    balanceDayReturns.reduce((n: number, r: any) => n + Number(r.refund_total ?? 0), 0);
  const balanceDayCogsGoods =
    balanceDaySales.reduce((n: number, s: any) => n + Number(s.cogs ?? 0), 0) -
    balanceDayReturns.reduce((n: number, r: any) => n + Number(r.refund_cogs ?? 0), 0);
  const balanceDayGrossProfit = balanceDaySales.reduce((n: number, s: any) => n + saleProfit(s), 0) - balanceDayReturns.reduce((n: number, r: any) => n + returnProfit(r), 0);
  const balanceDayCogsExpense = balanceDayExpenses.filter((e: any) => expenseBucket(e) === "cogs").reduce((n: number, e: any) => n + Number(e.amount ?? 0), 0);
  const balanceSupplierPayments = supplierPaymentsTotal(balanceDayPayments);
  const balanceSupplierRefunds = supplierRefundsTotal(balanceDayPayments);
  // Opening counts once, permanent: In in transaction period, carry
  // in later periods; deleted/duplicate never counts again.
  const openingMovementForBalance = openingBudgetMovement(
    (budget?.opening_transactions ?? []) as any[],
    Number((budget as any)?.opening_amount ?? 0),
    selectedBalanceFrom || null,
    selectedBalanceTo ? (() => { const d = new Date(selectedBalanceTo + "T00:00:00"); d.setDate(d.getDate() + 1); return d.getFullYear() + "-" + String(d.getMonth()+1).padStart(2,"0") + "-" + String(d.getDate()).padStart(2,"0"); })() : null,
  );
  const openingBudgetForBalanceRange = openingMovementForBalance.inPeriod;
  const balanceAllTime = Number(allTimeReport?.remaining_balance ?? 0);
  // Operating expenses are cut from Gross Profit only (Net Profit), not
  // from Remaining Balance (user, 2026-12-15).
  const balanceDayAdjustment = uniqueAdjustmentRows(adjustmentLedger ?? [])
    .filter((row: any) => row
      && ["remaining_balance", "both", "split_50_50", "net_profit_to_remaining_balance"].includes(String(row.accounting_target ?? "none"))
      && (() => { const d = businessDay(row, "date"); return !!d && inBalanceRange(d + "T12:00:00"); })())
    .reduce((sum: number, row: any) => sum + Number(row.remaining_balance_adjustment ?? 0), 0);
  // Fallback only while canonical report loads: Total Sell - Gross
  // Profit before partner allocation (user correction 2026-12-20;
  // NOT direct revenue).
  const balanceDayRemaining =
    openingMovementForBalance.carryBefore
    + balanceDayRevenue - balanceDayGrossProfit - balanceDayCogsExpense
    - balanceSupplierPayments + balanceSupplierRefunds
    + openingBudgetForBalanceRange
    + balanceDayAdjustment;
  // Use the same canonical report calculation for a custom range. This includes
  // all matching, explicitly routed stock adjustments (not a capped local list).
  const balanceSelectedReport = !selectedBalanceFrom && !selectedBalanceTo ? allTimeReport : balanceDetailReport;
  const balanceSelectedRemaining = Number(balanceSelectedReport?.remaining_balance ?? balanceDayRemaining);
  const balanceSelectedAdjustment = Number(balanceSelectedReport?.remaining_balance_adjustment ?? balanceDayAdjustment);
  // Statement rows come from the same canonical report as the headline so
  // they always add up (local lists are only a loading fallback). No
  // operating-expenses row: operating is cut from Gross Profit only, so
  // showing it here would make rows sum under the headline.
  const balanceStatement = {
    revenue: Number(balanceSelectedReport?.revenue ?? balanceDayRevenue),
    // Pre-allocation Gross, matching Remaining Balance: allocation is a
    // profit share, not cash in, and must not inflate the balance.
    grossProfit: Number(balanceSelectedReport?.gross_profit_before_partner_allocation ?? (balanceSelectedReport ? Number(balanceSelectedReport.gross_profit ?? 0) + Number(balanceSelectedReport.partner_allocation_gross_profit ?? 0) : balanceDayGrossProfit)),
    cogsExpenses: Number(balanceSelectedReport?.cogs_expenses ?? balanceDayCogsExpense),
    supplierPayments: Number(balanceSelectedReport?.supplier_payments ?? balanceSupplierPayments),
    supplierRefunds: Number(balanceSelectedReport?.supplier_refunds ?? balanceSupplierRefunds),
    openingBudget: Number(balanceSelectedReport?.opening_purchase_budget ?? openingBudgetForBalanceRange),
  };
  const inSelectedReport = (iso?: string) => {
    if (!iso) return false;
    const d = parseLocalDate(iso);
    if (reportRange.startsWith("date:")) {
      const x = reportRange.slice(5); const start = new Date(x + "T00:00:00"); const end = new Date(start); end.setDate(end.getDate()+1);
      return d >= start && d < end;
    }
    if (reportRange.startsWith("date-range:")) {
      const [from,to] = reportRange.slice(11).split(":");
      const start = from ? new Date(from+"T00:00:00") : null;
      const end = to ? new Date(to+"T00:00:00") : null;
      if (start && end) { end.setDate(end.getDate()+1); return d >= start && d < end; }
      if (start) return d >= start;
      if (end) { end.setDate(end.getDate()+1); return d < end; }
      return true;
    }
    if (reportRange.startsWith("month:")) {
      const start = new Date(reportRange.slice(6)+"-01T00:00:00"); const end = new Date(start.getFullYear(), start.getMonth()+1,1); return d >= start && d < end;
    }
    if (reportRange.startsWith("year:")) {
      const start = new Date(reportRange.slice(5)+"-01-01T00:00:00"); const end = new Date(start.getFullYear()+1,0,1); return d >= start && d < end;
    }
    if (reportRange === "today" || reportRange === "day") {
      const start = new Date(localDay + "T00:00:00");
      const end = new Date(start);
      end.setDate(end.getDate() + 1);
      return d >= start && d < end;
    }
    if (reportRange === "week") {
      const today = new Date(localDay + "T00:00:00");
      const start = new Date(today);
      start.setDate(start.getDate() - ((start.getDay() + 6) % 7));
      const end = new Date(start);
      end.setDate(end.getDate() + 7);
      return d >= start && d < end;
    }
    if (reportRange === "month") {
      const start = new Date(now.getFullYear(), now.getMonth(), 1);
      const end = new Date(now.getFullYear(), now.getMonth() + 1, 1);
      return d >= start && d < end;
    }
    if (reportRange === "year") {
      const start = new Date(now.getFullYear(), 0, 1);
      const end = new Date(now.getFullYear() + 1, 0, 1);
      return d >= start && d < end;
    }
    if (reportRange === "all") return true;
    return false;
  };
  const inOverviewBalancePeriod = (iso?: string) => {
    if (!iso) return false;
    const d = parseLocalDate(iso);
    if (Number.isNaN(d.getTime())) return false;
    const dayStart = (value: string) => new Date(value + "T00:00:00");
    if (reportRange.startsWith("date:")) {
      const start = dayStart(reportRange.slice(5)); const end = new Date(start); end.setDate(end.getDate() + 1);
      return d >= start && d < end;
    }
    if (reportRange.startsWith("date-range:")) {
      const [from, to] = reportRange.slice(11).split(":");
      const start = from ? dayStart(from) : null; const end = to ? dayStart(to) : null;
      if (end) end.setDate(end.getDate() + 1);
      return (!start || d >= start) && (!end || d < end);
    }
    if (reportRange.startsWith("month:")) {
      const [y, m] = reportRange.slice(6).split("-").map(Number);
      const start = new Date(y, m - 1, 1); const end = new Date(y, m, 1);
      return d >= start && d < end;
    }
    if (reportRange.startsWith("year:")) {
      const y = Number(reportRange.slice(5)); return d >= new Date(y, 0, 1) && d < new Date(y + 1, 0, 1);
    }
    if (reportRange === "today" || reportRange === "day") {
      const start = dayStart(localDay); const end = new Date(start); end.setDate(end.getDate() + 1);
      return d >= start && d < end;
    }
    if (reportRange === "week") {
      const nowDate = new Date(); const start = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate());
      start.setDate(start.getDate() - ((start.getDay() + 6) % 7));
      const end = new Date(start); end.setDate(end.getDate() + 7);
      return d >= start && d < end;
    }
    if (reportRange === "month") {
      const nowDate = new Date(); return d >= new Date(nowDate.getFullYear(), nowDate.getMonth(), 1) && d < new Date(nowDate.getFullYear(), nowDate.getMonth() + 1, 1);
    }
    if (reportRange === "year") {
      const nowDate = new Date(); return d >= new Date(nowDate.getFullYear(), 0, 1) && d < new Date(nowDate.getFullYear() + 1, 0, 1);
    }
    return true;
  };
  // Same canonical period report as the card below (same definition).
  // Recomputing locally from the list caches while taking the adjustment
  // from the report mixed two sources and could disagree with both.
  const selectedPeriodRemaining = Number(data?.remaining_balance ?? 0);
  const openingBudgetForOverviewPeriod = openingBudgetMovement(
    (budget?.opening_transactions ?? []) as any[],
    Number((budget as any)?.opening_amount ?? 0),
  ).activeRows
    .filter((entry: any) => inOverviewBalancePeriod(entry.date ?? undefined))
    .reduce((sum: number, entry: any) => sum + Number(entry.amount ?? 0), 0);
  const periodBalanceLabel = range === "day" ? "Selected Day Closing Balance" : range === "week" ? "Selected Week Closing Balance" : range === "month" ? "Selected Month Closing Balance" : range === "year" ? "Selected Year Closing Balance" : range === "custom" ? "Selected Dates Closing Balance" : "All-time Remaining Balance";
  // Closing balance is cumulative (carry + period in - out), so the
  // current day/month closing can equal all-time when nothing is dated
  // later. Period net is the part that must change by selected period
  // and must drop by a supplier payment made in that period.
  const selectedPeriodNet = Number(data?.income_in ?? 0) - Number(data?.income_out ?? 0);
  const openBalanceDetails = () => {
    // Detail must open on the selected period, not always all-time
    // (clearing From/To made every period show the all-time amount).
    const iso = (d: Date) => d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
    if (range === "day" && exactDate) { setBalanceFromDate(exactDate); setBalanceToDate(exactDate); }
    else if (range === "month" && validMonth) { const [y, m] = validMonth.split("-").map(Number); setBalanceFromDate(iso(new Date(y, m - 1, 1))); setBalanceToDate(iso(new Date(y, m, 0))); }
    else if (range === "year" && validYear) { setBalanceFromDate(validYear + "-01-01"); setBalanceToDate(validYear + "-12-31"); }
    else if (range === "week") { const start = new Date(localDay + "T00:00:00"); start.setDate(start.getDate() - ((start.getDay() + 6) % 7)); const end = new Date(start); end.setDate(end.getDate() + 6); setBalanceFromDate(iso(start)); setBalanceToDate(iso(end)); }
    else if (range === "custom") { setBalanceFromDate(validFrom || ""); setBalanceToDate(validTo || ""); }
    else { setBalanceFromDate(""); setBalanceToDate(""); }
    setBalanceDetailDate(localDay);
    setFinanceDetailsOpen("balance");
  };

  const detailFromIso = displayToIso(detailFromDate);
  const detailToIso = displayToIso(detailToDate);
  const inDetailRange = (iso?: string) => {
    if (!iso) return false;
    const d = parseLocalDate(iso);
    const start = detailFromIso ? new Date(detailFromIso + "T00:00:00") : null;
    const end = detailToIso ? new Date(detailToIso + "T00:00:00") : null;
    if (start && end) { end.setDate(end.getDate()+1); return d >= start && d < end; }
    if (start) return d >= start;
    if (end) { end.setDate(end.getDate()+1); return d < end; }
    return inSelectedReport(iso);
  };
  const detailSales = sales.filter((x:any) => inDetailRange(x.transaction_date ? x.transaction_date + "T00:00:00" : x.created_at));
  // Effective discount given (subtotal - total); a stored discount above
  // the subtotal floors the total at 0 and the excess is not given.
  const periodDiscount = Number(data?.discount_total ?? 0); // report period, not detail range
  const detailReturns = returns.filter((x:any) => inDetailRange(x.created_at));
  const detailPurchases = purchases.filter((x:any) => inDetailRange(x.transaction_date ? x.transaction_date + "T00:00:00" : x.created_at));

  // All period-based values below come from the same report response selected
  // by the Day / Week / Month / Year / All Time / custom-date filter.
  const chartGrossSales = Math.max(0, Number(data?.gross_revenue ?? 0));
  const chartRevenue = Math.max(0, Number(fakeFinanceDisplay ? fakeReportRevenue(data ?? ({} as any)) : data?.revenue ?? 0));
  const chartGrossProfit = grossHidden ? 0 : Number(fakeFinanceDisplay ? fakeReportProfit(data ?? ({} as any)) : data?.gross_profit ?? 0);
  // Partner allocation cuts the headline Gross/Net Profit in the report
  // itself (user, 2026-12-19): Gross-source cuts Gross (Net falls once),
  // Net-source cuts Net only. Never subtract it again here.
  const allocatedGrossForPeriod = Number(data?.partner_allocation_gross_profit ?? 0);
  const allocatedNetForPeriod = Number(data?.partner_allocation_net_profit ?? 0);
  const grossProfitBeforeAllocation = Number(data?.gross_profit_before_partner_allocation ?? (Number(data?.gross_profit ?? 0) + allocatedGrossForPeriod));
  const overviewNetProfit = Number(data?.net_profit ?? 0);
  const chartNetProfit = netHidden ? 0 : Number(fakeFinanceDisplay ? fakeReportNetProfit(data ?? ({} as any)) : overviewNetProfit);
  // Inventory is a current-stock valuation snapshot, not a historical value
  // that can be reconstructed for an earlier date from the available data.
  const chartInventoryValue = Math.max(0, Number(data?.inventory_value ?? 0));
  const chartPercent = (value: number, base: number) =>
    base > 0 ? (value / base * 100).toFixed(1) + "%" : "—";
  const chartItems = [
    { key: "gross-sales", label: "Sales", value: chartGrossSales, percent: "Gross sales", hidden: false, tone: colors.brandPrimary },
    { key: "revenue", label: "Revenue", value: chartRevenue, percent: chartPercent(chartRevenue, chartGrossSales) + " of sales", hidden: false, tone: colors.success },
    { key: "gross-profit", label: "Gross Profit", value: chartGrossProfit, percent: grossHidden ? "Hidden" : chartPercent(chartGrossProfit, chartRevenue) + " margin", hidden: grossHidden, tone: colors.info },
    { key: "net-profit", label: "Net Profit", value: chartNetProfit, percent: netHidden ? "Hidden" : chartPercent(chartNetProfit, chartRevenue) + " margin", hidden: netHidden, tone: colors.warning },
  ];
  const chartMaximum = Math.max(1, ...chartItems.filter((item) => !item.hidden).map((item) => Math.abs(item.value)));

  return (
    <View style={styles.root}>
      <ScreenHeader
        title={`Hi, ${user?.name?.split(" ")[0] ?? "there"}`}
        subtitle="Business overview"
        topInset={insets.top}
        right={<View style={{flexDirection:"row",alignItems:"center",gap:8}}><View style={{position:"relative"}}><IconButton name="bell-outline" testID="notifications-button" onPress={() => router.push("/notifications")} />{unreadNotifications > 0 && <View style={{position:"absolute",right:2,top:0,minWidth:17,height:17,paddingHorizontal:4,borderRadius:9,backgroundColor:colors.error,alignItems:"center",justifyContent:"center"}}><Text style={{color:colors.onBrandPrimary,fontSize:10,fontWeight:"800"}}>{unreadNotifications > 99 ? "99+" : unreadNotifications}</Text></View>}</View><IconButton name="cog" testID="settings-button" onPress={() => router.push("/settings")} /></View>}
      />
      <ChipRow options={RANGES as any} value={range} onChange={(value) => { setRange(value); if (value === "day") setDate(isoToDisplay(new Date().getFullYear() + "-" + String(new Date().getMonth() + 1).padStart(2, "0") + "-" + String(new Date().getDate()).padStart(2, "0"))); }} testIDPrefix="range" />
      {range === "day" && (
        <Pressable testID="finance-day-input" style={styles.dateFilter} onPress={() => setCalendarTarget("day")}>
          <MaterialDesignIcons name="calendar" size={20} color={colors.brandPrimary} /><Text style={styles.dateValue}>{date || "DD-MM-YYYY"}</Text><MaterialDesignIcons name="chevron-down" size={20} color={colors.muted} />
        </Pressable>
      )}
      {range === "month" && (
        <Pressable testID="finance-month-input" style={styles.dateFilter} onPress={() => setCalendarTarget("month")}>
          <MaterialDesignIcons name="calendar-month" size={20} color={colors.brandPrimary} /><Text style={styles.dateValue}>{month || "MM-YYYY"}</Text><MaterialDesignIcons name="chevron-down" size={20} color={colors.muted} />
        </Pressable>
      )}
      {range === "year" && (
        <Pressable testID="finance-year-input" style={styles.dateFilter} onPress={() => setCalendarTarget("year")}>
          <MaterialDesignIcons name="calendar-range" size={20} color={colors.brandPrimary} /><Text style={styles.dateValue}>{year || "YYYY"}</Text><MaterialDesignIcons name="chevron-down" size={20} color={colors.muted} />
        </Pressable>
      )}
      {range === "custom" && (
        <View style={styles.customDateRow}>
          <View style={[styles.dateFilter, styles.customDateBox]}>
            <Pressable testID="finance-from-date" style={styles.dateBoxInner} onPress={() => setCalendarTarget("from")}><MaterialDesignIcons name="calendar" size={18} color={colors.brandPrimary} /><Text style={styles.dateValue}>{fromDate || "DD-MM-YYYY"}</Text></Pressable>
          </View>
          <View style={[styles.dateFilter, styles.customDateBox]}>
            <Pressable testID="finance-to-date" style={styles.dateBoxInner} onPress={() => setCalendarTarget("to")}><MaterialDesignIcons name="calendar" size={18} color={colors.brandPrimary} /><Text style={styles.dateValue}>{toDate || "DD-MM-YYYY"}</Text></Pressable>
          </View>
        </View>
      )}
      {range === "day" && !!date && !exactDate && <Text style={styles.dateHint}>Enter a valid day as YYYY-MM-DD.</Text>}
      {range === "month" && !!month && !validMonth && <Text style={styles.dateHint}>Select a valid month.</Text>}
      {range === "year" && !!year && !validYear && <Text style={styles.dateHint}>Select a valid year.</Text>}
      {range === "custom" && (!!fromDate || !!toDate) && !validFrom && !validTo && <Text style={styles.dateHint}>Select a valid date from the calendar.</Text>}
      <DateCalendarModal visible={!!calendarTarget} mode={calendarTarget === "month" ? "month" : calendarTarget === "year" ? "year" : "day"} initialIso={calendarTarget === "from" ? (validFrom || exactDate || localDay) : calendarTarget === "to" ? (validTo || validFrom || exactDate || localDay) : exactDate || localDay} onClose={() => setCalendarTarget(null)} onSelect={(iso) => { if (calendarTarget === "day") setDate(isoToDisplay(iso)); else if (calendarTarget === "month") setMonth(iso.slice(5, 7) + "-" + iso.slice(0, 4)); else if (calendarTarget === "year") setYear(iso.slice(0, 4)); else if (calendarTarget === "from") { setFromDate(isoToDisplay(iso)); if (validTo && iso > validTo) setToDate(isoToDisplay(iso)); } else if (calendarTarget === "to") { setToDate(isoToDisplay(iso)); if (validFrom && iso < validFrom) setFromDate(isoToDisplay(iso)); } }} />

      {cashier ? (
        dayCloseLoading || !dayClose ? <Loader /> : (
          <ScrollView
            contentContainerStyle={{ padding: 16, paddingBottom: 32, gap: 14 }}
            refreshControl={<RefreshControl refreshing={dayCloseRefreshing} onRefresh={refetchDayClose} tintColor={colors.brandPrimary} />}
          >
            <Card>
              <Text style={styles.cardTitle}>Cashier overview</Text>
              <Text style={styles.cashierGreeting}>Your {range === "today" ? "today" : range} activity</Text>
              <View style={styles.grid}>
                <StatTile label="Sales" value={String(dayClose.me.transactions)} icon="receipt" tone="brand" />
                <StatTile label="Units" value={String(dayClose.me.units)} icon="cube-outline" tone="info" />
                <StatTile label="Sales total" value={money(dayClose.me.gross_sales)} icon="cash" tone="success" />
                <StatTile label="Discount" value={money(dayClose.me.discount)} icon="tag-outline" tone="muted" />
              </View>
            </Card>
            <View style={styles.quickGrid}>
              <Pressable style={styles.quickBtn} onPress={() => router.push("/(tabs)/sell")}><MaterialDesignIcons name="cart-plus" size={22} color={colors.brandPrimary} /><Text style={styles.quickText}>New sale</Text></Pressable>
              <Pressable style={styles.quickBtn} onPress={() => router.push("/sales-history")}><MaterialDesignIcons name="receipt-text" size={22} color={colors.brandPrimary} /><Text style={styles.quickText}>My receipts</Text></Pressable>
              <Pressable style={styles.quickBtn} onPress={() => router.push("/backup-restore")}><MaterialDesignIcons name="backup-restore" size={22} color={colors.brandPrimary} /><Text style={styles.quickText}>Backup / Restore</Text></Pressable>
              <Pressable style={styles.quickBtn} onPress={() => router.push("/day-close")}><MaterialDesignIcons name="chart-box-outline" size={22} color={colors.brandPrimary} /><Text style={styles.quickText}>My day close</Text></Pressable>
            </View>
            <Card>
              <Text style={styles.cardTitle}>Cashier permissions</Text>
              <Text style={styles.permissionText}>You can create sales, reprint receipts, edit your own sales, and use backup/restore. Store-wide finance and other cashiers' records remain protected.</Text>
            </Card>
          </ScrollView>
        )
      ) : isLoading || !data ? (
        <Loader />
      ) : (
        <ScrollView
          contentContainerStyle={{ padding: 16, paddingBottom: 32, gap: 14 }}
          refreshControl={<RefreshControl refreshing={isRefetching} onRefresh={() => { void Promise.all([refetch(), refetchSales(), refetchPurchases(), refetchPayments(), refetchExpenses(), refetchReturns(), refetchProducts()]); }} tintColor={colors.brandPrimary} />}
        >
          <View style={styles.financeGrid}>
            <Pressable disabled={!financeDetailDrilldown} onPress={() => setFinanceDetailsOpen("revenue")} style={styles.statPressable}><StatTile label="Revenue" value={money(fakeFinanceDisplay ? fakeReportRevenue(data) : data.revenue)} icon="cash" tone="brand" testID="stat-revenue" /></Pressable>
            <View style={styles.statPressable}>
              <Pressable onPress={() => { if (!handleProfitTileTap("net") && !netHidden && financeDetailDrilldown) setFinanceDetailsOpen("net"); }}>
                <StatTile label={fakeFinanceDisplay ? "Net Profit" : "Net Profit"} value={netHidden ? "Rs ****" : money(fakeFinanceDisplay ? fakeReportNetProfit(data) : (Number(data.net_profit ?? (Number(data.gross_profit ?? 0) - Number(data.personal_expenses ?? 0) - Number(data.operating_expenses ?? 0) - Number(data.lost_products_net_profit_deduction ?? 0) + Number(data.profit_products_net_profit_addition ?? 0) + Number(data.net_profit_adjustment ?? 0)))))} icon="trending-up" tone="success" testID="stat-net-profit" />
              </Pressable>
              <View style={{ position: "absolute", top: 8, right: 8, zIndex: 2 }}><ProfitVisibilityToggle kind="net" /></View>
            </View>
            <View style={styles.statPressable}>
              <Pressable onPress={() => { handleProfitTileTap("gross"); }}>
                <StatTile label={fakeFinanceDisplay ? "Gross Profit" : "Gross Profit"} value={grossHidden ? "Rs ****" : money(fakeFinanceDisplay ? fakeReportProfit(data) : data.gross_profit)} icon="chart-line" tone="info" />
              </Pressable>
              <View style={{ position: "absolute", top: 8, right: 8, zIndex: 2 }}><ProfitVisibilityToggle kind="gross" /></View>
            </View>
            <Pressable disabled={!financeDetailDrilldown} onPress={openBalanceDetails} style={styles.statPressable}><StatTile label={periodBalanceLabel} value={money(displayFinanceAmount(selectedPeriodRemaining, fakeFinanceDisplay))} icon="wallet" tone={selectedPeriodRemaining >= 0 ? "success" : "error"} secondaryLabel={"Period net (In \u2212 Out) \u00b7 All-time " + money(displayFinanceAmount(allTimeReport?.remaining_balance ?? 0, fakeFinanceDisplay))} secondaryValue={(selectedPeriodNet >= 0 ? "+ " : "- ") + money(displayFinanceAmount(Math.abs(selectedPeriodNet), fakeFinanceDisplay))} testID="stat-remaining-balance" /></Pressable>
            <StatTile label="Transactions" value={String(data.transactions)} icon="receipt" tone="muted" />
          </View>

          <Modal visible={!!financeDetailsOpen} animationType="slide" onRequestClose={() => setFinanceDetailsOpen(null)}>
            <View style={styles.root}>
              <ScreenHeader title={financeDetailsOpen === "revenue" ? "Revenue details" : financeDetailsOpen === "net" ? "Net profit details" : financeDetailsOpen === "balance" ? "Remaining balance details" : financeDetailsOpen === "units" ? "Units sold details" : financeDetailsOpen === "purchases" ? "Purchase details" : financeDetailsOpen === "inventory" ? "Inventory value details" : "Product details"} subtitle={range === "custom" ? (validFrom && validTo ? isoToDisplay(validFrom) + " to " + isoToDisplay(validTo) : validFrom ? isoToDisplay(validFrom) : validTo ? isoToDisplay(validTo) : "Select a date") : range === "day" ? isoToDisplay(exactDate || localDay) : "Selected report period"} topInset={insets.top} onBack={() => setFinanceDetailsOpen(null)} />
              <ScrollView contentContainerStyle={{ padding: 16, paddingBottom: insets.bottom + 30, gap: 12 }}>
                {financeDetailsOpen === "revenue" && (
                  <Card>
                    <Text style={styles.detailHeader}>Revenue & returns</Text>
                    {detailSales.map((s: any) => (
                      <View key={s.id} style={styles.detailLine}>
                        <Text style={styles.detailLabel}>{s.invoice_no} · {s.customer_name || "Walk-in"}{"\n"}{saleBusinessDateLabel(s)}</Text>
                        <Text style={styles.detailValue}>{money(displayFinanceAmount(s.total, fakeFinanceDisplay))}</Text>
                      </View>
                    ))}
                    {detailReturns.map((r: any) => (
                      <View key={"r" + r.id} style={styles.detailLine}>
                        <Text style={styles.detailLabel}>Return · {r.invoice_no}</Text>
                        <Text style={styles.detailOut}>-{money(displayFinanceAmount(r.refund_total, fakeFinanceDisplay))}</Text>
                      </View>
                    ))}
                  </Card>
                )}
                {financeDetailsOpen === "net" && !netHidden && (
                  <Card>
                    <Text style={styles.detailHeader}>Net profit details</Text>
                    {!grossHidden && Number(data.lost_stock_gross_profit_transfer ?? 0) > 0 && <>
                      <PLRow label="Gross profit before stock transfer" value={money(displayFinanceAmount(data.gross_profit_before_lost_stock ?? (Number(data.gross_profit ?? 0) + Number(data.lost_stock_gross_profit_transfer ?? 0)), fakeFinanceDisplay))} />
                      <PLRow label="Less: lost stock moved to Remaining Balance" value={"- " + money(displayFinanceAmount(data.lost_stock_gross_profit_transfer ?? 0, fakeFinanceDisplay))} muted />
                    </>}
                    {!grossHidden && allocatedGrossForPeriod !== 0 && <>
                      <PLRow label="Gross profit before partner allocation" value={money(displayFinanceAmount(grossProfitBeforeAllocation, fakeFinanceDisplay))} />
                      <PLRow label="Less: partner allocation from Gross Profit" value={"- " + money(displayFinanceAmount(allocatedGrossForPeriod, fakeFinanceDisplay))} muted />
                    </>}
                    {!grossHidden && <PLRow label="Gross profit" value={money(displayFinanceAmount(data.gross_profit, fakeFinanceDisplay))} bold />}
                    <PLRow label="Personal expenses" value={"- " + money(displayFinanceAmount(data.personal_expenses, fakeFinanceDisplay))} muted />
                    <PLRow label="Operating expenses" value={"- " + money(displayFinanceAmount(data.operating_expenses, fakeFinanceDisplay))} muted />
                    <PLRow label="Lost product deduction" value={"- " + money(displayFinanceAmount(data.lost_products_net_profit_deduction ?? 0, fakeFinanceDisplay))} muted />
                    <PLRow label="Profit product addition" value={"+ " + money(displayFinanceAmount(data.profit_products_net_profit_addition ?? 0, fakeFinanceDisplay))} muted />
                    {Number(data.net_profit_adjustment ?? 0) !== 0 && <PLRow label="Other admin-selected stock adjustments" value={(Number(data.net_profit_adjustment) > 0 ? "+ " : "- ") + money(displayFinanceAmount(Math.abs(Number(data.net_profit_adjustment)), fakeFinanceDisplay))} muted />}
                    <View style={styles.plDivider} />
                    {!netHidden && allocatedNetForPeriod !== 0 && <PLRow label="Less: partner allocation from Net Profit" value={"- " + money(displayFinanceAmount(allocatedNetForPeriod, fakeFinanceDisplay))} muted />}
                    {!netHidden && <PLRow label="Net profit" value={money(displayFinanceAmount(overviewNetProfit, fakeFinanceDisplay))} bold tone={overviewNetProfit >= 0 ? "success" : "error"} />}
                    {!grossHidden && sales.filter((s:any) => inSelectedReport(s.transaction_date ? s.transaction_date + "T00:00:00" : s.created_at)).map((s:any) => (
                      <View key={s.id} style={styles.detailLine}>
                        <Text style={styles.detailLabel}>{s.invoice_no} · Gross profit</Text>
                        <Text style={styles.detailValue}>{money(displayFinanceAmount(s.profit, fakeFinanceDisplay))}</Text>
                      </View>
                    ))}
                    {expenses.filter((e:any) => (e.bucket === "personal" || e.bucket === "operating") && inSelectedReport(e.transaction_date ? e.transaction_date + "T00:00:00" : e.created_at)).map((e:any) => (
                      <View key={e.id} style={styles.detailLine}>
                        <Text style={styles.detailLabel}>{e.title} · {e.bucket === "operating" ? "Operating expense" : "Personal expense"}</Text>
                        <Text style={styles.detailOut}>-{money(displayFinanceAmount(e.amount, fakeFinanceDisplay))}</Text>
                      </View>
                    ))}
                    {(data.lost_products_net_profit_details ?? []).map((item, index) => (
                      <View key={"lost-stock-net-" + item.product_id + "-" + index} style={styles.detailLine}>
                        <Text style={styles.detailLabel}>{item.product_name} · {item.quantity} lost · {item.date}</Text>
                        <Text style={styles.detailOut}>-{money(displayFinanceAmount(item.purchase_cost, fakeFinanceDisplay))}</Text>
                      </View>
                    ))}
                    {(data.profit_products_net_profit_details ?? []).map((item, index) => (
                      <View key={"profit-stock-net-" + item.product_id + "-" + index} style={styles.detailLine}>
                        <Text style={styles.detailLabel}>{item.product_name} · {item.quantity} added · {item.date}</Text>
                        <Text style={styles.detailValue}>+{money(displayFinanceAmount(item.purchase_cost, fakeFinanceDisplay))}</Text>
                      </View>
                    ))}
                    {(data.lost_stock_transfers ?? []).map((item, index) => (
                      <View key={"lost-stock-transfer-" + item.product_id + "-" + index} style={styles.detailLine}>
                        <Text style={styles.detailLabel}>{item.product_name} · {item.quantity} lost · {item.date} · Stock value moved to Remaining Balance</Text>
                        <Text style={styles.detailValue}>{money(displayFinanceAmount(item.purchase_cost, fakeFinanceDisplay))}</Text>
                      </View>
                    ))}
                  </Card>
                )}
                {financeDetailsOpen !== "balance" && financeDetailsOpen !== null && (
                  <>
                    <View style={styles.customDateRow}>
                      <View style={[styles.dateFilter, styles.customDateBox]}>
                        <Pressable testID="detail-from-date" style={styles.dateBoxInner} onPress={() => setDetailCalendarTarget("from")}>
                          <MaterialDesignIcons name="calendar" size={18} color={colors.brandPrimary} />
                          <Text style={styles.dateValue}>{detailFromDate || "From date"}</Text>
                        </Pressable>
                        {!!detailFromDate && <Pressable hitSlop={8} onPress={() => setDetailFromDate("")}><MaterialDesignIcons name="close-circle" size={17} color={colors.muted} /></Pressable>}
                      </View>
                      <View style={[styles.dateFilter, styles.customDateBox]}>
                        <Pressable testID="detail-to-date" style={styles.dateBoxInner} onPress={() => setDetailCalendarTarget("to")}>
                          <MaterialDesignIcons name="calendar" size={18} color={colors.brandPrimary} />
                          <Text style={styles.dateValue}>{detailToDate || "To date"}</Text>
                        </Pressable>
                        {!!detailToDate && <Pressable hitSlop={8} onPress={() => setDetailToDate("")}><MaterialDesignIcons name="close-circle" size={17} color={colors.muted} /></Pressable>}
                      </View>
                    </View>
                    <DateCalendarModal
                      visible={detailCalendarTarget !== null}
                      mode="day"
                      initialIso={detailCalendarTarget === "to" ? (detailToIso || detailFromIso || localDay) : (detailFromIso || detailToIso || localDay)}
                      onClose={() => setDetailCalendarTarget(null)}
                      onSelect={(iso) => {
                        if (detailCalendarTarget === "from") setDetailFromDate(isoToDisplay(iso));
                        else if (detailCalendarTarget === "to") setDetailToDate(isoToDisplay(iso));
                        setDetailCalendarTarget(null);
                      }}
                    />
                    {!!(detailFromDate || detailToDate) && detailFromIso && detailToIso && detailFromIso > detailToIso && (
                      <Text style={styles.dateHint}>From date cannot be after To date.</Text>
                    )}
                  </>
                )}
                {financeDetailsOpen === "units" && (
                  <Card>
                    <Text style={styles.detailHeader}>Total units sold — selected period</Text>
                    <Text style={styles.detailBig}>{String(data.units_sold)} units</Text>
                    {detailSales.map((x:any) => (
                      <View key={x.id} style={styles.detailLine}>
                        <View style={{flex:1}}>
                          <Text style={styles.detailLabel}>{x.invoice_no} · {x.customer_name || "Walk-in"} · {new Date(x.created_at).toLocaleString()}</Text>
                          {(x.items || []).map((it:any, idx:number) => (
                            <Text key={idx} style={styles.itemFinance}>{it.name} · Qty {it.quantity} × {money(it.unit_price)} = {money(it.line_total)}</Text>
                          ))}
                        </View>
                        <Text style={styles.detailValue}>{(x.items || []).reduce((n:number,i:any)=>n+Number(i.quantity||0),0)} units</Text>
                      </View>
                    ))}
                  </Card>
                )}
                {financeDetailsOpen === "purchases" && (
                  <Card>
                    <Text style={styles.detailHeader}>Purchases — selected period</Text>
                    <Text style={styles.detailBig}>{money(displayFinanceAmount(data.purchase_total, fakeFinanceDisplay))}</Text>
                    {detailPurchases.map((x:any) => (
                      <View key={x.id} style={styles.detailLine}>
                        <View style={{flex:1}}>
                          <Text style={styles.detailLabel}>{x.ref_no} · {x.supplier_name || "No supplier"} · {new Date(x.created_at).toLocaleString()}</Text>
                          {(x.items || []).map((it:any, idx:number) => (
                            <Text key={idx} style={styles.itemFinance}>{it.name || it.product_name} · Qty {it.quantity} × {money(it.unit_cost)} = {money(Number(it.quantity||0)*Number(it.unit_cost||0))}</Text>
                          ))}
                        </View>
                        <Text style={styles.detailValue}>{money(displayFinanceAmount(x.total, fakeFinanceDisplay))}</Text>
                      </View>
                    ))}
                  </Card>
                )}
                {financeDetailsOpen === "inventory" && (
                  <Card>
                    <Text style={styles.detailHeader}>Inventory value — selected period</Text>
                    <Text style={styles.detailBig}>{money(displayFinanceAmount(data.inventory_value, fakeFinanceDisplay))}</Text>
                    {(data.low_stock || []).map((p:any) => (
                      <View key={p.id} style={styles.detailLine}>
                        <View style={{flex:1}}>
                          <Text style={styles.detailLabel}>{p.name}</Text>
                          <Text style={styles.itemFinance}>Current qty: {p.quantity} · Purchase value: {money(Number(p.quantity||0)*Number(p.purchase_price||0))}</Text>
                        </View>
                        <Text style={styles.detailValue}>{p.quantity}</Text>
                      </View>
                    ))}
                    <Text style={styles.balanceHint}>Inventory detail shows the product stock/cost layers currently stored; sales and purchases above are filtered by the selected date.</Text>
                  </Card>
                )}
                {financeDetailsOpen === "products" && (
                  <Card>
                    <Text style={styles.detailHeader}>Products — selected period</Text>
                    <Text style={styles.detailBig}>{String(data.product_count)} products</Text>
                    {products.map((p:any) => (
                      <View key={p.id} style={styles.detailLine}>
                        <View style={{flex:1}}>
                          <Text style={styles.detailLabel}>{p.name}</Text>
                          <Text style={styles.itemFinance}>Qty {p.quantity} · Sale {money(p.sale_price)} · Cost {money(p.purchase_price)}</Text>
                        </View>
                        <Text style={styles.detailValue}>{p.quantity}</Text>
                      </View>
                    ))}
                  </Card>
                )}
                {financeDetailsOpen === "balance" && (
                  <>
                    <View style={styles.customDateRow}>
                      <View style={[styles.dateFilter, styles.customDateBox]}>
                        <Pressable testID="remaining-balance-from-picker" style={styles.dateBoxInner} onPress={() => setBalanceCalendarTarget("from")}>
                          <MaterialDesignIcons name="calendar" size={18} color={colors.brandPrimary} />
                          <Text style={styles.dateValue}>{selectedBalanceFrom ? "From " + isoToDisplay(selectedBalanceFrom) : "From date"}</Text>
                        </Pressable>
                        {!!selectedBalanceFrom && <Pressable hitSlop={8} onPress={() => setBalanceFromDate("")}><MaterialDesignIcons name="close-circle" size={17} color={colors.muted} /></Pressable>}
                      </View>
                      <View style={[styles.dateFilter, styles.customDateBox]}>
                        <Pressable testID="remaining-balance-to-picker" style={styles.dateBoxInner} onPress={() => setBalanceCalendarTarget("to")}>
                          <MaterialDesignIcons name="calendar" size={18} color={colors.brandPrimary} />
                          <Text style={styles.dateValue}>{selectedBalanceTo ? "To " + isoToDisplay(selectedBalanceTo) : "To date"}</Text>
                        </Pressable>
                        {!!selectedBalanceTo && <Pressable hitSlop={8} onPress={() => setBalanceToDate("")}><MaterialDesignIcons name="close-circle" size={17} color={colors.muted} /></Pressable>}
                      </View>
                    </View>
                    <DateCalendarModal
                      visible={balanceCalendarTarget !== null}
                      mode="day"
                      initialIso={balanceCalendarTarget === "to" ? selectedBalanceTo : selectedBalanceFrom}
                      onClose={() => setBalanceCalendarTarget(null)}
                      onSelect={(iso) => {
                        if (balanceCalendarTarget === "from") {
                          setBalanceFromDate(iso);
                          // Only clamp an existing To date; with To cleared,
                          // "From onward" must stay open-ended (iso > "" used
                          // to force To = From, silently making it one day).
                          if (selectedBalanceTo && iso > selectedBalanceTo) setBalanceToDate(iso);
                        } else {
                          setBalanceToDate(iso < selectedBalanceFrom ? selectedBalanceFrom : iso);
                        }
                        setBalanceCalendarTarget(null);
                      }}
                    />
                    <Card>
                      <Text style={styles.detailHeader}>Remaining balance — {selectedBalanceFrom ? isoToDisplay(selectedBalanceFrom) : "All dates"}{selectedBalanceTo ? " to " + isoToDisplay(selectedBalanceTo) : " onward"}</Text>
                      <PLRow label="Opening balance carried forward (includes opening budget once)" value={money(displayFinanceAmount(balanceSelectedReport?.remaining_balance_opening_carry ?? openingMovementForBalance.carryBefore, fakeFinanceDisplay))} />
                      <PLRow label="Total Sell (net sales)" value={plusRow(displayFinanceAmount(balanceStatement.revenue, fakeFinanceDisplay))} />
                      <PLRow label="Less: Gross Profit before partner allocation" value={minusRow(displayFinanceAmount(balanceStatement.grossProfit, fakeFinanceDisplay))} muted />
                      <PLRow label="Total Sell − Gross Profit before partner allocation" value={plusRow(displayFinanceAmount(balanceStatement.revenue - balanceStatement.grossProfit, fakeFinanceDisplay))} muted />
                      <PLRow label="COGS expenses" value={minusRow(displayFinanceAmount(balanceStatement.cogsExpenses, fakeFinanceDisplay))} muted />
                      <PLRow label="Supplier payments" value={minusRow(displayFinanceAmount(balanceStatement.supplierPayments, fakeFinanceDisplay))} muted />
                      <PLRow label="Supplier refunds" value={plusRow(displayFinanceAmount(balanceStatement.supplierRefunds, fakeFinanceDisplay))} muted />
                      {balanceStatement.openingBudget !== 0 && <PLRow label="Opening purchase budget (one time, this period only)" value={plusRow(displayFinanceAmount(balanceStatement.openingBudget, fakeFinanceDisplay))} muted />}                      {balanceSelectedAdjustment !== 0 && <PLRow label="Admin-selected Remaining Balance adjustment" value={(balanceSelectedAdjustment > 0 ? "+ " : "- ") + money(displayFinanceAmount(Math.abs(balanceSelectedAdjustment), fakeFinanceDisplay))} muted />}
                      <View style={styles.plDivider} />
                      <PLRow label="Remaining balance (selected period closing)" value={money(displayFinanceAmount(balanceSelectedRemaining, fakeFinanceDisplay))} bold tone={balanceSelectedRemaining >= 0 ? "success" : "error"} />
                      <PLRow label="Period movement (closing − opening carried forward)" value={(balanceSelectedRemaining - Number(balanceSelectedReport?.remaining_balance_opening_carry ?? openingMovementForBalance.carryBefore) >= 0 ? "+ " : "- ") + money(displayFinanceAmount(Math.abs(balanceSelectedRemaining - Number(balanceSelectedReport?.remaining_balance_opening_carry ?? openingMovementForBalance.carryBefore)), fakeFinanceDisplay))} muted />
                      <View style={{ marginTop: 12, paddingTop: 10, borderTopWidth: 1, borderTopColor: colors.divider }}>
                        <Text style={styles.detailHeader}>All-time remaining balance</Text>
                        <Text style={styles.detailBig}>{money(displayFinanceAmount(balanceAllTime, fakeFinanceDisplay))}</Text>
                      </View>
                      <Text style={styles.balanceHint}>{grossHidden ? "Remaining balance for the selected date." : "Opening balance carried forward + Total Sell − Gross Profit before partner allocation − supplier payments − COGS expenses + supplier refunds + opening budget entries ± admin-selected adjustment = closing remaining balance. Partner allocation does not change Remaining Balance. Customer receipts are shown separately, not counted twice."}</Text>
                    </Card>
                    <Card>
                      <Text style={styles.detailHeader}>Sales and supplier cash movements</Text>
                      {balanceDaySales.map((s: any) => (
                        <View key={"sale-"+s.id} style={styles.detailLine}>
                          <View style={{flex:1}}>
                            <Text style={styles.detailLabel}>{s.invoice_no} · {s.customer_name || "Walk-in"} · {saleBusinessDateLabel(s)}</Text>
                            {(s.items || []).map((it:any, idx:number) => (
                              <Text key={idx} style={styles.itemFinance}>{it.name} · Qty {it.quantity} × {money(it.unit_price)} = {money(it.line_total)}</Text>
                            ))}
                          </View>
                          <Text style={styles.detailValue}>{money(displayFinanceAmount(s.total, fakeFinanceDisplay))}</Text>
                        </View>
                      ))}
                      {balanceDayReturns.map((r: any) => (
                        <View key={"return-"+r.id} style={styles.detailLine}>
                          <Text style={styles.detailLabel}>Sale return · {r.invoice_no || "Return"}</Text>
                          <Text style={styles.detailOut}>-{money(displayFinanceAmount(r.refund_total, fakeFinanceDisplay))}</Text>
                        </View>
                      ))}
                      {balanceDayExpenses.filter((e: any) => expenseBucket(e) === "cogs").map((e: any) => (
                        <View key={"expense-"+e.id} style={styles.detailLine}>
                          <Text style={styles.detailLabel}>{e.title} · {e.bucket}</Text>
                          <Text style={styles.detailOut}>-{money(displayFinanceAmount(e.amount, fakeFinanceDisplay))}</Text>
                        </View>
                      ))}
                      {balanceDayPayments.filter((p: any) => isSupplierPayment(p) || isSupplierRefund(p)).map((p: any) => (
                        <View key={"pay-"+p.id} style={styles.detailLine}>
                          <Text style={styles.detailLabel}>{p.party_name || "Party"} · {p.kind}</Text>
                          <Text style={isSupplierPayment(p) || p.kind === "customer_refund" ? styles.detailOut : styles.detailValue}>{isSupplierPayment(p) || p.kind === "customer_refund" ? "-" : "+"}{money(displayFinanceAmount(p.amount, fakeFinanceDisplay))}</Text>
                        </View>
                      ))}
                    </Card>
                    <Card>
                      <Text style={styles.detailHeader}>Selected period closing balance</Text>
                      <Text style={styles.detailBig}>{money(displayFinanceAmount(balanceSelectedRemaining, fakeFinanceDisplay))}</Text>
                      <Text style={styles.balanceHint}>Period movement {money(displayFinanceAmount(balanceSelectedRemaining - Number(balanceSelectedReport?.remaining_balance_opening_carry ?? openingMovementForBalance.carryBefore), fakeFinanceDisplay))}. Closing = opening carried forward + period movement. All-time can equal selected closing when no movement happened after the selected date.</Text>
                    </Card>
                  </>
                )}
              </ScrollView>
            </View>
          </Modal>

          <Card>
            <View style={styles.chartHeader}>
              <View style={{ flex: 1 }}>
                <Text style={styles.cardTitle}>Business performance</Text>
                <Text style={styles.chartSub}>{range === "day" ? (exactDate || "Selected day") : range === "month" ? (validMonth || "Selected month") : range === "year" ? (validYear || "Selected year") : range === "custom" ? (validFrom && validTo ? validFrom + " to " + validTo : "Selected dates") : range === "all" ? "All time" : range} · {Number(data.transactions ?? 0)} sales · {Number(data.units_sold ?? 0)} units sold</Text>
              </View>
              <MaterialDesignIcons name="chart-bar" size={22} color={colors.brandPrimary} />
            </View>
            <Text style={styles.chartLegend}>Amount bars use the same PKR scale. Percentages show the labelled margin or ratio.</Text>
            {chartItems.map((item) => {
              const width = item.hidden ? 0 : Math.max(0, Math.min(100, Math.abs(item.value) / chartMaximum * 100));
              return (
                <View key={item.key} style={styles.chartRow}>
                  <View style={styles.chartLabelRow}>
                    <View style={{ flex: 1, paddingRight: 8 }}>
                      <Text style={styles.chartLabel}>{item.label}</Text>
                      <Text style={styles.chartPercent}>{item.percent}</Text>
                    </View>
                    <Text style={styles.chartValue}>{item.hidden ? "Rs ****" : money(item.value)}</Text>
                  </View>
                  <View style={styles.chartTrack}>
                    <View style={[styles.chartBar, { width: `${width}%`, backgroundColor: item.tone }]} />
                  </View>
                </View>
              );
            })}
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", borderTopWidth: 1, borderTopColor: colors.border, marginTop: 12, paddingTop: 12 }}>
              <View style={{ flex: 1, paddingRight: 8 }}>
                <Text style={styles.chartLabel}>Inventory value</Text>
                <Text style={styles.chartPercent}>Current stock valuation</Text>
              </View>
              <Text style={styles.chartValue}>{money(chartInventoryValue)}</Text>
            </View>
            <Text style={styles.chartFootnote}>Sales, revenue and profit follow the selected period. Inventory is valued separately using current on-hand stock and weighted unit cost; it is not divided by period revenue.</Text>
          </Card>
          {/* Profit & loss breakdown */}
          {<Card>
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginBottom: 8 }}>
              <Text style={styles.cardTitle}>Profit breakdown</Text>
              <View />
            </View>
            <PLRow label="Gross sales" value={money(displayFinanceAmount(data.gross_revenue, fakeFinanceDisplay))} />
            <PLRow label="Discount given" value={"- " + money(displayFinanceAmount(periodDiscount, fakeFinanceDisplay))} muted />
            <PLRow label="Returns / refunds" value={"- " + money(displayFinanceAmount(data.returns_total, fakeFinanceDisplay))} muted />
            <PLRow label="Net sales" value={money(displayFinanceAmount(data.revenue, fakeFinanceDisplay))} />
            <PLRow label="Inventory purchase (goods sold)" value={"- " + money(displayFinanceAmount(data.cogs_goods, fakeFinanceDisplay))} muted />
            <View style={styles.plDivider} />
            {!grossHidden && allocatedGrossForPeriod !== 0 && <>
              <PLRow label="Gross profit before partner allocation" value={money(displayFinanceAmount(grossProfitBeforeAllocation, fakeFinanceDisplay))} />
              <PLRow label="Less: partner allocation from Gross Profit" value={"- " + money(displayFinanceAmount(allocatedGrossForPeriod, fakeFinanceDisplay))} muted />
            </>}
            <PLRow label={fakeFinanceDisplay ? "Gross profit" : "Gross profit"} value={grossHidden ? "Rs ****" : money(fakeFinanceDisplay ? fakeReportProfit(data) : data.gross_profit)} bold tone="info" />
            <PLRow label="Personal expenses" value={"- " + money(displayFinanceAmount(data.personal_expenses, fakeFinanceDisplay))} muted />
            <PLRow label="Operating expenses" value={"- " + money(displayFinanceAmount(data.operating_expenses, fakeFinanceDisplay))} muted />
            {!netHidden && <>
              <PLRow label="Lost product deduction from Net Profit" value={"- " + money(displayFinanceAmount(data.lost_products_net_profit_deduction ?? 0, fakeFinanceDisplay))} muted />
              <PLRow label="Profit product addition to Net Profit" value={"+ " + money(displayFinanceAmount(data.profit_products_net_profit_addition ?? 0, fakeFinanceDisplay))} muted />
              {Number(data.net_profit_adjustment ?? 0) !== 0 && <PLRow label="Other admin-selected stock adjustments" value={(Number(data.net_profit_adjustment) > 0 ? "+ " : "- ") + money(displayFinanceAmount(Math.abs(Number(data.net_profit_adjustment)), fakeFinanceDisplay))} muted />}
              <View style={styles.plDivider} />
            </>}
            {!netHidden && allocatedNetForPeriod !== 0 && <PLRow label="Less: partner allocation from Net Profit" value={"- " + money(displayFinanceAmount(allocatedNetForPeriod, fakeFinanceDisplay))} muted />}
            <PLRow label={fakeFinanceDisplay ? "Net profit" : "Net profit"} value={netHidden ? "Rs ****" : money(fakeFinanceDisplay ? fakeReportNetProfit(data) : data.net_profit)} bold tone={(fakeFinanceDisplay ? fakeReportNetProfit(data) : data.net_profit) >= 0 ? "success" : "error"} />
          </Card>}

          {/* Remaining balance (cash) */}
          <Card>
            <Text style={styles.cardTitle}>Remaining balance</Text>
            <PLRow label="Opening balance (carried forward)" value={money(displayFinanceAmount(data.remaining_balance_opening_carry ?? 0, fakeFinanceDisplay))} />
            <PLRow label="Total Sell (net sales)" value={plusRow(displayFinanceAmount(data.total_sell ?? data.revenue, fakeFinanceDisplay))} />
            <PLRow label="Less: Gross Profit before partner allocation" value={minusRow(displayFinanceAmount(data.gross_profit_before_partner_allocation ?? 0, fakeFinanceDisplay))} muted />
            <PLRow label="Total Sell − Gross Profit before partner allocation" value={plusRow(displayFinanceAmount(data.total_sell_minus_gross_profit_before_partner_allocation ?? data.sales_income ?? 0, fakeFinanceDisplay))} muted />
            <PLRow label="Supplier payments (paid out)" value={minusRow(displayFinanceAmount(data.supplier_payments, fakeFinanceDisplay))} muted />
            <PLRow label="Direct / purchase expenses" value={minusRow(displayFinanceAmount(data.cogs_expenses, fakeFinanceDisplay))} muted />
            <PLRow label="Supplier refunds" value={plusRow(displayFinanceAmount(data.supplier_refunds ?? 0, fakeFinanceDisplay))} muted />
            {Number(data.opening_purchase_budget ?? openingBudgetForOverviewPeriod) !== 0 && <PLRow label="Opening purchase budget (one time, this period only)" value={plusRow(displayFinanceAmount(data.opening_purchase_budget ?? openingBudgetForOverviewPeriod, fakeFinanceDisplay))} muted />}            {Number(data.remaining_balance_adjustment ?? 0) !== 0 && <PLRow label="Admin-selected Remaining Balance adjustment" value={(Number(data.remaining_balance_adjustment) > 0 ? "+ " : "- ") + money(displayFinanceAmount(Math.abs(Number(data.remaining_balance_adjustment)), fakeFinanceDisplay))} muted />}
            <View style={styles.plDivider} />
            <PLRow
              label="Remaining balance"
              value={money(displayFinanceAmount(data.remaining_balance, fakeFinanceDisplay))}
              bold
              tone={data.remaining_balance >= 0 ? "success" : "error"}
            />
            <PLRow label="Total income in (selected period)" value={plusRow(displayFinanceAmount(data.income_in ?? 0, fakeFinanceDisplay))} muted />
            <PLRow label="Total income out (selected period)" value={minusRow(displayFinanceAmount(data.income_out ?? 0, fakeFinanceDisplay))} muted />
            {!!data.rb_daily?.length && <>
              <Text style={[styles.detailHeader, { marginTop: 12 }]}>Date-by-date comparison</Text>
              {data.rb_daily.slice(-31).map((row) => (
                <PLRow key={"rb-day-"+row.date} label={`${row.date} · In ${money(displayFinanceAmount(row.income_in, fakeFinanceDisplay))} · Out ${money(displayFinanceAmount(row.income_out, fakeFinanceDisplay))} · Net ${row.net >= 0 ? "+" : "-"}${money(displayFinanceAmount(Math.abs(row.net), fakeFinanceDisplay))}`} value={money(displayFinanceAmount(row.closing_balance, fakeFinanceDisplay))} muted />
              ))}
            </>}
            {!!data.rb_monthly?.length && <>
              <Text style={[styles.detailHeader, { marginTop: 12 }]}>Monthly comparison</Text>
              {data.rb_monthly.slice(-12).map((row) => (
                <PLRow key={"rb-month-"+row.month} label={`${row.month} · In ${money(displayFinanceAmount(row.income_in, fakeFinanceDisplay))} · Out ${money(displayFinanceAmount(row.income_out, fakeFinanceDisplay))} · Net ${row.net >= 0 ? "+" : "-"}${money(displayFinanceAmount(Math.abs(row.net), fakeFinanceDisplay))}`} value={money(displayFinanceAmount(row.closing_balance, fakeFinanceDisplay))} muted />
              ))}
            </>}
            <Text style={styles.balanceHint}>Closing balance for the selected date: opening balance carried forward + Total Sell − Gross Profit before partner allocation − supplier payments − COGS expenses + supplier refunds + opening entries ± adjustment. Partner allocation does not change Remaining Balance. Opening purchase budget is set in Settings only. Supplier payments reduce remaining balance; supplier refunds increase it. Operating expenses are cut from Gross Profit only, not deducted here; personal expenses are not deducted. Cash received from customers is collection of sales already counted, not counted twice.</Text>
          </Card>

          {/* Cash & payments */}
          <Card>
            <Text style={styles.cardTitle}>Cash & payments</Text>
            <PLRow label="Cash received from customers" value={money(displayFinanceAmount(data.customer_receipts, fakeFinanceDisplay))} />
            <PLRow label="Paid to suppliers" value={"- " + money(displayFinanceAmount(data.supplier_payments, fakeFinanceDisplay))} muted />
          </Card>

          <View style={styles.grid}>
            <Pressable style={styles.statPressable} onPress={() => setFinanceDetailsOpen("units")}><StatTile label="Units sold" value={String(data.units_sold)} icon="cube-outline" tone="brand" /></Pressable>
            <Pressable style={styles.statPressable} onPress={() => setFinanceDetailsOpen("purchases")}><StatTile label="Purchases" value={money(Number(data.purchase_total ?? 0))} icon="truck" tone="warning" /></Pressable>
            <Pressable style={styles.statPressable} onPress={() => setFinanceDetailsOpen("inventory")}><StatTile label="Inventory value" value={money(Number(data.inventory_value ?? 0))} icon="warehouse" tone="info" /></Pressable>
            <Pressable style={styles.statPressable} onPress={() => setFinanceDetailsOpen("products")}><StatTile label="Products" value={String(data.product_count)} icon="package-variant-closed" tone="muted" /></Pressable>
          </View>

          {/* Low stock */}
          <Card>
            <View style={styles.lowHead}>
              <Text style={styles.cardTitle}>Low stock alerts</Text>
              <Badge text={`${data.low_stock.length}`} tone={data.low_stock.length ? "warning" : "success"} />
            </View>
            {data.low_stock.length === 0 ? (
              <Text style={styles.okText}>All products are well stocked.</Text>
            ) : (
              data.low_stock.map((p) => (
                <View key={p.id} style={styles.lowRow}>
                  <MaterialDesignIcons name="alert-circle" size={18} color={colors.warning} />
                  <Text style={styles.lowName}>{p.name}</Text>
                  <Text style={styles.lowQty}>{p.quantity} left</Text>
                </View>
              ))
            )}
          </Card>
        </ScrollView>
      )}
    </View>
  );
}

function PLRow({
  label,
  value,
  bold,
  muted,
  tone,
}: {
  label: string;
  value: string;
  bold?: boolean;
  muted?: boolean;
  tone?: "info" | "success" | "error";
}) {
  const styles = useStyles();
  const { colors } = useTheme();
  const color = tone ? { info: colors.info, success: colors.success, error: colors.error }[tone] : colors.onSurface;
  return (
    <View style={styles.plRow}>
      <Text style={[styles.plLabel, muted && { color: colors.muted }]}>{label}</Text>
      <Text style={[styles.plValue, bold && styles.plBold, { color: bold ? color : colors.onSurface }]}>{value}</Text>
    </View>
  );
}

const useStyles = makeStyles((colors) => ({
  root: { flex: 1, backgroundColor: colors.surface },
  grid: { flexDirection: "row", flexWrap: "wrap", gap: 10 },
  financeGrid: { flexDirection: "row", flexWrap: "wrap", gap: 10 },
  statPressable: { width: "48%", flexGrow: 0, flexShrink: 1 },
  detailHeader: { fontSize: 16, fontWeight: "900", color: colors.onSurface, marginBottom: 8 },
  detailLine: { flexDirection: "row", justifyContent: "space-between", gap: 10, paddingVertical: 9, borderBottomWidth: 1, borderBottomColor: colors.divider },
  detailLabel: { flex: 1, fontSize: 12, lineHeight: 17, color: colors.onSurfaceSecondary },
  detailValue: { fontSize: 13, fontWeight: "800", color: colors.success },
  detailOut: { fontSize: 13, fontWeight: "800", color: colors.error },
  detailBig: { fontSize: 28, fontWeight: "900", color: colors.brandPrimary },
  itemFinance: { fontSize: 12, lineHeight: 17, color: colors.onSurfaceSecondary, marginTop: 2 },
  dateFilter: { flexDirection: "row", alignItems: "center", gap: 8, marginHorizontal: 16, marginTop: 8, paddingHorizontal: 14, height: 46, borderRadius: 12, backgroundColor: colors.surfaceTertiary, borderWidth: 1, borderColor: colors.border },
  dateInput: { flex: 1, fontSize: 14, color: colors.onSurface },
  clearDate: { color: colors.brandPrimary, fontWeight: "800", fontSize: 12 },
  dateHint: { marginHorizontal: 18, marginTop: 5, fontSize: 11, color: colors.warning },
  dateValue: { flex: 1, fontSize: 15, fontWeight: "800", color: colors.onSurface },
  customDateRow: { flexDirection: "row", gap: 8, marginHorizontal: 16 },
  customDateBox: { flex: 1, marginHorizontal: 0 },
  dateBoxInner: { flex: 1, flexDirection: "row", alignItems: "center", gap: 8 },
  cardTitle: { fontSize: 15, fontWeight: "800", color: colors.onSurface, marginBottom: 10 },
  chartHeader: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginBottom: 10 },
  chartSub: { fontSize: 12, color: colors.muted, marginTop: -6, marginBottom: 8 },
  chartRow: { gap: 5, marginBottom: 10 },
  chartLabelRow: { flexDirection: "row", justifyContent: "space-between", alignItems: "center" },
  chartLabel: { fontSize: 12, fontWeight: "700", color: colors.onSurfaceSecondary },
  chartPercent: { fontSize: 11, fontWeight: "700", color: colors.muted, marginTop: 2 },
  chartValue: { fontSize: 12, fontWeight: "800", color: colors.onSurface },
  chartLegend: { fontSize: 11, color: colors.muted, marginTop: -6, marginBottom: 10 },
  chartFootnote: { fontSize: 10, lineHeight: 15, color: colors.muted, marginTop: 4 },
  chartTrack: { height: 9, borderRadius: 5, backgroundColor: colors.surfaceTertiary, overflow: "hidden" },
  chartBar: { height: "100%", borderRadius: 5 },
  cashierGreeting: { fontSize: 13, color: colors.muted, marginBottom: 12 },
  quickGrid: { flexDirection: "row", flexWrap: "wrap", gap: 10 },
  quickBtn: { width: "48%", minHeight: 78, padding: 14, borderRadius: 14, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface, justifyContent: "center", gap: 7 },
  quickText: { fontSize: 13, fontWeight: "800", color: colors.onSurface },
  permissionText: { fontSize: 13, lineHeight: 19, color: colors.onSurfaceSecondary },
  plRow: { flexDirection: "row", justifyContent: "space-between", alignItems: "flex-start", gap: 10, paddingVertical: 5 },
  plLabel: { flex: 1, fontSize: 14, lineHeight: 19, color: colors.onSurfaceSecondary },
  plValue: { flexShrink: 0, textAlign: "right", fontSize: 14, lineHeight: 19, color: colors.onSurface, fontWeight: "600" },
  plBold: { fontSize: 17, fontWeight: "800" },
  plDivider: { height: 1, backgroundColor: colors.divider, marginVertical: 6 },
  lowHead: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginBottom: 10 },
  okText: { fontSize: 14, color: colors.muted },
  balanceHint: { fontSize: 12, color: colors.muted, marginTop: 8, fontStyle: "italic" },
  lowRow: { flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 6 },
  lowName: { flex: 1, fontSize: 14, color: colors.onSurface, fontWeight: "600" },
  lowQty: { fontSize: 13, color: colors.warning, fontWeight: "700" },
}));
