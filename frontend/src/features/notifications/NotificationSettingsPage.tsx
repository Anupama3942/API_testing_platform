import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { ApiError } from "../../api/client";
import type {
  NotificationPreferences,
  UpdateNotificationPreferencesInput,
} from "../../api/contracts";
import { useAuth } from "../../auth/auth-context";
import Icon from "../../components/Icon";
import { formatDateTime } from "../analytics/analyticsDisplay";
import "../analytics/analytics.css";
import "./notifications.css";

type PreferenceKey = keyof UpdateNotificationPreferencesInput;

const PREFERENCE_ITEMS: readonly {
  key: PreferenceKey;
  title: string;
  description: string;
  labelId: string;
  descId: string;
}[] = [
  {
    key: "incidentOpenedEnabled",
    title: "Incident opened alerts",
    description:
      "Create an in-app notification when two consecutive qualifying DOWN checks open a new incident.",
    labelId: "pref-opened-label",
    descId: "pref-opened-desc",
  },
  {
    key: "incidentResolvedEnabled",
    title: "Incident resolved alerts",
    description:
      "Create an in-app notification when an open incident is resolved by two consecutive qualifying UP checks or a check-affecting configuration reset.",
    labelId: "pref-resolved-label",
    descId: "pref-resolved-desc",
  },
];

function preferenceErrorText(error: unknown, fallback: string): string {
  if (error instanceof ApiError) {
    if (error.status === 400) {
      return "The preference update was rejected because the request was invalid.";
    }
    if (error.monitorBusy) {
      return "Notification settings are temporarily busy due to a concurrent update. Wait a moment and select Retry.";
    }
    if (error.writeUnconfirmed) {
      return "The update outcome could not be confirmed. Refresh settings before trying again.";
    }
    if (error.status === 401) {
      return "Your session ended. Sign in again to continue.";
    }
  }
  return fallback;
}

