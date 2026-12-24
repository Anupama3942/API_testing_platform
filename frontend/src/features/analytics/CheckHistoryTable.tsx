import { useId } from "react";
import type { CheckSource, CheckStatus, MonitorChecksResult } from "../../api/contracts";
import {
  analyticsErrorMessage,
  errorCodeLabel,
  formatDateTime,
  formatMs,
  provenanceShortLabel,
} from "./analyticsDisplay";

export default function CheckHistoryTable({
  state,
  statusFilter,
  source,
  onStatusChange,
  onPageChange,
  onRetry,
}: {
  state:
    | { status: "idle" | "loading" }
    | { status: "error"; error: unknown }
    | { status: "success"; data: MonitorChecksResult };
  statusFilter: CheckStatus | undefined;
  source: CheckSource;
  onStatusChange: (next: CheckStatus | undefined) => void;
  onPageChange: (nextPage: number) => void;
  onRetry: () => void;
}) {
  const captionId = useId();
  const statusSelectId = useId();
  const result = state.status === "success" ? state.data : null;
  const pagination = result?.pagination;

  return (
    <section className="table-panel analytics-history-panel" aria-labelledby="history-heading">
      <div className="section-heading">
        <div>
          <h2 id="history-heading">Check history</h2>
          <p className="secondary">
            Individual {provenanceShortLabel(source)} check records ordered newest first.
          </p>
        </div>
        <div className="field history-filter">
          <label htmlFor={statusSelectId}>Check status</label>
          <select
            id={statusSelectId}
            value={statusFilter ?? ""}
            onChange={(event) => {
              const value = event.target.value;
              onStatusChange(value === "UP" || value === "DOWN" ? value : undefined);
            }}
          >
            <option value="">All statuses</option>
            <option value="UP">Up</option>
            <option value="DOWN">Down</option>
          </select>
        </div>
      </div>

      {(state.status === "idle" || state.status === "loading") && (
        <p className="table-message" role="status">Loading check history…</p>
      )}

      {state.status === "error" && (
        <div className="table-message">
          <p role="alert">{analyticsErrorMessage(state.error, "checks")}</p>
          <button type="button" className="button button-secondary" onClick={onRetry}>
            Retry check history
          </button>
        </div>
      )}

      {result && result.rows.length === 0 && (
        <div className="table-message" role="status">
          <strong>
            {statusFilter
              ? "No checks match the selected status filter"
              : `No ${source === "LIVE" ? "LIVE-recorded" : source === "SIMULATED" ? "simulated" : "unknown legacy"} checks in this window`}
          </strong>
          <p className="secondary">
            Adjust the time range, source selector, or status filter to inspect other records.
          </p>
        </div>
      )}

      {result && result.rows.length > 0 && (
        <div
          tabIndex={0}
          role="region"
          aria-labelledby={captionId}
          className="analytics-table-wrapper"
        >
          <table className="analytics-table check-history-table">
            <caption id={captionId} className="sr-only">
              Paginated {provenanceShortLabel(source)} check history for {result.meta.monitor.name}
            </caption>
            <thead>
              <tr>
                <th scope="col">Checked at</th>
                <th scope="col">Status</th>
                <th scope="col">Source</th>
                <th scope="col">HTTP</th>
                <th scope="col">Latency</th>
                <th scope="col">Diagnostic</th>
              </tr>
            </thead>
            <tbody>
              {result.rows.map((row) => {
                const tone = row.source === "LIVE" ? row.status.toLowerCase() : "pending";
                const statusText = row.status === "UP" ? "Up" : "Down";
                return (
                  <tr key={row.id}>
                    <th scope="row">{formatDateTime(row.checkedAt)}</th>
                    <td>
                      <span className={`monitor-status status-${tone}`}>
                        <span className="status-dot" aria-hidden="true" />
                        <span>{statusText}</span>
                      </span>
                    </td>
                    <td>{provenanceShortLabel(row.source)}</td>
                    <td className="tabular">{row.statusCode ?? "—"}</td>
                    <td className="tabular">{formatMs(row.responseTime)}</td>
                    <td>{errorCodeLabel(row.errorCode)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {pagination && pagination.total > 0 && (
        <nav className="monitor-pagination" aria-label="Check history pagination">
          <p className="secondary" role="status">
            Page {pagination.page} of {pagination.totalPages} · {pagination.total}{" "}
            {pagination.total === 1 ? "check" : "checks"}
          </p>
          <div className="section-actions">
            <button
              type="button"
              className="button button-secondary"
              disabled={pagination.page <= 1}
              onClick={() => onPageChange(pagination.page - 1)}
            >
              Previous
            </button>
            <button
              type="button"
              className="button button-secondary"
              disabled={pagination.page >= pagination.totalPages}
              onClick={() => onPageChange(pagination.page + 1)}
            >
              Next
            </button>
          </div>
        </nav>
      )}
    </section>
  );
}
