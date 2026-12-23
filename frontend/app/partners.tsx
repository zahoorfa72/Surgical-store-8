import { useMemo, useState } from "react";
import { Alert, Modal, Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useRouter } from "expo-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { MaterialDesignIcons } from "@react-native-vector-icons/material-design-icons";
import * as Print from "expo-print";
import * as Sharing from "expo-sharing";

import { apiRequest } from "@/src/api";
import { isAdmin, useAuth } from "@/src/auth";
import { todayIsoDate, money, ScreenHeader, useToast } from "@/src/ui";
import { makeStyles, useTheme } from "@/src/theme";
import { activeUniqueRows, roundMoneyHalfUp } from "@/src/utils/report-math";

type Partner = { id: string; name: string; phone?: string; address?: string; note?: string; balance: number; pending?: boolean };
type PartnerTx = { id: string; partner_id: string; partner_name: string; kind: string; source?: string; amount: number; transaction_date: string; note: string; created_at?: string; user_name?: string; pending?: boolean };
type PartnerSummary = { gross_profit?: number; gross_profit_before_partner_allocation?: number; net_profit: number; net_profit_before_partner_allocation?: number; allocated_profit: number; allocated_gross_profit?: number; allocated_net_profit?: number; allocated_other?: number; available_net_profit: number; available_gross_profit?: number; partners: Partner[] };

const TX_TYPES = [
  { key: "cash_in", label: "Cash In", detail: "Partner adds money to the business" },
  { key: "cash_out", label: "Cash Out", detail: "Business pays or withdraws partner funds" },
  { key: "profit_allocation", label: "Profit Allocation", detail: "Allocate profit to partner; cuts the selected Gross/Net Profit, not a cash payment" },
  { key: "profit_payment", label: "Pay Allocated Profit", detail: "Cash paid against already allocated profit" },
] as const;

function txLabel(kind: string) {
  return TX_TYPES.find((item) => item.key === kind)?.label ?? kind;
}
function allocationSourceLabel(row: { kind: string; source?: string }) {
  // Legacy allocations stored source="gross_profit" but always meant Net.
  if (row.source === "gross_profit_allocation") return "Gross Profit";
  if (row.source === "other") return "Other";
  return "Net Profit";
}
function txEffect(kind: string, amount: number) {
  return kind === "cash_in" || kind === "profit_allocation" ? amount : -amount;
}

