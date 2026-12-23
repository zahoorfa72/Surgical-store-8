// Guard tests: supplier names + newest first (user 2026-12-21:
// "Correct the shiw suplier names wit their purchases also in payment and
// there is issue new sales and purchase nit show. Upside fix it also the
// new on upside and old on downside").
// Screenshot: Purchases groups "local-parties-150 (6) Rs90,659",
// "local-parties-151 (2) Rs169,278.4", "local-parties-173 (14)
// Rs44,519.4" expanded rows Mamo dadu Oct01 Rs5,340 / Oct08 Rs1,550.4 /
// Oct12 — header showed the id, rows old-first.
// Run: node --test frontend/scripts/supplier-names-newest-first.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const root = process.argv[2] ?? join(import.meta.dirname, "..", "..");
const read = (rel) => readFileSync(join(root, rel), "utf8");
const {
  groupLedgerByParty, isRawPartyId, partyNameMap, resolvePartyName, sortNewestFirst,
} = await import(pathToFileURL(join(root, "frontend/src/utils/ledger-groups.ts")).href);
const { nameSearchFilter } = await import(
  pathToFileURL(join(root, "frontend/src/utils/fuzzy-search.ts")).href
);

// Exact screenshot shape: local party ids, name only on purchase rows.
const screenshotPurchases = [
  { id: "p1", supplier_id: "local-parties-173", supplier_name: "Mamo dadu", ref_no: "OFFLINE-PO-0014", transaction_date: "2026-10-01", created_at: "2026-10-01T03:04:00+05:00", total: 5340, pending: true },
  { id: "p2", supplier_id: "local-parties-173", supplier_name: "Mamo dadu", ref_no: "OFFLINE-PO-0030", transaction_date: "2026-10-08", created_at: "2026-10-08T00:34:00+05:00", total: 1550.4, pending: true },
  { id: "p3", supplier_id: "local-parties-173", supplier_name: "Mamo dadu", ref_no: "OFFLINE-PO-0050", transaction_date: "2026-10-12", created_at: "2026-10-12T22:45:00+05:00", total: 1000, pending: true },
];

test("group header shows Mamo dadu, never local-parties-173; rows newest first", () => {
  const groups = groupLedgerByParty(
    screenshotPurchases, (p) => p.supplier_id, (p) => p.supplier_name, (p) => p.total,
    { fallbackName: "Unknown supplier" },
  );
  assert.equal(groups.length, 1);
  assert.equal(groups[0].name, "Mamo dadu");
  assert.deepEqual(groups[0].rows.map((r) => r.ref_no),
    ["OFFLINE-PO-0050", "OFFLINE-PO-0030", "OFFLINE-PO-0014"]);
  assert.equal(groups[0].total, 5340 + 1550.4 + 1000);
});

test("party record name wins; raw-id party name falls back to row snapshot", () => {
  const partiesById = partyNameMap([
    { id: "local-parties-150", name: "Mansoor" },
    { id: "local-parties-151", name: "local-parties-151" },
  ]);
  assert.equal(resolvePartyName({ id: "local-parties-150", partiesById, snapshots: ["Old name"] }), "Mansoor");
  assert.equal(resolvePartyName({
    id: "local-parties-151", partiesById, snapshots: ["New app transfer"], fallback: "Unknown supplier",
  }), "New app transfer");
  assert.equal(resolvePartyName({ id: "local-parties-999", snapshots: [""], fallback: "Unknown supplier" }), "Unknown supplier");
  assert.equal(isRawPartyId("local-parties-173"), true);
  assert.equal(isRawPartyId("Mamo dadu"), false);
});

test("later row snapshot upgrades a group whose first row had no name", () => {
  const groups = groupLedgerByParty(
    [
      { id: "a", party_id: "local-parties-9", party_name: "", amount: 100, transaction_date: "2026-12-01" },
      { id: "b", party_id: "local-parties-9", party_name: "Zafar khoso", amount: 200, transaction_date: "2026-12-02" },
    ],
    (p) => p.party_id, (p) => p.party_name, (p) => p.amount,
    { fallbackName: "Unknown supplier" },
  );
  assert.equal(groups[0].name, "Zafar khoso");
  assert.deepEqual(groups[0].rows.map((r) => r.id), ["b", "a"]);
});

test("new sale/purchase today is on top; edited old record does not jump", () => {
  const rows = [
    { id: "old", transaction_date: "2026-10-01", created_at: "2026-10-01T10:00:00+05:00", edited_at: "2026-12-21T16:00:00+05:00" },
    { id: "new", transaction_date: "2026-12-21", created_at: "2026-12-21T16:56:00+05:00", pending: true },
    { id: "mid", transaction_date: "2026-12-20", created_at: "2026-12-20T09:00:00+05:00" },
  ];
  assert.deepEqual(sortNewestFirst(rows).map((r) => r.id), ["new", "mid", "old"]);
  // Same business day: later created first, then id descending.
  const sameDay = [
    { id: "a1", transaction_date: "2026-12-21", created_at: "2026-12-21T09:00:00+05:00" },
    { id: "a3", transaction_date: "2026-12-21", created_at: "2026-12-21T09:00:00+05:00" },
    { id: "a2", transaction_date: "2026-12-21", created_at: "2026-12-21T11:00:00+05:00" },
  ];
  assert.deepEqual(sortNewestFirst(sameDay).map((r) => r.id), ["a2", "a3", "a1"]);
});

test("search by resolved supplier name finds only that supplier", () => {
  const groups = groupLedgerByParty(
    [
      ...screenshotPurchases,
      { id: "p9", supplier_id: "local-parties-150", supplier_name: "Mansoor", total: 90659, transaction_date: "2026-11-01" },
    ],
    (p) => p.supplier_id, (p) => p.supplier_name, (p) => p.total,
    { fallbackName: "Unknown supplier" },
  );
  assert.deepEqual(nameSearchFilter(groups, "Mamo", [(g) => g.name]).map((g) => g.name), ["Mamo dadu"]);
  assert.deepEqual(nameSearchFilter(groups, "Mansoor", [(g) => g.name]).map((g) => g.name), ["Mansoor"]);
});

test("screens wire resolved names and newest-first order", () => {
  const purchases = read("frontend/app/purchases-history.tsx");
  assert.match(purchases, /supplierDisplayName/);
  assert.match(purchases, /const title = supplierDisplayName\(data\[0\]\)/);
  assert.doesNotMatch(purchases, /const key = p\.supplier_id \|\| p\.supplier_name/);
  assert.match(purchases, /sortNewestFirst\(searchFiltered/);
  const sales = read("frontend/src/components/sales-list.tsx");
  assert.match(sales, /customerDisplayName/);
  assert.match(sales, /sortNewestFirst\(searchFiltered/);
  const payments = read("frontend/app/payments.tsx");
  assert.match(payments, /partiesById, fallbackName: isSupplier \? "Unknown supplier" : "Unknown customer"/);
  assert.match(payments, /partiesById, fallbackName: "Unknown supplier"/);
  assert.match(payments, /sort\(compareNewestFirst\)/);
});
