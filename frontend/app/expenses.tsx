import { useState } from "react";
import { FlatList, Pressable, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useRouter } from "expo-router";
import { useQueryClient } from "@tanstack/react-query";
import { MaterialDesignIcons } from "@react-native-vector-icons/material-design-icons";

import { apiRequest } from "@/src/api";
import { isAdmin, useAuth } from "@/src/auth";
import { useExpenses, qk } from "@/src/data";
import { Expense, ExpenseBucket } from "@/src/models";
import { Badge, ChipRow, ConfirmModal, EmptyState, Loader, ScreenHeader, formatTransactionDate, money, useToast } from "@/src/ui";
import { makeStyles, useTheme } from "@/src/theme";
import { useFakeFinanceDisplay, fakeDisplayAmount } from "@/src/utils/finance-display";
import { activeUniqueRows, businessDay, expenseBucket } from "@/src/utils/report-math";

const FILTERS = [
  { key: "all", label: "All" },
  { key: "operating", label: "Operating" },
  { key: "cogs", label: "Direct (COGS)" },
  { key: "personal", label: "Personal" },
] as const;

function bucketBadge(bucket: ExpenseBucket): { text: string; tone: "warning" | "muted" | "error" } {
  if (bucket === "cogs") return { text: "Direct cost", tone: "warning" };
  if (bucket === "personal") return { text: "Personal", tone: "info" };
  return { text: "Operating", tone: "muted" };
}