export default function Partners() {
  const styles = useStyles();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const toast = useToast();
  const queryClient = useQueryClient();
  const { user } = useAuth();
  const admin = isAdmin(user?.role);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [partnerModal, setPartnerModal] = useState(false);
  const [editingPartner, setEditingPartner] = useState<Partner | null>(null);
  const [txModal, setTxModal] = useState(false);
  const [editingTx, setEditingTx] = useState<PartnerTx | null>(null);
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [address, setAddress] = useState("");
  const [partnerNote, setPartnerNote] = useState("");
  const [openingBalance, setOpeningBalance] = useState("0");
  const [kind, setKind] = useState<string>("cash_in");
  const [source, setSource] = useState<string>("other");
  const [allocationSource, setAllocationSource] = useState<string>("net_profit");
  const [amount, setAmount] = useState("");
  const [date, setDate] = useState(todayIsoDate());
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);

  const summaryQuery = useQuery({ queryKey: ["partners/summary"], queryFn: () => apiRequest<PartnerSummary>("/partners/summary"), enabled: admin });
  const partnersQuery = useQuery({ queryKey: ["partners"], queryFn: () => apiRequest<Partner[]>("/partners"), enabled: admin });
  const partners = activeUniqueRows(partnersQuery.data ?? summaryQuery.data?.partners ?? []);
  const selected = partners.find((p) => p.id === selectedId) ?? null;
  const txQuery = useQuery({
    // Keep one complete local ledger cache. Filtering only in the view means
    // partner statements work offline and edits/deletes always update the same data.
    queryKey: ["partner-transactions"],
    queryFn: () => apiRequest<PartnerTx[]>("/partner-transactions"),
    enabled: admin && !!selectedId && !!selected,
  });
  const transactions = activeUniqueRows(txQuery.data ?? []);
  const statement = useMemo(() => selected ? transactions.filter((row) => row.partner_id === selected.id) : [], [transactions, selected?.id]);
  const statementWithBalance = useMemo(() => {
    let running = 0;
    return [...statement].sort((a, b) => String(a.transaction_date).localeCompare(String(b.transaction_date)) || String(a.created_at ?? "").localeCompare(String(b.created_at ?? ""))).map((row) => {
      running += txEffect(row.kind, Number(row.amount));
      return { ...row, running_balance: roundMoneyHalfUp(running) };
    }).reverse();
  }, [statement]);
  const totals = summaryQuery.data;
  const cashTotal = (kind: string, source: string) => statement.reduce((sum, row) => sum + (row.kind === kind && (row.source ?? "other") === source ? Number(row.amount) : 0), 0);
  const cashInGross = cashTotal("cash_in", "gross_profit");
  const cashInOther = cashTotal("cash_in", "other");
  const cashOutGross = cashTotal("cash_out", "gross_profit");
  const cashOutOther = cashTotal("cash_out", "other");
  const reload = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["partners"] }),
      queryClient.invalidateQueries({ queryKey: ["partners/summary"] }),
      queryClient.invalidateQueries({ queryKey: ["partner-transactions"] }),
      queryClient.invalidateQueries({ queryKey: ["report"] }),
    ]);
  };

  const resetPartnerForm = () => {
    setEditingPartner(null); setName(""); setPhone(""); setAddress(""); setPartnerNote(""); setOpeningBalance("0");
  };

  const openAddPartner = () => {
    resetPartnerForm();
    setPartnerModal(true);
  };

  const editPartner = (partner: Partner) => {
    setEditingPartner(partner);
    setName(partner.name ?? ""); setPhone(partner.phone ?? ""); setAddress(partner.address ?? "");
    setPartnerNote(partner.note ?? ""); setOpeningBalance("0");
    setPartnerModal(true);
  };

  const savePartner = async () => {
    if (!name.trim()) return toast("Enter partner name", "error");
    setBusy(true);
    try {
      const editing = !!editingPartner;
      const result = await apiRequest<Partner>(editing ? `/partners/${editingPartner!.id}` : "/partners", {
        method: editing ? "PUT" : "POST",
        body: { name: name.trim(), phone: phone.trim(), address: address.trim(), note: partnerNote.trim(), opening_balance: editing ? 0 : roundMoneyHalfUp(Number(openingBalance) || 0) },
      });
      setSelectedId(result.id);
      setPartnerModal(false);
      resetPartnerForm();
      await reload();
      toast(editing ? "Partner updated" : "Partner added", "success");
    } catch (e: any) { toast(e?.message || "Could not save partner", "error"); }
    finally { setBusy(false); }
  };

  const deletePartner = (partner: Partner) => {
    Alert.alert("Delete partner?", `Delete ${partner.name} and remove their account transactions from active records? This cannot be undone from the app. Historical records are retained in the database.`, [
      { text: "Cancel", style: "cancel" },
      { text: "Delete", style: "destructive", onPress: async () => {
        setBusy(true);
        try {
          await apiRequest(`/partners/${partner.id}`, { method: "DELETE" });
          if (selectedId === partner.id) setSelectedId(null);
          await reload();
          toast("Partner deleted", "success");
        } catch (e: any) { toast(e?.message || "Could not delete partner", "error"); }
        finally { setBusy(false); }
      } },
    ]);
  };

  const saveTransaction = async () => {
    if (!selected) return toast("Add or select a partner first", "error");
    const value = Number(amount);
    if (!Number.isFinite(value) || value <= 0) return toast("Enter a valid amount", "error");
    setBusy(true);
    try {
      await apiRequest(editingTx ? `/partner-transactions/${editingTx.id}` : "/partner-transactions", { method: editingTx ? "PUT" : "POST", body: { partner_id: selected.id, kind, source: (kind === "cash_in" || kind === "cash_out") ? source : kind === "profit_allocation" ? allocationSource : "other", amount: roundMoneyHalfUp(value), transaction_date: date, note: note.trim() } });
      setTxModal(false); setEditingTx(null); setAmount(""); setNote(""); setDate(todayIsoDate());
      await reload();
      toast("Partner transaction saved", "success");
    } catch (e: any) { toast(e?.message || "Could not save transaction", "error"); }
    finally { setBusy(false); }
  };

  const exportStatement = async () => {
    if (!selected) return;
    const esc = (value: unknown) => String(value ?? "").replace(/[&<>"']/g, (ch) => { const entities: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }; return entities[ch]; });
    const rows = [...statementWithBalance].reverse().map((row) => `<tr><td>${esc(row.transaction_date)}</td><td>${esc(txLabel(row.kind))}</td><td>${esc((row.kind === "cash_in" || row.kind === "cash_out") ? (row.source === "gross_profit" ? "Gross Profit" : "Other") : row.kind === "profit_allocation" ? allocationSourceLabel(row) : "Net Profit")}</td><td>${esc(row.note)}</td><td style="text-align:right">${roundMoneyHalfUp(Number(row.amount)).toFixed(2)}</td><td style="text-align:right">${roundMoneyHalfUp(Number(row.running_balance)).toFixed(2)}</td></tr>`).join("");
    const html = `<html><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>body{font-family:Arial;padding:24px;color:#172033}h1{font-size:22px}p{color:#526078}table{width:100%;border-collapse:collapse;font-size:11px;margin-top:18px}th,td{border:1px solid #d8dee9;padding:8px;text-align:left}th{background:#eef2f7} .total{font-size:18px;font-weight:bold}</style></head><body><h1>Partner Account Statement</h1><p><b>Partner:</b> ${esc(selected.name)}<br><b>Generated:</b> ${esc(todayIsoDate())}</p><p class="total">Current account balance: ${roundMoneyHalfUp(Number(selected.balance ?? 0)).toFixed(2)}</p><table><thead><tr><th>Date</th><th>Type</th><th>Source</th><th>Description</th><th>Amount</th><th>Running balance</th></tr></thead><tbody>${rows || "<tr><td colspan='6'>No transactions</td></tr>"}</tbody></table><p>Profit allocations are deducted from the selected Gross Profit or Net Profit (Other cuts neither) and recorded separately from cash payments and operating expenses.</p></body></html>`;
    try {
      const file = await Print.printToFileAsync({ html });
      if (await Sharing.isAvailableAsync()) await Sharing.shareAsync(file.uri, { mimeType: "application/pdf", dialogTitle: `${selected.name} statement` });
      else toast(`PDF created at ${file.uri}`, "success");
    } catch (e: any) { toast(e?.message || "Could not export statement", "error"); }
  };

  const editTransaction = (row: PartnerTx) => {
    setEditingTx(row);
    setKind(row.kind);
    setSource(row.source ?? "other");
    setAllocationSource(row.source === "gross_profit_allocation" ? "gross_profit_allocation" : row.source === "other" ? "other" : "net_profit");
    setAmount(String(row.amount));
    setDate(row.transaction_date);
    setNote(row.note ?? "");
    setTxModal(true);
  };

  const deleteTransaction = (row: PartnerTx) => {
    Alert.alert("Delete transaction?", `Delete this ${txLabel(row.kind).toLowerCase()} entry of ${money(row.amount)}? The partner balance and available business net profit will be recalculated. If this is a profit allocation, any newer profit payments that are no longer covered by the remaining allocations will also be removed.`, [
      { text: "Cancel", style: "cancel" },
      { text: "Delete", style: "destructive", onPress: async () => {
        try {
          await apiRequest(`/partner-transactions/${row.id}`, { method: "DELETE" });
          await reload();
          toast("Transaction deleted", "success");
        } catch (e: any) { toast(e?.message || "Could not delete transaction", "error"); }
      } },
    ]);
  };

  if (!admin) {
    return <View style={styles.root}><ScreenHeader title="Partner accounts" topInset={insets.top} onBack={() => router.back()} /><View style={styles.center}><Text style={styles.muted}>Only an admin can manage partner accounts.</Text></View></View>;
  }

  return (
    <View style={styles.root}>
      <ScreenHeader title="Partner accounts" subtitle="Partner allocations and account ledger" topInset={insets.top} onBack={() => router.back()} />
      <ScrollView contentContainerStyle={{ padding: 16, paddingBottom: insets.bottom + 32, gap: 14 }}>
        <View style={styles.sectionHead}>
          <Text style={styles.sectionTitle}>Partners</Text>
          <Pressable style={styles.primarySmall} onPress={openAddPartner}><MaterialDesignIcons name="plus" size={17} color="#FFFFFF" /><Text style={styles.primarySmallText}>Add partner</Text></Pressable>
        </View>
        {partners.length === 0 ? <View style={styles.empty}><Text style={styles.muted}>No partners added yet.</Text></View> : partners.map((p) => {
          const active = selected?.id === p.id;
          return <View key={p.id} style={[styles.partnerRow, active && styles.partnerActive]}>
            <Pressable onPress={() => setSelectedId(active ? null : p.id)} style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 10 }}>
              <View style={styles.avatar}><MaterialDesignIcons name="account" size={22} color={colors.brandPrimary} /></View>
              <View style={{ flex: 1, gap: 3 }}><Text style={styles.partnerName}>{p.name}</Text><Text style={styles.muted}>{p.phone || "No phone number"}</Text></View>
              <View style={{ alignItems: "flex-end", gap: 3 }}><Text style={styles.balance}>{money(p.balance ?? 0)}</Text><Text style={styles.muted}>Account balance</Text></View>
            </Pressable>
            <View style={styles.partnerActions}>
              <Pressable onPress={() => editPartner(p)} hitSlop={8}><Text style={styles.editText}>Edit</Text></Pressable>
              <Pressable onPress={() => deletePartner(p)} hitSlop={8}><Text style={styles.deleteText}>Delete</Text></Pressable>
            </View>
          </View>;
        })}

        {!selected && partners.length > 0 && <View style={styles.empty}><Text style={styles.muted}>Select a partner above to view that partner's account balance, cash details and complete transaction history. No partner details are shown until an account is selected.</Text></View>}
        {selected && <>
          <View style={styles.sectionHead}>
            <View><Text style={styles.sectionTitle}>{selected.name} statement</Text><Text style={styles.muted}>Date-wise account activity</Text></View>
            <View style={{ flexDirection: "row", gap: 7 }}><Pressable style={styles.exportSmall} onPress={exportStatement}><MaterialDesignIcons name="file-pdf-box" size={17} color={colors.brandPrimary} /><Text style={styles.exportText}>PDF</Text></Pressable>
            <Pressable style={styles.primarySmall} onPress={() => { setEditingTx(null); setKind("cash_in"); setSource("other"); setAllocationSource("net_profit"); setAmount(""); setDate(todayIsoDate()); setNote(""); setTxModal(true); }}><MaterialDesignIcons name="plus" size={17} color="#FFFFFF" /><Text style={styles.primarySmallText}>Entry</Text></Pressable></View>
          </View>
          <View style={styles.accountCard}>
            <Text style={styles.cardEyebrow}>CURRENT PARTNER ACCOUNT</Text>
            <Text style={styles.summaryLabel}>Cash In</Text><View style={styles.summaryRow}><Text style={styles.muted}>Gross Profit</Text><Text style={styles.availableValue}>{money(cashInGross)}</Text></View><View style={styles.summaryRow}><Text style={styles.muted}>Other</Text><Text style={styles.availableValue}>{money(cashInOther)}</Text></View>
            <Text style={styles.summaryLabel}>Cash Out</Text><View style={styles.summaryRow}><Text style={styles.muted}>Gross Profit</Text><Text style={styles.summaryValue}>{money(cashOutGross)}</Text></View><View style={styles.summaryRow}><Text style={styles.muted}>Other</Text><Text style={styles.summaryValue}>{money(cashOutOther)}</Text></View>
            <Text style={styles.profitValue}>{money(selected.balance ?? 0)}</Text>
            <Text style={styles.helper}>Positive balance means the business owes this partner. Negative balance means the partner has withdrawn more than their recorded contributions and allocations.</Text>
          </View>
          {txQuery.isLoading ? <View style={styles.empty}><Text style={styles.muted}>Loading partner transactions…</Text></View> : txQuery.isError ? <View style={styles.empty}><Text style={styles.muted}>Could not load this partner's transactions. Check your connection and try again.</Text><Pressable onPress={() => txQuery.refetch()}><Text style={styles.editText}>Retry</Text></Pressable></View> : statementWithBalance.length === 0 ? <View style={styles.empty}><Text style={styles.muted}>No transaction entries were returned for this partner. The account balance is {money(selected.balance ?? 0)}; check legacy or pending-sync entries before adding a duplicate opening balance.</Text></View> : statementWithBalance.map((row) => {
            const positive = txEffect(row.kind, row.amount) >= 0;
            return <View key={row.id} style={styles.txRow}>
              <View style={{ flex: 1, gap: 4 }}>
                <Text style={styles.txTitle}>{txLabel(row.kind)}</Text>
                <Text style={styles.muted}>{row.transaction_date} · {row.note || "No description"}</Text>{(row.kind === "cash_in" || row.kind === "cash_out") ? <Text style={styles.sourceText}>Source: {row.source === "gross_profit" ? "Gross Profit" : "Other"}</Text> : row.kind === "profit_allocation" ? <Text style={styles.sourceText}>Source: {allocationSourceLabel(row)}</Text> : null}<Text style={styles.muted}>Running balance: {money(row.running_balance)}</Text>
                {row.pending ? <Text style={styles.pending}>Waiting to sync</Text> : null}
              </View>
              <View style={{ alignItems: "flex-end", gap: 5 }}>
                <Text style={[styles.txAmount, { color: positive ? colors.success : colors.error }]}>{positive ? "+" : "−"}{money(row.amount)}</Text>
                <View style={{ flexDirection: "row", gap: 10 }}><Pressable onPress={() => editTransaction(row)} hitSlop={8}><Text style={styles.editText}>Edit</Text></Pressable><Pressable onPress={() => deleteTransaction(row)} hitSlop={8}><Text style={styles.deleteText}>Delete</Text></Pressable></View>
              </View>
            </View>;
          })}
        </>}
      </ScrollView>

      <Modal visible={partnerModal} transparent animationType="slide" onRequestClose={() => setPartnerModal(false)}>
        <View style={styles.scrim}><View style={styles.modal}>
          <Text style={styles.modalTitle}>{editingPartner ? "Edit partner" : "Add partner"}</Text>
          <TextInput style={styles.input} placeholder="Partner name *" placeholderTextColor={colors.muted} value={name} onChangeText={setName} />
          <TextInput style={styles.input} placeholder="Phone" placeholderTextColor={colors.muted} value={phone} onChangeText={setPhone} keyboardType="phone-pad" />
          <TextInput style={styles.input} placeholder="Address" placeholderTextColor={colors.muted} value={address} onChangeText={setAddress} />
          {!editingPartner && <TextInput style={styles.input} placeholder="Opening balance (positive = business owes partner)" placeholderTextColor={colors.muted} value={openingBalance} onChangeText={setOpeningBalance} keyboardType="decimal-pad" />}
          <TextInput style={styles.input} placeholder="Notes" placeholderTextColor={colors.muted} value={partnerNote} onChangeText={setPartnerNote} />
          <View style={styles.modalActions}><Pressable style={styles.secondaryButton} onPress={() => { setPartnerModal(false); resetPartnerForm(); }}><Text style={styles.secondaryText}>Cancel</Text></Pressable><Pressable disabled={busy} style={styles.primaryButton} onPress={savePartner}><Text style={styles.primaryButtonText}>{busy ? "Saving…" : editingPartner ? "Update partner" : "Save partner"}</Text></Pressable></View>
        </View></View>
      </Modal>

      <Modal visible={txModal} transparent animationType="slide" onRequestClose={() => { setTxModal(false); setEditingTx(null); }}>
        <View style={styles.scrim}><View style={styles.modal}>
          <Text style={styles.modalTitle}>{editingTx ? "Edit entry" : "New entry"} · {selected?.name}</Text>
          <Text style={styles.fieldLabel}>Transaction type</Text>
          <View style={styles.typeGrid}>{TX_TYPES.map((item) => <Pressable key={item.key} onPress={() => setKind(item.key)} style={[styles.typeOption, kind === item.key && styles.typeSelected]}><Text style={[styles.typeText, kind === item.key && styles.typeTextSelected]}>{item.label}</Text></Pressable>)}</View>
          <Text style={styles.helper}>{TX_TYPES.find((item) => item.key === kind)?.detail}</Text>
          {(kind === "cash_in" || kind === "cash_out") && <><Text style={styles.fieldLabel}>Cash source</Text><View style={styles.typeGrid}>{[{ key: "gross_profit", label: "Gross Profit" }, { key: "other", label: "Other" }].map((item) => <Pressable key={item.key} onPress={() => setSource(item.key)} style={[styles.typeOption, source === item.key && styles.typeSelected]}><Text style={[styles.typeText, source === item.key && styles.typeTextSelected]}>{item.label}</Text></Pressable>)}</View></>}
          {kind === "profit_allocation" && <><Text style={styles.fieldLabel}>Allocate from</Text><View style={styles.typeGrid}>{[{ key: "net_profit", label: "Net Profit" }, { key: "gross_profit_allocation", label: "Gross Profit" }, { key: "other", label: "Other" }].map((item) => <Pressable key={item.key} onPress={() => setAllocationSource(item.key)} style={[styles.typeOption, allocationSource === item.key && styles.typeSelected]}><Text style={[styles.typeText, allocationSource === item.key && styles.typeTextSelected]}>{item.label}</Text></Pressable>)}</View><Text style={styles.helper}>{allocationSource === "gross_profit_allocation" ? "Gross Profit will reduce by this amount, and Net Profit will reduce by the same amount once." : allocationSource === "other" ? "Other money: Gross Profit and Net Profit will not reduce." : "Net Profit will reduce by this amount. Gross Profit will stay the same."}</Text></>}
          <TextInput style={styles.input} placeholder="Amount *" placeholderTextColor={colors.muted} value={amount} onChangeText={setAmount} keyboardType="decimal-pad" />
          <TextInput style={styles.input} placeholder="Date (YYYY-MM-DD)" placeholderTextColor={colors.muted} value={date} onChangeText={setDate} />
          <TextInput style={[styles.input, styles.noteInput]} placeholder="Description / reference" placeholderTextColor={colors.muted} value={note} onChangeText={setNote} multiline />
          <View style={styles.modalActions}><Pressable style={styles.secondaryButton} onPress={() => { setTxModal(false); setEditingTx(null); }}><Text style={styles.secondaryText}>Cancel</Text></Pressable><Pressable disabled={busy} style={styles.primaryButton} onPress={saveTransaction}><Text style={styles.primaryButtonText}>{busy ? "Saving…" : editingTx ? "Update entry" : "Save entry"}</Text></Pressable></View>
        </View></View>
      </Modal>
    </View>
  );
}

