import { ApiError } from "../../api/client";
import type {
  AnalyticsRange,
  CheckSource,
  CheckStatus,
  SafeCheckErrorCode,
} from "../../api/contracts";

export function parseRangeParam(value: string | null): AnalyticsRange {
  return value === "7d" || value === "30d" ? value : "24h";
}

export function parseSourceParam(value: string | null): CheckSource {
  return value === "SIMULATED" || value === "UNKNOWN" ? value : "LIVE";
}

export function parseStatusParam(value: string | null): CheckStatus | undefined {
  return value === "UP" || value === "DOWN" ? value : undefined;
}

export function parsePageParam(value: string | null, maxPage: number): number {
  if (!value || !/^[1-9]\d{0,4}$/.test(value)) return 1;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= maxPage ? parsed : 1;
}

export function rangeLabel(range: AnalyticsRange): string {
  switch (range) {
    case "24h": return "Last 24 hours";
    case "7d": return "Last 7 days";
    case "30d": return "Last 30 days";
  }
}

export function provenanceShortLabel(source: CheckSource): string {
  switch (source) {
    case "LIVE": return "Live (recorded)";
    case "SIMULATED": return "Simulated";
    case "UNKNOWN": return "Unknown legacy";
  }
}

export function formatObservedRate(value: number | null): string {
  if (value === null) return "—";
  return Number.isInteger(value) ? `${value}%` : `${value.toFixed(2)}%`;
}

export function formatMs(value: number | null): string {
  if (value === null) return "—";
  return Number.isInteger(value) ? `${value} ms` : `${value.toFixed(1)} ms`;
}

export function getLocalTimeZoneLabel(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "local time";
  } catch {
    return "local time";
  }
}

export function formatDateTime(iso: string): string {
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "medium",
  }).format(new Date(iso));
}

export function formatBucketTick(iso: string, range: AnalyticsRange): string {
  const date = new Date(iso);
  if (range === "24h") {
    return new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" }).format(date);
  }
  return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(date);
}

export function formatBucketDetail(iso: string, range: AnalyticsRange): string {
  const date = new Date(iso);
  if (range === "30d") {
    return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" }).format(date);
  }
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

export function errorCodeLabel(code: SafeCheckErrorCode | null): string {
  switch (code) {
    case null: return "—";
    case "UNEXPECTED_STATUS": return "Unexpected status";
    case "REDIRECT_REFUSED": return "Redirect refused";
    case "TIMEOUT": return "Timeout";
    case "NETWORK_FAILURE": return "Network failure";
    case "LEGACY_ERROR": return "Unrecognized legacy diagnostic";
  }
}

export function analyticsErrorMessage(error: unknown, scope: "overview" | "monitor" | "checks"): string {
  if (error instanceof ApiError) {
    if (error.status === 404) return "This monitor is unavailable.";
    if (error.monitorBusy) {
      return "Analytics is temporarily busy. Wait a moment and select Retry.";
    }
    if (error.writeUnconfirmed) {
      return "A recent monitor change is still being confirmed. Wait a moment and select Retry.";
    }
  }
  switch (scope) {
    case "overview": return "Could not load analytics overview. Select Retry to try again.";
    case "monitor": return "Could not load monitor analytics. Select Retry to try again.";
    case "checks": return "Could not load check history. Select Retry to try again.";
  }
}
