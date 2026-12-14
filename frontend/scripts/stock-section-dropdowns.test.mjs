// Guard tests for Stock screen section dropdowns
// (user request 2026-12-14: "Add drop down on product categories and
// replenishment suggestions" — both cards were always open and the long
// replenishment list blocked the product list).
// Run: node --test frontend/scripts/stock-section-dropdowns.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = process.argv[2] ?? join(import.meta.dirname, "..", "..");
const src = readFileSync(join(root, "frontend/app/(tabs)/products.tsx"), "utf8");

test("both sections have dropdown state, collapsed by default", () => {
  assert.match(src, /const \[categoriesExpanded, setCategoriesExpanded\] = useState\(false\)/);
  assert.match(src, /const \[replenishmentExpanded, setReplenishmentExpanded\] = useState\(false\)/);
});

test("Product categories header toggles with chevron and shows selected category", () => {
  assert.match(src, /testID="stock-categories-dropdown"[^>]*onPress=\{\(\) => setCategoriesExpanded\(\(v\) => !v\)\}/);
  assert.match(src, /name=\{categoriesExpanded \? "chevron-up" : "chevron-down"\}/);
  assert.match(src, /Selected: \$\{selectedCategory\}/);
  // Chips (and their filter behaviour) render only when expanded.
  assert.match(src, /\{categoriesExpanded \? \(\s*<View style=\{styles\.categoryChips\}>/);
  assert.match(src, /onPress=\{\(\) => setSelectedCategory\(category\)\}/);
  assert.match(src, /testID="manage-product-categories"/);
});

test("Replenishment header toggles with chevron and shows suggestion count", () => {
  assert.match(src, /testID="stock-replenishment-dropdown"[^>]*onPress=\{\(\) => setReplenishmentExpanded\(\(v\) => !v\)\}/);
  assert.match(src, /name=\{replenishmentExpanded \? "chevron-up" : "chevron-down"\}/);
  assert.match(src, /\$\{replenishmentSuggestions\.length\} suggestions/);
  // Period selector + rows render only when expanded.
  assert.match(src, /\{replenishmentExpanded \? \(/);
  assert.match(src, /testID="replenishment-period-dropdown"/);
  assert.match(src, /testID=\{`replenishment-\$\{row\.product\.id\}`\}/);
  assert.match(src, /testID="create-replenishment-order"/);
});

test("no data/logic change: search, category filter and suggestions unchanged", () => {
  assert.match(src, /testID="stock-search-input"/);
  assert.match(src, /selectedCategory === "All" \|\| String\(product\.category/);
  assert.match(src, /const replenishmentSuggestions = useMemo/);
});
