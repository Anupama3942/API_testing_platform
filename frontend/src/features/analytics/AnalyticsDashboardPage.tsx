import { useCallback, useEffect, useId } from "react";
import { Link, useSearchParams } from "react-router";
import type { AnalyticsRange, CheckSource } from "../../api/contracts";
import { useAuth } from "../../auth/auth-context";
import Icon from "../../components/Icon";
import MonitorStoredStatus from "../../components/MonitorStoredStatus";
import AnalyticsKpiGrid from "./AnalyticsKpiGrid";
import ProvenanceBanner from "./ProvenanceBanner";
import ResponseTimeChart from "./ResponseTimeChart";
import TimeRangeSelector from "./TimeRangeSelector";
import {
  analyticsErrorMessage,
  formatMs,
  formatObservedRate,
  parsePageParam,
  parseRangeParam,
  parseSourceParam,
  rangeLabel,
} from "./analyticsDisplay";
import { useAnalyticsRequest } from "./useAnalyticsRequest";
import "./analytics.css";

const PAGE_LIMIT = 10;

export default function AnalyticsDashboardPage() {
  const { getAnalyticsOverview } = useAuth();
  const [searchParams, setSearchParams] = useSearchParams();
  const captionId = useId();

  const range = parseRangeParam(searchParams.get("range"));
  const source = parseSourceParam(searchParams.get("source"));
  const page = parsePageParam(searchParams.get("page"), 101);

  useEffect(() => {
    document.title = "Analytics | API Monitoring Platform";
  }, []);

  const updateParams = useCallback(
    (patch: { range?: AnalyticsRange; source?: CheckSource; page?: number }) => {
      const next = new URLSearchParams();
      next.set("range", patch.range ?? range);
      next.set("source", patch.source ?? source);
      next.set("page", String(patch.page ?? 1));
      setSearchParams(next, { replace: true });
    },
    [range, source, setSearchParams],
  );

  // Single request powers KPIs, provenance counts, trend chart, and monitor table
  // to avoid duplicate concurrent overview calls against the exclusive owner fence.
  const loadOverview = useCallback(
    (signal: AbortSignal) => getAnalyticsOverview({ range, source, page, limit: PAGE_LIMIT }, signal),
    [getAnalyticsOverview, range, source, page],
  );
  const { state, retry } = useAnalyticsRequest(loadOverview);

  const data = state.status === "success" ? state.data : null;
  const loading = state.status === "loading" || state.status === "idle";

  return (
    <div className="dashboard-content analytics-workspace">
      <div className="page-heading monitor-page-heading">
        <div>
          <h1>Analytics</h1>
          <p className="secondary">
            Observed check success rates and response time trends across your monitors ({rangeLabel(range)}).
          </p>
        </div>
        <button
          type="button"
          className="button button-secondary"
          disabled={loading}
          onClick={retry}
        >
          <Icon name="refresh" /> Refresh<span className="sr-only"> analytics</span>
        </button>
      </div>

      <div className="analytics-controls">
        <TimeRangeSelector value={range} onChange={(next) => updateParams({ range: next, page: 1 })} />
      </div>

      <ProvenanceBanner
        source={source}
        provenance={data?.provenance}
        counts={data?.provenanceCounts}
        onSourceChange={(next) => updateParams({ source: next, page: 1 })}
      />

      {state.status === "error" && (
        <section className="notice notice-error analytics-error-banner" aria-label="Analytics load error">
          <p role="alert">{analyticsErrorMessage(state.error, "overview")}</p>
          <button type="button" className="button button-secondary" onClick={retry}>
            Retry analytics
          </button>
        </section>
      )}

      {data && data.monitorCounts.total === 0 ? (
        <section className="table-panel analytics-empty-state" aria-labelledby="no-monitors-heading">
          <h2 id="no-monitors-heading">No monitors configured</h2>
          <p className="secondary">
            Configure a monitor to begin tracking recorded check history and analytics.
          </p>
          <Link className="button button-primary" to="/monitors">Go to Monitors</Link>
        </section>
      ) : (
        <>
          <AnalyticsKpiGrid
            summary={data?.summary}
            source={source}
            basis={data?.basis}
            loading={loading}
          />

          <ResponseTimeChart
            series={data?.series}
            range={range}
            source={source}
            loading={loading}
          />

          <section className="table-panel analytics-breakdown-panel" aria-labelledby="breakdown-heading">
            <div className="section-heading">
              <div>
                <h2 id="breakdown-heading">Monitor breakdown</h2>
                <p className="secondary">
                  {data
                    ? `${data.monitorCounts.total} configured (${data.monitorCounts.active} enabled · ${data.monitorCounts.disabled} disabled). Select a monitor for check history.`
                    : "Per-monitor observed check success rates and latency."}
                </p>
              </div>
              <Link className="button button-secondary" to="/monitors">Manage monitors</Link>
            </div>

            {loading && <p className="table-message" role="status">Loading monitor analytics…</p>}

            {data && data.monitors.length === 0 && (
              <p className="table-message" role="status">No monitors on this page.</p>
            )}

            {data && data.monitors.length > 0 && (
              <div
                tabIndex={0}
                role="region"
                aria-labelledby={captionId}
                className="analytics-table-wrapper"
              >
                <table className="analytics-table breakdown-table">
                  <caption id={captionId} className="sr-only">
                    Per-monitor analytics for {rangeLabel(range)} ({source})
                  </caption>
                  <thead>
                    <tr>
                      <th scope="col">Monitor</th>
                      <th scope="col">Stored status</th>
                      <th scope="col">Checks</th>
                      <th scope="col">Observed success rate</th>
                      <th scope="col">Avg latency</th>
                      <th scope="col">P95 latency</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.monitors.map((row) => (
                      <tr key={row.id}>
                        <th scope="row" className="monitor-name">
                          <Link to={`/monitors/${row.id}/analytics?range=${range}&source=${source}`}>
                            {row.name}
                          </Link>
                          <span className="breakdown-meta secondary">
                            <span className="method">{row.method}</span> · {row.isActive ? "Enabled" : "Disabled"}
                          </span>
                        </th>
                        <td>
                          <MonitorStoredStatus status={row.status} statusSource={row.statusSource} />
                        </td>
                        <td className="tabular">{row.totalChecks}</td>
                        <td className="tabular">{formatObservedRate(row.observedSuccessRate)}</td>
                        <td className="tabular">{formatMs(row.avgResponseTimeMs)}</td>
                        <td className="tabular">{formatMs(row.p95ResponseTimeMs)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {data && data.pagination.total > 0 && (
              <nav className="monitor-pagination" aria-label="Monitor analytics pagination">
                <p className="secondary" role="status">
                  Page {data.pagination.page} of {data.pagination.totalPages} · {data.pagination.total}{" "}
                  {data.pagination.total === 1 ? "monitor" : "monitors"}
                </p>
                <div className="section-actions">
                  <button
                    type="button"
                    className="button button-secondary"
                    disabled={data.pagination.page <= 1}
                    onClick={() => updateParams({ page: data.pagination.page - 1 })}
                  >
                    Previous
                  </button>
                  <button
                    type="button"
                    className="button button-secondary"
                    disabled={data.pagination.page >= data.pagination.totalPages}
                    onClick={() => updateParams({ page: data.pagination.page + 1 })}
                  >
                    Next
                  </button>
                </div>
              </nav>
            )}
          </section>
        </>
      )}
    </div>
  );
}