export default function Expenses() {
  const styles = useStyles();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const queryClient = useQueryClient();
  const toast = useToast();
  const { user } = useAuth(); const admin = isAdmin(user?.role);
  const fakeFinanceDisplay = useFakeFinanceDisplay();

  const [filter, setFilter] = useState<string>("all");
  const bucket = filter === "all" ? undefined : (filter as ExpenseBucket);
  const { data: rawExpenses, isLoading } = useExpenses(bucket);
  const { data: rawAllExpenses } = useExpenses();
  const byBusinessDate = (a: any, b: any) => String(businessDay(b, "transaction_date") || "").localeCompare(String(businessDay(a, "transaction_date") || "")) || String(b.created_at || "").localeCompare(String(a.created_at || ""));
  const expenses = activeUniqueRows(rawExpenses ?? []).sort(byBusinessDate);
  const allExpenses = activeUniqueRows(rawAllExpenses ?? []);
  const [toDelete, setToDelete] = useState<Expense | null>(null);

  const total = expenses.reduce((s, e) => s + e.amount, 0);
  const branchTotals = {
    operating: allExpenses.filter((e) => expenseBucket(e) === "operating").reduce((sum, e) => sum + e.amount, 0),
    cogs: allExpenses.filter((e) => expenseBucket(e) === "cogs").reduce((sum, e) => sum + e.amount, 0),
    personal: allExpenses.filter((e) => expenseBucket(e) === "personal").reduce((sum, e) => sum + e.amount, 0),
  };
  const filterOptions = FILTERS.map((option) => ({
    ...option,
    label: option.key === "all" ? `All · ${money(fakeFinanceDisplay ? fakeDisplayAmount(allExpenses.reduce((sum, e) => sum + e.amount, 0)) : allExpenses.reduce((sum, e) => sum + e.amount, 0))}`
      : option.key === "operating" ? `Operating · ${money(fakeFinanceDisplay ? fakeDisplayAmount(branchTotals.operating) : branchTotals.operating)}`
      : option.key === "cogs" ? `Direct · ${money(fakeFinanceDisplay ? fakeDisplayAmount(branchTotals.cogs) : branchTotals.cogs)}`
      : `Personal · ${money(fakeFinanceDisplay ? fakeDisplayAmount(branchTotals.personal) : branchTotals.personal)}`,
  }));

  const confirmDelete = async () => {
    if (!toDelete) return;
    try {
      await apiRequest(`/expenses/${toDelete.id}`, { method: "DELETE" });
      await queryClient.invalidateQueries({ queryKey: qk.expenses(bucket) });
      await queryClient.invalidateQueries({ queryKey: qk.expenses(undefined) });
      toast("Expense removed", "success");
    } catch (e: any) {
      toast(e?.message || "Delete failed", "error");
    } finally {
      setToDelete(null);
    }
  };

  return (
    <View style={styles.root}>
      <ScreenHeader title="Expenses" subtitle={`All-time total ${money(fakeFinanceDisplay ? fakeDisplayAmount(total) : total)}`} topInset={insets.top} onBack={() => router.back()} />
      <ChipRow options={filterOptions as any} value={filter} onChange={setFilter} testIDPrefix="expense-filter" />

      {isLoading ? (
        <Loader />
      ) : (
        <FlatList
          data={expenses}
          keyExtractor={(e) => e.id}
          contentContainerStyle={{ padding: 16, paddingBottom: 120, gap: 10 }}
          ListEmptyComponent={
            <EmptyState icon="cash-multiple" title="No expenses" message="Track rent, salaries, supplies and more." testID="expenses-empty" />
          }
          renderItem={({ item }) => {
            const b = bucketBadge(item.bucket);
            return (
              <View style={styles.row} testID={`expense-row-${item.id}`}>
                <View style={styles.iconBox}>
                  <MaterialDesignIcons name="cash-minus" size={22} color={colors.warning} />
                </View>
                <View style={{ flex: 1 }}>
                  <Text style={styles.title}>{item.title}</Text>
                  <Text style={styles.meta}>{item.category} · {formatTransactionDate(item.transaction_date, item.created_at)}</Text>
                  <View style={{ marginTop: 4, flexDirection: "row" }}>
                    <Badge text={b.text} tone={b.tone} />
                  </View>
                </View>
                <View style={styles.rowRight}>
                  <Text style={styles.amount}>{money(fakeFinanceDisplay ? fakeDisplayAmount(item.amount) : item.amount)}</Text>
                  {admin && <Pressable testID={`edit-expense-${item.id}`} hitSlop={8} onPress={() => router.push(`/expense-form?id=${item.id}`)}><MaterialDesignIcons name="pencil" size={20} color={colors.brandPrimary} /></Pressable>}
                  {admin && <Pressable testID={`delete-expense-${item.id}`} hitSlop={8} onPress={() => setToDelete(item)}>
                    <MaterialDesignIcons name="trash-can-outline" size={20} color={colors.error} />
                  </Pressable>}
                </View>
              </View>
            );
          }}
        />
      )}

      <Pressable testID="add-expense-fab" style={[styles.fab, { bottom: 16 }]} onPress={() => router.push("/expense-form")}>
        <MaterialDesignIcons name="plus" size={28} color={colors.onBrandPrimary} />
      </Pressable>

      <ConfirmModal
        visible={!!toDelete}
        title="Remove expense?"
        message={`"${toDelete?.title}" will be removed.`}
        confirmLabel="Remove"
        onConfirm={confirmDelete}
        onCancel={() => setToDelete(null)}
      />

    </View>
  );
}

const useStyles = makeStyles((colors) => ({
  root: { flex: 1, backgroundColor: colors.surface },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    backgroundColor: colors.surface,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: colors.border,
    padding: 12,
  },
  iconBox: {
    width: 44,
    height: 44,
    borderRadius: 12,
    backgroundColor: colors.warning + "1A",
    alignItems: "center",
    justifyContent: "center",
  },
  title: { fontSize: 15, fontWeight: "700", color: colors.onSurface },
  meta: { fontSize: 13, color: colors.muted, marginTop: 2 },
  rowRight: { alignItems: "flex-end", gap: 8 },
  amount: { fontSize: 16, fontWeight: "800", color: colors.onSurface },
  fab: {
    position: "absolute",
    right: 16,
    width: 56,
    height: 56,
    borderRadius: 28,
    backgroundColor: colors.brandPrimary,
    alignItems: "center",
    justifyContent: "center",
  },
}));
