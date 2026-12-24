import { useCallback, useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { ApiError } from "../../api/client";
import type { CheckSource, NotificationItem } from "../../api/contracts";
import { useAuth } from "../../auth/auth-context";
import Icon from "../../components/Icon";
import { NOTIFICATIONS_UPDATED_EVENT } from "../../components/NotificationBell";
import { formatDateTime, parsePageParam } from "../analytics/analyticsDisplay";
import { useAnalyticsRequest } from "../analytics/useAnalyticsRequest";
import "../analytics/analytics.css";
import "./notifications.css";

const PAGE_LIMIT = 20;

type SourceFilter = CheckSource | "ALL";

const sourceOptions: readonly { value: SourceFilter; label: string }[] = [
  { value: "ALL", label: "All sources" },
  { value: "LIVE", label: "Live (recorded)" },
  { value: "SIMULATED", label: "Simulated" },
  { value: "UNKNOWN", label: "Unknown legacy" },
];

const readOptions: readonly { value: "ALL" | "UNREAD"; label: string }[] = [
  { value: "ALL", label: "All" },
  { value: "UNREAD", label: "Unread only" },
];

function parseSourceFilter(value: string | null): SourceFilter {
  if (value === "LIVE" || value === "SIMULATED" || value === "UNKNOWN") return value;
  return "ALL";
}

function errorText(error: unknown, fallback: string): string {
  if (error instanceof ApiError) {
    if (error.status === 404) return "This notification is unavailable.";
    if (error.monitorBusy) return "Notifications are temporarily busy. Wait a moment and select Retry.";
  }
  return fallback;
}

export default function NotificationsPage() {
  const { listNotifications, markNotificationRead } = useAuth();
  const [searchParams, setSearchParams] = useSearchParams();
  const [markingId, setMarkingId] = useState<string | null>(null);
  const [actionMessage, setActionMessage] = useState<{ kind: "error" | "status"; text: string } | null>(null);

  const sourceFilter = parseSourceFilter(searchParams.get("source"));
  const unreadOnly = searchParams.get("unreadOnly") === "true";
  const page = parsePageParam(searchParams.get("page"), 500);

  useEffect(() => {
    document.title = "Notifications | API Monitoring Platform";
  }, []);

  const updateParams = useCallback(
    (patch: { source?: SourceFilter; unreadOnly?: boolean; page?: number }) => {
      const next = new URLSearchParams(searchParams);
      if (patch.source !== undefined) {
        if (patch.source === "ALL") next.delete("source");
        else next.set("source", patch.source);
        next.delete("page");
      }
      if (patch.unreadOnly !== undefined) {
        if (!patch.unreadOnly) next.delete("unreadOnly");
        else next.set("unreadOnly", "true");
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

  const loadNotifications = useCallback(
    (signal: AbortSignal) =>
      listNotifications(
        {
          source: sourceFilter === "ALL" ? undefined : sourceFilter,
          unreadOnly: unreadOnly || undefined,
          page,
          limit: PAGE_LIMIT,
        },
        signal,
      ),
    [listNotifications, sourceFilter, unreadOnly, page],
  );

  const { state, retry } = useAnalyticsRequest(loadNotifications);
  const data = state.status === "success" ? state.data : null;

  async function handleMarkRead(item: NotificationItem) {
    if (item.isRead || markingId) return;
    setMarkingId(item.id);
    setActionMessage(null);
    const controller = new AbortController();
    try {
      await markNotificationRead(item.id, controller.signal);
      setActionMessage({ kind: "status", text: "Notification marked as read." });
      window.dispatchEvent(new Event(NOTIFICATIONS_UPDATED_EVENT));
      retry();
    } catch (error) {
      setActionMessage({
        kind: "error",
        text: errorText(error, "Could not mark notification as read. Please try again."),
      });
    } finally {
      setMarkingId(null);
    }
  }

  return (
    <div className="notifications-workspace">
      <header className="page-heading">
        <div>
          <h1>Notifications</h1>
          <p className="secondary">
            In-app alerts generated atomically when incidents open or resolve. Provenance is strictly separated.
          </p>
        </div>
        <div className="section-actions">
          <Link className="button button-secondary" to="/settings/notifications">
            <Icon name="settings" /> Settings
          </Link>
          <button type="button" className="button button-secondary" onClick={retry}>
            <Icon name="refresh" /> Refresh
          </button>
        </div>
      </header>

      <section className="notification-controls" aria-label="Notification filters">
        <fieldset className="analytics-segmented">
          <legend>Check source</legend>
          <div className="segmented-group">
            {sourceOptions.map((option) => (
              <button
                key={option.value}
                type="button"
                className="segmented-button"
                aria-pressed={sourceFilter === option.value}
                onClick={() => updateParams({ source: option.value })}
              >
                {option.label}
              </button>
            ))}
          </div>
        </fieldset>

        <fieldset className="analytics-segmented">
          <legend>Read status</legend>
          <div className="segmented-group">
            {readOptions.map((option) => {
              const active = option.value === "UNREAD" ? unreadOnly : !unreadOnly;
              return (
                <button
                  key={option.value}
                  type="button"
                  className="segmented-button"
                  aria-pressed={active}
                  onClick={() => updateParams({ unreadOnly: option.value === "UNREAD" })}
                >
                  {option.label}
                </button>
              );
            })}
          </div>
        </fieldset>
      </section>

      <div className="provenance-notice provenance-notice-neutral" role="note">
        <p className="provenance-title">Unattested observation alerts</p>
        <p className="secondary">
          LIVE alerts reflect recorded observations only and do not independently attest external outages or SLA compliance. SIMULATED alerts are fixture events and never affect LIVE incidents.
        </p>
        {data && (
          <div className="provenance-counts" aria-label="Unread notifications by source">
            <span className="provenance-chip">Live unread: {data.unreadBySource.LIVE}</span>
            <span className="provenance-chip">Simulated unread: {data.unreadBySource.SIMULATED}</span>
            <span className="provenance-chip">Unknown unread: {data.unreadBySource.UNKNOWN}</span>
          </div>
        )}
      </div>

      {actionMessage && (
        <div
          className={`notice ${actionMessage.kind === "error" ? "notice-error" : "notice-success"}`}
          role={actionMessage.kind === "error" ? "alert" : "status"}
          aria-live="polite"
        >
          {actionMessage.text}
        </div>
      )}

      <section className="table-panel" aria-label="Notification history">
        {state.status === "loading" && (
          <div className="table-state" role="status" aria-live="polite">
            Loading notifications…
          </div>
        )}

        {state.status === "error" && (
          <div className="table-state" role="alert">
            <p>{errorText(state.error, "Could not load notifications. Select Retry to try again.")}</p>
            <button type="button" className="button button-secondary" onClick={retry}>
              Retry
            </button>
          </div>
        )}

        {data && data.notifications.length === 0 && (
          <div className="table-state" role="status">
            <p>{unreadOnly ? "No unread notifications match these filters." : "No notifications yet."}</p>
            <p className="secondary">
              Notifications are created automatically when an incident opens (2 consecutive DOWN checks) or resolves (2 consecutive UP checks).
            </p>
          </div>
        )}

        {data && data.notifications.length > 0 && (
          <>
            <ul className="notification-list">
              {data.notifications.map((item) => {
                const isOpen = item.eventType === "INCIDENT_OPENED";
                return (
                  <li
                    key={item.id}
                    className={`notification-row ${item.isRead ? "" : "notification-row-unread"}`}
                  >
                    <div className="notification-row-top">
                      <div className="notification-pills">
                        <span
                          className={`notification-pill ${
                            isOpen ? "notification-pill-open" : "notification-pill-resolved"
                          }`}
                        >
                          {isOpen ? "OPEN" : "RESOLVED"}
                        </span>
                        {item.source === "SIMULATED" && (
                          <span className="notification-pill notification-pill-simulated">Simulated</span>
                        )}
                        {item.source === "UNKNOWN" && (
                          <span className="notification-pill notification-pill-unknown">Unknown legacy</span>
                        )}
                        {item.source === "LIVE" && (
                          <span className="notification-pill notification-pill-unknown">Live · Unattested</span>
                        )}
                        {!item.isRead && (
                          <span className="notification-pill notification-pill-unread">Unread</span>
                        )}
                      </div>
                      <span className="secondary">{formatDateTime(item.createdAt)}</span>
                    </div>

                    <p className="notification-title">{item.title}</p>
                    <p className="secondary">{item.message}</p>

                    <div className="notification-meta">
                      <span>Monitor: <strong>{item.incident.monitor.name}</strong></span>
                      <Link to={`/incidents/${item.incidentId}`}>
                        View incident
                      </Link>
                      {item.readAt && (
                        <span>Read: {formatDateTime(item.readAt)}</span>
                      )}
                    </div>

                    {!item.isRead && (
                      <div className="notification-actions">
                        <button
                          type="button"
                          className="button button-secondary"
                          disabled={markingId === item.id}
                          onClick={() => void handleMarkRead(item)}
                        >
                          {markingId === item.id ? "Marking…" : "Mark as read"}
                        </button>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>

            {data.pagination.totalPages > 1 && (
              <nav className="pagination" aria-label="Notification pagination">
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
