/**
 * Group ledger rows by party (supplier / customer) for the Payments
 * dropdown sections. View grouping only: every row is kept exactly once,
 * in its original order inside its party's group, and each group total is
 * the plain sum of the amounts the caller supplies for those rows.
 */
export type LedgerGroup<T> = {
  id: string;
  name: string;
  rows: T[];
  total: number;
};

export function groupLedgerByParty<T>(
  rows: T[],
  getId: (row: T) => string | null | undefined,
  getName: (row: T) => string | null | undefined,
  getAmount: (row: T) => number,
): LedgerGroup<T>[] {
  const groups = new Map<string, LedgerGroup<T>>();
  for (const row of rows) {
    const name = getName(row) || "—";
    const id = getId(row) || name;
    let group = groups.get(id);
    if (!group) {
      group = { id, name, rows: [], total: 0 };
      groups.set(id, group);
    }
    group.rows.push(row);
    group.total += Number(getAmount(row) ?? 0);
  }
  return [...groups.values()].sort((a, b) => a.name.localeCompare(b.name));
}
