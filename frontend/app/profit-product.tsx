import { useEffect, useMemo, useState } from "react";
import { Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useRouter } from "expo-router";
import { useAuth } from "@/src/auth";
import { useQueryClient } from "@tanstack/react-query";
import { useProducts } from "@/src/data";
import { apiRequest } from "@/src/api";
import { Product } from "@/src/models";
import { storage } from "@/src/utils/storage";
import { Card, ScreenHeader, useToast, money, formatDateTime } from "@/src/ui";
import { useTheme } from "@/src/theme";
import { draftFieldSetter, usePersistentDraft } from "@/src/utils/use-persistent-draft";
import { roundMoneyHalfUp } from "@/src/utils/report-math";

type ProfitRow = { id: string; client_id?: string; product_id: string; product_name: string; delta: number; reason: string; date: string; profit_value: number; loss_cost?: number; edited_at?: string; net_profit_adjustment?: number; remaining_balance_adjustment?: number; accounting_target?: string; created_at: string; adjustment_type?: string; user_name?: string };
const HISTORY_KEY = "ssm.profit-products.v1";
const today = () => { const d = new Date(); return d.getFullYear()+"-"+String(d.getMonth()+1).padStart(2,"0")+"-"+String(d.getDate()).padStart(2,"0"); };

function mergeUniqueRows<T extends { id?: string; client_id?: string }>(rows: T[]): T[] {
  const result: T[] = [];
  const ids = new Set<string>();
  const clientIds = new Set<string>();
  for (const row of rows) {
    const id = String(row.id || "");
    const clientId = String(row.client_id || "");
    if ((id && ids.has(id)) || (clientId && clientIds.has(clientId))) continue;
    result.push(row);
    if (id) ids.add(id);
    if (clientId) clientIds.add(clientId);
  }
  return result;
}

function fifoProfitValue(product: Product | undefined, quantity: number): number {
  if (!product || quantity <= 0) return 0;
  let left = quantity, cost = 0;
  const layers = Array.isArray(product.cost_layers) ? product.cost_layers : [];
  for (const layer of layers) {
    if (left <= 0) break;
    const take = Math.min(left, Math.max(0, Number(layer.quantity) || 0));
    cost += take * (Number(layer.unit_cost) || 0);
    left -= take;
  }
  if (left > 0) cost += left * (Number(product.purchase_price) || 0);
  return cost;
}

