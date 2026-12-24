import type { AnalyticsProvenance, CheckSource, ProvenanceCounts } from "../../api/contracts";

const sourceOptions: readonly { value: CheckSource; label: string }[] = [
  { value: "LIVE", label: "Live (recorded)" },
  { value: "SIMULATED", label: "Simulated" },
  { value: "UNKNOWN", label: "Unknown legacy" },
];

export default function ProvenanceBanner({
  source,
  provenance,
  counts,
  onSourceChange,
}: {
  source: CheckSource;
  provenance?: AnalyticsProvenance;
  counts?: ProvenanceCounts;
  onSourceChange: (next: CheckSource) => void;
}) {
  const nonLive = source !== "LIVE";
  const alternateSuggestion: { source: CheckSource; count: number; label: string } | null =
    source === "LIVE" && counts && counts.LIVE === 0
      ? counts.SIMULATED > 0
        ? { source: "SIMULATED", count: counts.SIMULATED, label: "Inspect simulated checks" }
        : counts.UNKNOWN > 0
          ? { source: "UNKNOWN", count: counts.UNKNOWN, label: "Inspect unknown legacy checks" }
          : null
      : null;

  return (
    <section className="analytics-provenance" aria-label="Check provenance controls">
      <fieldset className="analytics-segmented">
        <legend>Check source (strictly separated)</legend>
        <div className="segmented-group">
          {sourceOptions.map((option) => (
            <button
              key={option.value}
              type="button"
              className="segmented-button"
              aria-pressed={source === option.value}
              onClick={() => onSourceChange(option.value)}
            >
              {option.label}
            </button>
          ))}
        </div>
      </fieldset>

      <div
        className={`provenance-notice ${nonLive ? "provenance-notice-warning" : "provenance-notice-neutral"}`}
        role="note"
      >
        <p className="provenance-title">
          {source === "LIVE"
            ? "Source: LIVE recorded rows · Unattested"
            : source === "SIMULATED"
              ? "Source: Simulated fixture data · Not real endpoint checks"
              : "Source: Unknown legacy provenance · Excluded from live metrics"}
        </p>
        <p className="secondary">
          {provenance?.disclaimer ??
            (source === "LIVE"
              ? "Shows rows recorded with source=LIVE only. Stored check records do not independently attest external availability, continuous uptime, or SLA compliance."
              : source === "SIMULATED"
                ? "Controlled simulated fixture checks do not represent real outbound requests or endpoint availability."
                : "Checks with unknown provenance cannot establish origin and are excluded from live analytics.")}
        </p>

        {counts && (
          <div className="provenance-counts" aria-label="Raw check counts in window">
            <span className="provenance-chip">Live recorded: {counts.LIVE}</span>
            <span className="provenance-chip">Simulated: {counts.SIMULATED}</span>
            <span className="provenance-chip">Unknown legacy: {counts.UNKNOWN}</span>
          </div>
        )}

        {alternateSuggestion && (
          <div className="provenance-suggestion">
            <p className="secondary">
              No LIVE-recorded checks exist in this window.{" "}
              {alternateSuggestion.count} {alternateSuggestion.source === "SIMULATED" ? "simulated" : "unknown legacy"}{" "}
              {alternateSuggestion.count === 1 ? "check is" : "checks are"} stored separately (not counted as real availability).
            </p>
            <button
              type="button"
              className="button button-secondary"
              onClick={() => onSourceChange(alternateSuggestion.source)}
            >
              {alternateSuggestion.label}
            </button>
          </div>
        )}
      </div>
    </section>
  );
}
