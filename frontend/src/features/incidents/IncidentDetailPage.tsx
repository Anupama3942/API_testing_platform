import { useCallback, useEffect } from "react";
import { Link, useParams } from "react-router";
import { isMonitorId } from "../../api/contracts";
import { useAuth } from "../../auth/auth-context";
import { errorCodeLabel, formatDateTime } from "../analytics/analyticsDisplay";
import { useAnalyticsRequest } from "../analytics/useAnalyticsRequest";
import "../analytics/analytics.css";
import {
  formatDuration,
  incidentErrorMessage,
  resolutionReasonLabel,
} from "./incidentDisplay";
import "./incidents.css";

export default function IncidentDetailPage() {
  const { id } = useParams();
  const validId = id !== undefined && isMonitorId(id) ? id : null;
  const { getIncident } = useAuth();

  useEffect(() => {
    document.title = "Incident Details | API Monitoring Platform";
  }, []);

  const loadDetail = useCallback(
    (signal: AbortSignal) => getIncident(validId!, signal),
    [getIncident, validId],
  );

  const { state, retry } = useAnalyticsRequest(validId ? loadDetail : null);

  if (!validId) {
    return (
      <div className="incidents-workspace">
        <div className="table-state" role="alert">
          <p>This incident is unavailable.</p>
          <Link className="button button-secondary" to="/incidents">Back to Incidents</Link>
        </div>
      </div>
    );
  }

  return (
    <div className="incidents-workspace">
      <nav className="analytics-breadcrumb" aria-label="Breadcrumb">
        <Link to="/incidents">Incidents</Link>
        <span aria-hidden="true">/</span>
        <span>Details</span>
      </nav>

      {state.status === "loading" && (
        <section className="table-panel">
          <div className="table-state" role="status" aria-live="polite">
            Loading incident details…
          </div>
        </section>
      )}

      {state.status === "error" && (
        <section className="table-panel">
          <div className="table-state" role="alert">
            <p>{incidentErrorMessage(state.error, "detail")}</p>
            <div className="monitor-detail-meta">
              <button type="button" className="button button-secondary" onClick={retry}>
                Retry
              </button>
              <Link className="button button-secondary" to="/incidents">Back to Incidents</Link>
            </div>
          </div>
        </section>
      )}

      {state.status === "success" && (() => {
        const { incident, provenance } = state.data;
        const nonLive = incident.source !== "LIVE";
        return (
          <>
            <header className="page-heading">
              <div>
                <h1>{incident.title}</h1>
                <p className="secondary">{incident.description ?? "No additional description."}</p>
              </div>
              <div className="monitor-detail-meta">
                <span
                  className={`incident-pill ${
                    incident.status === "OPEN" ? "incident-pill-open" : "incident-pill-resolved"
                  }`}
                >
                  {incident.status}
                </span>
                <Link
                  className="button button-secondary"
                  to={`/monitors/${incident.monitorId}/analytics?source=${incident.source}`}
                >
                  View monitor analytics
                </Link>
              </div>
            </header>

            <div
              className={`provenance-notice ${nonLive ? "provenance-notice-warning" : "provenance-notice-neutral"}`}
              role="note"
            >
              <p className="provenance-title">
                Source: {incident.source} · {provenance.attestationStatus}
              </p>
              <p className="secondary">{provenance.disclaimer}</p>
            </div>

            <section className="table-panel" aria-label="Incident metadata">
              <dl className="incident-detail-grid">
                <div className="incident-detail-item">
                  <dt>Monitor</dt>
                  <dd>{incident.monitor.name}</dd>
                </div>
                <div className="incident-detail-item">
                  <dt>Status</dt>
                  <dd>{incident.status}</dd>
                </div>
                <div className="incident-detail-item">
                  <dt>Error classification</dt>
                  <dd>{errorCodeLabel(incident.errorCode)}</dd>
                </div>
                <div className="incident-detail-item">
                  <dt>Qualifying failure count</dt>
                  <dd>{incident.failureCount}</dd>
                </div>
                <div className="incident-detail-item">
                  <dt>Opened</dt>
                  <dd>{formatDateTime(incident.startedAt)}</dd>
                </div>
                <div className="incident-detail-item">
                  <dt>Last failed check</dt>
                  <dd>{incident.lastFailedAt ? formatDateTime(incident.lastFailedAt) : "—"}</dd>
                </div>
                <div className="incident-detail-item">
                  <dt>Resolved</dt>
                  <dd>{incident.resolvedAt ? formatDateTime(incident.resolvedAt) : "Ongoing"}</dd>
                </div>
                <div className="incident-detail-item">
                  <dt>Duration</dt>
                  <dd>{formatDuration(incident.durationSeconds)}</dd>
                </div>
                <div className="incident-detail-item">
                  <dt>Resolution reason</dt>
                  <dd>{resolutionReasonLabel(incident.resolutionReason)}</dd>
                </div>
                <div className="incident-detail-item">
                  <dt>Opened by check ID</dt>
                  <dd className="incident-mono">{incident.openedByCheckId ?? "—"}</dd>
                </div>
                <div className="incident-detail-item">
                  <dt>Last check ID</dt>
                  <dd className="incident-mono">{incident.lastCheckId ?? "—"}</dd>
                </div>
                <div className="incident-detail-item">
                  <dt>Resolved by check ID</dt>
                  <dd className="incident-mono">{incident.resolvedByCheckId ?? "—"}</dd>
                </div>
              </dl>
            </section>
          </>
        );
      })()}
    </div>
  );
}
