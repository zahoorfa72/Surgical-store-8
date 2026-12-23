// Guard tests: partner allocation cuts Gross/Net Profit (user, 2026-12-19:
// "partner allocation amount not cut from net profit/gross profit fix it").
// Run: node --test frontend/scripts/partner-allocation-profit.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const root = process.argv[2] ?? join(import.meta.dirname, "..", "..");
const read = (rel) => readFileSync(join(root, rel), "utf8");
const rm = await import(pathToFileURL(join(root, "frontend/src/utils/report-math.ts")).href);

// Exact example: Gross Rs2,850, operating Rs400, personal Rs200 => Net 2,250.
const example = (allocations) => rm.profitAfterPartnerAllocation({
  grossProfitBeforeAllocation: 2850,
  operatingExpenses: 400,
  personalExpenses: 200,
  allocations,
});

test("allocate Rs500 from Net: Gross stays 2850, Net 2250 -> 1750", () => {
  const r = example([{ kind: "profit_allocation", source: "net_profit", amount: 500 }]);
  assert.equal(r.grossProfit, 2850);
  assert.equal(r.netProfitBeforeAllocation, 2250);
  assert.equal(r.netProfit, 1750);
  // Available is before-allocation minus allocated: no double cut.
  assert.equal(r.netProfitBeforeAllocation - r.allocation.total, r.netProfit);
});

test("allocate Rs500 from Gross: Gross 2850 -> 2350, Net falls once to 1750", () => {
  const r = example([{ kind: "profit_allocation", source: "gross_profit_allocation", amount: 500 }]);
  assert.equal(r.grossProfit, 2350);
  assert.equal(r.netProfit, 1750); // not 1250
});

test("legacy source=gross_profit allocation means Net, other cuts neither", () => {
  const legacy = example([{ kind: "profit_allocation", source: "gross_profit", amount: 500 }]);
  assert.equal(legacy.grossProfit, 2850);
  assert.equal(legacy.netProfit, 1750);
  const other = example([{ kind: "profit_allocation", source: "other", amount: 500 }]);
  assert.equal(other.grossProfit, 2850);
  assert.equal(other.netProfit, 2250);
  assert.equal(other.allocation.total, 0);
});

test("deleting allocation restores Gross/Net exactly", () => {
  const active = example([{ kind: "profit_allocation", source: "gross_profit_allocation", amount: 500 }]);
  const deleted = example([{ kind: "profit_allocation", source: "gross_profit_allocation", amount: 500, deleted: true }]);
  assert.deepEqual([active.grossProfit, active.netProfit], [2350, 1750]);
  assert.deepEqual([deleted.grossProfit, deleted.netProfit], [2850, 2250]);
});

test("online, offline and UI wiring all cut headline profit once", () => {
  const server = read("backend/server.py");
  assert.match(server, /partner_allocations=partner_allocations_in_period/);
  assert.match(server, /"partner_allocation_total": finance_totals/);
  assert.match(server, /_check_partner_allocation_cap/);
  assert.match(server, /gross_profit_allocation\|net_profit\|other/);
  const finance = read("backend/finance_math.py");
  // RB uses Gross BEFORE allocation: allocation never moves RB.
  assert.match(finance, /revenue - gross_profit_before_partner_allocation/);
  assert.match(finance, /income_in =/);

  const data = read("frontend/src/data.ts");
  assert.match(data, /profitAfterPartnerAllocation\(/);
  assert.match(data, /gross_profit_before_partner_allocation: roundMoneyHalfUp\(grossProfitBeforeLostStock\)/);
  const api = read("frontend/src/api.ts");
  assert.match(api, /available_net_profit: net_profit_before - allocated\.gross - allocated\.net/);
  assert.doesNotMatch(api, /available_net_profit: net_profit - allocated_profit/);

  const dash = read("frontend/app/(tabs)/index.tsx");
  assert.match(dash, /Less: partner allocation from Gross Profit/);
  assert.match(dash, /Less: partner allocation from Net Profit/);
  assert.doesNotMatch(dash, /Net profit after partner allocation/);
  assert.doesNotMatch(dash, /overviewNetProfit - allocated/);
  const reports = read("frontend/app/reports.tsx");
  assert.match(reports, /Less: partner allocation from Gross Profit/);
  assert.match(reports, /Less: partner allocation from Net Profit/);

  const partners = read("frontend/app/partners.tsx");
  assert.match(partners, /Allocate from/);
  assert.match(partners, /gross_profit_allocation/);
  assert.match(partners, /Net Profit will reduce by this amount/);
});
