// Inclusive From-To date range filtering shared by Payments and Purchases.
// Dates are business dates (YYYY-MM-DD); callers resolve transaction_date
// with created_at fallback before calling, so online and offline match.
import { validIsoDay } from "@/src/utils/report-math";

export function isIsoDate(value: string): boolean {
  return validIsoDay(value) !== null;
}

export function inDateRange(isoDate: string, fromDate: string, toDate: string): boolean {
  const d = validIsoDay(isoDate);
  const from = validIsoDay(fromDate);
  const to = validIsoDay(toDate);
  if (!d) return !from && !to;
  if (from && d < from) return false;
  if (to && d > to) return false;
  return true;
}

export function dateRangeActive(fromDate: string, toDate: string): boolean {
  return isIsoDate(fromDate) || isIsoDate(toDate);
}
