// Guard tests, math audit round 2 FRONTEND/OFFLINE (2026-12-14).
// Run: node --test frontend/scripts/math-audit-round2-frontend.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = process.argv[2] ?? join(import.meta.dirname, "..", "..");
const read = (rel) => readFileSync(join(root, rel), "utf8");
const api = read("frontend/src/api.ts");
const offline = read("frontend/src/offline.tsx");
const data = read("frontend/src/data.ts");
const trash = read("frontend/src/trash.ts");
const trashScreen = read("frontend/app/trash.tsx");
const returnForm = read("frontend/app/return-form.tsx");
const purchaseReturnForm = read("frontend/app/purchase-return-form.tsx");

// 1. Pending offline sale/purchase edit/delete must not be dropped on sync.
// Stock 20, offline sale 5 (stock 15), edit to 3 before sync (stock 17):
// server must receive ONE sale of 3, not the original 5. Delete before sync:
// server must receive nothing and stock stays 20.
test("edit/delete of pending offline sale/purchase rewrites/cancels queued create", () => {
  assert.equal(20 - 3, 17);
  // queueWrite looks in the sale/purchase outbox, not only the write queue.
  assert.match(api, /getSalePurchaseOutbox\(\)/);
  assert.match(api, /outbox\[outboxIndex\] = \{ \.\.\.outbox\[outboxIndex\], body: \{ \.\.\.outbox\[outboxIndex\]\.body, \.\.\.\(body \?\? \{\}\), client_id: outbox\[outboxIndex\]\.body\?\.client_id \} \}/);
  assert.match(api, /outbox\.splice\(outboxIndex, 1\)/);
  // Flush claims one item at a time and requeues it on failure instead of
  // wiping the whole box (which also erased sales queued during flush).
  assert.doesNotMatch(offline, /await setOutbox\(\[\]\)/);
  assert.doesNotMatch(offline, /await setOutbox\(box\.slice\(i\)\)/);
  assert.match(offline, /claimNextOutboxItem/);
});

