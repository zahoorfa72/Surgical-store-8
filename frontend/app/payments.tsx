import { useEffect, useMemo, useState } from "react";
import { FlatList, Modal, Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useRouter } from "expo-router";
import { useQueryClient } from "@tanstack/react-query";
import { MaterialDesignIcons } from "@react-native-vector-icons/material-design-icons";
import * as ImagePicker from "expo-image-picker";
import { Image } from "expo-image";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { loadAllPaymentPhotos, loadPaymentPhoto, removePaymentPhoto, savePaymentPhoto } from "@/src/photo-storage";

import { apiRequest } from "@/src/api";
import { useParties, usePayments, usePurchases, usePurchaseReturns, useCustomerBalanceTransfers, useSales, useReturns, qk } from "@/src/data";
import { isAdmin, useAuth } from "@/src/auth";
import { CustomerBalanceTransfer, Party, Payment } from "@/src/models";
import { ChipRow, ConfirmModal, EmptyState, Loader, ScreenHeader, formatDate, money, todayIsoDate, transactionDateIso, useToast } from "@/src/ui";
import { DateRangeFilter, TransactionDateField } from "@/src/components/date-calendar";
import { dateRangeActive, inDateRange } from "@/src/utils/date-range";
import { localDateIso } from "@/src/format";
import { activeUniqueRows, allocateBillDues, dedupePayments, isSupplierPayment, isSupplierRefund, paymentBalanceEffect, roundMoneyHalfUp, supplierBalanceFromLedger } from "@/src/utils/report-math";
import { makeStyles, useTheme } from "@/src/theme";
import { getHiddenSupplierIds, useFakeFinanceDisplay, fakePurchaseNetTotal, fakePaymentAmount, fakeDisplayAmount } from "@/src/utils/finance-display";
import { addAppNotification } from "@/src/notification-center";
import { nameSearchFilter } from "@/src/utils/fuzzy-search";
import { compareNewestFirst, groupLedgerByParty, partyNameMap, resolvePartyName } from "@/src/utils/ledger-groups";
import { draftFieldSetter, usePersistentDraft } from "@/src/utils/use-persistent-draft";

function sanitizeNonNegativeAmount(value: string): string {
  const cleaned = String(value ?? "").replace(/[^0-9.]/g, "");
  const dot = cleaned.indexOf(".");
  if (dot < 0) return cleaned;
  return cleaned.slice(0, dot + 1) + cleaned.slice(dot + 1).replace(/\./g, "").slice(0, 2);
}

type BillOption = { id: string; ref: string; due: number; kind: "sale" | "purchase" };

const TABS = [
  { key: "supplier", label: "Suppliers" },
  { key: "customer", label: "Customers" },
] as const;

