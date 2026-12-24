import type { AnalyticsMeasurementBasis, AnalyticsSummary, CheckSource } from "../../api/contracts";
import { formatMs, formatObservedRate } from "./analyticsDisplay";

export default function AnalyticsKpiGrid({
  summary,
  source,
  basis,
  loading,
}: {
  summary?: AnalyticsSummary;
  source: CheckSource;
  basis?: AnalyticsMeasurementBasis;
  loading: boolean;
}) {
  const nonLive = source !== "LIVE";
  const hasChecks = !loading && summary !== undefined && summary.totalChecks > 0;
  const rateTone = !hasChecks || nonLive
    ? "kpi-neutral"
    : "kpi-recorded";

  return (
    <div className="analytics-kpi-grid" aria-label="Analytics summary metrics">
      <section className="metric-panel" aria-labelledby="kpi-success-rate-heading">
        <div className="metric-heading">
          <h2 id="kpi-success-rate-heading">Observed check success rate</h2>
        </div>
        <div className="metric-content">
          <p className={`metric-number ${rateTone}`}>
            {hasChecks ? formatObservedRate(summary.observedSuccessRate) : <span aria-hidden="true">—</span>}
          </p>
          <p className="secondary metric-description">
            {loading
              ? "Loading observations…"
              : !hasChecks
                ? source === "LIVE"
                  ? "No LIVE-recorded checks in window"
                  : "No checks for this source in window"
                : nonLive
                  ? `${source === "SIMULATED" ? "Simulated" : "Unknown legacy"} checks only · Not real availability`
                  : "Observed checks only · Not continuous uptime or SLA"}
          </p>
        </div>
      </section>

      <section className="metric-panel" aria-labelledby="kpi-checks-heading">
        <div className="metric-heading">
          <h2 id="kpi-checks-heading">Recorded checks</h2>
        </div>
        <div className="metric-content">
          <p className="metric-number">
            {!loading && summary ? summary.totalChecks : <span aria-hidden="true">—</span>}
          </p>
          <p className="secondary metric-description">
            {loading
              ? "Loading counts…"
              : summary
                ? `${summary.upChecks} up · ${summary.downChecks} down`
                : "Counts unavailable"}
          </p>
        </div>
      </section>

      <section className="metric-panel" aria-labelledby="kpi-avg-latency-heading">
        <div className="metric-heading">
          <h2 id="kpi-avg-latency-heading">Average response time</h2>
        </div>
        <div className="metric-content">
          <p className="metric-number">
            {!loading && summary ? formatMs(summary.latency.avgMs) : <span aria-hidden="true">—</span>}
          </p>
          <p className="secondary metric-description">
            {loading
              ? "Loading latency…"
              : summary
                ? `${summary.latency.sampleCount} measured · ${summary.latency.excludedCount} excluded (timeouts/null/invalid)`
                : "Latency unavailable"}
          </p>
        </div>
      </section>

      <section className="metric-panel" aria-labelledby="kpi-percentiles-heading">
        <div className="metric-heading">
          <h2 id="kpi-percentiles-heading">Latency percentiles</h2>
        </div>
        <div className="metric-content">
          {loading || !summary ? (
            <p className="metric-number"><span aria-hidden="true">—</span></p>
          ) : (
            <dl className="percentile-list">
              <div><dt>P50</dt><dd>{formatMs(summary.latency.p50Ms)}</dd></div>
              <div><dt>P95</dt><dd>{formatMs(summary.latency.p95Ms)}</dd></div>
              <div><dt>P99</dt><dd>{formatMs(summary.latency.p99Ms)}</dd></div>
            </dl>
          )}
          <p className="secondary metric-description">
            {loading
              ? "Loading percentiles…"
              : summary && summary.latency.sampleCount > 0
                ? summary.latency.isLowSample
                  ? `Range ${formatMs(summary.latency.minMs)}–${formatMs(summary.latency.maxMs)} · Low sample (< ${basis?.smallSampleThreshold ?? 20})`
                  : `Range ${formatMs(summary.latency.minMs)}–${formatMs(summary.latency.maxMs)}`
                : "No measured durations"}
          </p>
        </div>
      </section>
    </div>
  );
}