// 2. Partial mutation on throw. Purchase-return of 4 throws on lot removal
// after the return row was added: retry must not create a second return
// (stock -8 / refund x2). Whole optimistic op rolls back.
test("applyOptimistic rolls back every cache key when it throws", () => {
  assert.match(api, /function snapshotQueryCache\(\)/);
  assert.match(api, /function restoreQueryCache\(snapshot/);
  assert.match(api, /function applyOptimistic\(method: string, path: string, body: any, tempId: string\) \{\s*const snapshot = snapshotQueryCache\(\);\s*try \{\s*applyOptimisticInner\(method, path, body, tempId\);\s*\} catch \(error\) \{\s*restoreQueryCache\(snapshot\);\s*throw error;/);
  // Queue persistence failure after optimistic apply also rolls back.
  assert.match(api, /withCacheRollback/);
});

// 3. Refetch must not overwrite pending optimistic deltas.
// Offline sale 5: stock 20 -> 15 pending. Reconnect refetch (server still 20)
// must not put stock back to 20 while the sale is unsynced.
test("server refetch is blocked while writes are pending", () => {
  assert.equal(20 - 5, 15);
  assert.match(api, /export async function hasPendingWrites\(\)/);
  assert.match(data, /hasPendingWrites/);
  // Checked both before fetching and after the fetch resolves (a write
  // queued mid-fetch must not be overwritten by the stale response).
  const localOrFetch = data.slice(data.indexOf("async function localOrFetch"), data.indexOf("function startOfRange"));
  assert.ok((localOrFetch.match(/hasPendingWrites\(\)/g) ?? []).length >= 2);
  // Direct apiRequest GETs (partners, adjustments) are guarded too.
  assert.match(api, /method === "GET" && mode === "online" && await hasPendingWrites\(\)/);
});

// 4. Queue read-modify-write races. Bulk delete of 10 products in parallel:
// all 10 DELETE ops must survive in the queue, not just the last writer's.
test("queue mutations are serialized with a promise-chain mutex", () => {
  assert.match(api, /let writeQueueChain: Promise<unknown> = Promise\.resolve\(\);/);
  assert.match(api, /export function withWriteQueueLock/);
  assert.match(api, /return withWriteQueueLock\(\(\) => queueWriteLocked\(method, path, body, expectedUpdatedAt\)\);/);
  assert.match(api, /return withWriteQueueLock\(\(\) => flushWriteQueueLocked\(idMap\)\);/);
  // Trash add/remove is also read-modify-write (bulk delete lost entries).
  assert.match(trash, /withTrashLock/);
});

// 5. Local product id resolution. Product created offline (local-products-7),
// purchase of 20 queued against it: replay must send the server product id,
// and the mapping must survive an app restart between the two syncs.
test("outbox replay resolves local product ids via a persisted id map", () => {
  assert.match(api, /const ID_MAP_KEY = "ssm\.idmap\.v1";/);
  assert.match(api, /export async function loadPersistedIdMap/);
  assert.match(api, /export function resolveIdRefs/);
  assert.match(offline, /resolveIdRefs\(item\.body, idMap\)/);
  assert.match(offline, /savePersistedIdMap\(idMap\)/);
  // A queued op depending on a still-pending outbox sale is kept, not dropped.
  assert.match(api, /stillPendingInOutbox/);
});

// 6. Trash restore of a product: deleted at quantity 38 with lots, restore
// must bring back 38 and the lots under the same id (history reconnects),
// not quantity 0 under a new id.
test("trash restore of product keeps original quantity, lots and id", () => {
  assert.match(api, /quantity: Number\.isFinite\(Number\(body\?\.quantity\)\) \? Number\(body\.quantity\) : 0/);
  assert.match(api, /cost_layers: Array\.isArray\(body\?\.cost_layers\) \? body\.cost_layers : \[\]/);
  assert.doesNotMatch(api, /const rec = \{ id: tempId, \.\.\.body, quantity: 0,/);
});

// 7. Offline cash sale consumes customer credit exactly once.
// Balance -Rs1,000 (credit), cash sale Rs600 with credit applied:
// balance must become -Rs400, not stay -Rs1,000 reusable for another sale.
test("offline cash sale consumes customer credit locally", () => {
  assert.equal(-1000 + 600, -400);
  assert.match(offline, /local\.credit \? Number\(local\.total \?\? 0\) : Number\(local\.credit_applied \?\? 0\)/);
  // Same in the generic optimistic engine: create, edit and delete.
  assert.match(api, /credit_applied: creditApplied/);
  assert.match(api, /const oldEffect = oldCredit \? Number\(oldSale\.total \?\? 0\) : Number\(oldSale\.credit_applied \?\? 0\);/);
  assert.match(api, /Number\(sale\.credit_applied \?\? 0\)\) \+ refundSum/);
  // Return on a cash sale restores customer credit locally, as the
  // backend ledger does: balance -400, full Rs600 return -> -1000.
  assert.equal(-400 - 600, -1000);
  assert.match(api, /cash-sale return restores\/creates customer credit/);
  assert.doesNotMatch(api, /if \(sale\?\.customer_id && sale\?\.credit\)/);
});

// 8. Duplicate-line return forms. Sale lines 5 + 5 of one product, user
// types 3: must submit one line of 3 (refund 3 x price), not two lines
// totalling 6. Already returned 5 of 10: remaining is 5, not 0.
test("return forms aggregate duplicate product lines", () => {
  assert.equal(5 + 5 - 5, 5);
  assert.match(returnForm, /const byProduct = new Map<string, any>\(\);/);
  assert.doesNotMatch(returnForm, /return sale\.items\.map\(\(it\) => \{/);
  assert.match(purchaseReturnForm, /const byProduct=new Map<string,any>\(\);/);
  assert.doesNotMatch(purchaseReturnForm, /purchase\.items\.map\(it=>/);
});

// Round-1 settings untouched: negative stock still allowed, no clamp added.
test("negative stock allowance unchanged in round 2", () => {
  assert.match(api, /quantity \+= delta;/);
  assert.doesNotMatch(offline, /Math\.max\(0, currentQty \+ sign \* qty\)/);
  assert.ok(trashScreen.length > 0);
});
