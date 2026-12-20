import { useCallback, useMemo, useState } from "react";
import { Pressable, RefreshControl, ScrollView, Text, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useFocusEffect, useRouter } from "expo-router";
import { MaterialDesignIcons } from "@react-native-vector-icons/material-design-icons";

import { useReport } from "@/src/data";
import { Card, ChipRow, Loader, ScreenHeader, StatTile, money } from "@/src/ui";
import { makeStyles, useTheme } from "@/src/theme";
import { DateCalendar } from "@/src/components/date-calendar";
import { useFakeFinanceDisplay, fakeDisplayAmount, fakeReportRevenue, fakeReportProfit, fakeReportNetProfit } from "@/src/utils/finance-display";
import { useProfitVisibility } from "@/src/security/finance-security";
import { ProfitVisibilityToggle } from "@/src/components/profit-visibility-toggle";

// Daily / Weekly / Monthly / Yearly. The keys map to the ranges the offline
// report engine (src/data.ts -> localReport) already understands.
const RANGES = [
  { key: "today", label: "Daily" },
  { key: "week", label: "Weekly" },
  { key: "month", label: "Monthly" },
  { key: "year", label: "Yearly" },
] as const;

// Human-readable label describing the period a range covers right now.
function periodLabel(range: string): string {
  const now = new Date();
  const opts: Intl.DateTimeFormatOptions = { day: "2-digit", month: "short", year: "numeric" };
  if (range === "today") {
    return now.toLocaleDateString(undefined, { weekday: "long", day: "2-digit", month: "short", year: "numeric" });
  }
  if (range === "week") {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const day = d.getDay();
    const diff = day === 0 ? 6 : day - 1;
    d.setDate(d.getDate() - diff);
    return `${d.toLocaleDateString(undefined, opts)} — ${now.toLocaleDateString(undefined, opts)}`;
  }
  if (range === "month") {
    return now.toLocaleDateString(undefined, { month: "long", year: "numeric" });
  }
  if (range === "year") {
    return String(now.getFullYear());
  }
  return "";
}

