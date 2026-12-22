import type { MonitorSummary as Summary } from "../api/contracts";
import { Link } from "react-router";
import Icon from "./Icon";

type SummaryState = { status: "loading" | "error" } | { status: "success"; data: Summary };

const statusLabel = { UP: "Up", DOWN: "Down", PENDING: "Pending" } as const;

export default function MonitorSummary({ state, retry }: { state: SummaryState; retry: () => void }) {
  return (
    <section className="table-panel" aria-labelledby="monitors-heading" id="recent-monitors" tabIndex={-1}>
      <div className="section-heading">
        <div>
          <h2 id="monitors-heading">Recent monitors</h2>
          <p className="secondary">Latest configurations and their stored status.</p>
        </div>
        <div className="section-actions">
          <Link className="button button-secondary" to="/monitors">Manage monitors</Link>
          <button type="button" className="button button-secondary" disabled={state.status === "loading"} onClick={retry}>
            <Icon name="refresh" /> Refresh<span className="sr-only"> monitors</span>
          </button>
        </div>
      </div>
      {state.status === "loading" && <p className="table-message" role="status">Loading monitors…</p>}
      {state.status === "error" && <p className="table-message" role="alert">Could not load monitors. Use Refresh to try again.</p>}
      {state.status === "success" && (state.data.recent.length === 0 ? (
        <div className="table-message" role="status"><strong>No monitors configured</strong>
          <p className="secondary">Your configured monitors will appear here.</p></div>
      ) : (
        <table>
          <caption className="sr-only">Most recently created monitors</caption>
          <thead><tr>
            <th scope="col">Monitor</th>
            <th scope="col" className="method-column">Method</th>
            <th scope="col">Status</th>
            <th scope="col">Activity</th>
          </tr></thead>
          <tbody>
            {state.data.recent.map((monitor) => (
              <tr key={monitor.id}>
                <th scope="row" className="monitor-name">
                  {monitor.name}<span className="method-mobile secondary">{monitor.method}</span>
                </th>
                <td className="method-column"><span className="method">{monitor.method}</span></td>
                <td><span className={`monitor-status status-${monitor.status.toLowerCase()}`}>
                  <span className="status-dot" aria-hidden="true" />{statusLabel[monitor.status]}
                </span></td>
                <td className="activity">{monitor.isActive ? "Enabled" : "Disabled"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ))}
    </section>
  );
}
