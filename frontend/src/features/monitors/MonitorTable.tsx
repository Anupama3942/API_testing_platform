import { Link } from "react-router";
import type { MonitorRow } from "../../api/contracts";
import MonitorStoredStatus from "../../components/MonitorStoredStatus";

export default function MonitorTable({ rows, blocked, onAction }: {
  rows: MonitorRow[];
  blocked: boolean;
  onAction: (action: "edit" | "toggle" | "delete", row: MonitorRow, trigger: HTMLElement) => void;
}) {
  return (
    <table className="management-table">
      <caption className="sr-only">Configured monitors</caption>
      <thead><tr>
        <th scope="col">Monitor</th>
        <th className="management-extra" scope="col">Method</th>
        <th className="management-extra" scope="col">Stored status</th>
        <th className="management-extra" scope="col">Activity</th>
        <th scope="col">Actions</th>
      </tr></thead>
      <tbody>
        {rows.map((row) => <MonitorTableRow key={row.id} row={row} blocked={blocked} onAction={onAction} />)}
      </tbody>
    </table>
  );
}

function MonitorTableRow({ row, blocked, onAction }: {
  row: MonitorRow;
  blocked: boolean;
  onAction: Parameters<typeof MonitorTable>[0]["onAction"];
}) {
  const activity = row.isActive ? "Enabled" : "Disabled";
  return (
    <tr>
      <th scope="row" className="monitor-name">
        {row.name}
        <span className="management-mobile secondary">
          <span>{row.method} · {activity}</span>
          <span>Stored status <MonitorStoredStatus status={row.status} statusSource={row.statusSource} /></span>
        </span>
      </th>
      <td className="management-extra"><span className="method">{row.method}</span></td>
      <td className="management-extra"><MonitorStoredStatus status={row.status} statusSource={row.statusSource} /></td>
      <td className="management-extra">{activity}</td>
      <td>
        <details className="monitor-actions" onKeyDown={(e) => {
          if (e.key !== "Escape" || !e.currentTarget.open) return;
          e.currentTarget.open = false;
          e.currentTarget.querySelector("summary")?.focus();
        }}>
          <summary className="button button-secondary">Actions<span className="sr-only"> for {row.name}</span></summary>
          <div className="monitor-action-panel">
            <Link className="monitor-action-link" to={`/monitors/${row.id}/analytics`}>
              Analytics<span className="sr-only"> for {row.name}</span>
            </Link>
            {(["edit", "toggle", "delete"] as const).map((action) => (
              <button key={action} type="button" disabled={blocked} className={action === "delete" ? "monitor-danger" : undefined}
                onClick={(event) => {
                  const details = event.currentTarget.closest("details");
                  const trigger = details?.querySelector("summary");
                  if (!details || !trigger) return;
                  details.open = false;
                  onAction(action, row, trigger);
                }}>
                {action === "edit" ? "Edit" : action === "delete" ? "Delete" : row.isActive ? "Disable" : "Enable"}
                <span className="sr-only"> {row.name}</span>
              </button>
            ))}
          </div>
        </details>
      </td>
    </tr>
  );
}