export default function Reports() {
  const styles = useStyles();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const fakeFinanceDisplay = useFakeFinanceDisplay();
  const { grossHidden, netHidden } = useProfitVisibility();

  const [range, setRange] = useState<string>("today");
  const [date, setDate] = useState("");
  const [calendarOpen, setCalendarOpen] = useState(false);
  const exactDate = /^\d{4}-\d{2}-\d{2}$/.test(date.trim()) ? date.trim() : "";
  const selectedRange = exactDate ? `date:${exactDate}` : range;
  const { data, isLoading, refetch, isRefetching } = useReport(selectedRange);
  // Returning from Payments must show the supplier payment cut at once,
  // not the 30s-stale cached report.
  useFocusEffect(useCallback(() => { void refetch(); }, [refetch]));

  const label = useMemo(() => exactDate ? new Date(`${exactDate}T00:00:00`).toLocaleDateString(undefined, { weekday: "long", day: "2-digit", month: "short", year: "numeric" }) : periodLabel(range), [range, exactDate]);
  const netPurchases = data ? (fakeFinanceDisplay ? fakeDisplayAmount(data.purchase_total) : Number(data.purchase_total ?? 0)) : 0;
  const displayGrossProfit = data ? (fakeFinanceDisplay ? fakeReportProfit(data) : Number(data.gross_profit ?? 0)) : 0;
  const displayNetProfit = data ? (fakeFinanceDisplay ? fakeReportNetProfit(data) : Number(data.net_profit ?? 0)) : 0;
  const lostStockTransfer = Number(data?.lost_stock_gross_profit_transfer ?? 0);
  const grossProfitBeforeLostStock = Number(data?.gross_profit_before_lost_stock ?? (Number(data?.gross_profit ?? 0) + lostStockTransfer));
  const lostStockRows = data?.lost_stock_transfers ?? [];
  // Allocation already cuts headline Gross/Net in the report; rows below
  // only explain the cut, never subtract it again.
  const allocatedGross = Number(data?.partner_allocation_gross_profit ?? 0);
  const allocatedNet = Number(data?.partner_allocation_net_profit ?? 0);
  const grossBeforeAllocation = Number(data?.gross_profit_before_partner_allocation ?? (Number(data?.gross_profit ?? 0) + allocatedGross));

  return (
    <View style={styles.root}>
      <ScreenHeader
        title="Reports"
        subtitle="Daily · Weekly · Monthly · Yearly"
        topInset={insets.top}
        onBack={() => router.back()}
      />
      <ChipRow options={RANGES as any} value={range} onChange={setRange} testIDPrefix="report-range" />
      <Pressable style={styles.dateFilter} onPress={() => setCalendarOpen(true)}>
        <MaterialDesignIcons name="calendar-search" size={20} color={colors.brandPrimary} />
        <Text style={styles.dateInput}>{date ? new Date(date+"T12:00:00").toLocaleDateString() : "Select exact date"}</Text>
        {!!date && <Pressable onPress={(e) => { e.stopPropagation(); setDate(""); }} hitSlop={8}><MaterialDesignIcons name="close-circle" size={19} color={colors.muted} /></Pressable>}
      </Pressable>
      <DateCalendar visible={calendarOpen} initialIso={date} onSelect={setDate} onClose={() => setCalendarOpen(false)} />
      <Text style={styles.dateHint}>{exactDate ? "Showing the finance statement for this exact date." : "Leave the date empty to use Daily / Weekly / Monthly / Yearly."}</Text>

      {isLoading || !data ? (
        <Loader />
      ) : (
        <ScrollView
          contentContainerStyle={{ padding: 16, paddingBottom: insets.bottom + 32, gap: 14 }}
          refreshControl={
            <RefreshControl refreshing={isRefetching} onRefresh={refetch} tintColor={colors.brandPrimary} />
          }
        >
          {/* Period banner */}
          <View style={styles.periodBanner} testID="report-period">
            <MaterialDesignIcons name="calendar-range" size={18} color={colors.brandPrimary} />
            <Text style={styles.periodText}>{label}</Text>
          </View>

          {/* Headline tiles */}
          <View style={styles.grid}>
            <StatTile label="Sales (net)" value={money(fakeFinanceDisplay ? fakeReportRevenue(data) : data.revenue)} icon="cart" tone="brand" testID="report-sales" />
            <StatTile label="Purchases" value={money(netPurchases)} icon="truck" tone="warning" testID="report-purchases" />
            <StatTile label="Returns / refunds" value={money(fakeFinanceDisplay ? fakeDisplayAmount(data.returns_total) : data.returns_total)} icon="cash-refund" tone="error" testID="report-returns" />
            <StatTile label="Expenses" value={money(fakeFinanceDisplay ? fakeDisplayAmount(data.total_expenses) : data.total_expenses)} icon="cash-multiple" tone="info" testID="report-expenses" />
          </View>

          {!netHidden && <StatTile
            label={fakeFinanceDisplay ? "Net profit" : "Net profit"}
            value={money(displayNetProfit)}
            icon="trending-up"
            tone={displayNetProfit >= 0 ? "success" : "error"}
            testID="report-net-profit"
          />}
          <StatTile
            label="Closing Remaining Balance (selected period)"
            value={money(fakeFinanceDisplay ? fakeDisplayAmount(data.remaining_balance) : data.remaining_balance)}
            icon="wallet"
            tone={Number(data.remaining_balance ?? 0) >= 0 ? "success" : "error"}
            testID="report-remaining-balance"
          />

          {/* Remaining Balance income in/out + comparison */}
          <Card>
            <SectionHead icon="wallet" title="Remaining Balance — Total Sell − Gross Profit before partner allocation" tone={colors.success} />
            <Row label="Opening balance carried forward (includes opening budget once)" value={money(fakeFinanceDisplay ? fakeDisplayAmount(data.remaining_balance_opening_carry ?? 0) : data.remaining_balance_opening_carry ?? 0)} />
            <Row label="Total Sell (net sales)" value={"+ " + money(fakeFinanceDisplay ? fakeDisplayAmount(data.total_sell ?? data.revenue) : data.total_sell ?? data.revenue)} />
            <Row label="Less: Gross Profit before partner allocation" value={"- " + money(fakeFinanceDisplay ? fakeDisplayAmount(data.gross_profit_before_partner_allocation ?? 0) : data.gross_profit_before_partner_allocation ?? 0)} muted />
            <Row label="Total Sell − Gross Profit before partner allocation" value={"+ " + money(fakeFinanceDisplay ? fakeDisplayAmount(data.total_sell_minus_gross_profit_before_partner_allocation ?? data.sales_income ?? 0) : data.total_sell_minus_gross_profit_before_partner_allocation ?? data.sales_income ?? 0)} muted />
            <Row label="Income in — Supplier refunds" value={"+ " + money(fakeFinanceDisplay ? fakeDisplayAmount(data.supplier_refunds ?? 0) : data.supplier_refunds ?? 0)} muted />
            {Number(data.opening_purchase_budget ?? 0) !== 0 && <Row label="Income in — Opening budget (one time, this period only)" value={"+ " + money(fakeFinanceDisplay ? fakeDisplayAmount(data.opening_purchase_budget ?? 0) : data.opening_purchase_budget ?? 0)} muted />}
            <Row label="Income out — Supplier payments" value={"- " + money(fakeFinanceDisplay ? fakeDisplayAmount(data.supplier_payments) : data.supplier_payments)} muted />
            <Row label="Income out — Direct / purchase expenses" value={"- " + money(fakeFinanceDisplay ? fakeDisplayAmount(data.cogs_expenses) : data.cogs_expenses)} muted />
            {Number(data.remaining_balance_adjustment ?? 0) !== 0 && <Row label={Number(data.remaining_balance_adjustment) > 0 ? "Income in — Admin-selected adjustment" : "Income out — Admin-selected adjustment"} value={(Number(data.remaining_balance_adjustment) > 0 ? "+ " : "- ") + money(fakeFinanceDisplay ? fakeDisplayAmount(Math.abs(Number(data.remaining_balance_adjustment))) : Math.abs(Number(data.remaining_balance_adjustment)))} muted />}
            <Row label="Total income in" value={"+ " + money(fakeFinanceDisplay ? fakeDisplayAmount(data.income_in ?? 0) : data.income_in ?? 0)} />
            <Row label="Total income out" value={"- " + money(fakeFinanceDisplay ? fakeDisplayAmount(data.income_out ?? 0) : data.income_out ?? 0)} />
            <Divider />
            <Row label="Closing Remaining Balance" value={money(fakeFinanceDisplay ? fakeDisplayAmount(data.remaining_balance) : data.remaining_balance)} bold tone={Number(data.remaining_balance ?? 0) >= 0 ? "success" : "error"} />
            <Text style={{ color: colors.muted, fontSize: 12, marginTop: 8 }}>Selected date closing balance = opening balance carried forward + Total Sell − Gross Profit before partner allocation − supplier payments − COGS expenses + supplier refunds + opening entries ± adjustment. Partner allocation does not change Remaining Balance. Cash received from customers ({money(fakeFinanceDisplay ? fakeDisplayAmount(data.customer_receipts) : data.customer_receipts)}) is collection of sales already counted, not counted twice. Operating/personal expenses are not deducted here (operating cuts Gross Profit only).</Text>
            {!!data.rb_daily?.length && <>
              <Text style={{ color: colors.onSurface, fontWeight: "700", marginTop: 12, marginBottom: 4 }}>Date-by-date comparison (last 31 days)</Text>
              {data.rb_daily.slice(-31).map((row) => (
                <Row key={"rb-day-"+row.date} label={`${row.date} · In ${money(fakeFinanceDisplay ? fakeDisplayAmount(row.income_in) : row.income_in)} · Out ${money(fakeFinanceDisplay ? fakeDisplayAmount(row.income_out) : row.income_out)} · Net ${row.net >= 0 ? "+" : "-"}${money(fakeFinanceDisplay ? fakeDisplayAmount(Math.abs(row.net)) : Math.abs(row.net))}`} value={money(fakeFinanceDisplay ? fakeDisplayAmount(row.closing_balance) : row.closing_balance)} muted />
              ))}
            </>}
            {!!data.rb_monthly?.length && <>
              <Text style={{ color: colors.onSurface, fontWeight: "700", marginTop: 12, marginBottom: 4 }}>Monthly comparison (last 12 months)</Text>
              {data.rb_monthly.slice(-12).map((row) => (
                <Row key={"rb-month-"+row.month} label={`${row.month} · In ${money(fakeFinanceDisplay ? fakeDisplayAmount(row.income_in) : row.income_in)} · Out ${money(fakeFinanceDisplay ? fakeDisplayAmount(row.income_out) : row.income_out)} · Net ${row.net >= 0 ? "+" : "-"}${money(fakeFinanceDisplay ? fakeDisplayAmount(Math.abs(row.net)) : Math.abs(row.net))}`} value={money(fakeFinanceDisplay ? fakeDisplayAmount(row.closing_balance) : row.closing_balance)} muted />
              ))}
            </>}
          </Card>

          {/* Sales */}
          <Card>
            <SectionHead icon="cart" title="Sales" tone={colors.brandPrimary} />
            <Row label="Gross sales" value={money(fakeFinanceDisplay ? fakeDisplayAmount(data.gross_revenue) : data.gross_revenue)} />
            <Row label="Less: discounts given" value={"- " + money(fakeFinanceDisplay ? fakeDisplayAmount(data.discount_total ?? Math.max(0, Number(data.gross_revenue ?? 0) - Number(data.revenue ?? 0) - Number(data.returns_total ?? 0))) : data.discount_total ?? Math.max(0, Number(data.gross_revenue ?? 0) - Number(data.revenue ?? 0) - Number(data.returns_total ?? 0)))} muted />
            <Row label="Less: returns / refunds" value={"- " + money(fakeFinanceDisplay ? fakeDisplayAmount(data.returns_total) : data.returns_total)} muted />
            <Divider />
            <Row label="Net sales" value={money(fakeFinanceDisplay ? fakeReportRevenue(data) : data.revenue)} bold tone="brand" />
            {(Number(data.zero_cost_sold_quantity ?? 0) > 0 || Number(data.zero_cost_stock_quantity ?? 0) > 0) && (
              <Text style={{ color: colors.error, fontSize: 12, marginTop: 8 }}>
                Zero-cost check: {Number(data.zero_cost_sold_quantity ?? 0)} sold unit(s) worth {money(fakeFinanceDisplay ? fakeDisplayAmount(data.zero_cost_sales_value ?? 0) : data.zero_cost_sales_value ?? 0)} had Rs0 recorded cost, so that amount counted as pure profit. {Number(data.zero_cost_stock_quantity ?? 0)} stock unit(s) also have Rs0 cost. Check purchase cost / product purchase price for those items; profit is too high until cost is recorded.
              </Text>
            )}
            <Row label="Transactions" value={String(data.transactions)} muted />
            <Row label="Units sold" value={String(data.units_sold)} muted />
          </Card>

          {/* Purchases */}
          <Card>
            <SectionHead icon="truck" title="Purchases" tone={colors.warning} />
            <Row label="Gross purchases" value={money(fakeFinanceDisplay ? netPurchases : Number(data.purchase_gross ?? data.purchase_total))} />
            <Row label="Less: purchase returns" value={"- " + money(fakeFinanceDisplay ? fakeDisplayAmount(data.purchase_returns_total ?? 0) : data.purchase_returns_total ?? 0)} muted />
            <Divider />
            <Row label="Net purchases" value={money(netPurchases)} bold tone="warning" />
          </Card>

          {/* Returns & refunds */}
          <Card>
            <SectionHead icon="cash-refund" title="Returns & refunds" tone={colors.error} />
            <Row label="Refund amount" value={money(fakeFinanceDisplay ? fakeDisplayAmount(data.returns_total) : data.returns_total)} bold tone="error" />
            <Row label="Return transactions" value={String(data.returns_count)} muted />
            <Row label="Purchase returns" value={money(fakeFinanceDisplay ? fakeDisplayAmount(data.purchase_returns_total) : data.purchase_returns_total ?? 0)} muted />
          </Card>

          {/* Expenses */}
          <Card>
            <SectionHead icon="cash-multiple" title="Expenses" tone={colors.info} />
            <Row label="Direct / purchase expenses" value={money(fakeFinanceDisplay ? fakeDisplayAmount(data.cogs_expenses) : data.cogs_expenses)} />
            <Row label="Operating expenses" value={money(fakeFinanceDisplay ? fakeDisplayAmount(data.operating_expenses) : data.operating_expenses)} />
            <Row label="Personal expenses" value={money(fakeFinanceDisplay ? fakeDisplayAmount(data.personal_expenses) : data.personal_expenses)} />
            <Row label="Lost product loss" value={"- " + money(fakeFinanceDisplay ? fakeDisplayAmount(data.lost_products_net_profit_deduction ?? 0) : data.lost_products_net_profit_deduction ?? 0)} />
            <Divider />
            <Row label="Total expenses" value={money(fakeFinanceDisplay ? fakeDisplayAmount(data.total_expenses) : data.total_expenses)} bold tone="info" />
          </Card>

          {/* Profit */}
          <Card>
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
              <SectionHead icon="chart-line" title="Profit" tone={colors.success} />
              <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 3 }}><Text style={{ color: colors.muted, fontSize: 10 }}>Gross</Text><ProfitVisibilityToggle kind="gross" /></View>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 3 }}><Text style={{ color: colors.muted, fontSize: 10 }}>Net</Text><ProfitVisibilityToggle kind="net" /></View>
              </View>
            </View>
            {!grossHidden && lostStockTransfer > 0 && <>
              <Row label="Gross profit before stock transfer" value={money(fakeFinanceDisplay ? fakeDisplayAmount(grossProfitBeforeLostStock) : grossProfitBeforeLostStock)} />
              <Row label="Less: lost stock moved to Remaining Balance" value={"- " + money(fakeFinanceDisplay ? fakeDisplayAmount(lostStockTransfer) : lostStockTransfer)} muted />
            </>}
            {!grossHidden && allocatedGross !== 0 && <>
              <Row label="Gross profit before partner allocation" value={money(fakeFinanceDisplay ? fakeDisplayAmount(grossBeforeAllocation) : grossBeforeAllocation)} />
              <Row label="Less: partner allocation from Gross Profit" value={"- " + money(fakeFinanceDisplay ? fakeDisplayAmount(allocatedGross) : allocatedGross)} muted />
            </>}
            {!grossHidden && <Row label={fakeFinanceDisplay ? "Gross profit" : "Gross profit"} value={money(displayGrossProfit)} />}
            <Row label="Less: personal expenses" value={"- " + money(fakeFinanceDisplay ? fakeDisplayAmount(data.personal_expenses) : data.personal_expenses)} muted />
            <Row label="Less: operating expenses" value={"- " + money(fakeFinanceDisplay ? fakeDisplayAmount(data.operating_expenses) : data.operating_expenses)} muted />
            {!netHidden && <>
              <Row label="Less: lost product deduction" value={"- " + money(fakeFinanceDisplay ? fakeDisplayAmount(data.lost_products_net_profit_deduction ?? 0) : data.lost_products_net_profit_deduction ?? 0)} muted />
              <Row label="Add: profit product value" value={"+ " + money(fakeFinanceDisplay ? fakeDisplayAmount(data.profit_products_net_profit_addition ?? 0) : data.profit_products_net_profit_addition ?? 0)} muted />
              {Number(data.net_profit_adjustment ?? 0) !== 0 && <Row label="Admin-selected stock adjustments" value={(Number(data.net_profit_adjustment) > 0 ? "+ " : "- ") + money(fakeFinanceDisplay ? fakeDisplayAmount(Math.abs(Number(data.net_profit_adjustment))) : Math.abs(Number(data.net_profit_adjustment)))} muted />}
              {allocatedNet !== 0 && <Row label="Less: partner allocation from Net Profit" value={"- " + money(fakeFinanceDisplay ? fakeDisplayAmount(allocatedNet) : allocatedNet)} muted />}
              <Divider />
              <Row label={fakeFinanceDisplay ? "Net profit" : "Net profit"} value={money(displayNetProfit)} bold tone={data.net_profit >= 0 ? "success" : "error"} />
            </>}
          </Card>

          {lostStockRows.length > 0 && <Card>
            <SectionHead icon="package-variant-closed" title="Lost stock accounting transfer" tone={colors.warning} />
            <Text style={{ color: colors.muted, fontSize: 12, marginBottom: 8 }}>
              The recorded stock cost is transferred to Remaining Balance once; this does not change the original purchase or sale records.
            </Text>
            <Row label="Total moved to Remaining Balance" value={"+ " + money(fakeFinanceDisplay ? fakeDisplayAmount(data.lost_stock_remaining_balance_addition ?? lostStockTransfer) : data.lost_stock_remaining_balance_addition ?? lostStockTransfer)} bold tone="success" />
            {lostStockRows.map((item, index) => <View key={item.product_id + "-" + item.date + "-" + index} style={{ borderTopWidth: 1, borderTopColor: colors.border, paddingTop: 10, marginTop: 8 }}>
              <Text style={{ color: colors.onSurface, fontWeight: "700" }}>{item.product_name} · {item.quantity} lost</Text>
              <Text style={{ color: colors.muted, fontSize: 12, marginTop: 3 }}>{item.date}{item.reason ? " · " + item.reason : ""}</Text>
              <Row label="Purchase cost" value={money(fakeFinanceDisplay ? fakeDisplayAmount(item.purchase_cost) : item.purchase_cost)} />
              {!grossHidden && <Row label="Gross Profit deduction" value={"- " + money(fakeFinanceDisplay ? fakeDisplayAmount(item.gross_profit_deduction) : item.gross_profit_deduction)} tone="error" />}
              <Row label="Remaining Balance addition" value={"+ " + money(fakeFinanceDisplay ? fakeDisplayAmount(item.remaining_balance_addition) : item.remaining_balance_addition)} tone="success" />
            </View>)}
          </Card>}
        </ScrollView>
      )}
    </View>
  );
}

