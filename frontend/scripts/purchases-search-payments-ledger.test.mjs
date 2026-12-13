// Guard tests for the Purchases search + Payments ledger dropdown round
// (user report 2026-12-14: "When i search mansoor it show another or all
// names and also payment ledger have not drop down it must have dropdown").
// Run: node --test frontend/scripts/purchases-search-payments-ledger.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const root = process.argv[2] ?? join(import.meta.dirname, "..", "..");
const read = (rel) => readFileSync(join(root, rel), "utf8");
const { nameSearchFilter } = await import(
  pathToFileURL(join(root, "frontend/src/utils/fuzzy-search.ts")).href
);
const { groupLedgerByParty } = await import(
  pathToFileURL(join(root, "frontend/src/utils/ledger-groups.ts")).href
);

// Exact supplier sections from the user's Purchases screenshot.
const screenshotSuppliers = [
  { name: "Mamo dadu", total: 41639.4 },
  { name: "Mansoor", total: 8173 },
  { name: "New app transfer", total: 169278.4 },
];

test('searching "Mansoor" shows only Mansoor, not Mamo dadu / New app transfer', () => {
  const result = nameSearchFilter(screenshotSuppliers, "Mansoor", [(x) => x.name]);
  assert.deepEqual(result.map((x) => x.name), ["Mansoor"]);
  // Filtered total is Mansoor's Rs 8,173 — not the Rs 219,090.8 all-time total.
  assert.equal(result.reduce((s, x) => s + x.total, 0), 8173);
});

test("party search is case-insensitive and partial-name friendly", () => {
  assert.deepEqual(
    nameSearchFilter(screenshotSuppliers, "MANSOOR", [(x) => x.name]).map((x) => x.name),
    ["Mansoor"],
  );
  assert.deepEqual(
    nameSearchFilter(screenshotSuppliers, "mans", [(x) => x.name]).map((x) => x.name),
    ["Mansoor"],
  );
  assert.deepEqual(
    nameSearchFilter(screenshotSuppliers, "mamo", [(x) => x.name]).map((x) => x.name),
    ["Mamo dadu"],
  );
});

test("clearing the search restores all suppliers; no match shows none", () => {
  assert.equal(nameSearchFilter(screenshotSuppliers, "", [(x) => x.name]).length, 3);
  assert.deepEqual(nameSearchFilter(screenshotSuppliers, "zzzzqq", [(x) => x.name]), []);
});

test("a typo still finds the close party only", () => {
  assert.deepEqual(
    nameSearchFilter(screenshotSuppliers, "mansor", [(x) => x.name]).map((x) => x.name),
    ["Mansoor"],
  );
});

// Exact Purchase payable ledger rows from the user's Payments screenshot.
const screenshotLedger = [
  { supplier_id: "zafar", supplier_name: "Zafar khoso", ref_no: "OFFLINE-PO-0197", total: 300 },
  { supplier_id: "mansoor", supplier_name: "Mansoor", ref_no: "OFFLINE-PO-0196", total: 250 },
  { supplier_id: "jibran", supplier_name: "Jibran", ref_no: "OFFLINE-PO-0195", total: 26600 },
  { supplier_id: "jibran", supplier_name: "Jibran", ref_no: "OFFLINE-PO-0192", total: 11310 },
  { supplier_id: "mansoor", supplier_name: "Mansoor", ref_no: "OFFLINE-PO-0189", total: 520 },
  { supplier_id: "waheed", supplier_name: "Waheed", ref_no: "OFFLINE-PO-0188", total: 2250 },
  { supplier_id: "mamo", supplier_name: "Mamo dadu", ref_no: "OFFLINE-PO-0187", total: 2500 },
  { supplier_id: "zafar", supplier_name: "Zafar khoso", ref_no: "OFFLINE-PO-0183", total: 300 },
];

test("payable ledger groups by supplier with exact totals, nothing lost", () => {
  const groups = groupLedgerByParty(
    screenshotLedger,
    (p) => p.supplier_id,
    (p) => p.supplier_name,
    (p) => p.total,
  );
  const byName = Object.fromEntries(groups.map((g) => [g.name, g]));
  assert.deepEqual(byName["Mansoor"].rows.map((r) => r.total), [250, 520]);
  assert.equal(byName["Mansoor"].total, 770);
  assert.equal(byName["Jibran"].total, 26600 + 11310);
  assert.equal(byName["Zafar khoso"].total, 600);
  // Every entry preserved exactly once; grand total unchanged.
  assert.equal(groups.reduce((s, g) => s + g.rows.length, 0), screenshotLedger.length);
  assert.equal(
    groups.reduce((s, g) => s + g.total, 0),
    screenshotLedger.reduce((s, r) => s + r.total, 0),
  );
});

test("customer payment ledger groups by customer the same way", () => {
  const groups = groupLedgerByParty(
    [
      { party_id: "c1", party_name: "Ali", amount: 500 },
      { party_id: "c2", party_name: "Bilal", amount: 700 },
      { party_id: "c1", party_name: "Ali", amount: 300 },
    ],
    (p) => p.party_id,
    (p) => p.party_name,
    (p) => p.amount,
  );
  assert.deepEqual(
    groups.map((g) => [g.name, g.rows.length, g.total]),
    [["Ali", 2, 800], ["Bilal", 1, 700]],
  );
});

test("purchases screen wires strict search, filtered total and no-gap collapse", () => {
  const src = read("frontend/app/purchases-history.tsx");
  assert.match(src, /nameSearchFilter\(\s*\(purchases \?\? \[\]\)/);
  assert.doesNotMatch(src, /fuzzyFilter/, "party search must not use the loose fuzzy matcher");
  assert.match(src, /Total for shown purchases only/);
  assert.match(src, /No purchases match your search/);
  // Collapsed sections contribute no rows, so no empty cells / large gaps.
  assert.match(src, /data: collapsedSuppliers\.has\(section\.title\) \? \[\] : section\.data/);
  assert.match(src, /sections=\{visibleSections\}/);
  assert.doesNotMatch(src, /if \(collapsedSuppliers\.has\(section\.title\)\) return null;/);
});

test("payments ledger has supplier and customer dropdown sections", () => {
  const src = read("frontend/app/payments.tsx");
  assert.match(src, /payableBySupplier = groupLedgerByParty\(/);
  assert.match(src, /paymentsByParty = groupLedgerByParty\(/);
  assert.match(src, /payable-supplier-dropdown-\$\{group\.id\}/);
  assert.match(src, /party-payments-dropdown-\$\{group\.id\}/);
  assert.match(src, /expandedLedgerGroups/);
  assert.match(src, /selectedPartyId === group\.id/, "top dropdown selection opens that section");
  assert.doesNotMatch(src, /fuzzyFilter/, "party dropdown search must not use the loose fuzzy matcher");
  // The flat ledger list is gone.
  assert.doesNotMatch(src, /\{supplierPurchases\.map\(\(p\) => \{/);
});