export default function NotificationSettingsPage() {
  const { getNotificationPreferences, updateNotificationPreferences } = useAuth();
  const [preferences, setPreferences] = useState<NotificationPreferences | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [settledAttempt, setSettledAttempt] = useState(-1);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [savingKey, setSavingKey] = useState<PreferenceKey | null>(null);
  const [actionMessage, setActionMessage] = useState<{
    kind: "status" | "error";
    text: string;
    retryInput?: UpdateNotificationPreferencesInput;
  } | null>(null);

  // Monotonic generation ref ensures late/stale GET or PATCH responses never overwrite newer state.
  const requestSeqRef = useRef(0);
  const loadAbortRef = useRef<AbortController | null>(null);
  const saveAbortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    document.title = "Notification Settings | API Monitoring Platform";
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadAbortRef.current?.abort();
      saveAbortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    const seq = ++requestSeqRef.current;

    async function run() {
      try {
        const data = await getNotificationPreferences(controller.signal);
        if (!mountedRef.current || controller.signal.aborted || seq !== requestSeqRef.current) return;
        setPreferences(data);
        setLoadError(null);
        setSettledAttempt(loadAttempt);
      } catch (error) {
        if (!mountedRef.current || controller.signal.aborted || seq !== requestSeqRef.current) return;
        setLoadError(
          preferenceErrorText(error, "Could not load notification settings. Select Retry to try again."),
        );
        setSettledAttempt(loadAttempt);
      }
    }

    void run();
    return () => controller.abort();
  }, [getNotificationPreferences, loadAttempt]);

  const loadState: "loading" | "ready" | "error" =
    settledAttempt !== loadAttempt ? "loading" : loadError ? "error" : "ready";

  function fetchPreferences() {
    setLoadAttempt((previous) => previous + 1);
  }

  async function saveUpdate(input: UpdateNotificationPreferencesInput, key: PreferenceKey) {
    if (savingKey !== null || !preferences) return;
    loadAbortRef.current?.abort();
    saveAbortRef.current?.abort();
    const controller = new AbortController();
    saveAbortRef.current = controller;
    const seq = ++requestSeqRef.current;

    setSavingKey(key);
    setActionMessage(null);

    try {
      const updated = await updateNotificationPreferences(input, controller.signal);
      if (!mountedRef.current || controller.signal.aborted || seq !== requestSeqRef.current) return;
      setPreferences(updated);
      setLoadError(null);
      setSettledAttempt(loadAttempt);
      setActionMessage({ kind: "status", text: "Notification preferences saved." });
    } catch (error) {
      if (!mountedRef.current || controller.signal.aborted || seq !== requestSeqRef.current) return;
      const retryable = !(error instanceof ApiError && error.status === 400);
      setActionMessage({
        kind: "error",
        text: preferenceErrorText(
          error,
          "Could not save notification preferences. Please try again.",
        ),
        retryInput: retryable ? input : undefined,
      });
    } finally {
      if (mountedRef.current && seq === requestSeqRef.current) {
        setSavingKey(null);
      }
    }
  }

  function handleToggle(key: PreferenceKey) {
    if (!preferences || savingKey !== null) return;
    const nextValue = !preferences[key];
    void saveUpdate({ [key]: nextValue }, key);
  }

  return (
    <div className="dashboard-content notifications-workspace">
      <header className="page-heading monitor-page-heading">
        <div>
          <h1>Notification settings</h1>
          <p className="secondary">
            Choose which future in-app incident notifications are created for your account.
          </p>
        </div>
        <div className="section-actions">
          <Link className="button button-secondary" to="/notifications">
            <Icon name="bell" /> Back to notifications
          </Link>
          <button
            type="button"
            className="button button-secondary"
            disabled={loadState === "loading" || savingKey !== null}
            onClick={() => void fetchPreferences()}
          >
            <Icon name="refresh" /> Refresh
          </button>
        </div>
      </header>

      <div className="provenance-notice provenance-notice-neutral" role="note">
        <p className="provenance-title">Future in-app alerts only</p>
        <p className="secondary">
          Changing these settings never modifies existing notification history, unread counts, or incident tracking.
          LIVE, SIMULATED, and UNKNOWN provenance remain strictly separated. No external email, SMS, push, or webhook alerts are sent.
        </p>
      </div>

      {actionMessage && (
        <div
          className={`notice ${actionMessage.kind === "error" ? "notice-error" : "notice-success"} settings-feedback`}
          role={actionMessage.kind === "error" ? "alert" : "status"}
          aria-live="polite"
        >
          <span>{actionMessage.text}</span>
          {actionMessage.retryInput && (
            <button
              type="button"
              className="button button-secondary"
              disabled={savingKey !== null}
              onClick={() => {
                const retryKey: PreferenceKey =
                  actionMessage.retryInput!.incidentOpenedEnabled !== undefined
                    ? "incidentOpenedEnabled"
                    : "incidentResolvedEnabled";
                void saveUpdate(actionMessage.retryInput!, retryKey);
              }}
            >
              Retry
            </button>
          )}
        </div>
      )}

      <section className="table-panel" aria-label="In-app alert preferences">
        {loadState === "loading" && !preferences && (
          <div className="table-state" role="status" aria-live="polite">
            Loading notification settings…
          </div>
        )}

        {loadState === "error" && !preferences && (
          <div className="table-state" role="alert">
            <p>{loadError ?? "Could not load notification settings."}</p>
            <button
              type="button"
              className="button button-secondary"
              onClick={() => void fetchPreferences()}
            >
              Retry
            </button>
          </div>
        )}

        {preferences && (
          <>
            <ul className="settings-list">
              {PREFERENCE_ITEMS.map((item) => {
                const enabled = preferences[item.key];
                const isSaving = savingKey === item.key;
                const disabled = savingKey !== null;
                return (
                  <li key={item.key} className="settings-row">
                    <div className="settings-row-copy">
                      <p id={item.labelId} className="settings-row-title">
                        {item.title}
                      </p>
                      <p id={item.descId} className="secondary">
                        {item.description}
                      </p>
                    </div>
                    <div className="settings-row-control">
                      <span className="settings-state-text" aria-hidden="true">
                        {isSaving ? "Saving…" : enabled ? "On" : "Off"}
                      </span>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={enabled}
                        aria-labelledby={item.labelId}
                        aria-describedby={item.descId}
                        className="toggle-switch"
                        disabled={disabled}
                        onClick={() => handleToggle(item.key)}
                      >
                        <span className="toggle-track" aria-hidden="true">
                          <span className="toggle-thumb" />
                        </span>
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
            <footer className="settings-footer secondary">
              {preferences.updatedAt
                ? `Last updated: ${formatDateTime(preferences.updatedAt)}`
                : "Using default settings (both alert types enabled)."}
            </footer>
          </>
        )}
      </section>
    </div>
  );
}