function SectionHead({ icon, title, tone }: { icon: string; title: string; tone: string }) {
  const styles = useStyles();
  return (
    <View style={styles.sectionHead}>
      <View style={[styles.sectionIcon, { backgroundColor: tone + "1A" }]}>
        <MaterialDesignIcons name={icon as any} size={18} color={tone} />
      </View>
      <Text style={styles.sectionTitle}>{title}</Text>
    </View>
  );
}

function Row({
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
  tone?: "brand" | "warning" | "info" | "success" | "error";
}) {
  const styles = useStyles();
  const { colors } = useTheme();
  const toneColor = tone
    ? { brand: colors.brandPrimary, warning: colors.warning, info: colors.info, success: colors.success, error: colors.error }[tone]
    : colors.onSurface;
  return (
    <View style={styles.row}>
      <Text style={[styles.rowLabel, muted && { color: colors.muted }]}>{label}</Text>
      <Text style={[styles.rowValue, bold && styles.rowBold, { color: bold ? toneColor : colors.onSurface }]}>{value}</Text>
    </View>
  );
}

function Divider() {
  const styles = useStyles();
  return <View style={styles.divider} />;
}

const useStyles = makeStyles((colors) => ({
  root: { flex: 1, backgroundColor: colors.surface },
  grid: { flexDirection: "row", flexWrap: "wrap", gap: 10 },
  dateFilter: { flexDirection: "row", alignItems: "center", gap: 8, marginHorizontal: 16, marginTop: 10, paddingHorizontal: 12, height: 46, borderRadius: 12, backgroundColor: colors.surfaceTertiary, borderWidth: 1, borderColor: colors.border },
  dateInput: { flex: 1, fontSize: 14, color: colors.onSurface },
  dateHint: { marginHorizontal: 18, marginTop: 5, fontSize: 11, color: colors.muted },
  periodBanner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    backgroundColor: colors.brandTertiary,
    borderWidth: 1,
    borderColor: colors.brandSecondary,
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  periodText: { fontSize: 14, fontWeight: "700", color: colors.onBrandTertiary },
  sectionHead: { flexDirection: "row", alignItems: "center", gap: 10, marginBottom: 10 },
  sectionIcon: { width: 32, height: 32, borderRadius: 9, alignItems: "center", justifyContent: "center" },
  sectionTitle: { fontSize: 15, fontWeight: "800", color: colors.onSurface },
  row: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", paddingVertical: 5 },
  rowLabel: { fontSize: 14, color: colors.onSurfaceSecondary, flex: 1, paddingRight: 12 },
  rowValue: { fontSize: 14, color: colors.onSurface, fontWeight: "600" },
  rowBold: { fontSize: 17, fontWeight: "800" },
  divider: { height: 1, backgroundColor: colors.divider, marginVertical: 6 },
}));
