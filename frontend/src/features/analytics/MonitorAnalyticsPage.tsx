import { useCallback, useEffect } from "react";
import { Link, useParams, useSearchParams } from "react-router";
import { ApiError } from "../../api/client";
import { isMonitorId } from "../../api/contracts";
import type { AnalyticsRange, CheckSource, CheckStatus } from "../../api/contracts";
import { useAuth } from "../../auth/auth-context";
import Icon from "../../components/Icon";
import MonitorStoredStatus from "../../components/MonitorStoredStatus";
import AnalyticsKpiGrid from "./AnalyticsKpiGrid";
import CheckHistoryTable from "./CheckHistoryTable";
import ProvenanceBanner from "./ProvenanceBanner";
import ResponseTimeChart from "./ResponseTimeChart";
import TimeRangeSelector from "./TimeRangeSelector";
import {
  analyticsErrorMessage,
  parsePageParam,
  parseRangeParam,
  parseSourceParam,
  parseStatusParam,
  rangeLabel,
} from "./analyticsDisplay";
import { useAnalyticsRequest } from "./useAnalyticsRequest";
import "./analytics.css";

const CHECKS_PAGE_LIMIT = 20;

export default function MonitorAnalyticsPage() {
  const { id } = useParams();
  const validId = id !== undefined && isMonitorId(id) ? id : null;
  const { getMonitorAnalytics, getMonitorChecks } = useAuth();
  const [searchParams, setSearchParams] = useSearchParams();

  const range = parseRangeParam(searchParams.get("range"));
  const source = parseSourceParam(searchParams.get("source"));
  const statusFilter = parseStatusParam(searchParams.get("status"));
  const page = parsePageParam(searchParams.get("page"), 500);

  useEffect(() => {
    document.title = "Monitor Analytics | API Monitoring Platform";
  }, []);

  const updateParams = useCallback(
    (patch: {
      range?: AnalyticsRange;
      source?: CheckSource;
      status?: CheckStatus | null;
      page?: number;
    }) => {
      const next = new URLSearchParams();
      next.set("range", patch.range ?? range);
      next.set("source", patch.source ?? source);
      const nextStatus = patch.status === undefined ? statusFilter : (patch.status ?? undefined);
      if (nextStatus) next.set("status", nextStatus);
      next.set("page", String(patch.page ?? 1));
      setSearchParams(next, { replace: true });
    },
    [range, source, statusFilter, setSearchParams],
  );

  const loadAnalytics = useCallback(
    (signal: AbortSignal) => getMonitorAnalytics(validId!, { range, source }, signal),
    [getMonitorAnalytics, validId, range, source],
  );
  const loadChecks = useCallback(
    (signal: AbortSignal) =>
      getMonitorChecks(
        validId!,
        { range, source, status: statusFilter, page, limit: CHECKS_PAGE_LIMIT },
        signal,
      ),
    [getMonitorChecks, validId, range, source, statusFilter, page],
  );

  const analyticsReq = useAnalyticsRequest(validId ? loadAnalytics : null);
  const checksReq = useAnalyticsRequest(validId ? loadChecks : null);

  const notFound =
    !validId ||
    (analyticsReq.state.status === "error" &&
      analyticsReq.state.error instanceof ApiError &&
      analyticsReq.state.error.status === 404) ||
    (checksReq.state.status === "error" &&
      checksReq.state.error instanceof ApiError &&
      checksReq.state.error.status === 404);

  const data = analyticsReq.state.status === "success" ? analyticsReq.state.data : null;
  const monitor = data?.monitor ?? (checksReq.state.status === "success" ? checksReq.state.data.meta.monitor : null);
  const loading = analyticsReq.state.status === "loading" || analyticsReq.state.status === "idle";

  const refreshAll = () => {
    analyticsReq.retry();
    checksReq.retry();
  };

  if (notFound) {
    return (
      <div className="dashboard-content analytics-workspace">
        <div className="page-heading">
          <h1>Monitor unavailable</h1>
          <p className="secondary">
            This monitor does not exist or is not accessible from your account.
          </p>
        </div>
        <div className="section-actions">
          <Link className="button button-secondary" to={`/analytics?range=${range}&source=${source}`}>
            Back to Analytics
          </Link>
          <Link className="button button-secondary" to="/monitors">Back to Monitors</Link>
        </div>
      </div>
    );
  }

  return (
    <div className="dashboard-content analytics-workspace">
      <nav className="analytics-breadcrumb" aria-label="Breadcrumb">
        <Link to={`/analytics?range=${range}&source=${source}`}>Analytics</Link>
        <span aria-hidden="true">/</span>
        <span>{monitor?.name ?? "Monitor"}</span>
      </nav>

      <div className="page-heading monitor-page-heading">
        <div>
          <h1>{monitor?.name ?? "Monitor analytics"}</h1>
          {monitor ? (
            <p className="secondary monitor-detail-meta">
              <span className="method">{monitor.method}</span>
              <span>· {monitor.isActive ? "Enabled" : "Disabled"}</span>
              <span>· Stored status: <MonitorStoredStatus status={monitor.status} statusSource={monitor.statusSource} /></span>
              <span>· {rangeLabel(range)}</span>
            </p>
          ) : (
            <p className="secondary">Observed check success rate, response time trend, and check history.</p>
          )}
        </div>
        <button
          type="button"
          className="button button-secondary"
          disabled={loading && checksReq.state.status === "loading"}
          onClick={refreshAll}
        >
          <Icon name="refresh" /> Refresh<span className="sr-only"> monitor analytics</span>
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

      {analyticsReq.state.status === "error" && (
        <section className="notice notice-error analytics-error-banner" aria-label="Monitor analytics load error">
          <p role="alert">{analyticsErrorMessage(analyticsReq.state.error, "monitor")}</p>
          <button type="button" className="button button-secondary" onClick={analyticsReq.retry}>
            Retry analytics
          </button>
        </section>
      )}

      {data?.basis.includesHistoryAcrossConfigResets && (
        <p className="secondary analytics-reset-note">
          Recorded history spans configuration edits and resets; current stored status reflects the latest saved configuration.
        </p>
      )}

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

      <CheckHistoryTable
        state={checksReq.state}
        statusFilter={statusFilter}
        source={source}
        onStatusChange={(next) => updateParams({ status: next ?? null, page: 1 })}
        onPageChange={(nextPage) => updateParams({ page: nextPage })}
        onRetry={checksReq.retry}
      />
    </div>
  );
}
