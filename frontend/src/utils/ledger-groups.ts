/**
 * Group ledger rows by party (supplier / customer) for the Payments
 * dropdown sections, resolve party display names, and order transaction
 * lists newest first. View grouping only: every row is kept exactly once
 * and each group total is the plain sum of the amounts the caller
 * supplies for those rows. No imports: guard tests load this file
 * directly in Node.
 *
 * User report 2026-12-21: Purchases group headers showed raw local ids
 * ("local-parties-173 (14)") while the rows inside correctly said
 * "Mamo dadu", and new sales/purchases did not show on top — old records
 * were upside, new downside. A group header must show the supplier /
 * customer NAME (party record first, then the name snapshot stored on
 * any of its rows), never a raw id, and lists are newest first.
 */
export type LedgerGroup<T> = {
  id: string;
  name: string;
  rows: T[];
  total: number;
};

/** True when a value is an internal id, not a human party name. */
export function isRawPartyId(value: unknown, id?: unknown): boolean {
  const text = String(value ?? "").trim();
  if (!text || text === "—" || text === "-") return true;
  if (id !== undefined && id !== null && text === String(id).trim()) return true;
  if (/^local-(parties|sales|purchases|payments|products|customers|suppliers)-/i.test(text)) return true;
  if (/^local-[a-z]+-\d+$/i.test(text)) return true;
  // UUID-shaped values are ids, never names a user typed.
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(text)) return true;
  return false;
}

/** First real human name among candidates, skipping raw ids / blanks. */
export function firstPartyName(id: unknown, ...candidates: unknown[]): string | null {
  for (const candidate of candidates) {
    const text = String(candidate ?? "").trim();
    if (text && !isRawPartyId(text, id)) return text;
  }
  return null;
}

/** id -> real name map from party records (raw-id names are dropped). */
export function partyNameMap(
  parties: Array<{ id?: unknown; name?: unknown }> | null | undefined,
): Map<string, string> {
  const map = new Map<string, string>();
  for (const party of parties ?? []) {
    const id = String(party?.id ?? "").trim();
    const name = firstPartyName(id, party?.name);
    if (id && name) map.set(id, name);
  }
  return map;
}

/**
 * Display name for a party: party record name, then any row snapshot
 * name, then the fallback label. Never returns a raw id.
 */
export function resolvePartyName(input: {
  id?: unknown;
  partiesById?: Map<string, string> | null;
  snapshots?: unknown[];
  fallback?: string;
}): string {
  const id = String(input.id ?? "").trim();
  return (
    firstPartyName(id, id ? input.partiesById?.get(id) : null, ...(input.snapshots ?? [])) ??
    input.fallback ??
    "Unknown party"
  );
}

/** Karachi calendar day (YYYY-MM-DD) for a date/datetime value, or "". */
export function karachiDayKey(value: unknown): string {
  const text = String(value ?? "").trim();
  if (!text) return "";
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;
  const date = new Date(text);
  if (Number.isNaN(date.getTime())) {
    const prefix = text.slice(0, 10);
    return /^\d{4}-\d{2}-\d{2}$/.test(prefix) ? prefix : "";
  }
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Karachi", year: "numeric", month: "2-digit", day: "2-digit",
    }).format(date);
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

function rowBusinessDay(row: any): string {
  return (
    karachiDayKey(row?.transaction_date) ||
    karachiDayKey(row?.date) ||
    karachiDayKey(row?.created_at)
  );
}

function rowCreatedTime(row: any): number {
  const time = new Date(row?.created_at ?? "").getTime();
  return Number.isNaN(time) ? 0 : time;
}

/**
 * Newest first: business/transaction date (Karachi day), then created_at,
 * then id descending. An edited old record keeps its business-date place
 * (edited_at is deliberately not a sort key); a record created today is
 * on top immediately, online or offline-pending. Rows with no dates keep
 * their incoming relative order (stable sort).
 */
export function compareNewestFirst(a: any, b: any): number {
  const dayA = rowBusinessDay(a);
  const dayB = rowBusinessDay(b);
  if (dayA !== dayB) return dayB.localeCompare(dayA);
  const createdA = rowCreatedTime(a);
  const createdB = rowCreatedTime(b);
  if (createdA !== createdB) return createdB - createdA;
  const idA = String(a?.id ?? "");
  const idB = String(b?.id ?? "");
  if (idA && idB && idA !== idB) return idB.localeCompare(idA);
  return 0;
}

export function sortNewestFirst<T>(rows: T[]): T[] {
  return [...rows].sort(compareNewestFirst);
}

export function groupLedgerByParty<T>(
  rows: T[],
  getId: (row: T) => string | null | undefined,
  getName: (row: T) => string | null | undefined,
  getAmount: (row: T) => number,
  options?: { partiesById?: Map<string, string> | null; fallbackName?: string },
): LedgerGroup<T>[] {
  const groups = new Map<string, LedgerGroup<T>>();
  for (const row of rows) {
    const snapshot = getName(row);
    const rawId = getId(row);
    const id = String(rawId ?? "").trim() || firstPartyName(null, snapshot) || "—";
    let group = groups.get(id);
    if (!group) {
      group = {
        id,
        name: resolvePartyName({
          id, partiesById: options?.partiesById, snapshots: [snapshot],
          fallback: options?.fallbackName,
        }),
        rows: [],
        total: 0,
      };
      groups.set(id, group);
    } else if (isRawPartyId(group.name, id) || group.name === (options?.fallbackName ?? "Unknown party")) {
      // A later row may carry the real name snapshot the first row lacked.
      group.name = resolvePartyName({
        id, partiesById: options?.partiesById, snapshots: [snapshot],
        fallback: options?.fallbackName,
      });
    }
    group.rows.push(row);
    group.total += Number(getAmount(row) ?? 0);
  }
  for (const group of groups.values()) group.rows = sortNewestFirst(group.rows);
  return [...groups.values()].sort((a, b) => a.name.localeCompare(b.name));
}
