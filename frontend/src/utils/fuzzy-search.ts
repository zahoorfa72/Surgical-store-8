export type FuzzyField<T> = (item: T) => string | number | null | undefined;

function normalize(value: unknown): string {
  return String(value ?? "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function distance(a: string, b: string): number {
  if (a === b) return 0;
  if (!a) return b.length;
  if (!b) return a.length;
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let left = i;
    for (let j = 1; j <= b.length; j++) {
      const up = prev[j];
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      const next = Math.min(prev[j] + 1, left + 1, prev[j - 1] + cost);
      prev[j - 1] = left;
      left = next;
    }
    prev[b.length] = left;
  }
  return prev[b.length];
}

function similarity(query: string, value: string): number {
  if (!query || !value) return 0;
  if (value.includes(query)) return 1;
  const words = value.split(" ").filter(Boolean);
  const candidates = [value, ...words];
  return Math.max(
    ...candidates.map((candidate) => {
      const d = distance(query, candidate);
      return 1 - d / Math.max(query.length, candidate.length, 1);
    }),
  );
}

export function fuzzyScore<T>(query: string, item: T, fields: FuzzyField<T>[]): number {
  const q = normalize(query);
  if (!q) return 1;
  return Math.max(
    ...fields.flatMap((field) => {
      const value = normalize(field(item));
      return value ? [similarity(q, value)] : [];
    }),
    0,
  );
}

export function fuzzyFilter<T>(
  items: T[],
  query: string,
  fields: FuzzyField<T>[],
  options: { limit?: number; threshold?: number } = {},
): T[] {
  const q = normalize(query);
  if (!q) return items;
  const limit = options.limit ?? items.length;
  const threshold = options.threshold ?? 0.42;
  const scored = items
    .map((item, index) => ({ item, index, score: fuzzyScore(q, item, fields) }))
    .filter((row) => row.score >= threshold)
    .sort((a, b) => b.score - a.score || a.index - b.index);
  if (scored.length) return scored.slice(0, limit).map((row) => row.item);

  // A typo can be quite different from the stored spelling. If nothing
  // clears the normal threshold, still show the closest few matches rather
  // than returning an empty list.
  return items
    .map((item, index) => ({ item, index, score: fuzzyScore(q, item, fields) }))
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .slice(0, limit)
    .map((row) => row.item);
}

/**
 * Search for a named party / record (supplier, customer, purchase ref).
 *
 * Unlike fuzzyFilter above — tuned for product names, where near matches
 * help — a party search must show ONLY the party the user typed. With the
 * 0.42 fuzzy threshold, searching "Mansoor" also matched "Mamo dadu"
 * (similarity 0.43) and "New app transfer" ("transfer" vs "mansoor" = 0.50),
 * so the Purchases screen showed every supplier (user report 2026-12-14).
 *
 * Rules:
 * 1. If any item contains every typed word (case-insensitive, partial
 *    words count: "mans" finds "Mansoor"), return only those items.
 * 2. Otherwise (likely a typo, e.g. "mansor"), return only close matches
 *    (similarity >= 0.65).
 * 3. Otherwise return nothing — the screen shows its empty message
 *    instead of all names.
 */
export function nameSearchFilter<T>(
  items: T[],
  query: string,
  fields: FuzzyField<T>[],
): T[] {
  const q = normalize(query);
  if (!q) return items;
  const tokens = q.split(" ").filter(Boolean);
  const exact = items.filter((item) => {
    const haystack = fields.map((field) => normalize(field(item))).join(" ");
    return tokens.every((token) => haystack.includes(token));
  });
  if (exact.length) return exact;
  return items
    .map((item, index) => ({ item, index, score: fuzzyScore(q, item, fields) }))
    .filter((row) => row.score >= 0.65)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((row) => row.item);
}
