import { cappedDiscount, roundMoneyHalfUp } from "@/src/utils/report-math";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Alert, Modal, Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { KeyboardAwareScrollView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useFocusEffect, useLocalSearchParams, useRouter } from "expo-router";
import { useQueryClient } from "@tanstack/react-query";
import { MaterialDesignIcons } from "@react-native-vector-icons/material-design-icons";

import { apiRequest } from "@/src/api";
import { useParties, useSale, useProducts, qk } from "@/src/data";
import { isAdmin, useAuth } from "@/src/auth";
import { Loader, ScreenHeader, money, transactionDateIso, useToast } from "@/src/ui";
import { TransactionDateField } from "@/src/components/date-calendar";
import { makeStyles, useTheme } from "@/src/theme";
import { storage } from "@/src/utils/storage";
import { draftFieldSetter, usePersistentDraft } from "@/src/utils/use-persistent-draft";

type Line = { id: string; name: string; quantity: number; unit_price: number };

export default function SaleEdit() {
  const styles = useStyles();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const toast = useToast();
  const queryClient = useQueryClient();

  const { id } = useLocalSearchParams<{ id: string }>();
  const { data: sale, isLoading } = useSale(id ?? "");
  const { user } = useAuth();
  const admin = isAdmin(user?.role);
  const { data: customers } = useParties("customer");
  const { data: products } = useProducts();

  const saleEditDraftInitial = useMemo(() => ({
    lines: [] as Line[], allowNegativeStock: false, transactionDate: "", discount: "0",
    credit: false, customerId: null as string | null, pendingBalanceAdjustment: 0,
    includePreviousBalance: false, applyCustomerCredit: false,
  }), []);
  const saleEditDraftKey = `ssm.form-draft.sale-edit.v1.${user?.id ?? "device"}.${id ?? "unknown"}`;
  const [saleEditDraft, setSaleEditDraft, draftReady, draftRestored, clearSaleEditDraft] =
    usePersistentDraft(saleEditDraftKey, saleEditDraftInitial);
  const { lines, allowNegativeStock, transactionDate, discount, credit, customerId,
    pendingBalanceAdjustment, includePreviousBalance, applyCustomerCredit } = saleEditDraft;
  const setLines = draftFieldSetter(setSaleEditDraft, "lines");
  const setAllowNegativeStock = draftFieldSetter(setSaleEditDraft, "allowNegativeStock");
  const setTransactionDate = draftFieldSetter(setSaleEditDraft, "transactionDate");
  const setDiscount = draftFieldSetter(setSaleEditDraft, "discount");
  const setCredit = draftFieldSetter(setSaleEditDraft, "credit");
  const setCustomerId = draftFieldSetter(setSaleEditDraft, "customerId");
  const [custPickerOpen, setCustPickerOpen] = useState(false);
  const [productPickerOpen, setProductPickerOpen] = useState(false);
  const [productSearch, setProductSearch] = useState("");
  const [busy, setBusy] = useState(false);
  const [qtyTextById, setQtyTextById] = useState<Record<string, string>>({});
  const [prefilled, setPrefilled] = useState(false);
  const showSellProfitDiscount = true;
  const [saleEditLockHours, setSaleEditLockHours] = useState(0);
  const setPendingBalanceAdjustment = draftFieldSetter(setSaleEditDraft, "pendingBalanceAdjustment");
  const setIncludePreviousBalance = draftFieldSetter(setSaleEditDraft, "includePreviousBalance");
  const setApplyCustomerCredit = draftFieldSetter(setSaleEditDraft, "applyCustomerCredit");
  const [balancePromptedFor, setBalancePromptedFor] = useState<string | null>(null);

  useFocusEffect(
    useCallback(() => {
      let active = true;
      void storage.getItem<number>("ssm.saleEditLockHours", 0).then((value) => {
        if (active) setSaleEditLockHours(Math.max(0, Number(value ?? 0)));
      });
      return () => { active = false; };
    }, []),
  );

  useEffect(() => {
    if (draftReady && draftRestored && !prefilled) setPrefilled(true);
  }, [draftReady, draftRestored, prefilled]);

  useEffect(() => {
    if (sale && draftReady && !draftRestored && !prefilled) {
      setLines(
        sale.items.map((it) => ({
          id: it.product_id,
          name: it.name,
          quantity: it.quantity,
          unit_price: it.unit_price,
        })),
      );
      setDiscount(String(sale.discount ?? 0));
      setTransactionDate(transactionDateIso(sale.transaction_date, sale.created_at));
      setCustomerId(sale.customer_id ?? null);
      setCredit(Boolean(sale.credit && sale.customer_id));
      setApplyCustomerCredit(Number(sale.credit_applied ?? 0) > 0);
      // A previous balance already included on this sale (e.g. 300 on a 700
      // bill = 1000) stays included on edit, so adding 100 of products
      // gives 1100 -- it is not asked again and not dropped on confirm.
      setIncludePreviousBalance(Number(sale.previous_balance ?? 0) > 0);
      setAllowNegativeStock(Boolean(sale.allow_negative_stock));
      setPrefilled(true);
    }
  }, [sale, prefilled, draftReady, draftRestored]);

  const setQty = (lid: string, q: number) =>
    setLines((prev) => prev.map((l) => (l.id === lid ? { ...l, quantity: Math.max(0, q) } : l)));
  const setPrice = (lid: string, p: number) =>
    setLines((prev) => prev.map((l) => (l.id === lid ? { ...l, unit_price: Math.max(0, p) } : l)));
  const removeLine = (lid: string) => setLines((prev) => prev.filter((l) => l.id !== lid));
  const addProduct = (p: any) => {
    setLines((prev) => {
      const existing = prev.find((l) => l.id === p.id);
      if (existing) return prev.map((l) => l.id === p.id ? { ...l, quantity: l.quantity + 1 } : l);
      return [...prev, { id: p.id, name: p.name, quantity: 1, unit_price: Number(p.sale_price ?? 0) }];
    });
    setProductPickerOpen(false); setProductSearch("");
  };

  const subtotal = lines.reduce((s, l) => s + l.quantity * l.unit_price, 0);
  const discountNum = cappedDiscount(subtotal, parseFloat(discount) || 0);
  const total = roundMoneyHalfUp(Math.max(0, subtotal - discountNum));
  const selectedCustomer = customers?.find((c) => c.id === customerId);
  const customerName = selectedCustomer?.name ?? (customerId && customerId === sale?.customer_id ? sale?.customer_name : customerId ? "Selected customer" : "Walk-in customer");
  const balanceBeforeEditedSale = selectedCustomer
    ? Number(selectedCustomer.balance ?? 0) - (customerId === sale?.customer_id
      ? (sale?.credit ? Number(sale?.total ?? 0) : Number(sale?.credit_applied ?? 0))
      : 0)
    : 0;
  const savedPreviousBalance = customerId && customerId === sale?.customer_id ? Math.max(0, Number(sale?.previous_balance ?? 0)) : 0;
  const effectivePreviousBalance = includePreviousBalance
    ? (savedPreviousBalance > 0 ? savedPreviousBalance : Math.max(0, balanceBeforeEditedSale))
    : 0;
  const customerCreditAvailable = Math.max(0, -balanceBeforeEditedSale);
  const customerCreditApplied = applyCustomerCredit ? Math.min(total, customerCreditAvailable) : 0;

  useEffect(() => {
    if (!admin || !prefilled || !customerId || !selectedCustomer || balancePromptedFor === customerId || savedPreviousBalance > 0) return;
    setBalancePromptedFor(customerId);
    const balance = balanceBeforeEditedSale;
    if (balance === 0) return;
    const amount = Math.abs(balance);
    const owesText = balance > 0
      ? selectedCustomer.name + " owes the store " + money(amount) + "."
      : "The store owes " + selectedCustomer.name + " " + money(amount) + " in customer credit.";
    Alert.alert("Outstanding balance found", owesText + (balance > 0
      ? "\n\nInclude this existing outstanding balance on the edited sale receipt? It will be shown once without creating a second charge or payment."
      : "\n\nApply this existing customer credit to the edited sale?"), [
      { text: "No, leave it", style: "cancel", onPress: () => { setIncludePreviousBalance(false); setPendingBalanceAdjustment(0); setApplyCustomerCredit(false); } },
      { text: balance > 0 ? "Include on receipt" : "Apply customer credit", onPress: () => {
        if (balance < 0) {
          setApplyCustomerCredit(true);
          setIncludePreviousBalance(false);
          setPendingBalanceAdjustment(0);
        } else {
          setApplyCustomerCredit(false);
          setIncludePreviousBalance(true);
          setPendingBalanceAdjustment(0);
        }
      } },
    ]);
  }, [admin, prefilled, customerId, selectedCustomer, balancePromptedFor, balanceBeforeEditedSale]);

  const save = async () => {
    if (saleEditLockHours > 0 && sale?.created_at) {
      const ageHours = Math.max(0, (Date.now() - new Date(sale.created_at).getTime()) / 3600000);
      if (ageHours > saleEditLockHours) {
        Alert.alert("Sale is locked", `This sale is older than ${saleEditLockHours} hours and is protected by the store edit policy.`);
        return;
      }
    }
    const valid = lines.filter((l) => l.quantity > 0);
    if (!valid.length) {
      toast("A sale needs at least one item", "error");
      return;
    }
    const invalid = lines.find((l) => !Number.isFinite(l.quantity) || l.quantity <= 0 || !Number.isFinite(l.unit_price) || l.unit_price < 0);
    if (invalid) { toast("Check quantity and price for every item", "error"); return; }
    const stockById = new Map((products ?? []).map((p: any) => [p.id, Number(p.quantity ?? 0)]));
    const requested = new Map<string, number>();
    for (const l of lines) requested.set(l.id, (requested.get(l.id) ?? 0) + l.quantity);
    for (const [pid, qty] of requested) {
      const originalQty = sale.items.find((x) => x.product_id === pid)?.quantity ?? 0;
      const availableAfterRestore = (stockById.get(pid) ?? 0) + originalQty;
      if (qty > availableAfterRestore && !allowNegativeStock) {
        const name = lines.find((l) => l.id === pid)?.name ?? "Product";
        toast(`${name} has ${availableAfterRestore} available after restoring this sale. Enable the negative-stock confirmation to save this quantity.`, "error");
        return;
      }
    }
    setBusy(true);
    try {
      await apiRequest(`/sales/${id}`, {
        method: "PUT",
        body: {
          items: valid.map((l) => ({ product_id: l.id, quantity: l.quantity, unit_price: l.unit_price })),
          transaction_date: transactionDate,
          allow_negative_stock: allowNegativeStock,
          customer_id: customerId,
          // Credit can be explicitly switched on/off while editing.
          credit: Boolean(credit && customerId),
          discount: discountNum,
          apply_customer_credit: applyCustomerCredit,
          include_previous_balance: includePreviousBalance,
          previous_balance: effectivePreviousBalance,
        },
      });
      let balanceAdjustmentApplied = false;
      let balanceAdjustmentFailed = false;
      if (customerId && pendingBalanceAdjustment !== 0 && admin) {
        try {
          await apiRequest("/payments", { method: "POST", body: {
            party_id: customerId, kind: "receive", amount: 0,
            adjustment: pendingBalanceAdjustment,
            note: "Customer outstanding/credit balance adjusted while editing sale " + (sale?.invoice_no ?? id),
          }});
          balanceAdjustmentApplied = true;
          setPendingBalanceAdjustment(0);
        } catch (adjustError: any) {
          balanceAdjustmentFailed = true;
        }
      }
      await queryClient.invalidateQueries({ queryKey: qk.sales });
      await queryClient.invalidateQueries({ queryKey: qk.products });
      await queryClient.invalidateQueries({ queryKey: qk.sale(id!) });
      await queryClient.invalidateQueries({ queryKey: ["report"] });
      await queryClient.invalidateQueries({ queryKey: ["day-close"] });
      // Customer balances are derived from credit sales and payments. Refresh
      // them after editing the customer so both the old and new customer update.
      await queryClient.invalidateQueries({ queryKey: qk.parties("customer") });
      await queryClient.invalidateQueries({ queryKey: qk.payments() });
      await queryClient.invalidateQueries({ queryKey: qk.customers("all") });
      toast(
        balanceAdjustmentFailed
          ? "Sale updated, but the balance adjustment was not saved. Please adjust it in Payments."
          : balanceAdjustmentApplied ? "Sale updated and existing customer balance adjusted" : "Sale updated",
        balanceAdjustmentFailed ? "error" : "success",
      );
      await clearSaleEditDraft();
      router.back();
    } catch (e: any) {
      toast(e?.message || "Could not update sale", "error");
    } finally {
      setBusy(false);
    }
  };

  if (isLoading || !sale) return <Loader />;

  return (
    <View style={styles.root}>
      <ScreenHeader title={`Edit ${sale.invoice_no}`} subtitle={saleEditLockHours > 0 ? `Edit policy: ${saleEditLockHours}h` : (showSellProfitDiscount ? "Adjust items, price & discount" : "Adjust items & price")} topInset={insets.top} onBack={() => router.back()} />
      <KeyboardAwareScrollView contentContainerStyle={{ padding: 16, paddingBottom: insets.bottom + 24, gap: 12 }} bottomOffset={20}>
        <TransactionDateField label="Sale date" value={transactionDate || transactionDateIso(sale.transaction_date, sale.created_at)} onChange={setTransactionDate} testID="edit-sale-date-input" />
        <Pressable testID="edit-select-customer-button" style={styles.customerRow} onPress={() => setCustPickerOpen(true)}>
          <MaterialDesignIcons name="account" size={20} color={colors.brandPrimary} />
          <Text style={styles.customerText}>{customerName}</Text>
          <MaterialDesignIcons name="chevron-right" size={22} color={colors.muted} />
        </Pressable>

        <Pressable testID="edit-credit-toggle" style={styles.customerRow} onPress={() => { if (!customerId) { toast("Select a customer before enabling credit", "error"); return; } if (!admin) { toast("Only an admin can change a sale credit status", "error"); return; } setCredit((value) => !value); }}>
          <MaterialDesignIcons name={credit ? "toggle-switch" : "toggle-switch-off-outline"} size={28} color={credit ? colors.brandPrimary : colors.muted} />
          <View style={{ flex: 1 }}><Text style={styles.customerText}>Sell on credit</Text><Text style={{ color: colors.muted, fontSize: 12 }}>{credit ? "This sale adds to the customer outstanding balance" : "This sale is not marked as credit"}</Text></View>
          {!admin && <Text style={{ color: colors.muted, fontSize: 11 }}>Admin only</Text>}
        </Pressable>

        {savedPreviousBalance > 0 && (
          <Pressable testID="edit-include-previous-balance-toggle" style={styles.customerRow} onPress={() => setIncludePreviousBalance((value) => !value)}>
            <MaterialDesignIcons name={includePreviousBalance ? "checkbox-marked" : "checkbox-blank-outline"} size={22} color={includePreviousBalance ? colors.brandPrimary : colors.muted} />
            <View style={{ flex: 1 }}>
              <Text style={styles.customerText}>Include previous balance {money(savedPreviousBalance)} in this bill</Text>
              <Text style={{ color: colors.muted, fontSize: 12 }}>Combined amount due updates with every product change. Shown once, not charged twice.</Text>
            </View>
          </Pressable>
        )}

        <Pressable
          testID="edit-allow-negative-stock-toggle"
          style={styles.customerRow}
          onPress={() => setAllowNegativeStock((value) => !value)}
        >
          <MaterialDesignIcons
            name={allowNegativeStock ? "checkbox-marked" : "checkbox-blank-outline"}
            size={22}
            color={allowNegativeStock ? colors.warning : colors.muted}
          />
          <View style={{ flex: 1 }}>
            <Text style={styles.customerText}>Allow out-of-stock / negative stock sale</Text>
            <Text style={{ color: colors.muted, fontSize: 12 }}>
              Required when this edit sells more units than will be available. No item will be removed automatically.
            </Text>
          </View>
        </Pressable>

        {lines.map((l) => (
          <View key={l.id} style={styles.line} testID={`edit-line-${l.id}`}>
            <View style={styles.lineHead}>
              <Text style={styles.lineName}>{l.name}</Text>
              <Pressable testID={`edit-remove-${l.id}`} hitSlop={8} onPress={() => removeLine(l.id)}>
                <MaterialDesignIcons name="close" size={20} color={colors.muted} />
              </Pressable>
            </View>
            <View style={styles.lineInputs}>
              <View style={styles.miniField}>
                <Text style={styles.miniLabel}>Quantity</Text>
                <TextInput
                  testID={`edit-qty-${l.id}`}
                  style={styles.miniInput}
                  keyboardType="numeric"
                  value={qtyTextById[l.id] ?? String(l.quantity)}
                  onChangeText={(t) => { const cleaned = t.replace(/[^0-9.]/g, "").replace(/(\..*)\./g, "$1"); setQtyTextById((prev) => ({ ...prev, [l.id]: cleaned })); setQty(l.id, parseFloat(cleaned || "0") || 0); }}
                />
              </View>
              <View style={styles.miniField}>
                <Text style={styles.miniLabel}>Unit price</Text>
                <TextInput
                  testID={`edit-price-${l.id}`}
                  style={styles.miniInput}
                  keyboardType="numeric"
                  value={String(l.unit_price)}
                  onChangeText={(t) => setPrice(l.id, parseFloat(t || "0"))}
                />
              </View>
              <View style={styles.miniField}>
                <Text style={styles.miniLabel}>Total</Text>
                <Text style={styles.lineTotal}>{money(l.quantity * l.unit_price)}</Text>
              </View>
            </View>
          </View>
        ))}

        <Pressable testID="edit-add-product-button" style={styles.addProductBtn} onPress={() => setProductPickerOpen(true)}>
          <MaterialDesignIcons name="plus-circle-outline" size={20} color={colors.brandPrimary} />
          <Text style={styles.addProductText}>Add other product</Text>
        </Pressable>

        {showSellProfitDiscount && (
          <View style={styles.discountRow}>
            <Text style={styles.discountLabel}>Discount</Text>
            <TextInput
              testID="edit-discount-input"
              style={styles.discountInput}
              keyboardType="numeric"
              value={discount}
              onChangeText={setDiscount}
            />
          </View>
        )}

        <View style={styles.totalsCard}>
          <View style={styles.totalRow}>
            <Text style={styles.totalLabel}>Subtotal</Text>
            <Text style={styles.totalValue}>{money(subtotal)}</Text>
          </View>
          <View style={styles.totalRow}>
            {showSellProfitDiscount && <><Text style={styles.totalLabel}>Discount</Text>
            <Text style={styles.totalValue}>- {money(discountNum)}</Text></>}
          </View>
          <View style={styles.totalDivider} />
          <View style={styles.totalRow}>
            <Text style={styles.totalBold}>Total payable</Text>
            <Text style={styles.totalBold}>{money(total)}</Text>
          </View>
          {effectivePreviousBalance > 0 && (
            <>
              <View style={styles.totalRow}>
                <Text style={styles.totalLabel}>Previous outstanding balance</Text>
                <Text style={styles.totalValue}>{money(effectivePreviousBalance)}</Text>
              </View>
              <View style={styles.totalRow}>
                <Text style={styles.totalBold}>Combined amount due</Text>
                <Text style={styles.totalBold}>{money(effectivePreviousBalance + total)}</Text>
              </View>
            </>
          )}
          {customerCreditApplied > 0 && (
            <>
              <View style={styles.totalRow}>
                <Text style={styles.totalLabel}>Existing customer credit approved</Text>
                <Text style={styles.totalValue}>- {money(customerCreditApplied)}</Text>
              </View>
              <View style={styles.totalRow}>
                <Text style={styles.totalBold}>{credit ? "Remaining credit-sale balance" : "Amount to collect"}</Text>
                <Text style={styles.totalBold}>{money(Math.max(0, total - customerCreditApplied))}</Text>
              </View>
            </>
          )}
        </View>
      </KeyboardAwareScrollView>

      <View style={[styles.bottomBar, { paddingBottom: insets.bottom + 12 }]}>
        <Pressable testID="save-sale-edit-button" disabled={busy} style={[styles.saveBtn, busy && { opacity: 0.6 }]} onPress={save}>
          <MaterialDesignIcons name="check-bold" size={20} color={colors.onBrandPrimary} />
          <Text style={styles.saveText}>{busy ? "Saving…" : "Save changes"}</Text>
        </Pressable>
      </View>

      <Modal visible={productPickerOpen} animationType="slide" onRequestClose={() => setProductPickerOpen(false)}>
        <View style={styles.root}>
          <ScreenHeader title="Add product" subtitle="Search and add another product" topInset={insets.top} onBack={() => setProductPickerOpen(false)} />
          <View style={styles.searchWrap}>
            <MaterialDesignIcons name="magnify" size={20} color={colors.muted} />
            <TextInput testID="edit-product-search" style={styles.searchInput} placeholder="Search product, category or SKU" placeholderTextColor={colors.muted} value={productSearch} onChangeText={setProductSearch} autoFocus />
          </View>
          <ScrollView contentContainerStyle={{ padding: 16, gap: 8 }}>
            {(products ?? []).filter((p: any) => { const q = productSearch.trim().toLowerCase(); return !q || String(p.name ?? "").toLowerCase().includes(q) || String(p.category ?? "").toLowerCase().includes(q) || String(p.barcode ?? p.sku ?? "").toLowerCase().includes(q); }).map((p: any) => {
              const already = lines.some((l) => l.id === p.id);
              return <Pressable key={p.id} testID={"edit-add-product-" + p.id} disabled={already || Number(p.quantity ?? 0) <= 0} style={[styles.productOption, (already || Number(p.quantity ?? 0) <= 0) && { opacity: 0.45 }]} onPress={() => addProduct(p)}>
                <View style={{ flex: 1 }}><Text style={styles.productName}>{p.name}</Text><Text style={styles.productMeta}>Stock: {p.quantity} · Price: {money(Number(p.sale_price ?? 0))}</Text></View>
                <MaterialDesignIcons name={already ? "check-circle" : "plus-circle"} size={22} color={already ? colors.muted : colors.brandPrimary} />
              </Pressable>;
            })}
          </ScrollView>
        </View>
      </Modal>

      <Modal visible={custPickerOpen} animationType="slide" onRequestClose={() => setCustPickerOpen(false)}>
        <View style={styles.root}>
          <ScreenHeader title="Select customer" topInset={insets.top} onBack={() => setCustPickerOpen(false)} />
          <ScrollView contentContainerStyle={{ padding: 16, paddingBottom: insets.bottom + 24, gap: 8 }}>
            <Pressable
              testID="edit-customer-walkin"
              style={styles.custOption}
              onPress={() => { setCustomerId(null); setCredit(false); setApplyCustomerCredit(false); setPendingBalanceAdjustment(0); setBalancePromptedFor(null); setCustPickerOpen(false); }}
            >
              <Text style={styles.custOptionText}>Walk-in customer</Text>
              {!customerId && <MaterialDesignIcons name="check" size={20} color={colors.brandPrimary} />}
            </Pressable>
            {(customers ?? []).map((c) => (
              <Pressable
                key={c.id}
                testID={`edit-customer-${c.id}`}
                style={styles.custOption}
                onPress={() => { setCustomerId(c.id); setBalancePromptedFor(null); setIncludePreviousBalance(false); setApplyCustomerCredit(false); setPendingBalanceAdjustment(0); setCustPickerOpen(false); }}
              >
                <Text style={styles.custOptionText}>{c.name}</Text>
                {customerId === c.id && <MaterialDesignIcons name="check" size={20} color={colors.brandPrimary} />}
              </Pressable>
            ))}
          </ScrollView>
        </View>
      </Modal>
    </View>
  );
}

