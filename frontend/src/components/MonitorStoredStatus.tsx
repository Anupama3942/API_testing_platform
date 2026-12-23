import type { MonitorRow } from "../api/contracts";

const sourceLabel = { SIMULATED: "Simulated", UNKNOWN: "Unverified", LIVE: "Live" };

export default function MonitorStoredStatus({ status, statusSource }: Pick<MonitorRow, "status" | "statusSource">) {
  const tone = statusSource === "LIVE" ? status.toLowerCase() : "pending";
  const outcome = status === "UP" ? "Up" : "Down";
  const label = status === "PENDING" ? "Not checked" : `${outcome} · ${sourceLabel[statusSource]}`;
  return <span className={`monitor-status status-${tone}`}>
    <span className="status-dot" aria-hidden="true" /><span>{label}</span>
  </span>;
}
