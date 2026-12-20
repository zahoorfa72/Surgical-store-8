// Inclusive From-To date range filtering shared by Payments and Purchases.
// Dates are business dates (YYYY-MM-DD); callers resolve transaction_date
// with created_at fallback before calling, so online and offline match.
export function isIsoDate(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(value ?? ""));
}

export function inDateRange(isoDate: string, fromDate: string, toDate: string): boolean {
  const d = String(isoDate ?? "");
  if (!isIsoDate(d)) return !isIsoDate(fromDate) && !isIsoDate(toDate);
  if (isIsoDate(fromDate) && d < fromDate) return false;
  if (isIsoDate(toDate) && d > toDate) return false;
  return true;
}

export function dateRangeActive(fromDate: string, toDate: string): boolean {
  return isIsoDate(fromDate) || isIsoDate(toDate);
}