export default function ProfitProductScreen() {
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const toast = useToast();
  const queryClient = useQueryClient();
  const { colors } = useTheme();
  const { user } = useAuth();
  const canAdjustAccounting = user?.role === "admin";
  const { data: products = [] } = useProducts();
  const profitProductDraftInitial = useMemo(() => ({
    productId: "", search: "", quantityText: "1", date: today(), reason: "",
    accountingTarget: "none" as "none" | "inventory_only" | "split_50_50" | "net_profit" | "remaining_balance" | "both" | "net_profit_to_remaining_balance",
    accountingAmountText: "0", editingId: null as string | null,
  }), []);
  const profitProductDraftKey = `ssm.form-draft.profit-product.v1.${user?.id ?? "device"}`;
  const [profitProductDraft, setProfitProductDraft, , , clearProfitProductDraft] =
    usePersistentDraft(profitProductDraftKey, profitProductDraftInitial);
  const { productId, search, quantityText, date, reason, accountingTarget, accountingAmountText, editingId } = profitProductDraft;
  const setProductId = draftFieldSetter(setProfitProductDraft, "productId");
  const setSearch = draftFieldSetter(setProfitProductDraft, "search");
  const setQuantityText = draftFieldSetter(setProfitProductDraft, "quantityText");
  const setDate = draftFieldSetter(setProfitProductDraft, "date");
  const setReason = draftFieldSetter(setProfitProductDraft, "reason");
  const setAccountingTarget = draftFieldSetter(setProfitProductDraft, "accountingTarget");
  const setAccountingAmountText = draftFieldSetter(setProfitProductDraft, "accountingAmountText");
  const setEditingId = draftFieldSetter(setProfitProductDraft, "editingId");
  const [history, setHistory] = useState<ProfitRow[]>([]);
  const [saving, setSaving] = useState(false);
  const selected = products.find((p) => p.id === productId);
  const qty = Number(quantityText);
  const editingRow = editingId ? history.find((row) => row.id === editingId) : undefined;
  const costPreview = useMemo(() => {
    // When an added-stock record is edited, retain its original unit-cost basis.
    if (editingRow && editingRow.product_id === selected?.id && Number(editingRow.delta) > 0) {
      const oldQty = Math.abs(Number(editingRow.delta));
      const oldUnitCost = oldQty > 0 ? Number(editingRow.loss_cost ?? editingRow.profit_value ?? 0) / oldQty : 0;
      return roundMoneyHalfUp(qty * oldUnitCost);
    }
    return fifoProfitValue(selected, qty);
  }, [selected, qty, editingRow]);
  const filtered = products.filter((p) => (p.name+" "+(p.barcode || "")).toLowerCase().includes(search.trim().toLowerCase()));
  const totalAdded = history.reduce((sum, row) => sum + Math.max(0, Number(row.profit_value ?? (row as any).loss_cost) || 0), 0);

  useEffect(() => {
    let active = true;
    (async () => {
      const local = await storage.getItem<any>(HISTORY_KEY, []);
      let remote: ProfitRow[] = [];
      try { remote = await apiRequest<ProfitRow[]>("/inventory-adjustments"); } catch {}
      if (!active) return;
      const productName = (id: string) => products.find((p) => p.id === id)?.name ?? "Product";
      queryClient.setQueryData(["inventory-adjustments"], mergeUniqueRows([...(remote ?? []), ...(local ?? [])]));
      const rows = [...(remote ?? []).filter((r) => r.adjustment_type === "profit_product").map((r) => ({ ...r, product_name: productName(r.product_id) })), ...(local ?? [])];
      setHistory(mergeUniqueRows(rows).sort((a,b) => String(b.created_at || b.date).localeCompare(String(a.created_at || a.date))));
    })();
    return () => { active = false; };
  }, [products.length]);

  const save = async () => {
    if (!selected) { toast("Select a product first"); return; }
    if (!Number.isFinite(qty) || qty <= 0) { toast("Enter a valid added quantity"); return; }
    
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(new Date(date+"T00:00:00").getTime())) { toast("Enter date as YYYY-MM-DD"); return; }
    if (!reason.trim()) { toast("Enter the reason for profit"); return; }
    const accountingAmount = accountingTarget === "net_profit_to_remaining_balance" ? costPreview : Number(accountingAmountText);
    if (!Number.isFinite(accountingAmount) || accountingAmount < 0) { toast("Enter a valid accounting amount"); return; }
    setSaving(true);
    const profitValue = roundMoneyHalfUp(costPreview);
    const amountCents = Math.round(roundMoneyHalfUp(accountingAmount) * 100);
    const halfCents = Math.round(amountCents / 2);
    const netProfitAdjustment = accountingTarget === "split_50_50"
      ? halfCents / 100
      : accountingTarget === "net_profit_to_remaining_balance" ? -amountCents / 100
      : accountingTarget === "net_profit" || accountingTarget === "both" ? amountCents / 100 : 0;
    const remainingBalanceAdjustment = accountingTarget === "split_50_50"
      ? (amountCents - halfCents) / 100
      : accountingTarget === "net_profit_to_remaining_balance" ? amountCents / 100
      : accountingTarget === "remaining_balance" || accountingTarget === "both" ? amountCents / 100 : 0;
    const editedRow = editingId ? history.find(row => row.id === editingId) : undefined;
    const clientId = editingId ? editedRow?.client_id : "added-"+Date.now()+"-"+Math.random().toString(36).slice(2,8);
    const localRow: ProfitRow = { id: editingId || (clientId ? "local-"+clientId : "local-"+Date.now()), ...(clientId ? { client_id: clientId } : {}), product_id: selected.id, product_name: selected.name, delta: qty, reason: reason.trim(), date, profit_value: profitValue, loss_cost: profitValue, net_profit_adjustment: netProfitAdjustment, remaining_balance_adjustment: remainingBalanceAdjustment, accounting_target: accountingTarget, created_at: new Date().toISOString(), adjustment_type: "profit_product" };
    try {
      const response = await apiRequest<any>(editingId ? `/inventory-adjustments/${editingId}` : "/inventory-adjustments", { method: editingId ? "PUT" : "POST", body: { product_id: selected.id, delta: qty, reason: reason.trim(), adjustment_type: "profit_product", date, loss_cost: profitValue, net_profit_adjustment: netProfitAdjustment, remaining_balance_adjustment: remainingBalanceAdjustment, accounting_target: accountingTarget, client_id: clientId } });
      const row: ProfitRow = response?.adjustment
        ? { ...response.adjustment, ...(!editingId && !response.adjustment.client_id && clientId ? { client_id: clientId } : {}), product_name: selected.name }
        : response?.pending ? { ...localRow, id: response.id || localRow.id } : localRow;
      const next = mergeUniqueRows([row, ...(await storage.getItem<any>(HISTORY_KEY, []) ?? [])]);
      await storage.setItem(HISTORY_KEY, next as any);
      queryClient.setQueryData(["inventory-adjustments"], (old: any[] = []) => mergeUniqueRows([row, ...old]));
      await queryClient.invalidateQueries({ queryKey: ["products"] });
      await queryClient.invalidateQueries({ queryKey: ["inventory-adjustments"] });
      await queryClient.invalidateQueries({ queryKey: ["report"] });
      setHistory((old) => mergeUniqueRows([row, ...old]));
      toast("Profit product recorded. Stock and cost lots increased.");
      await clearProfitProductDraft();
      setQuantityText("1"); setReason(""); setSearch(""); setProductId(""); setAccountingTarget("none"); setAccountingAmountText("0"); setEditingId(null);
    } catch (e: any) {
      toast(e?.message || "Could not record profit product");
    } finally { setSaving(false); }
  };

  return (
    <View style={{ flex: 1, backgroundColor: colors.surface }}>
      <ScreenHeader title="Profit Product" subtitle="Stock profit valued at purchase cost" topInset={insets.top} onBack={() => router.back()} />
      <ScrollView contentContainerStyle={{ padding: 16, paddingBottom: insets.bottom + 28, gap: 12 }}>
        <Card>
          <Text style={{ color: colors.onSurface, fontSize: 17, fontWeight: "700", marginBottom: 4 }}>Record stock profit</Text>
          <Text style={{ color: colors.muted, marginBottom: 12 }}>This is not a sale or customer payment. Stock and FIFO cost lots increase when you save.</Text>
          <Text style={{ color: colors.onSurface, fontWeight: "600", marginBottom: 6 }}>Find product</Text>
          <TextInput value={search} onChangeText={setSearch} placeholder="Search name or barcode" placeholderTextColor={colors.muted} style={{ color: colors.onSurface, borderWidth: 1, borderColor: colors.border, borderRadius: 10, padding: 12, marginBottom: 8 }} />
          {filtered.map((p) => <Pressable key={p.id} onPress={() => { setProductId(p.id); setSearch(p.name); }} style={{ padding: 10, borderRadius: 9, marginBottom: 5, backgroundColor: productId === p.id ? colors.brandPrimary : colors.surfaceTertiary }}><Text style={{ color: productId === p.id ? colors.onBrandPrimary : colors.onSurface, fontWeight: "600" }}>{p.name}</Text><Text style={{ color: productId === p.id ? colors.onBrandPrimary : colors.muted, fontSize: 12 }}>Stock {p.quantity} · Purchase cost {money(p.purchase_price)}</Text></Pressable>)}
          {selected && <View style={{ padding: 12, borderRadius: 10, backgroundColor: colors.surfaceTertiary, marginVertical: 8 }}><Text style={{ color: colors.onSurface }}>Available stock: {selected.quantity}</Text><Text style={{ color: colors.onSurface }}>Estimated profit value: {money(costPreview)}</Text></View>}
          <Text style={{ color: colors.onSurface, fontWeight: "600", marginTop: 8 }}>Added quantity</Text>
          <TextInput value={quantityText} onChangeText={setQuantityText} keyboardType="decimal-pad" placeholder="Quantity" placeholderTextColor={colors.muted} style={{ color: colors.onSurface, borderWidth: 1, borderColor: colors.border, borderRadius: 10, padding: 12, marginTop: 6 }} />
          {canAdjustAccounting && <>
          <Text style={{ color: colors.onSurface, fontWeight: "700", marginTop: 14 }}>Stock accounting treatment</Text>
          <Text style={{ color: colors.muted, fontSize: 12, marginTop: 3 }}>Choose None to add the stock to inventory only, without changing Net Profit or Remaining Balance. Select another option only when you intentionally want an accounting adjustment.</Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 7, marginTop: 8 }}>
            {([{value:"none",label:"None"},{value:"split_50_50",label:"Split 50/50"},{value:"net_profit",label:"Net Profit only"},{value:"remaining_balance",label:"Remaining Balance only"},{value:"both",label:"Both"},{value:"net_profit_to_remaining_balance",label:"Net Profit − to + Remaining Balance"}] as const).map(option => <Pressable key={option.value} onPress={() => setAccountingTarget(option.value)} style={{ paddingVertical: 9, paddingHorizontal: 11, borderRadius: 9, backgroundColor: accountingTarget === option.value ? colors.brandPrimary : colors.surfaceTertiary }}><Text style={{ color: accountingTarget === option.value ? colors.onBrandPrimary : colors.onSurface, fontWeight: "600" }}>{option.label}</Text></Pressable>)}
          </View>
          {accountingTarget === "net_profit_to_remaining_balance" && <Text style={{ color: colors.onSurface, marginTop: 10 }}>Purchase cost transfer: Net Profit −{money(costPreview)} · Remaining Balance +{money(costPreview)}</Text>}
          {accountingTarget !== "none" && accountingTarget !== "inventory_only" && accountingTarget !== "net_profit_to_remaining_balance" && <>
            <Text style={{ color: colors.onSurface, fontWeight: "600", marginTop: 10 }}>Amount to add (PKR)</Text>
            <TextInput value={accountingAmountText} onChangeText={setAccountingAmountText} keyboardType="decimal-pad" placeholder="0.00" placeholderTextColor={colors.muted} style={{ color: colors.onSurface, borderWidth: 1, borderColor: colors.border, borderRadius: 10, padding: 12, marginTop: 6 }} />
          </>}
          </>}
          <Text style={{ color: colors.onSurface, fontWeight: "600", marginTop: 12 }}>Profit date (YYYY-MM-DD)</Text>
          <TextInput value={date} onChangeText={setDate} placeholder="YYYY-MM-DD" placeholderTextColor={colors.muted} style={{ color: colors.onSurface, borderWidth: 1, borderColor: colors.border, borderRadius: 10, padding: 12, marginTop: 6 }} />
          <Text style={{ color: colors.onSurface, fontWeight: "600", marginTop: 12 }}>Reason</Text>
          <TextInput value={reason} onChangeText={setReason} placeholder="Found stock, bonus stock, opening correction..." placeholderTextColor={colors.muted} multiline style={{ color: colors.onSurface, borderWidth: 1, borderColor: colors.border, borderRadius: 10, padding: 12, minHeight: 72, marginTop: 6, textAlignVertical: "top" }} />
          <Pressable disabled={saving} onPress={() => void save()} style={{ padding: 14, borderRadius: 10, backgroundColor: saving ? colors.muted : colors.brandPrimary, alignItems: "center", marginTop: 14 }}><Text style={{ color: colors.onBrandPrimary, fontWeight: "700" }}>{saving ? "Saving..." : editingId ? "Save Profit Product Changes" : "Record Profit Product"}</Text></Pressable>{editingId && <Pressable disabled={saving} onPress={() => { setEditingId(null); setProductId(""); setSearch(""); setQuantityText("1"); setDate(today()); setReason(""); setAccountingTarget("none"); setAccountingAmountText("0"); }} style={{ padding: 12, borderRadius: 10, backgroundColor: colors.surfaceTertiary, alignItems: "center", marginTop: 8 }}><Text style={{ color: colors.onSurface, fontWeight: "700" }}>Cancel editing</Text></Pressable>}
        </Card>
        <Card>
          <Text style={{ color: colors.onSurface, fontSize: 17, fontWeight: "700" }}>Profit product history</Text>
          <Text style={{ color: colors.muted, marginTop: 4, marginBottom: 10 }}>{history.length} records · Total purchase-cost profit {money(totalAdded)}</Text>
          {history.length === 0 ? <Text style={{ color: colors.muted }}>No added-product entries yet.</Text> : history.map((row) => <View key={row.id} style={{ borderTopWidth: 1, borderTopColor: colors.border, paddingVertical: 10 }}><Text style={{ color: colors.onSurface, fontWeight: "600" }}>{row.product_name || products.find((p) => p.id === row.product_id)?.name || "Product"} · {Math.abs(Number(row.delta))} added</Text><Text style={{ color: colors.muted, fontSize: 12 }}>{row.date} · {row.reason}</Text><Text style={{ color: colors.error, fontWeight: "700", marginTop: 3 }}>Added stock value: {money(row.profit_value ?? (row as any).loss_cost)}</Text>{row.accounting_target === "none" && <Text style={{ color: colors.muted, fontWeight: "600", marginTop: 4 }}>None · Inventory stock only · No P&L or balance impact</Text>}{row.accounting_target === "inventory_only" && <Text style={{ color: colors.muted, fontWeight: "600", marginTop: 4 }}>Inventory only · No P&L impact</Text>}{row.accounting_target === "net_profit_to_remaining_balance" && <Text style={{ color: colors.muted, fontWeight: "600", marginTop: 4 }}>Net Profit −{money(Math.abs(Number(row.net_profit_adjustment ?? 0)))} · Remaining Balance +{money(Number(row.remaining_balance_adjustment ?? 0))}</Text>}<View style={{flexDirection:"row",alignItems:"center",flexWrap:"wrap"}}><Pressable onPress={() => { setEditingId(row.id); setProductId(row.product_id); setSearch(products.find(p => p.id === row.product_id)?.name ?? ""); setQuantityText(String(Math.abs(Number(row.delta)))); setDate(row.date); setReason(row.reason); const np = Number(row.net_profit_adjustment || 0), rb = Number(row.remaining_balance_adjustment || 0); const equalSplit = row.accounting_target === "split_50_50"; setAccountingAmountText(String(equalSplit ? Math.round((Math.abs(np) + Math.abs(rb)) * 100) / 100 : Math.max(Math.abs(np), Math.abs(rb)))); setAccountingTarget(row.accounting_target === "split_50_50" ? "split_50_50" : row.accounting_target === "net_profit" ? "net_profit" : row.accounting_target === "remaining_balance" ? "remaining_balance" : row.accounting_target === "both" ? "both" : row.accounting_target === "net_profit_to_remaining_balance" ? "net_profit_to_remaining_balance" : row.accounting_target === "inventory_only" ? "none" : "none"); }} style={{ alignSelf:"flex-start", marginTop:8, marginRight:8, paddingVertical:7, paddingHorizontal:10, borderRadius:8, backgroundColor:colors.surfaceTertiary }}><Text style={{ color:colors.onSurface, fontWeight:"700" }}>Edit</Text></Pressable><Pressable onPress={async()=>{try{await apiRequest(`/inventory-adjustments/${row.id}`,{method:"DELETE",body:{client_id:row.client_id}});setHistory(old=>old.filter(item=>item.id!==row.id && (!row.client_id || item.client_id!==row.client_id)));await storage.setItem(HISTORY_KEY,(await storage.getItem<any>(HISTORY_KEY,[])).filter((item:any)=>item.id!==row.id && (!row.client_id || item.client_id!==row.client_id)));await queryClient.invalidateQueries({queryKey:["products"]});await queryClient.invalidateQueries({queryKey:["report"]});await queryClient.invalidateQueries({queryKey:["inventory-adjustments"]});toast("Entry undone and removed from active history; stock adjusted.");}catch(e:any){toast(e?.message||"Could not reverse entry");}}} style={{alignSelf:"flex-start",marginTop:8,paddingVertical:7,paddingHorizontal:10,borderRadius:8,backgroundColor:colors.surfaceTertiary}}><Text style={{color:colors.onSurface,fontWeight:"700"}}>Undo & return stock</Text></Pressable></View></View>)}
        </Card>
      </ScrollView>
    </View>
  );
}
