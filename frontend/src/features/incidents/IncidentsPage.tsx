import { useCallback, useEffect } from "react";
import { Link, useSearchParams } from "react-router";
import type { CheckSource, IncidentStatus } from "../../api/contracts";
import { useAuth } from "../../auth/auth-context";
import Icon from "../../components/Icon";
import {
  errorCodeLabel,
  formatDateTime,
  parsePageParam,
  parseSourceParam,
} from "../analytics/analyticsDisplay";
import { useAnalyticsRequest } from "../analytics/useAnalyticsRequest";
import "../analytics/analytics.css";
import {
  formatDuration,
  incidentErrorMessage,
  parseIncidentStatusParam,
} from "./incidentDisplay";
import "./incidents.css";

const INCIDENTS_PAGE_LIMIT = 20;

const sourceOptions: readonly { value: CheckSource; label: string }[] = [
  { value: "LIVE", label: "Live (recorded)" },
  { value: "SIMULATED", label: "Simulated" },
  { value: "UNKNOWN", label: "Unknown legacy" },
];

const statusOptions: readonly { value: IncidentStatus | "ALL"; label: string }[] = [
  { value: "ALL", label: "All statuses" },
  { value: "OPEN", label: "Open" },
  { value: "RESOLVED", label: "Resolved" },
];

