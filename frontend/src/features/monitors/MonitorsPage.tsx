import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ApiError } from "../../api/client";
import type { MonitorFields, MonitorQuery, MonitorRow } from "../../api/contracts";
import { useAuth } from "../../auth/auth-context";
import Icon from "../../components/Icon";
import { useRequest } from "../../hooks/useRequest";
import DeleteMonitorDialog from "./DeleteMonitorDialog";
import MonitorForm from "./MonitorForm";
import MonitorTable from "./MonitorTable";
import { changedFields } from "./monitorValidation";
import "./monitors.css";

type Editor = { kind: "create" } | { kind: "edit"; id: string };
type Write =
  | { kind: "create"; input: MonitorFields }
  | { kind: "update"; id: string; input: Partial<MonitorFields>; success: string }
  | { kind: "delete"; id: string };
type Notice = { kind: "success" | "error" | "warning"; message: string };

const initialQuery: MonitorQuery = { page: 1, limit: 10, search: "" };

export default function MonitorsPage() {
  const { listMonitors, getMonitor, createMonitor, updateMonitor, deleteMonitor } = useAuth();
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState(initialQuery);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [confirmation, setConfirmation] = useState<MonitorRow | null>(null);
  const [pending, setPending] = useState(false);
  const [uncertain, setUncertain] = useState<Write | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const work = useRef<AbortController | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const panelHeading = useRef<HTMLHeadingElement>(null);
  const trigger = useRef<HTMLElement | null>(null);
  const focusAfterCommit = useRef(false);
  const blocked = pending || uncertain !== null;

  useEffect(() => () => work.current?.abort(), []);
  useEffect(() => {
    const timer = window.setTimeout(() => {
      const text = search.trim();
      setQuery((previous) => previous.search === text ? previous : { ...previous, search: text, page: 1 });
    }, 300);
    return () => window.clearTimeout(timer);
  }, [search]);
  useEffect(() => { if (editor) panelHeading.current?.focus(); }, [editor]);
  useLayoutEffect(() => {
    if (confirmation || !focusAfterCommit.current) return;
    focusAfterCommit.current = false;
    // The dialog has released its modal focus, and this commit may have removed the row.
    const previous = trigger.current;
    if (previous?.isConnected) previous.focus();
    if (document.activeElement !== previous) heading.current?.focus();
  });

  const load = useCallback(async (signal: AbortSignal) => {
    const result = await listMonitors(query, signal);
    const lastPage = Math.max(1, result.pagination.totalPages);
    signal.throwIfAborted();
    if (query.page > lastPage) {
      setQuery((current) => current === query ? { ...current, page: lastPage } : current);
    }
    return result;
  }, [listMonitors, query]);
  const list = useRequest(load);

  function restoreFocus() {
    focusAfterCommit.current = true;
  }

  function closeEditor() {
    setEditor(null);
    restoreFocus();
  }

  function closeConfirmation() {
    setConfirmation(null);
    restoreFocus();
  }

  async function write(action: Write): Promise<readonly (keyof MonitorFields)[] | undefined> {
    if (work.current || uncertain) return;
    const controller = new AbortController();
    work.current = controller;
    setPending(true);
    setNotice(null);
    const { signal } = controller;
    try {
      switch (action.kind) {
        case "create":
          await createMonitor(action.input, signal);
          break;
        case "update":
          await updateMonitor(action.id, action.input, signal);
          break;
        case "delete":
          await deleteMonitor(action.id, signal);
          break;
      }
      signal.throwIfAborted();
      setEditor(null);
      setConfirmation(null);
      setNotice({ kind: "success", message: action.kind === "create" ? "Monitor created."
        : action.kind === "delete" ? "Monitor deleted." : action.success });
      list.retry();
      restoreFocus();
    } catch (error) {
      if (signal.aborted || (error instanceof ApiError && error.status === 401)) return;
      if (error instanceof ApiError && error.monitorBusy) {
        setNotice({ kind: "error", message: "The change did not start. Try again shortly." });
        if (confirmation) closeConfirmation();
        return;
      }
      if (error instanceof ApiError && error.status === 400) {
        setNotice({ kind: "error", message: "Check the monitor configuration and try again." });
        if (confirmation) closeConfirmation();
        return error.invalidFields;
      }
      if (error instanceof ApiError && error.status === 404) {
        setNotice({ kind: "error", message: "This monitor is unavailable." });
        setConfirmation(null);
        setEditor(null);
        list.retry();
        restoreFocus();
        return;
      }
      setUncertain(action);
      setNotice({ kind: "warning", message: "A lost response does not mean the change failed. Check server data before retrying." });
      setConfirmation(null);
      if (action.kind === "delete") restoreFocus();
    } finally {
      if (work.current === controller) work.current = null;
      if (!signal.aborted) setPending(false);
    }
  }

  async function reconcile() {
    if (!uncertain || work.current) return;
    const controller = new AbortController();
    work.current = controller;
    setPending(true);
    const { signal } = controller;
    try {
      let message: string;
      if (uncertain.kind === "create") {
        const result = await listMonitors({ ...initialQuery, search: uncertain.input.name }, signal);
        message = result.pagination.total
          ? "A monitor with a matching name exists. Review the list before creating another."
          : "The server returned no monitors matching that name. You can submit again.";
      } else {
        const current = await getMonitor(uncertain.id, signal).catch((error: unknown) => {
          if (error instanceof ApiError && error.status === 404) return null;
          throw error;
        });
        signal.throwIfAborted();
        const applied = current && uncertain.kind === "update" &&
          Object.entries(uncertain.input).every(([key, value]) => current[key as keyof MonitorFields] === value);
        if (!current || applied) setEditor(null);
        message = !current ? "This monitor is unavailable."
          : applied ? "The server already has the requested changes."
          : "The monitor still exists. Review its latest state before retrying.";
      }
      signal.throwIfAborted();
      setUncertain(null);
      setNotice({ kind: "success", message });
      list.retry();
    } catch (error) {
      if (!signal.aborted && !(error instanceof ApiError && error.status === 401)) {
        setNotice({ kind: "error", message: "Could not verify server data. Try checking again." });
      }
    } finally {
      if (work.current === controller) work.current = null;
      if (!signal.aborted) setPending(false);
    }
  }

  function rowAction(action: "edit" | "toggle" | "delete", row: MonitorRow, invokedBy: HTMLElement) {
    if (blocked || editor) return;
    trigger.current = invokedBy;
    setNotice(null);
    if (action === "edit") setEditor({ kind: "edit", id: row.id });
    if (action === "delete") setConfirmation(row);
    if (action === "toggle") {
      invokedBy.focus();
      void toggle(row);
    }
  }

  function toggle(row: MonitorRow) {
    return write({ kind: "update", id: row.id, input: { isActive: !row.isActive },
      success: row.isActive ? "Monitor disabled." : "Monitor enabled." });
  }

  const result = list.state.status === "success" ? list.state.data : null;
  const pagination = result?.pagination;
  const filtered = Boolean(query.search || query.status || query.isActive !== undefined);
  const changePage = (page: number) => setQuery((previous) => ({ ...previous, page }));

  return (
    <div className="dashboard-content monitor-workspace">
      <div className="page-heading monitor-page-heading">
        <div>
          <h1 ref={heading} tabIndex={-1}>Monitors</h1>
          <p className="secondary">Manage endpoint configurations.</p>
        </div>
        <button type="button" className="button button-primary" disabled={Boolean(blocked || editor)}
          onClick={(event) => { trigger.current = event.currentTarget; setNotice(null); setEditor({ kind: "create" }); }}>
          <Icon name="plus" /> New monitor
        </button>
      </div>

      {notice && <div className={`notice notice-${notice.kind}`}>
        <p role={notice.kind === "success" ? "status" : "alert"}>{notice.message}</p>
        {uncertain && <button type="button" className="button button-secondary" disabled={pending}
          onClick={() => void reconcile()}>{pending ? "Checking…" : "Check server data"}</button>}
      </div>}

      {editor && <section className="table-panel monitor-editor" aria-labelledby="monitor-editor-title">
        <h2 id="monitor-editor-title" ref={panelHeading} tabIndex={-1}>
          {editor.kind === "create" ? "Create monitor" : "Edit monitor"}
        </h2>
        {editor.kind === "create"
          ? <MonitorForm pending={pending} blocked={blocked} onCancel={closeEditor}
            onSave={(input) => write({ kind: "create", input })} />
          : <EditMonitor key={editor.id} id={editor.id} pending={pending} blocked={blocked}
            onCancel={closeEditor} onSave={async (input) => {
              if (Object.keys(input).length) return write({ kind: "update", id: editor.id, input, success: "Monitor updated." });
              setNotice({ kind: "warning", message: "Make a change before saving." });
            }} />}
      </section>}

      <section className="table-panel monitor-list" aria-label="Monitor list">
        <div className="monitor-filters">
          <div className="field"><label htmlFor="monitor-search">Search by name</label>
            <input id="monitor-search" type="search" maxLength={100} value={search} onChange={(event) => setSearch(event.target.value)} />
          </div>
          <div className="field"><label htmlFor="monitor-status-filter">Stored status</label>
            <select id="monitor-status-filter" value={query.status ?? ""} onChange={(event) => {
              const value = event.target.value;
              const status = value === "UP" || value === "DOWN" || value === "PENDING" ? value : undefined;
              setQuery((previous) => ({ ...previous, page: 1, status }));
            }}>
              <option value="">All statuses</option><option value="UP">Up</option>
              <option value="DOWN">Down</option><option value="PENDING">Not checked</option>
            </select>
          </div>
          <div className="field"><label htmlFor="monitor-activity-filter">Activity</label>
            <select id="monitor-activity-filter" value={query.isActive === undefined ? "" : String(query.isActive)} onChange={(event) => {
              const value = event.target.value;
              setQuery((previous) => ({ ...previous, page: 1, isActive: value === "" ? undefined : value === "true" }));
            }}>
              <option value="">All activity</option><option value="true">Enabled</option><option value="false">Disabled</option>
            </select>
          </div>
        </div>
        {list.state.status === "loading" && <p className="table-message" role="status">Loading monitors…</p>}
        {list.state.status === "error" && <div className="table-message">
          <p role="alert">Could not load monitors.</p>
          <button type="button" className="button button-secondary" onClick={list.retry}>Retry monitor list</button>
        </div>}
        {result && (result.rows.length
          ? <MonitorTable rows={result.rows} blocked={Boolean(blocked || editor)} onAction={rowAction} />
          : <p className="table-message" role="status">{filtered ? "No monitors match your filters." : "No monitors configured."}</p>)}
        {pagination && pagination.total > 0 && <nav className="monitor-pagination" aria-label="Monitor pagination">
          <p className="secondary" role="status">Page {pagination.page} of {pagination.totalPages} · {pagination.total} {pagination.total === 1 ? "monitor" : "monitors"}</p>
          <div className="section-actions">
            <button className="button button-secondary" type="button" disabled={pagination.page <= 1}
              onClick={() => changePage(pagination.page - 1)}>Previous</button>
            <button className="button button-secondary" type="button" disabled={pagination.page >= pagination.totalPages}
              onClick={() => changePage(pagination.page + 1)}>Next</button>
          </div>
        </nav>}
      </section>
      {confirmation && <DeleteMonitorDialog row={confirmation} busy={pending} onDismiss={closeConfirmation}
        onDelete={() => void write({ kind: "delete", id: confirmation.id })}
        onDisable={() => void toggle(confirmation)} />}
    </div>
  );
}

function EditMonitor({ id, pending, blocked, onSave, onCancel }: {
  id: string;
  pending: boolean;
  blocked: boolean;
  onSave: (value: Partial<MonitorFields>) => Promise<readonly (keyof MonitorFields)[] | undefined>;
  onCancel: () => void;
}) {
  const { getMonitor } = useAuth();
  const load = useCallback((signal: AbortSignal) => getMonitor(id, signal).catch((error: unknown) => {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }), [getMonitor, id]);
  const { state, retry } = useRequest(load);
  if (state.status === "success" && state.data) {
    const initial = state.data;
    return <MonitorForm initial={initial} pending={pending} blocked={blocked}
      onSave={(value) => onSave(changedFields(initial, value))} onCancel={onCancel} />;
  }
  return <div className="monitor-form">
    {state.status === "loading" ? <p role="status">Loading monitor configuration…</p>
      : <p role="alert">{state.status === "error" ? "Could not load the monitor configuration." : "This monitor is unavailable."}</p>}
    <div className="section-actions">
      {state.status === "error" && <button type="button" className="button button-secondary" onClick={retry}>Retry monitor</button>}
      <button type="button" className="button button-secondary" onClick={onCancel}>Cancel</button>
    </div>
  </div>;
}