export default function Payments() {
  const styles = useStyles();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const toast = useToast();
  const queryClient = useQueryClient();
  const { user } = useAuth();
  const paymentDraftInitial = useMemo(() => ({
    tab: "supplier" as string, active: null as Party | null, editingPayment: null as Payment | null,
    amount: "", selectedBill: null as BillOption | null, adjustment: "", note: "", paymentDate: "",
    entryKind: "pay" as "pay" | "receive" | "supplier_refund" | "customer_refund",
    transferOpen: false, transferFromId: "", transferToId: "", transferAmount: "", transferNote: "",
    transferPicker: null as "from" | "to" | null, transferSearch: "",
  }), []);
  const paymentDraftKey = `ssm.form-draft.payments.v1.${user?.id ?? "device"}`;
  const [paymentDraft, setPaymentDraft, , , clearPaymentDraft] =
    usePersistentDraft(paymentDraftKey, paymentDraftInitial);
  const { tab, active, editingPayment, amount, selectedBill, adjustment, note, entryKind, paymentDate,
    transferOpen, transferFromId, transferToId, transferAmount, transferNote, transferPicker, transferSearch } = paymentDraft;
  const setTab = draftFieldSetter(setPaymentDraft, "tab");
  const isSupplier = tab === "supplier";
  const { data: parties, isLoading } = useParties(isSupplier ? "supplier" : "customer");
  const { data: payments } = usePayments();
  const { data: customerBalanceTransfers } = useCustomerBalanceTransfers();
  const { data: purchases } = usePurchases();
  const { data: purchaseReturns } = usePurchaseReturns();
  const { data: sales } = useSales();
  const { data: salesReturns } = useReturns();
  const admin = isAdmin(user?.role);
  const fakeFinanceDisplay = useFakeFinanceDisplay();

  // Refund total per purchase so the payable ledger shows the net amount owed
  // to a supplier after any goods were returned (offline + online).
  const safeParties = Array.isArray(parties) ? parties.filter(Boolean) : [];
  const safePayments = activeUniqueRows(Array.isArray(payments) ? payments.filter(Boolean) : []);
  const safePurchases = activeUniqueRows(Array.isArray(purchases) ? purchases.filter(Boolean) : []);
  const safePurchaseReturns = activeUniqueRows(Array.isArray(purchaseReturns) ? purchaseReturns.filter(Boolean) : []);
  const safeSales = activeUniqueRows(Array.isArray(sales) ? sales.filter(Boolean) : []);
  const safeSalesReturns = activeUniqueRows(Array.isArray(salesReturns) ? salesReturns.filter(Boolean) : []);
  const safeBalanceTransfers = activeUniqueRows(Array.isArray(customerBalanceTransfers)
    ? customerBalanceTransfers.filter(Boolean)
    : []);

  const [hiddenSupplierIds, setHiddenSupplierIds] = useState<string[]>([]);
  const [selectedPartyId, setSelectedPartyId] = useState<string | null>(null);
  const [fromDate, setFromDate] = useState("");
  const [toDate, setToDate] = useState("");
  // From-To date selection like Remaining Balance: transactions/data in
  // the selected range only (business date, created_at fallback, both
  // dates inclusive). Party balances/payable stay all-time and labelled.
  const rangeActive = dateRangeActive(fromDate, toDate);
  const inRange = (row: any) => inDateRange(transactionDateIso(row?.transaction_date, row?.created_at), fromDate, toDate);
  const rangePayments = safePayments.filter(inRange);
  const rangePurchases = safePurchases.filter(inRange);
  const rangeTransfers = safeBalanceTransfers.filter(inRange);
  const periodPaymentsTotal = dedupePayments(rangePayments)
    .filter((pay: any) => (!selectedPartyId || pay.party_id === selectedPartyId)
      && !(isSupplier && hiddenSupplierIds.includes(pay.party_id)) && (isSupplier
      ? isSupplierPayment(pay) || isSupplierRefund(pay)
      : pay.kind === "receive" || pay.kind === "customer_refund"))
    .reduce((sum: number, pay: any) => sum - paymentBalanceEffect(pay.kind, Number(pay.amount ?? 0), Number(pay.adjustment ?? 0)), 0);

  const refundByPurchase = useMemo(() => {
    const m: Record<string, number> = {};
    for (const r of safePurchaseReturns as any[]) {
      if (!r.purchase_id) continue;
      m[r.purchase_id] = (m[r.purchase_id] ?? 0) + Number(r.refund_total ?? 0);
    }
    return m;
  }, [safePurchaseReturns]);

  const setActive = draftFieldSetter(setPaymentDraft, "active");
  const setEditingPayment = draftFieldSetter(setPaymentDraft, "editingPayment");
  const [deleting, setDeleting] = useState<{ id: string; party_name: string } | null>(null);
  const setAmount = draftFieldSetter(setPaymentDraft, "amount");
  const setSelectedBill = draftFieldSetter(setPaymentDraft, "selectedBill");
  const setAdjustment = draftFieldSetter(setPaymentDraft, "adjustment");
  const setNote = draftFieldSetter(setPaymentDraft, "note");
  const setEntryKind = draftFieldSetter(setPaymentDraft, "entryKind");
  const setPaymentDate = draftFieldSetter(setPaymentDraft, "paymentDate");
  const [busy, setBusy] = useState(false);
  const [receiptPhoto, setReceiptPhoto] = useState<string | null>(null);
  const [receiptPhotos, setReceiptPhotos] = useState<Record<string, string>>({});
  const [historyParty, setHistoryParty] = useState<Party | null>(null);
  // Customer / supplier dropdown: selecting one party shows only that
  // party's payments (and, for suppliers, only their purchases).
  const [partyDropdownOpen, setPartyDropdownOpen] = useState(false);
  const [partyDropdownSearch, setPartyDropdownSearch] = useState("");
  // Ledger dropdown sections start COLLAPSED (one card per supplier /
  // customer, same card style as the Purchases supplier sections);
  // tapping a card opens
  // only that party's entries. Selecting a party in the top dropdown
  // forces that party's section open.
  const [expandedLedgerGroups, setExpandedLedgerGroups] = useState<Set<string>>(new Set());
  const toggleLedgerGroup = (key: string) => setExpandedLedgerGroups((prev) => {
    const next = new Set(prev);
    if (next.has(key)) next.delete(key); else next.add(key);
    return next;
  });
  useEffect(() => { setSelectedPartyId(null); setPartyDropdownSearch(""); setExpandedLedgerGroups(new Set()); }, [tab]);
  const [historyFromDate, setHistoryFromDate] = useState("");
  const [historyToDate, setHistoryToDate] = useState("");
  const setTransferOpen = draftFieldSetter(setPaymentDraft, "transferOpen");
  const setTransferFromId = draftFieldSetter(setPaymentDraft, "transferFromId");
  const setTransferToId = draftFieldSetter(setPaymentDraft, "transferToId");
  const setTransferAmount = draftFieldSetter(setPaymentDraft, "transferAmount");
  const setTransferNote = draftFieldSetter(setPaymentDraft, "transferNote");
  const [transferBusy, setTransferBusy] = useState(false);
  const setTransferPicker = draftFieldSetter(setPaymentDraft, "transferPicker");
  const setTransferSearch = draftFieldSetter(setPaymentDraft, "transferSearch");
  useEffect(() => { void getHiddenSupplierIds().then(setHiddenSupplierIds).catch(() => setHiddenSupplierIds([])); }, []);
  useEffect(() => {
    void (async () => {
      try {
        // Photos live on the filesystem — never multiGet base64 from SQLite.
        const map = await loadAllPaymentPhotos();
        setReceiptPhotos(map);
      } catch {
        setReceiptPhotos({});
      }
    })();
  }, [safePayments.length]);
  const pickReceiptPhoto = async () => { const result = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ["images"], allowsEditing: true, quality: 0.55, base64: true, exif: false }); if (result.canceled) return; const asset = result.assets[0]; if (!asset?.base64) { toast("Could not read the receipt photo", "error"); return; } if (asset.base64.length > 4_000_000) { toast("Photo is too large. Please choose a smaller receipt photo.", "error"); return; } setReceiptPhoto("data:image/jpeg;base64," + asset.base64); };
  const removeReceiptPhoto = () => setReceiptPhoto(null);

  // Party display names: party record first, then name snapshots on
  // purchases/payments/sales rows — never a raw local-parties-* id.
  const snapshotNamesById = useMemo(() => {
    const map = new Map<string, string>();
    const add = (id: any, name: any) => {
      const key = String(id ?? "").trim();
      if (key && !map.has(key)) {
        const resolved = resolvePartyName({ id: key, snapshots: [name], fallback: "" });
        if (resolved) map.set(key, resolved);
      }
    };
    for (const row of safePurchases as any[]) add(row.supplier_id, row.supplier_name);
    for (const row of safePayments as any[]) add(row.party_id, row.party_name);
    for (const row of safeSales as any[]) add(row.customer_id, row.customer_name);
    return map;
  }, [safePurchases, safePayments, safeSales]);
  const partiesById = useMemo(() => {
    const map = partyNameMap(safeParties);
    for (const [id, name] of snapshotNamesById) if (!map.has(id)) map.set(id, name);
    return map;
  }, [safeParties, snapshotNamesById]);
  const partyDisplayName = (party: Party) => resolvePartyName({
    id: party.id, partiesById, snapshots: [party.name],
    fallback: isSupplier ? "Unknown supplier" : "Unknown customer",
  });
  const allVisibleParties = useMemo(() => (isSupplier ? safeParties.filter((p) => !hiddenSupplierIds.includes(p.id)) : safeParties)
    .map((party) => ({ ...party, name: partyDisplayName(party) })),
  [parties, isSupplier, hiddenSupplierIds, partiesById]);
  const visibleParties = useMemo(
    () => selectedPartyId ? allVisibleParties.filter((p) => p.id === selectedPartyId) : allVisibleParties,
    [allVisibleParties, selectedPartyId],
  );
  const selectedParty = allVisibleParties.find((p) => p.id === selectedPartyId) ?? null;
  const dropdownParties = useMemo(
    // Same party-search rule as Purchases: typing "Mansoor" must not also
    // list other names that merely look similar to the fuzzy matcher.
    () => nameSearchFilter(allVisibleParties, partyDropdownSearch, [(x: any) => x.name, (x: any) => x.phone, (x: any) => x.address]),
    [allVisibleParties, partyDropdownSearch],
  );
  const visiblePartyIds = useMemo(() => new Set(visibleParties.map((p) => p.id)), [visibleParties]);
  const fakeSupplierBalanceById = useMemo(() => {
    const result: Record<string, number> = {};
    if (!fakeFinanceDisplay || !isSupplier) return result;
    for (const party of allVisibleParties) {
      // Signed: refund adds back, advance/unrefunded return stays supplier
      // credit (negative). Old code subtracted refunds and floored at 0:
      // purchase 2,000 - return 300 - pay 1,000 + refund 300 = 1,000, not 400.
      result[party.id] = supplierBalanceFromLedger({
        partyId: party.id, purchases: safePurchases as any[],
        purchaseReturns: safePurchaseReturns as any[], payments: safePayments as any[],
      });
    }
    return result;
  }, [fakeFinanceDisplay, isSupplier, allVisibleParties, safePurchases, safePayments, safePurchaseReturns]);

  const balanceForParty = (p: Party) => {
    const balance = Number(p.balance ?? 0);
    if (!fakeFinanceDisplay) return balance;
    if (isSupplier) return fakeSupplierBalanceById[p.id] ?? 0;
    // Keep customer receivables AND customer credit signed while masking display values.
    // Previously the form prefilled a masked amount but the screen showed the real balance,
    // causing the entered receipt to be converted back to a different real amount.
    return roundMoneyHalfUp(balance * 0.825);
  };

  const totalOutstanding = useMemo(
    () => visibleParties.reduce((s, p) => s + Math.max(0, balanceForParty(p)), 0),
    [visibleParties, fakeFinanceDisplay, isSupplier, fakeSupplierBalanceById],
  );
  const totalCustomerCredit = useMemo(
    () => !isSupplier
      ? visibleParties.reduce((sum, p) => sum + Math.max(0, -balanceForParty(p)), 0)
      : 0,
    [visibleParties, isSupplier, fakeFinanceDisplay, fakeSupplierBalanceById],
  );
  const totalSupplierCredit = useMemo(
    () => isSupplier
      ? visibleParties.reduce((sum, p) => sum + Math.max(0, -balanceForParty(p)), 0)
      : 0,
    [visibleParties, isSupplier, fakeFinanceDisplay, fakeSupplierBalanceById],
  );

  const openFor = (p: Party) => {
    setActive(p);
    // Cash entry is always the real amount physically paid/received; never prefill a masked balance.
    setAmount("");
    setSelectedBill(null);
    setAdjustment("");
    setNote("");
    setReceiptPhoto(receiptPhotos[p.id] ?? null);
    setEntryKind(isSupplier ? "pay" : "receive");
    setPaymentDate(todayIsoDate());
  };

  const record = async () => {
    if (busy) return;
    if (!active && !editingPayment) return;
    // Cash is always non-negative. Signed corrections belong only in the
    // separate admin-only bill-adjustment field.
    const enteredAmount = Math.abs(Number.parseFloat(amount) || 0);
    const enteredAdjustment = Number.parseFloat(adjustment) || 0;
    // Persist exactly the real cash amount and adjustment entered by the operator.
    const amt = enteredAmount;
    const adj = enteredAdjustment;
    if (amt < 0) {
      toast("Cash amount cannot be negative", "error");
      return;
    }
    if (adj !== 0 && !admin) {
      toast("Only an admin can make bill adjustments", "error");
      return;
    }
    if (adj < 0 && (entryKind === "customer_refund" || entryKind === "supplier_refund")) {
      toast("Use Receive Customer or Pay Supplier for a negative bill adjustment", "error");
      return;
    }
    if (amt <= 0 && adj === 0) {
      toast("Enter an amount or a non-cash adjustment", "error");
      return;
    }
    setBusy(true);
    try {
      let saved: Payment;
      if (editingPayment) {
        saved = await apiRequest<Payment>(`/payments/${editingPayment.id}`, { method: "PUT", body: {
          party_id: editingPayment.party_id, kind: editingPayment.kind, amount: amt, adjustment: adj, note: note.trim(),
          transaction_date: paymentDate || editingPayment.transaction_date || undefined,
          sale_id: editingPayment.sale_id ?? null, purchase_id: editingPayment.purchase_id ?? null,
        }});
      } else {
        saved = await apiRequest<Payment>("/payments", { method: "POST", body: {
          party_id: active!.id, kind: entryKind, amount: amt, adjustment: adj, note: note.trim(),
          transaction_date: paymentDate || todayIsoDate(),
          sale_id: selectedBill?.kind === "sale" ? selectedBill.id : null,
          purchase_id: selectedBill?.kind === "purchase" ? selectedBill.id : null,
          bill_ref: selectedBill?.ref ?? null,
        }});
      }
      if (saved?.id) {
        if (receiptPhoto) {
          const fileUri = await savePaymentPhoto(saved.id, receiptPhoto);
          setReceiptPhotos((prev) => ({ ...prev, [saved.id]: fileUri || receiptPhoto }));
        } else {
          await removePaymentPhoto(saved.id);
          setReceiptPhotos((prev) => { const next = { ...prev }; delete next[saved.id]; return next; });
        }
      }
      await queryClient.invalidateQueries({ queryKey: qk.parties(isSupplier ? "supplier" : "customer") });
      await queryClient.invalidateQueries({ queryKey: qk.payments() });
      await queryClient.invalidateQueries({ queryKey: ["report"] });
      if (!editingPayment) void addAppNotification(isSupplier ? "Supplier payment made" : "Customer payment received", `${active!.name}: ${money(fakeFinanceDisplay ? fakeDisplayAmount(amt) : amt)}${note.trim() ? " · " + note.trim() : ""}`, "payment");
      else void addAppNotification("Payment entry updated", `${active?.name ?? "Party"}: ${money(fakeFinanceDisplay ? fakeDisplayAmount(amt) : amt)}`, "payment-updated");
      toast(editingPayment ? "Entry updated" : (isSupplier ? "Payment recorded" : "Receipt recorded"), "success");
      await clearPaymentDraft();
      setActive(null); setEditingPayment(null); setSelectedBill(null);
      setAmount(""); setAdjustment(""); setNote("");
    } catch (e: any) {
      toast(e?.message || "Could not record", "error");
    } finally {
      setBusy(false);
    }
  };

  const openCustomerBalanceTransfer = () => {
    if (fakeFinanceDisplay) {
      toast("Turn off demo finance display before transferring real customer balances", "error");
      return;
    }
    if (safeParties.length < 2) {
      toast("Add at least two customers before transferring a balance", "error");
      return;
    }
    const sources = safeParties
      .filter((party) => Math.abs(Number(party.balance ?? 0)) >= 0.01)
      .sort((a, b) => Math.abs(Number(b.balance ?? 0)) - Math.abs(Number(a.balance ?? 0)));
    const source = sources[0];
    const destination = safeParties.find((party) => party.id !== source?.id);
    if (!source || !destination) {
      toast("No customer has a transferable remaining balance", "info");
      return;
    }
    setTransferFromId(source.id);
    setTransferToId(destination.id);
    setTransferAmount(String(Math.abs(Number(source.balance ?? 0))));
    setTransferNote("");
    setTransferPicker(null);
    setTransferSearch("");
    setTransferOpen(true);
  };

  const selectedTransferFrom = safeParties.find((party) => party.id === transferFromId);
  const selectedTransferTo = safeParties.find((party) => party.id === transferToId);
  const transferAvailable = Math.abs(Number(selectedTransferFrom?.balance ?? 0));
  const transferValue = Math.abs(Number.parseFloat(transferAmount) || 0);
  const transferSignedValue = Number(selectedTransferFrom?.balance ?? 0) < 0 ? -transferValue : transferValue;

  const recordCustomerBalanceTransfer = async () => {
    if (fakeFinanceDisplay) {
      toast("Turn off demo finance display before transferring real customer balances", "error");
      return;
    }
    if (!selectedTransferFrom || !selectedTransferTo || selectedTransferFrom.id === selectedTransferTo.id) {
      toast("Choose two different customers", "error");
      return;
    }
    if (!Number.isFinite(transferValue) || transferValue <= 0) {
      toast("Enter a transfer amount greater than zero", "error");
      return;
    }
    if (transferValue > transferAvailable + 0.004) {
      toast("Transfer amount cannot exceed the source customer's remaining balance or credit", "error");
      return;
    }
    setTransferBusy(true);
    try {
      const saved = await apiRequest<CustomerBalanceTransfer>("/customer-balance-transfers", {
        method: "POST",
        body: {
          from_party_id: selectedTransferFrom.id,
          to_party_id: selectedTransferTo.id,
          amount: transferValue,
          note: transferNote.trim(),
        },
      });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: qk.parties("customer") }),
        queryClient.invalidateQueries({ queryKey: qk.parties() }),
        queryClient.invalidateQueries({ queryKey: qk.customerBalanceTransfers }),
      ]);
      void addAppNotification(
        "Customer balance transferred",
        `${selectedTransferFrom.name} → ${selectedTransferTo.name}: ${money(fakeFinanceDisplay ? fakeDisplayAmount(saved.amount) : saved.amount)}`,
        "customer-balance-transfer",
      );
      await clearPaymentDraft();
      toast("Customer balance transferred and recorded in history", "success");
      setTransferOpen(false);
      setTransferPicker(null);
      setTransferFromId(""); setTransferToId(""); setTransferAmount(""); setTransferNote(""); setTransferSearch("");
    } catch (e: any) {
      toast(e?.message || "Could not transfer customer balance", "error");
    } finally {
      setTransferBusy(false);
    }
  };

  const recentPayments = rangePayments.filter((p: any) => visiblePartyIds.has(p.party_id) && (
    isSupplier
      ? isSupplierPayment(p) || isSupplierRefund(p)
      : p.kind === "receive" || p.kind === "customer_refund"
  ));
  // Group each party's payment history so every supplier/customer is shown
  // separately, and refunds are clearly labelled.
  const isRefundKind = (k: string) => isSupplierRefund({ kind: k }) || k === "customer_refund";
  const paymentsByParty = groupLedgerByParty(
    recentPayments,
    (p) => p.party_id,
    (p) => p.party_name,
    (p) => {
      // Settled total includes the non-cash adjustment: pay/receive
      // amount+adjustment, refund -(amount-adjustment).
      const amt = fakeFinanceDisplay ? fakePaymentAmount(p.amount, String(p.id)) : Number(p.amount ?? 0);
      const adj = fakeFinanceDisplay ? fakePaymentAmount(p.adjustment ?? 0, String(p.id) + ":adjustment") : Number(p.adjustment ?? 0);
      return -paymentBalanceEffect(p.kind, amt, adj);
    },
    { partiesById, fallbackName: isSupplier ? "Unknown supplier" : "Unknown customer" },
  );
  // Supplier purchases are payable ledger entries. They create the supplier
  // balance when purchased; only a recorded Pay entry settles/cuts cash.
  const supplierPurchases = rangePurchases
    .filter((p) => isSupplier && p.supplier_id && visiblePartyIds.has(p.supplier_id));
  // Purchase payable ledger grouped by supplier for dropdown sections.
  // Amount per row is the same net (after returns) the flat list showed,
  // so group totals preserve every entry and amount exactly.
  const payableBySupplier = groupLedgerByParty(
    supplierPurchases,
    (p) => p.supplier_id,
    (p) => p.supplier_name,
    (p) => {
      const refunded = refundByPurchase[p.id] ?? 0;
      const net = fakeFinanceDisplay
        ? fakePurchaseNetTotal(p.items ?? [], {}, String(p.id), refunded)
        : Number(p.total ?? 0) - refunded;
      return fakeFinanceDisplay ? fakeDisplayAmount(net) : net;
    },
    { partiesById, fallbackName: "Unknown supplier" },
  ).map((group) => {
    const party = visibleParties.find((x) => x.id === group.id);
    return {
      ...group,
      // Rows are selected-date purchases; header is signed all-time still
      // owed (same as headline/party balance). Hybrid period+all-time
      // header matched neither (Jan header -700 vs owed 0 / movement -1,000).
      total: party ? balanceForParty(party) : group.total,
    };
  });
  for (const party of visibleParties) {
    if (!isSupplier || payableBySupplier.some((g) => g.id === party.id)) continue;
    if (balanceForParty(party) === 0 && !rangePayments.some((pay: any) => pay.party_id === party.id && (isSupplierPayment(pay) || isSupplierRefund(pay)))) continue;
    payableBySupplier.push({ id: party.id, name: party.name, rows: [], total: balanceForParty(party) });
  }
  payableBySupplier.sort((a, b) => a.name.localeCompare(b.name));

  const refundBySale = useMemo(() => {
    const totals: Record<string, number> = {};
    for (const row of safeSalesReturns) {
      if (!row.sale_id) continue;
      totals[row.sale_id] = (totals[row.sale_id] ?? 0) + Number(row.refund_total ?? 0);
    }
    return totals;
  }, [safeSalesReturns]);

  const billOptions = useMemo<BillOption[]>(() => {
    if (!active || editingPayment || fakeFinanceDisplay) return [];
    // Due is net of every settled amount for the party — allocated and
    // unallocated receipts/payments, adjustments, refunds and excess over
    // a bill (old code subtracted only payments allocated to that bill, so
    // a bill paid by an unallocated receipt still showed fully due).
    if (isSupplier) {
      const bills = safePurchases
        .filter((purchase) => purchase.supplier_id === active.id)
        .map((purchase) => ({
          id: purchase.id, ref: purchase.ref_no, kind: "purchase" as const,
          baseDue: Number(purchase.total ?? 0) - Number(refundByPurchase[purchase.id] ?? 0),
          date: purchase.transaction_date ?? purchase.created_at,
        }));
      const dues = allocateBillDues(bills, safePayments
        .filter((payment) => payment.party_id === active.id)
        .map((payment) => ({
          kind: payment.kind, amount: Number(payment.amount ?? 0),
          adjustment: Number(payment.adjustment ?? 0), billId: payment.purchase_id ?? null,
        })));
      return bills
        .map((bill) => ({ id: bill.id, ref: bill.ref, due: dues[bill.id] ?? 0, kind: bill.kind }))
        .filter((bill) => bill.due > 0.004)
        .sort((a, b) => a.ref.localeCompare(b.ref));
    }
    const bills = safeSales
      .filter((sale) => sale.customer_id === active.id && !!sale.credit)
      .map((sale) => ({
        id: sale.id, ref: sale.invoice_no, kind: "sale" as const,
        baseDue: Number(sale.amount_due ?? sale.total ?? 0) - Number(refundBySale[sale.id] ?? 0),
        date: sale.transaction_date ?? sale.created_at,
      }));
    const dues = allocateBillDues(bills, safePayments
      .filter((payment) => payment.party_id === active.id)
      .map((payment) => ({
        kind: payment.kind, amount: Number(payment.amount ?? 0),
        adjustment: Number(payment.adjustment ?? 0), billId: payment.sale_id ?? null,
      })));
    return bills
      .map((bill) => ({ id: bill.id, ref: bill.ref, due: dues[bill.id] ?? 0, kind: bill.kind }))
      .filter((bill) => bill.due > 0.004)
      .sort((a, b) => a.ref.localeCompare(b.ref));
  }, [active, editingPayment, isSupplier, fakeFinanceDisplay, safePurchases, safeSales, safePayments, refundByPurchase, refundBySale]);

  const confirmDelete = async () => {
    if (!deleting) return;
    const id = deleting.id;
    setDeleting(null);
    try {
      await apiRequest(`/payments/${id}`, { method: "DELETE" });
      await removePaymentPhoto(id);
      setReceiptPhotos((prev) => { const next = { ...prev }; delete next[id]; return next; });
      await queryClient.invalidateQueries({ queryKey: qk.parties(isSupplier ? "supplier" : "customer") });
      await queryClient.invalidateQueries({ queryKey: qk.payments() });
      await queryClient.invalidateQueries({ queryKey: ["report"] });
      void addAppNotification("Payment entry deleted", "A payment or receipt entry was removed.", "payment-deleted");
      toast("Entry deleted", "success");
    } catch (e: any) {
      toast(e?.message || "Could not delete", "error");
    }
  };

  return (
    <View style={styles.root}>
      <ScreenHeader
        title="Payments"
        subtitle={isSupplier ? "Money you owe suppliers" : "Money customers owe you"}
        topInset={insets.top}
        onBack={() => router.back()}
      />
      <ChipRow options={TABS as any} value={tab} onChange={setTab} testIDPrefix="payments-tab" />
      <Pressable testID={isSupplier ? "payments-supplier-dropdown" : "payments-customer-dropdown"} style={styles.dropdownField} onPress={() => setPartyDropdownOpen(true)}>
        <MaterialDesignIcons name={isSupplier ? "domain" : "account"} size={20} color={colors.brandPrimary} />
        <Text style={styles.dropdownText}>
          {selectedParty ? `${isSupplier ? "Supplier" : "Customer"}: ${selectedParty.name}` : isSupplier ? "Supplier: All suppliers" : "Customer: All customers"}
        </Text>
        <MaterialDesignIcons name="chevron-down" size={22} color={colors.muted} />
      </Pressable>
      <View style={{ marginHorizontal: 16, marginTop: 8 }}>
        <DateRangeFilter testIDPrefix="payments-date" fromDate={fromDate} toDate={toDate}
          onChange={(f, t) => { setFromDate(f); setToDate(t); }} />
      </View>
      <Modal visible={partyDropdownOpen} animationType="slide" onRequestClose={() => setPartyDropdownOpen(false)}>
        <View style={styles.root}>
          <ScreenHeader title={isSupplier ? "Select supplier" : "Select customer"} subtitle={isSupplier ? "Show payments of one supplier" : "Show payments of one customer"} topInset={insets.top} onBack={() => setPartyDropdownOpen(false)} />
          <View style={styles.dropdownSearchWrap}>
            <MaterialDesignIcons name="magnify" size={20} color={colors.muted} />
            <TextInput testID="payments-party-dropdown-search" style={styles.dropdownText} placeholder={isSupplier ? "Search supplier" : "Search customer"} placeholderTextColor={colors.muted} value={partyDropdownSearch} onChangeText={setPartyDropdownSearch} autoCapitalize="none" autoCorrect={false} />
          </View>
          <ScrollView contentContainerStyle={{ padding: 16, paddingBottom: insets.bottom + 24, gap: 8 }}>
            <Pressable testID="payments-party-all" style={styles.row} onPress={() => { setSelectedPartyId(null); setPartyDropdownSearch(""); setPartyDropdownOpen(false); }}>
              <Text style={styles.name}>{isSupplier ? "All suppliers" : "All customers"}</Text>
              {!selectedPartyId && <MaterialDesignIcons name="check" size={20} color={colors.brandPrimary} />}
            </Pressable>
            {dropdownParties.map((party) => (
              <Pressable key={party.id} testID={`payments-party-option-${party.id}`} style={styles.row} onPress={() => { setSelectedPartyId(party.id); setPartyDropdownSearch(""); setPartyDropdownOpen(false); }}>
                <View style={{ flex: 1 }}>
                  <Text style={styles.name}>{party.name}</Text>
                  {!!party.phone && <Text style={styles.hint}>{party.phone}</Text>}
                </View>
                {selectedPartyId === party.id && <MaterialDesignIcons name="check" size={20} color={colors.brandPrimary} />}
              </Pressable>
            ))}
            {dropdownParties.length === 0 && <Text style={styles.hint}>No {isSupplier ? "supplier" : "customer"} matches your search.</Text>}
          </ScrollView>
        </View>
      </Modal>

      {isLoading ? (
        <Loader />
      ) : (
        <FlatList
          data={[...visibleParties].sort((a, b) => Math.abs(balanceForParty(b)) - Math.abs(balanceForParty(a)))}
          keyExtractor={(p) => p.id}
          contentContainerStyle={{ padding: 16, paddingBottom: insets.bottom + 24, gap: 10 }}
          ListHeaderComponent={
            <View style={styles.summaryCard}>
              <Text style={styles.summaryLabel}>
                {selectedParty ? `${selectedParty.name} balance — all time` : isSupplier ? "Total payable (you owe) — all suppliers, all time" : "Total receivable (owed to you) — all customers, all time"}
              </Text>
              <Text style={[styles.summaryValue, { color: isSupplier ? colors.error : colors.success }]}>
                {money(totalOutstanding)}
              </Text>
              {rangeActive && (
                <Text style={{ color: colors.onSurfaceSecondary, fontSize: 13, fontWeight: "700", marginTop: 6 }}>
                  Selected dates {isSupplier ? "supplier net settled (payments + adjustment - refunds)" : "customer net settled (receipts + adjustment - refunds)"} total: {money(fakeFinanceDisplay ? fakeDisplayAmount(periodPaymentsTotal) : periodPaymentsTotal)}
                </Text>
              )}
              {isSupplier && totalSupplierCredit > 0 && (
                <Text style={{ color: colors.success, fontSize: 13, fontWeight: "700", marginTop: 6 }}>
                  Supplier credit (advance paid): {money(totalSupplierCredit)}
                </Text>
              )}
              {!isSupplier && totalCustomerCredit > 0 && (
                <Text style={{ color: colors.error, fontSize: 13, fontWeight: "700", marginTop: 6 }}>
                  Customer credit (store owes): {money(totalCustomerCredit)}
                </Text>
              )}
              {!isSupplier && admin && (
                <View style={{ marginTop: 12 }}>
                  <Pressable
                    testID="open-customer-balance-transfer"
                    style={[styles.transferButton, fakeFinanceDisplay && { opacity: 0.5 }]}
                    onPress={openCustomerBalanceTransfer}
                    disabled={fakeFinanceDisplay}
                  >
                    <MaterialDesignIcons name="swap-horizontal" size={19} color={colors.brandPrimary} />
                    <Text style={styles.transferButtonText}>Transfer balance between customers</Text>
                  </Pressable>
                  <Text style={styles.hint}>Move an outstanding balance or customer credit. No cash is recorded.</Text>
                </View>
              )}
            </View>
          }
          ListEmptyComponent={
            <EmptyState
              icon="account-cash-outline"
              title={isSupplier ? "No suppliers" : "No customers"}
              message="Add parties from the Parties screen to track balances."
              testID="payments-empty"
            />
          }
          renderItem={({ item }) => {
            const displayBalance = balanceForParty(item);
            const owes = displayBalance > 0;
            return (
              <View style={styles.row} testID={`party-balance-${item.id}`}>
                <Pressable style={{ flex: 1 }} onPress={() => { setHistoryParty(item); setHistoryFromDate(""); setHistoryToDate(""); }} accessibilityRole="button" testID={`open-payment-history-${item.id}`}>
                  <Text style={styles.name}>{item.name}</Text>
                  <Text style={styles.balanceLabel}>
                    {owes
                      ? isSupplier ? "You owe" : "Owes you"
                      : displayBalance < 0 ? (isSupplier ? "Supplier credit" : "You owe customer") : "Settled"}
                  </Text>
                  <Text style={[styles.balance, { color: owes ? (isSupplier ? colors.error : colors.success) : colors.muted }]}>
                    {money(Math.abs(displayBalance))}
                  </Text>
                </Pressable>
                <Pressable
                  testID={`record-payment-${item.id}`}
                  style={styles.recordBtn}
                  onPress={() => openFor(item)}
                >
                  <MaterialDesignIcons name={isSupplier ? "cash-minus" : "cash-plus"} size={16} color={colors.onBrandPrimary} />
                  <Text style={styles.recordText}>{isSupplier ? "Pay" : "Receive"}</Text>
                </Pressable>
              </View>
            );
          }}
          ListFooterComponent={
            <View style={{ marginTop: 20, gap: 8 }}>
              {isSupplier && payableBySupplier.length > 0 && (
                <>
                  <Text style={styles.sectionTitle}>Purchase payable ledger{rangeActive ? " — rows selected dates, header balance all time" : " — balance all time"}</Text>
                  {payableBySupplier.map((group) => {
                    const groupKey = `payable-${group.id}`;
                    const expanded = expandedLedgerGroups.has(groupKey) || selectedPartyId === group.id;
                    return (
                      <View key={groupKey} style={{ gap: 6 }} testID={`payable-supplier-${group.name}`}>
                        <Pressable
                          style={styles.ledgerGroupHeader}
                          testID={`payable-supplier-dropdown-${group.id}`}
                          onPress={() => toggleLedgerGroup(groupKey)}
                        >
                          <View style={styles.ledgerGroupIcon}>
                            <MaterialDesignIcons name="domain" size={16} color={colors.brandPrimary} />
                          </View>
                          <Text style={styles.ledgerGroupName} numberOfLines={1}>{group.name} ({group.rows.length})</Text>
                          <Text style={[styles.ledgerAmt, group.total < 0 && { color: colors.success }]}>{group.total < 0 ? "-" : ""}{money(Math.abs(group.total))}</Text>
                          <MaterialDesignIcons name={expanded ? "chevron-up" : "chevron-down"} size={22} color={colors.muted} />
                        </Pressable>
                        {expanded && group.rows.map((p) => {
                          const refunded = refundByPurchase[p.id] ?? 0;
                          const net = fakeFinanceDisplay
                            ? fakePurchaseNetTotal(p.items ?? [], {}, String(p.id), refunded)
                            : Number(p.total ?? 0) - refunded;
                          return (
                            <View key={`purchase-payable-${p.id}`} style={styles.ledgerRow}>
                              <View style={{ flex: 1 }}>
                                <Text style={styles.ledgerName}>{group.name}</Text>
                                <Text style={styles.ledgerMeta}>
                                  {p.ref_no} · {formatDate(transactionDateIso(p.transaction_date, p.created_at) + "T12:00:00")}
                                  {refunded > 0 ? ` · returned ${money(fakeFinanceDisplay ? fakeDisplayAmount(refunded) : refunded)}` : " · Purchase added to supplier balance"}
                                </Text>
                              </View>
                              <View style={{ alignItems: "flex-end" }}>
                                <Text style={styles.ledgerAmt}>{net < 0 ? "-" : ""}{money(fakeFinanceDisplay ? fakeDisplayAmount(Math.abs(net)) : Math.abs(net))}</Text>
                                {refunded > 0 && (
                                  <Text style={styles.ledgerStruck}>{money(fakeFinanceDisplay ? fakeDisplayAmount(p.total) : p.total)}</Text>
                                )}
                              </View>
                            </View>
                          );
                        })}
                      </View>
                    );
                  })}
                </>
              )}
              {paymentsByParty.length > 0 && (
              <>
                <Text style={styles.sectionTitle}>{rangeActive ? "Selected dates" : "Recent"} {isSupplier ? "payments" : "receipts"} by {isSupplier ? "supplier" : "customer"}</Text>
                {paymentsByParty.map((group) => {
                  const groupKey = `payments-${group.id}`;
                  const expanded = expandedLedgerGroups.has(groupKey) || selectedPartyId === group.id;
                  return (
                  <View key={groupKey} style={{ gap: 6 }} testID={`party-payments-${group.name}`}>
                    <Pressable
                      style={styles.ledgerGroupHeader}
                      testID={`party-payments-dropdown-${group.id}`}
                      onPress={() => toggleLedgerGroup(groupKey)}
                    >
                      <View style={styles.ledgerGroupIcon}>
                        <MaterialDesignIcons name={isSupplier ? "domain" : "account"} size={16} color={colors.brandPrimary} />
                      </View>
                      <Text style={styles.ledgerGroupName} numberOfLines={1}>{group.name} ({group.rows.length})</Text>
                      <Text style={[styles.ledgerAmt, group.total < 0 && { color: colors.error }]}>{group.total < 0 ? "-" : ""}{money(Math.abs(group.total))}</Text>
                      <MaterialDesignIcons name={expanded ? "chevron-up" : "chevron-down"} size={22} color={colors.muted} />
                    </Pressable>
                    {expanded && group.rows.map((p) => {
                      const refund = isRefundKind(p.kind);
                      return (
                        <View key={p.id} style={styles.ledgerRow} testID={`payment-${p.id}`}>
                          <View style={{ flex: 1 }}>
                            <View style={styles.kindLine}>
                              <View style={[styles.kindTag, refund ? styles.kindTagRefund : styles.kindTagPay]}>
                                <Text style={[styles.kindTagText, refund ? styles.kindTagTextRefund : styles.kindTagTextPay]}>
                                  {refund ? "Refund" : isSupplier ? "Payment" : "Receipt"}
                                </Text>
                              </View>
                              <Text style={styles.ledgerMeta}>
                                {formatDate(transactionDateIso((p as any).transaction_date, p.created_at) + "T12:00:00")}
                                {p.bill_ref ? " · Bill " + p.bill_ref : ""}
                                {p.adjustment ? ` · adj ${money(fakeFinanceDisplay ? fakePaymentAmount(p.adjustment, String(p.id) + ":adjustment") : p.adjustment)}` : ""}
                                {p.note ? ` · ${p.note}` : ""}
                              </Text>
                            </View>
                          </View>
                          <Text style={[styles.ledgerAmt, refund && { color: colors.error }]}>
                            {refund ? "-" : ""}{money(fakeFinanceDisplay ? fakePaymentAmount(p.amount, String(p.id)) : p.amount)}
                          </Text>
                          {admin && <Pressable testID={`edit-payment-${p.id}`} hitSlop={8} style={styles.deleteBtn} onPress={()=>{
                            setEditingPayment(p); setActive(null); setSelectedBill(null); setEntryKind(p.kind); setPaymentDate((p as any).transaction_date || localDateIso(p.created_at) || todayIsoDate()); setAmount(String(Math.abs(p.amount))); setAdjustment(String(p.adjustment || "")); setNote(p.note||""); setReceiptPhoto(receiptPhotos[p.id] ?? null);
                          }}>
                            <MaterialDesignIcons name="pencil" size={20} color={colors.brandPrimary}/>
                          </Pressable>}
                          {admin && <Pressable
                            testID={`delete-payment-${p.id}`}
                            hitSlop={8}
                            style={styles.deleteBtn}
                            onPress={() => setDeleting({ id: p.id, party_name: p.party_name })}
                          >
                            <MaterialDesignIcons name="trash-can-outline" size={20} color={colors.error} />
                          </Pressable>}
                        </View>
                      );
                    })}
                  </View>
                  );
                })}
              </>
              )}
              {!isSupplier && rangeTransfers.length > 0 && (
                <>
                  <Text style={styles.sectionTitle}>Customer balance transfer history</Text>
                  {[...rangeTransfers].sort(compareNewestFirst).map((transfer) => (
                    <View key={transfer.id} style={styles.ledgerRow} testID={`customer-transfer-${transfer.id}`}>
                      <View style={{ flex: 1 }}>
                        <Text style={styles.ledgerName}>
                          {resolvePartyName({ id: (transfer as any).from_party_id, partiesById, snapshots: [transfer.from_party_name], fallback: "Unknown customer" })} → {resolvePartyName({ id: (transfer as any).to_party_id, partiesById, snapshots: [transfer.to_party_name], fallback: "Unknown customer" })}
                        </Text>
                        <Text style={styles.ledgerMeta}>
                          {transfer.balance_type === "customer_credit" ? "Customer credit moved" : "Outstanding balance moved"}
                          {" · "}{formatDate(transfer.created_at)}
                          {transfer.user_name ? ` · by ${transfer.user_name}` : ""}
                        </Text>
                        {!!transfer.note && <Text style={styles.ledgerMeta}>{transfer.note}</Text>}
                        {typeof transfer.source_balance_before === "number" && typeof transfer.source_balance_after === "number" &&
                          typeof transfer.destination_balance_before === "number" && typeof transfer.destination_balance_after === "number" && (
                          <Text style={styles.ledgerMeta}>
                            Source {money(fakeFinanceDisplay ? fakeDisplayAmount(transfer.source_balance_before) : transfer.source_balance_before)} → {money(fakeFinanceDisplay ? fakeDisplayAmount(transfer.source_balance_after) : transfer.source_balance_after)}
                            {" · "}Destination {money(fakeFinanceDisplay ? fakeDisplayAmount(transfer.destination_balance_before) : transfer.destination_balance_before)} → {money(fakeFinanceDisplay ? fakeDisplayAmount(transfer.destination_balance_after) : transfer.destination_balance_after)}
                          </Text>
                        )}
                      </View>
                      <Text style={styles.ledgerAmt}>{money(fakeFinanceDisplay ? fakeDisplayAmount(transfer.amount) : transfer.amount)}</Text>
                    </View>
                  ))}
                </>
              )}
            </View>
          }
        />
      )}

      <Modal visible={!!historyParty} transparent animationType="slide" onRequestClose={() => setHistoryParty(null)}>
        <View style={styles.modalBackdrop}>
          <View style={[styles.modalCard, { maxHeight: "88%" }]}>
            <Text style={styles.modalTitle}>{historyParty?.name} · Transaction history</Text>
            <Text style={styles.modalSub}>{isSupplier ? "Supplier payments and refunds" : "Customer receipts and refunds"}</Text>
            <View style={{ flexDirection: "row", gap: 8 }}>
              <View style={{ flex: 1 }}>
                <Text style={styles.fieldLabel}>From date</Text>
                <TextInput testID="payment-history-from-date" style={styles.modalInput} value={historyFromDate} onChangeText={setHistoryFromDate} placeholder="YYYY-MM-DD" autoCapitalize="none" />
              </View>
              <View style={{ flex: 1 }}>
                <Text style={styles.fieldLabel}>To date</Text>
                <TextInput testID="payment-history-to-date" style={styles.modalInput} value={historyToDate} onChangeText={setHistoryToDate} placeholder="YYYY-MM-DD" autoCapitalize="none" />
              </View>
            </View>
            <Text style={styles.hint}>Enter dates as YYYY-MM-DD. Both dates are inclusive.</Text>
            <ScrollView style={{ maxHeight: 430 }} contentContainerStyle={{ gap: 8 }}>
              {safePayments.filter((p) => {
                if (!historyParty || p.party_id !== historyParty.id) return false;
                const date = transactionDateIso((p as any).transaction_date, p.created_at);
                if (historyFromDate && date < historyFromDate) return false;
                if (historyToDate && date > historyToDate) return false;
                return isSupplier ? p.kind === "pay" || p.kind === "supplier_refund" : p.kind === "receive" || p.kind === "customer_refund";
              }).sort(compareNewestFirst).map((p) => {
                const refund = isRefundKind(p.kind);
                return <View key={p.id} style={styles.ledgerRow} testID={`history-payment-${p.id}`}>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.ledgerName}>{refund ? "Refund" : isSupplier ? "Payment" : "Receipt"} · {formatDate(p.created_at)}</Text>
                    {!!p.bill_ref && <Text style={styles.ledgerMeta}>Bill {p.bill_ref}</Text>}
                    {!!p.note && <Text style={styles.ledgerMeta}>{p.note}</Text>}
                    {!!p.adjustment && <Text style={styles.ledgerMeta}>Adjustment: {money(fakeFinanceDisplay ? fakePaymentAmount(p.adjustment, String(p.id) + ":adjustment") : p.adjustment)}</Text>}
                  </View>
                  <Text style={[styles.ledgerAmt, refund && { color: colors.error }]}>{refund ? "−" : ""}{money(fakeFinanceDisplay ? fakePaymentAmount(p.amount, String(p.id)) : p.amount)}</Text>
                </View>;
              })}
              {safePayments.filter((p) => p.party_id === historyParty?.id && (isSupplier ? p.kind === "pay" || p.kind === "supplier_refund" : p.kind === "receive" || p.kind === "customer_refund") && (!historyFromDate || transactionDateIso((p as any).transaction_date, p.created_at) >= historyFromDate) && (!historyToDate || transactionDateIso((p as any).transaction_date, p.created_at) <= historyToDate)).length === 0 && <Text style={styles.hint}>No transactions found for this date range.</Text>}
            </ScrollView>
            <Pressable style={styles.modalBtn} onPress={() => setHistoryParty(null)}><Text style={styles.modalBtnText}>Close history</Text></Pressable>
          </View>
        </View>
      </Modal>

      <Modal visible={!!active || !!editingPayment} transparent animationType="fade" onRequestClose={() => setActive(null)}>
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            <Text style={styles.modalTitle}>
              {editingPayment ? "Edit payment / receipt" : (isSupplier ? "Pay supplier" : "Receive from customer")}
            </Text>
            <Text style={styles.modalSub}>{editingPayment ? editingPayment.party_name : active?.name} · {editingPayment ? "Edit existing entry" : fakeFinanceDisplay ? "Enter the actual cash paid or received" : `balance ${money(active?.balance ?? 0)}`}</Text>

            {!editingPayment && (
              <View style={styles.kindRow}>
                <Pressable testID={`payment-kind-${isSupplier ? "pay" : "receive"}`} style={[styles.kindBtn, entryKind === (isSupplier ? "pay" : "receive") && styles.kindBtnActive]} onPress={() => { setEntryKind(isSupplier ? "pay" : "receive"); setSelectedBill(null); }}>
                  <Text style={[styles.kindText, entryKind === (isSupplier ? "pay" : "receive") && styles.kindTextActive]}>{isSupplier ? "Pay Supplier" : "Receive Customer"}</Text>
                </Pressable>
                <Pressable testID={`payment-kind-${isSupplier ? "supplier_refund" : "customer_refund"}`} style={[styles.kindBtn, entryKind === (isSupplier ? "supplier_refund" : "customer_refund") && styles.kindBtnActive]} onPress={() => { setEntryKind(isSupplier ? "supplier_refund" : "customer_refund"); setSelectedBill(null); }}>
                  <Text style={[styles.kindText, entryKind === (isSupplier ? "supplier_refund" : "customer_refund") && styles.kindTextActive]}>{isSupplier ? "Supplier Refund" : "Customer Refund"}</Text>
                </Pressable>
              </View>
            )}
            {active && !editingPayment && (entryKind === "receive" || entryKind === "pay") && (
              <View style={{ gap: 6, marginTop: 4 }} testID="partial-bill-allocation">
                <Text style={styles.fieldLabel}>Apply this installment to a bill — optional</Text>
                {billOptions.length === 0 ? (
                  <Text style={styles.hint}>No unpaid bills are available for this account. You can still record an unallocated payment.</Text>
                ) : (
                  <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 7 }}>
                    {billOptions.map((bill) => (
                      <Pressable
                        key={bill.id}
                        testID={"select-open-bill-" + bill.id}
                        style={[styles.billChoice, selectedBill?.id === bill.id && styles.billChoiceActive]}
                        onPress={() => {
                          setSelectedBill(bill);
                          setAmount(String(bill.due));
                          setAdjustment("");
                        }}
                      >
                        <Text style={[styles.billChoiceTitle, selectedBill?.id === bill.id && styles.billChoiceTextActive]}>{bill.ref}</Text>
                        <Text style={[styles.billChoiceMeta, selectedBill?.id === bill.id && styles.billChoiceTextActive]}>
                          Remaining {money(bill.due)}
                        </Text>
                      </Pressable>
                    ))}
                  </ScrollView>
                )}
                {selectedBill && (
                  <View style={styles.billSelectedRow}>
                    <View style={{ flex: 1 }}>
                      <Text style={styles.billSelectedText}>Installment linked to {selectedBill.ref}</Text>
                      <Text style={styles.hint}>Outstanding before payment: {money(selectedBill.due)}</Text>
                    </View>
                    <Pressable testID="clear-selected-bill" onPress={() => setSelectedBill(null)} hitSlop={8}>
                      <MaterialDesignIcons name="close-circle" size={20} color={colors.muted} />
                    </Pressable>
                  </View>
                )}
              </View>
            )}
            <Text style={styles.fieldLabel}>
              {entryKind === "supplier_refund" ? "Refund received from supplier (cash)" :
               entryKind === "customer_refund" ? "Refund paid to customer (cash)" :
               isSupplier ? "Amount paid (cash)" : "Amount received (cash)"}
            </Text>
            <TextInput
              testID="payment-amount-input"
              style={styles.modalInput}
              keyboardType="numeric"
              value={amount}
              onChangeText={(value) => setAmount(sanitizeNonNegativeAmount(value))}
              placeholder="0"
              placeholderTextColor={colors.muted}
            />

            <TransactionDateField label="Payment date" value={paymentDate || todayIsoDate()} onChange={setPaymentDate} testID="payment-date-input" />
            <Text style={styles.fieldLabel}>Bill adjustment (non-cash — does not cut Remaining Balance) — optional</Text>
            <TextInput
              testID="payment-adjustment-input"
              style={styles.modalInput}
              keyboardType="numbers-and-punctuation"
              value={adjustment}
              onChangeText={setAdjustment}
              placeholder="0"
              placeholderTextColor={colors.muted}
            />
            <Text style={styles.hint}>{isSupplier ? "Positive adjustment reduces what you owe the supplier. Negative adjustments (admin only) increase the balance without cash." : "Receipts are not capped at the bill amount. Overpayment becomes customer credit. Positive adjustment reduces the customer balance; negative adjustment (admin only) increases it without recording cash."}</Text>
            {active && <Text style={styles.hint}>
              {fakeFinanceDisplay ? "This entry saves the exact real cash amount and adjustment. Private balance figures remain masked." : `Balance preview: ${money(balanceForParty(active))} ${Number(balanceForParty(active)) >= 0 ? "outstanding" : "customer credit"} → ${money(balanceForParty(active) + ((entryKind === "receive" || entryKind === "pay") ? -Math.abs(Number.parseFloat(amount) || 0) - (Number.parseFloat(adjustment) || 0) : Math.abs(Number.parseFloat(amount) || 0) - (Number.parseFloat(adjustment) || 0)))} after this entry. Cash received/paid and non-cash adjustment are calculated separately.`}
            </Text>}

            <View style={styles.photoSection}>
              <Text style={styles.fieldLabel}>Receipt photo — optional</Text>
              {receiptPhoto ? (
                <View style={styles.photoPreviewWrap}>
                  <Image source={{ uri: receiptPhoto }} style={styles.photoPreview} contentFit="contain" />
                  <Pressable testID="remove-payment-receipt-photo" style={styles.photoRemove} onPress={removeReceiptPhoto}>
                    <MaterialDesignIcons name="close-circle" size={22} color={colors.error} />
                  </Pressable>
                </View>
              ) : (
                <Pressable testID="add-payment-receipt-photo" style={styles.photoButton} onPress={pickReceiptPhoto}>
                  <MaterialDesignIcons name="camera-plus-outline" size={21} color={colors.brandPrimary} />
                  <Text style={styles.photoButtonText}>Attach receipt photo</Text>
                </Pressable>
              )}
              <Text style={styles.photoHint}>Saved on phone storage (not in the offline cache). Included when you backup to phone or Drive.</Text>
            </View>
            <Text style={styles.fieldLabel}>Note — optional</Text>
            <TextInput
              testID="payment-note-input"
              style={styles.modalInput}
              value={note}
              onChangeText={setNote}
              placeholder="Reference / remark"
              placeholderTextColor={colors.muted}
            />

            <View style={styles.modalActions}>
              <Pressable testID="payment-cancel" style={styles.modalBtnGhost} onPress={() => { setActive(null); setEditingPayment(null); }}>
                <Text style={styles.modalBtnGhostText}>Cancel</Text>
              </Pressable>
              <Pressable testID="payment-save" style={styles.modalBtn} onPress={record} disabled={busy}>
                <Text style={styles.modalBtnText}>{busy ? "Saving…" : editingPayment ? "Save changes" : "Record"}</Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>

      <Modal
        visible={transferOpen}
        transparent
        animationType="fade"
        onRequestClose={() => { setTransferOpen(false); setTransferPicker(null); }}
      >
        <View style={styles.modalBackdrop}>
          <View style={[styles.modalCard, { maxHeight: "88%" }]}>
            <Text style={styles.modalTitle}>Transfer customer balance</Text>
            <Text style={styles.modalSub}>
              Move an outstanding amount or customer credit from one customer account to another. This does not record cash.
            </Text>
            <ScrollView keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false} contentContainerStyle={{ gap: 8, paddingBottom: 4 }}>
              <Text style={styles.fieldLabel}>From customer</Text>
              <Pressable
                testID="transfer-from-picker"
                style={styles.transferPartySelect}
                onPress={() => { setTransferPicker("from"); setTransferSearch(""); }}
              >
                <View style={{ flex: 1 }}>
                  <Text style={styles.transferPartyName}>{selectedTransferFrom?.name ?? "Choose source customer"}</Text>
                  {!!selectedTransferFrom && (
                    <Text style={styles.transferPartyBalance}>
                      {Number(selectedTransferFrom.balance ?? 0) < 0 ? "Customer credit" : "Owes you"} · {money(fakeFinanceDisplay ? fakeDisplayAmount(transferAvailable) : transferAvailable)}
                    </Text>
                  )}
                </View>
                <MaterialDesignIcons name="chevron-down" size={22} color={colors.muted} />
              </Pressable>

              <Text style={styles.fieldLabel}>To customer</Text>
              <Pressable
                testID="transfer-to-picker"
                style={styles.transferPartySelect}
                onPress={() => { setTransferPicker("to"); setTransferSearch(""); }}
              >
                <View style={{ flex: 1 }}>
                  <Text style={styles.transferPartyName}>{selectedTransferTo?.name ?? "Choose destination customer"}</Text>
                  {!!selectedTransferTo && (
                    <Text style={styles.transferPartyBalance}>
                      Current balance: {money(fakeFinanceDisplay ? fakeDisplayAmount(Number(selectedTransferTo.balance ?? 0)) : Number(selectedTransferTo.balance ?? 0))}
                    </Text>
                  )}
                </View>
                <MaterialDesignIcons name="chevron-down" size={22} color={colors.muted} />
              </Pressable>

              {!!transferPicker && (
                <View style={styles.transferPickerPanel} testID="transfer-party-options">
                  <TextInput
                    testID="transfer-party-search"
                    style={styles.modalInput}
                    value={transferSearch}
                    onChangeText={setTransferSearch}
                    placeholder="Search customer by name or phone"
                    placeholderTextColor={colors.muted}
                  />
                  <ScrollView style={{ maxHeight: 190 }} nestedScrollEnabled keyboardShouldPersistTaps="handled">
                    {safeParties
                      .filter((party) => {
                        const hasSourceBalance = Math.abs(Number(party.balance ?? 0)) >= 0.01;
                        const otherId = transferPicker === "from" ? transferToId : transferFromId;
                        const searchValue = transferSearch.trim().toLocaleLowerCase();
                        return (transferPicker === "to" || hasSourceBalance) &&
                          party.id !== otherId &&
                          (!searchValue || [party.name, party.phone, party.address].some((value) => String(value ?? "").toLocaleLowerCase().includes(searchValue)));
                      })
                      .map((party) => (
                        <Pressable
                          key={party.id}
                          testID={`transfer-select-${transferPicker}-${party.id}`}
                          style={styles.transferOption}
                          onPress={() => {
                            if (transferPicker === "from") {
                              setTransferFromId(party.id);
                              setTransferAmount(String(Math.abs(Number(party.balance ?? 0))));
                            } else {
                              setTransferToId(party.id);
                            }
                            setTransferPicker(null);
                            setTransferSearch("");
                          }}
                        >
                          <Text style={styles.transferPartyName}>{party.name}</Text>
                          <Text style={styles.transferPartyBalance}>
                            {Number(party.balance ?? 0) < 0 ? "Customer credit" : Number(party.balance ?? 0) > 0 ? "Owes you" : "Settled"}
                            {" · "}{money(fakeFinanceDisplay ? fakeDisplayAmount(Math.abs(Number(party.balance ?? 0))) : Math.abs(Number(party.balance ?? 0)))}
                          </Text>
                        </Pressable>
                      ))}
                    {safeParties.filter((party) => party.id !== (transferPicker === "from" ? transferToId : transferFromId) &&
                      (transferPicker === "to" || Math.abs(Number(party.balance ?? 0)) >= 0.01)).length === 0 && (
                      <Text style={styles.hint}>No matching customers.</Text>
                    )}
                  </ScrollView>
                </View>
              )}

              <Text style={styles.fieldLabel}>Amount to transfer</Text>
              <TextInput
                testID="transfer-amount-input"
                style={styles.modalInput}
                keyboardType="decimal-pad"
                value={transferAmount}
                onChangeText={(value) => setTransferAmount(sanitizeNonNegativeAmount(value))}
                placeholder="0"
                placeholderTextColor={colors.muted}
              />
              {!!selectedTransferFrom && (
                <>
                  <Text style={styles.hint}>
                    Available: {money(fakeFinanceDisplay ? fakeDisplayAmount(transferAvailable) : transferAvailable)} · {Number(selectedTransferFrom.balance ?? 0) < 0 ? "customer credit" : "outstanding balance"}
                  </Text>
                  <Pressable
                    testID="transfer-full-balance"
                    style={styles.transferFullButton}
                    onPress={() => setTransferAmount(String(transferAvailable))}
                  >
                    <Text style={styles.transferFullButtonText}>Use full remaining balance</Text>
                  </Pressable>
                </>
              )}
              {!!selectedTransferFrom && !!selectedTransferTo && transferValue > 0 && (
                <Text style={styles.hint}>
                  Preview · Source: {money(fakeFinanceDisplay ? fakeDisplayAmount(Number(selectedTransferFrom.balance ?? 0) - transferSignedValue) : Number(selectedTransferFrom.balance ?? 0) - transferSignedValue)}
                  {" · "}Destination: {money(fakeFinanceDisplay ? fakeDisplayAmount(Number(selectedTransferTo.balance ?? 0) + transferSignedValue) : Number(selectedTransferTo.balance ?? 0) + transferSignedValue)}
                </Text>
              )}
              <Text style={styles.fieldLabel}>Note — optional</Text>
              <TextInput
                testID="transfer-note-input"
                style={styles.modalInput}
                value={transferNote}
                onChangeText={setTransferNote}
                placeholder="Reason / reference"
                placeholderTextColor={colors.muted}
              />
              <View style={styles.modalActions}>
                <Pressable
                  testID="transfer-cancel"
                  style={styles.modalBtnGhost}
                  onPress={() => { setTransferOpen(false); setTransferPicker(null); }}
                >
                  <Text style={styles.modalBtnGhostText}>Cancel</Text>
                </Pressable>
                <Pressable
                  testID="transfer-save"
                  style={styles.modalBtn}
                  onPress={recordCustomerBalanceTransfer}
                  disabled={transferBusy}
                >
                  <Text style={styles.modalBtnText}>{transferBusy ? "Transferring…" : "Transfer"}</Text>
                </Pressable>
              </View>
            </ScrollView>
          </View>
        </View>
      </Modal>

      <ConfirmModal
        visible={!!deleting}
        title="Delete this entry?"
        message={`Remove this ${isSupplier ? "payment" : "receipt"} for ${deleting?.party_name ?? ""}? The balance will be adjusted back.`}
        confirmLabel="Delete"
        onConfirm={confirmDelete}
        onCancel={() => setDeleting(null)}
      />
    </View>
  );
}

