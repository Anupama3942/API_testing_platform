import type { PublicUser } from "../api/contracts";
import { useAuth } from "../auth/auth-context";
import ApiStatus from "../components/ApiStatus";
import AppShell from "../components/AppShell";
import DatabaseStatus from "../components/DatabaseStatus";
import Icon from "../components/Icon";
import MonitorSummary from "../components/MonitorSummary";
import { useRequest } from "../hooks/useRequest";

function DashboardOverview({ profile }: { profile: PublicUser }) {
  const { loadMonitors } = useAuth();
  const { state, retry } = useRequest(loadMonitors);
  const memberSince = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" })
    .format(new Date(profile.createdAt));

  return (
    <AppShell name={profile.name}>
      <div className="dashboard-content">
        <div className="page-heading" id="overview" tabIndex={-1}>
          <h1>Overview</h1>
          <p className="secondary">Monitor configuration and platform health.</p>
        </div>
        <section className="metric-grid" id="system-health" tabIndex={-1} aria-label="Overview metrics">
          <section className="metric-panel" aria-labelledby="monitor-count-heading">
            <div className="metric-heading">
              <h2 id="monitor-count-heading"><Icon name="list" /> Configured monitors</h2>
            </div>
            <div className="metric-content" aria-live="polite">
              <p className="metric-number">
                {state.status === "success" ? state.data.total : <span aria-hidden="true">—</span>}
              </p>
              <p className="secondary metric-description">
                {state.status === "success" ? "Owned by your account"
                  : state.status === "loading" ? "Loading monitor count…" : "Count unavailable"}
              </p>
            </div>
          </section>
          <ApiStatus />
          <DatabaseStatus />
        </section>
        <MonitorSummary state={state} retry={retry} />
        <section className="account-panel" aria-labelledby="account-heading" id="account" tabIndex={-1}>
          <h2 id="account-heading">Account</h2>
          <dl>
            <div><dt>Name</dt><dd>{profile.name}</dd></div>
            <div><dt>Email address</dt><dd>{profile.email}</dd></div>
            <div><dt>Member since</dt><dd>{memberSince}</dd></div>
          </dl>
        </section>
      </div>
    </AppShell>
  );
}

export default function DashboardPage() {
  const { state } = useAuth();
  return state.status === "signed-in" ? <DashboardOverview profile={state.profile} /> : null;
}