const useStyles = makeStyles((colors) => ({
  root: { flex: 1, backgroundColor: colors.surface },
  center: { flex: 1, alignItems: "center", justifyContent: "center", padding: 24 },
  profitCard: { backgroundColor: colors.brandTertiary, borderRadius: 18, padding: 17, borderWidth: 1, borderColor: colors.border, gap: 9 },
  accountCard: { backgroundColor: colors.surfaceSecondary, borderRadius: 16, padding: 16, gap: 8 },
  cardEyebrow: { color: colors.muted, fontSize: 10, fontWeight: "800", letterSpacing: 0.8 },
  profitValue: { color: colors.onSurface, fontSize: 27, fontWeight: "900" },
  summaryRow: { flexDirection: "row", justifyContent: "space-between", gap: 10 },
  summaryLabel: { color: colors.onSurfaceSecondary, fontSize: 13 },
  summaryValue: { color: colors.onSurface, fontSize: 13, fontWeight: "800" },
  availableValue: { color: colors.success, fontSize: 14, fontWeight: "900" },
  helper: { color: colors.muted, fontSize: 11, lineHeight: 16 },
  sectionHead: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", marginTop: 5 },
  sectionTitle: { color: colors.onSurface, fontSize: 16, fontWeight: "900" },
  primarySmall: { backgroundColor: colors.brandPrimary, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 9, flexDirection: "row", alignItems: "center", gap: 4 },
  primarySmallText: { color: "#FFFFFF", fontSize: 12, fontWeight: "800" },
  exportSmall: { borderWidth: 1, borderColor: colors.brandPrimary, borderRadius: 10, paddingHorizontal: 10, paddingVertical: 8, flexDirection: "row", alignItems: "center", gap: 4 },
  exportText: { color: colors.brandPrimary, fontSize: 12, fontWeight: "800" },
  partnerRow: { backgroundColor: colors.surfaceSecondary, borderWidth: 1, borderColor: colors.border, borderRadius: 14, padding: 12, flexDirection: "row", alignItems: "center", gap: 10 },
  partnerActive: { borderColor: colors.brandPrimary, borderWidth: 2 },
  partnerActions: { flexDirection: "row", gap: 12, paddingTop: 8, justifyContent: "flex-end" },
  avatar: { width: 40, height: 40, borderRadius: 12, backgroundColor: colors.brandTertiary, alignItems: "center", justifyContent: "center" },
  partnerName: { color: colors.onSurface, fontSize: 14, fontWeight: "800" },
  balance: { color: colors.onSurface, fontSize: 14, fontWeight: "900" },
  muted: { color: colors.muted, fontSize: 11 },
  empty: { padding: 24, alignItems: "center", backgroundColor: colors.surfaceSecondary, borderRadius: 14 },
  txRow: { flexDirection: "row", alignItems: "center", padding: 13, borderRadius: 13, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface, gap: 10 },
  txTitle: { color: colors.onSurface, fontSize: 13, fontWeight: "800" },
  sourceText: { color: colors.brandPrimary, fontSize: 11, fontWeight: "700" },
  txAmount: { fontSize: 14, fontWeight: "900" },
  deleteText: { color: colors.error, fontSize: 11, fontWeight: "700" },
  editText: { color: colors.brandPrimary, fontSize: 11, fontWeight: "700" },
  pending: { color: colors.warning, fontSize: 10, fontWeight: "700" },
  scrim: { flex: 1, backgroundColor: "rgba(0,0,0,0.48)", justifyContent: "center", padding: 18 },
  modal: { backgroundColor: colors.surface, borderRadius: 20, padding: 18, gap: 11 },
  modalTitle: { color: colors.onSurface, fontSize: 18, fontWeight: "900", marginBottom: 4 },
  fieldLabel: { color: colors.onSurface, fontSize: 12, fontWeight: "800" },
  input: { backgroundColor: colors.surfaceSecondary, color: colors.onSurface, borderWidth: 1, borderColor: colors.border, borderRadius: 11, minHeight: 46, paddingHorizontal: 12, fontSize: 14 },
  noteInput: { minHeight: 68, paddingTop: 12, textAlignVertical: "top" },
  typeGrid: { flexDirection: "row", flexWrap: "wrap", gap: 7 },
  typeOption: { borderWidth: 1, borderColor: colors.border, borderRadius: 10, paddingHorizontal: 10, paddingVertical: 9 },
  typeSelected: { borderColor: colors.brandPrimary, backgroundColor: colors.brandTertiary },
  typeText: { color: colors.onSurfaceSecondary, fontSize: 11, fontWeight: "700" },
  typeTextSelected: { color: colors.brandPrimary },
  modalActions: { flexDirection: "row", justifyContent: "flex-end", gap: 9, marginTop: 6 },
  secondaryButton: { paddingHorizontal: 16, paddingVertical: 12, borderRadius: 11, backgroundColor: colors.surfaceSecondary },
  secondaryText: { color: colors.onSurface, fontWeight: "800" },
  primaryButton: { paddingHorizontal: 17, paddingVertical: 12, borderRadius: 11, backgroundColor: colors.brandPrimary },
  primaryButtonText: { color: "#FFFFFF", fontWeight: "900" },
}));