const useStyles = makeStyles((colors) => ({
  root: { flex: 1, backgroundColor: colors.surface },
  summaryCard: {
    backgroundColor: colors.surfaceSecondary,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: colors.border,
    padding: 16,
    marginBottom: 6,
  },
  summaryLabel: { fontSize: 13, color: colors.onSurfaceSecondary, fontWeight: "600" },
  summaryValue: { fontSize: 26, fontWeight: "800", marginTop: 4 },
  transferButton: { minHeight: 44, borderRadius: 11, borderWidth: 1, borderColor: colors.brandSecondary, backgroundColor: colors.brandTertiary, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 8, paddingHorizontal: 12 },
  transferButtonText: { fontSize: 13, fontWeight: "800", color: colors.brandPrimary },
  transferPartySelect: { minHeight: 54, borderRadius: 12, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surfaceTertiary, paddingHorizontal: 12, paddingVertical: 8, flexDirection: "row", alignItems: "center", gap: 8 },
  transferPartyName: { fontSize: 14, fontWeight: "700", color: colors.onSurface },
  transferPartyBalance: { fontSize: 11, color: colors.muted, marginTop: 2 },
  transferPickerPanel: { borderWidth: 1, borderColor: colors.border, borderRadius: 12, padding: 8, gap: 6, backgroundColor: colors.surfaceSecondary },
  transferOption: { paddingVertical: 10, paddingHorizontal: 8, borderBottomWidth: 1, borderBottomColor: colors.border },
  transferFullButton: { alignSelf: "flex-start", paddingVertical: 5, paddingHorizontal: 9, borderRadius: 8, backgroundColor: colors.brandTertiary },
  transferFullButtonText: { color: colors.brandPrimary, fontSize: 12, fontWeight: "800" },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    backgroundColor: colors.surface,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: colors.border,
    padding: 14,
  },
  name: { fontSize: 15, fontWeight: "700", color: colors.onSurface },
  balanceLabel: { fontSize: 12, color: colors.muted, marginTop: 2 },
  balance: { fontSize: 16, fontWeight: "800" },
  recordBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    backgroundColor: colors.brandPrimary,
    borderRadius: 10,
    paddingHorizontal: 12,
    height: 38,
  },
  recordText: { color: colors.onBrandPrimary, fontSize: 13, fontWeight: "800" },
  sectionTitle: { fontSize: 14, fontWeight: "800", color: colors.onSurface },
  ledgerRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    backgroundColor: colors.surfaceSecondary,
    borderRadius: 12,
    padding: 12,
  },
  ledgerName: { fontSize: 14, fontWeight: "700", color: colors.onSurface },
  ledgerMeta: { fontSize: 12, color: colors.muted, marginTop: 2 },
  ledgerAmt: { fontSize: 15, fontWeight: "800", color: colors.brandPrimary },
  ledgerStruck: { fontSize: 11, color: colors.muted, textDecorationLine: "line-through", marginTop: 1 },
  partyGroupName: { fontSize: 13, fontWeight: "800", color: colors.onSurfaceSecondary, marginTop: 8 },
  ledgerGroupHeader: { flexDirection: "row", alignItems: "center", gap: 8, backgroundColor: colors.surfaceSecondary, borderRadius: 12, borderWidth: 1, borderColor: colors.border, paddingHorizontal: 12, paddingVertical: 10 },
  ledgerGroupIcon: { width: 30, height: 30, borderRadius: 8, backgroundColor: colors.brandTertiary, alignItems: "center", justifyContent: "center" },
  ledgerGroupName: { flex: 1, fontSize: 14, fontWeight: "800", color: colors.onSurface },
  dropdownField: { flexDirection: "row", alignItems: "center", gap: 8, marginHorizontal: 16, marginTop: 10, paddingHorizontal: 14, height: 48, borderRadius: 12, backgroundColor: colors.surfaceTertiary, borderWidth: 1, borderColor: colors.border },
  dropdownText: { flex: 1, fontSize: 15, color: colors.onSurface },
  dropdownSearchWrap: { flexDirection: "row", alignItems: "center", gap: 8, marginHorizontal: 16, marginTop: 12, paddingHorizontal: 14, height: 48, borderRadius: 12, backgroundColor: colors.surfaceTertiary, borderWidth: 1, borderColor: colors.border },
  kindLine: { flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" },
  kindTag: { paddingHorizontal: 8, paddingVertical: 2, borderRadius: 6 },
  kindTagPay: { backgroundColor: colors.brandSecondary },
  kindTagRefund: { backgroundColor: colors.error + "18" },
  kindTagText: { fontSize: 10, fontWeight: "800" },
  kindTagTextPay: { color: colors.onBrandSecondary },
  kindTagTextRefund: { color: colors.error },
  kindRow: { flexDirection: "row", gap: 8, marginVertical: 4 },
  kindBtn: { flex: 1, minHeight: 40, borderRadius: 10, borderWidth: 1, borderColor: colors.border, alignItems: "center", justifyContent: "center", paddingHorizontal: 8 },
  kindBtnActive: { backgroundColor: colors.brandPrimary, borderColor: colors.brandPrimary },
  kindText: { fontSize: 12, fontWeight: "700", color: colors.onSurfaceSecondary, textAlign: "center" },
  kindTextActive: { color: colors.onBrandPrimary },
  billChoice: { minWidth: 112, maxWidth: 160, paddingVertical: 8, paddingHorizontal: 10, borderRadius: 10, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surfaceTertiary },
  billChoiceActive: { backgroundColor: colors.brandPrimary, borderColor: colors.brandPrimary },
  billChoiceTitle: { fontSize: 12, fontWeight: "800", color: colors.onSurface },
  billChoiceMeta: { fontSize: 10, color: colors.muted, marginTop: 3 },
  billChoiceTextActive: { color: colors.onBrandPrimary },
  billSelectedRow: { flexDirection: "row", alignItems: "center", gap: 8, padding: 9, borderRadius: 9, backgroundColor: colors.brandTertiary },
  billSelectedText: { fontSize: 11, fontWeight: "800", color: colors.brandPrimary },
  deleteBtn: { padding: 6, marginLeft: 2 },
  modalBackdrop: { flex: 1, backgroundColor: "rgba(0,0,0,0.45)", alignItems: "center", justifyContent: "center", padding: 24 },
  modalCard: { width: "100%", maxWidth: 400, backgroundColor: colors.surface, borderRadius: 18, padding: 20, gap: 8 },
  modalTitle: { fontSize: 17, fontWeight: "800", color: colors.onSurface },
  modalSub: { fontSize: 13, color: colors.onSurfaceSecondary, marginBottom: 4 },
  photoSection: { gap: 7, marginTop: 2 },
  photoPreviewWrap: { height: 150, borderRadius: 12, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surfaceSecondary, overflow: "hidden", position: "relative" },
  photoPreview: { width: "100%", height: "100%" },
  photoRemove: { position: "absolute", right: 7, top: 7, backgroundColor: colors.surface, borderRadius: 20 },
  photoButton: { minHeight: 48, borderRadius: 12, borderWidth: 1, borderStyle: "dashed", borderColor: colors.brandSecondary, backgroundColor: colors.brandTertiary, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 8 },
  photoButtonText: { fontSize: 13, fontWeight: "800", color: colors.brandPrimary },
  photoHint: { fontSize: 11, color: colors.muted },
  fieldLabel: { fontSize: 12, fontWeight: "700", color: colors.onSurfaceSecondary, marginTop: 4 },
  modalInput: {
    backgroundColor: colors.surfaceTertiary,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: colors.border,
    paddingHorizontal: 14,
    height: 48,
    fontSize: 16,
    color: colors.onSurface,
  },
  hint: { fontSize: 11, color: colors.muted },
  modalActions: { flexDirection: "row", gap: 10, marginTop: 10 },
  modalBtnGhost: { flex: 1, height: 48, borderRadius: 12, alignItems: "center", justifyContent: "center", backgroundColor: colors.surfaceTertiary },
  modalBtnGhostText: { fontSize: 15, fontWeight: "700", color: colors.onSurfaceSecondary },
  modalBtn: { flex: 1, height: 48, borderRadius: 12, alignItems: "center", justifyContent: "center", backgroundColor: colors.brandPrimary },
  modalBtnText: { fontSize: 15, fontWeight: "800", color: colors.onBrandPrimary },
}));