export default function IncidentsPage() {
  const { listIncidents } = useAuth();
  const [searchParams, setSearchParams] = useSearchParams();

  const source = parseSourceParam(searchParams.get("source"));
  const statusFilter = parseIncidentStatusParam(searchParams.get("status"));
  const page = parsePageParam(searchParams.get("page"), 500);

  useEffect(() => {
    document.title = "Incidents | API Monitoring Platform";
  }, []);

  const updateParams = useCallback(
    (patch: { source?: CheckSource; status?: IncidentStatus | "ALL"; page?: number }) => {
      const next = new URLSearchParams(searchParams);
      if (patch.source !== undefined) {
        next.set("source", patch.source);
        next.delete("page");
      }
      if (patch.status !== undefined) {
        if (patch.status === "ALL") next.delete("status");
        else next.set("status", patch.status);
        next.delete("page");
      }
      if (patch.page !== undefined) {
        if (patch.page <= 1) next.delete("page");
        else next.set("page", String(patch.page));
      }
      setSearchParams(next, { replace: true });
    },
    [searchParams, setSearchParams],
  );

  const loadIncidents = useCallback(
    (signal: AbortSignal) =>
      listIncidents(
        { source, status: statusFilter, page, limit: INCIDENTS_PAGE_LIMIT },
        signal,
      ),
    [listIncidents, source, statusFilter, page],
  );

  const { state, retry } = useAnalyticsRequest(loadIncidents);
  const data = state.status === "success" ? state.data : null;
  const nonLive = source !== "LIVE";

  return (
    <div className="incidents-workspace">
      <header className="page-heading">
        <div>
          <h1>Incidents</h1>
          <p className="secondary">
            An incident opens after 2 consecutive qualifying DOWN checks and resolves after 2 consecutive qualifying UP checks.
          </p>
        </div>
        <button type="button" className="button button-secondary" onClick={retry}>
          <Icon name="refresh" /> Refresh
        </button>
      </header>

      <section className="incident-controls" aria-label="Incident filters">
        <fieldset className="analytics-segmented">
          <legend>Check source (strictly separated)</legend>
          <div className="segmented-group">
            {sourceOptions.map((option) => (
              <button
                key={option.value}
                type="button"
                className="segmented-button"
                aria-pressed={source === option.value}
                onClick={() => updateParams({ source: option.value })}
              >
                {option.label}
              </button>
            ))}
          </div>
        </fieldset>

        <fieldset className="analytics-segmented">
          <legend>Incident status</legend>
          <div className="segmented-group">
            {statusOptions.map((option) => {
              const active = option.value === "ALL" ? statusFilter === undefined : statusFilter === option.value;
              return (
                <button
                  key={option.value}
                  type="button"
                  className="segmented-button"
                  aria-pressed={active}
                  onClick={() => updateParams({ status: option.value })}
                >
                  {option.label}
                </button>
              );
            })}
          </div>
        </fieldset>
      </section>

      <div
        className={`provenance-notice ${nonLive ? "provenance-notice-warning" : "provenance-notice-neutral"}`}
        role="note"
      >
        <p className="provenance-title">
          {source === "LIVE"
            ? "Source: LIVE recorded incidents · Unattested"
            : source === "SIMULATED"
              ? "Source: Simulated fixture incidents · Not real outages"
              : "Source: Unknown legacy incidents · Details redacted"}
        </p>
        <p className="secondary">
          {data?.provenance.disclaimer ??
            (source === "LIVE"
              ? "Incidents derived strictly from source=LIVE checks. Reflects recorded observations only; does not independently attest external outages, continuous uptime, or SLA compliance."
              : source === "SIMULATED"
                ? "Simulated fixture incidents never open or resolve LIVE incidents and do not represent real availability."
                : "Legacy incidents with unknown provenance are excluded from LIVE incident state and free-text details are redacted.")}
        </p>
        {data && (
          <div className="provenance-counts" aria-label="Incident counts by source">
            <span className="provenance-chip">Live recorded: {data.provenanceCounts.LIVE}</span>
            <span className="provenance-chip">Simulated: {data.provenanceCounts.SIMULATED}</span>
            <span className="provenance-chip">Unknown legacy: {data.provenanceCounts.UNKNOWN}</span>
          </div>
        )}
      </div>

      {data && (
        <section className="incident-summary-grid" aria-label="Incident summary counts">
          <div className="incident-summary-card">
            <span className="incident-summary-label">Open</span>
            <span className="incident-summary-value">{data.counts.open}</span>
          </div>
          <div className="incident-summary-card">
            <span className="incident-summary-label">Resolved</span>
            <span className="incident-summary-value">{data.counts.resolved}</span>
          </div>
          <div className="incident-summary-card">
            <span className="incident-summary-label">Total ({source})</span>
            <span className="incident-summary-value">{data.counts.total}</span>
          </div>
        </section>
      )}

      <section className="table-panel" aria-label="Incident list">
        {state.status === "loading" && (
          <div className="table-state" role="status" aria-live="polite">
            Loading incidents…
          </div>
        )}

        {state.status === "error" && (
          <div className="table-state" role="alert">
            <p>{incidentErrorMessage(state.error, "list")}</p>
            <button type="button" className="button button-secondary" onClick={retry}>
              Retry
            </button>
          </div>
        )}

        {data && data.incidents.length === 0 && (
          <div className="table-state" role="status">
            <p>No {statusFilter ? statusFilter.toLowerCase() : ""} {source} incidents found.</p>
            <p className="secondary">
              Incidents appear only after 2 consecutive qualifying DOWN checks for the same monitor and source.
            </p>
          </div>
        )}

        {data && data.incidents.length > 0 && (
          <>
            <div className="incident-table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th scope="col">Monitor</th>
                    <th scope="col">Status</th>
                    <th scope="col">Error</th>
                    <th scope="col">Opened</th>
                    <th scope="col">Resolved</th>
                    <th scope="col">Duration</th>
                    <th scope="col">Details</th>
                  </tr>
                </thead>
                <tbody>
                  {data.incidents.map((incident) => (
                    <tr key={incident.id}>
                      <th scope="row">{incident.monitor.name}</th>
                      <td>
                        <span
                          className={`incident-pill ${
                            incident.status === "OPEN"
                              ? "incident-pill-open"
                              : "incident-pill-resolved"
                          }`}
                        >
                          {incident.status}
                        </span>
                        {incident.source === "SIMULATED" && (
                          <>
                            {" "}
                            <span className="incident-pill incident-pill-simulated">Simulated</span>
                          </>
                        )}
                      </td>
                      <td>{errorCodeLabel(incident.errorCode)}</td>
                      <td>{formatDateTime(incident.startedAt)}</td>
                      <td>{incident.resolvedAt ? formatDateTime(incident.resolvedAt) : "—"}</td>
                      <td>{formatDuration(incident.durationSeconds)}</td>
                      <td>
                        <Link to={`/incidents/${incident.id}`}>View</Link>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {data.pagination.totalPages > 1 && (
              <nav className="pagination" aria-label="Incident pagination">
                <button
                  type="button"
                  className="button button-secondary"
                  disabled={data.pagination.page <= 1}
                  onClick={() => updateParams({ page: data.pagination.page - 1 })}
                >
                  Previous
                </button>
                <span className="secondary">
                  Page {data.pagination.page} of {data.pagination.totalPages} ({data.pagination.total} total)
                </span>
                <button
                  type="button"
                  className="button button-secondary"
                  disabled={data.pagination.page >= data.pagination.totalPages}
                  onClick={() => updateParams({ page: data.pagination.page + 1 })}
                >
                  Next
                </button>
              </nav>
            )}
          </>
        )}
      </section>
    </div>
  );
}
