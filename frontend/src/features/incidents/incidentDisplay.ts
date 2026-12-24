import { ApiError } from "../../api/client";
import type {
  IncidentResolutionReason,
  IncidentStatus,
} from "../../api/contracts";

export function parseIncidentStatusParam(value: string | null): IncidentStatus | undefined {
  return value === "OPEN" || value === "RESOLVED" ? value : undefined;
}

export function formatDuration(seconds: number | null): string {
  if (seconds === null) return "Ongoing";
  if (seconds < 60) return `${seconds}s`;
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const secs = seconds % 60;
  if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  return secs > 0 ? `${minutes}m ${secs}s` : `${minutes}m`;
}

export function resolutionReasonLabel(reason: IncidentResolutionReason | null): string {
  switch (reason) {
    case null: return "—";
    case "RECOVERED_BY_CHECK": return "Recovered by 2 consecutive UP checks";
    case "CONFIG_RESET": return "Monitor configuration changed";
    case "LEGACY_UNKNOWN": return "Legacy resolution (unverified)";
  }
}

export function incidentErrorMessage(error: unknown, scope: "list" | "detail"): string {
  if (error instanceof ApiError) {
    if (error.status === 404) return "This incident is unavailable.";
    if (error.monitorBusy) {
      return "Incident data is temporarily busy. Wait a moment and select Retry.";
    }
    if (error.writeUnconfirmed) {
      return "A recent monitor change is still being confirmed. Wait a moment and select Retry.";
    }
  }
  return scope === "list"
    ? "Could not load incidents. Select Retry to try again."
    : "Could not load incident details. Select Retry to try again.";
}