const useStyles = makeStyles((colors) => ({
  root: { flex: 1, backgroundColor: colors.surface },
  customerRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    backgroundColor: colors.brandTertiary,
    borderRadius: 12,
    padding: 14,
    borderWidth: 1,
    borderColor: colors.brandSecondary,
  },
  customerText: { flex: 1, fontSize: 15, fontWeight: "600", color: colors.onSurface },
  line: { backgroundColor: colors.surfaceSecondary, borderRadius: 14, borderWidth: 1, borderColor: colors.border, padding: 14, gap: 10 },
  lineHead: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  lineName: { flex: 1, fontSize: 15, fontWeight: "700", color: colors.onSurface },
  lineInputs: { flexDirection: "row", gap: 10, alignItems: "flex-end" },
  miniField: { flex: 1, gap: 4 },
  miniLabel: { fontSize: 11, color: colors.muted, fontWeight: "600" },
  miniInput: {
    backgroundColor: colors.surface,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: colors.border,
    paddingHorizontal: 10,
    height: 44,
    fontSize: 15,
    color: colors.onSurface,
  },
  lineTotal: { fontSize: 15, fontWeight: "800", color: colors.brandPrimary, paddingVertical: 10 },
  addProductBtn: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 8, minHeight: 48, borderRadius: 12, borderWidth: 1, borderColor: colors.brandSecondary, backgroundColor: colors.brandTertiary },
  addProductText: { color: colors.brandPrimary, fontSize: 14, fontWeight: "800" },
  searchWrap: { flexDirection: "row", alignItems: "center", gap: 8, margin: 16, paddingHorizontal: 12, height: 46, borderRadius: 12, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surfaceTertiary },
  searchInput: { flex: 1, fontSize: 15, color: colors.onSurface },
  productOption: { flexDirection: "row", alignItems: "center", gap: 10, padding: 14, borderRadius: 12, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface },
  productName: { fontSize: 15, fontWeight: "700", color: colors.onSurface },
  productMeta: { fontSize: 12, color: colors.muted, marginTop: 3 },
  discountRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12 },
  discountLabel: { fontSize: 15, fontWeight: "600", color: colors.onSurface },
  discountInput: {
    width: 130,
    backgroundColor: colors.surfaceTertiary,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: colors.border,
    paddingHorizontal: 12,
    height: 46,
    fontSize: 15,
    color: colors.onSurface,
    textAlign: "right",
  },
  totalsCard: {
    backgroundColor: colors.surfaceSecondary,
    borderRadius: 14,
    padding: 16,
    gap: 8,
    borderWidth: 1,
    borderColor: colors.border,
  },
  totalRow: { flexDirection: "row", justifyContent: "space-between" },
  totalLabel: { fontSize: 14, color: colors.onSurfaceSecondary },
  totalValue: { fontSize: 14, color: colors.onSurface, fontWeight: "600" },
  totalBold: { fontSize: 18, fontWeight: "800", color: colors.onSurface },
  totalDivider: { height: 1, backgroundColor: colors.divider, marginVertical: 4 },
  bottomBar: {
    borderTopWidth: 1,
    borderTopColor: colors.divider,
    paddingHorizontal: 16,
    paddingTop: 12,
    backgroundColor: colors.surface,
  },
  saveBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    backgroundColor: colors.brandPrimary,
    borderRadius: 14,
    minHeight: 54,
  },
  saveText: { color: colors.onBrandPrimary, fontSize: 16, fontWeight: "800" },
  custOption: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    backgroundColor: colors.surfaceSecondary,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: colors.border,
    padding: 16,
  },
  custOptionText: { fontSize: 15, fontWeight: "600", color: colors.onSurface },
}));
