// Currency + date formatting. Currency is PKR (Rs).
import { businessDay, roundMoneyHalfUp, validIsoDay } from "@/src/utils/report-math";

export const CURRENCY = "Rs";

export function money(n: number | undefined | null): string {
  // Half-up 2dp display, same rule as stored/report money boundaries.
  const v = roundMoneyHalfUp(Number(n ?? 0));
  return (
    CURRENCY +
    " " +
    v.toLocaleString(undefined, {
      minimumFractionDigits: 0,
      maximumFractionDigits: 2,
    })
  );
}

export function num(n: number | undefined | null): string {
  return Number(n ?? 0).toLocaleString(undefined, { maximumFractionDigits: 2 });
}

export function formatDate(iso?: string): string {
  if (!iso) return "";
  const day = validIsoDay(iso);
  const d = day ? new Date(day + "T12:00:00") : new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleDateString(undefined, {
    day: "2-digit",
    month: "short",
    year: "numeric",
  });
}

export function localDateIso(value?: string | null): string {
  // No argument means today (new-entry default). An explicit empty/invalid
  // stored date stays empty instead of being moved into today.
  if (value === undefined) {
    const d = new Date();
    return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
  }
  return businessDay({ created_at: value }, "created_at") ?? "";
}

export function todayIsoDate(): string {
  return localDateIso();
}

export function transactionDateIso(transactionDate?: string | null, createdAt?: string | null): string {
  return businessDay({ transaction_date: transactionDate, created_at: createdAt }, "transaction_date") ?? "";
}

export function formatTransactionDate(transactionDate?: string | null, createdAt?: string | null): string {
  const day = transactionDateIso(transactionDate, createdAt);
  return day ? formatDate(day + "T12:00:00") : "";
}

export function formatTransactionDateTime(transactionDate?: string | null, createdAt?: string | null): string {
  const businessDate = transactionDateIso(transactionDate, createdAt);
  if (!businessDate) return "";
  const source = createdAt ? new Date(createdAt) : new Date();
  const time = Number.isNaN(source.getTime()) ? new Date(businessDate + "T12:00:00") : source;
  const parts = businessDate.split("-").map(Number);
  const displayed = new Date(parts[0], parts[1] - 1, parts[2], time.getHours(), time.getMinutes(), time.getSeconds());
  return displayed.toLocaleDateString(undefined, { day: "2-digit", month: "short" }) + " · " + time.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
}

export function formatDateTime(iso?: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  return (
    d.toLocaleDateString(undefined, { day: "2-digit", month: "short" }) +
    " · " +
    d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })
  );
}
