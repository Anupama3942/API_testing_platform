import { useLayoutEffect, useRef } from "react";
import type { MonitorRow } from "../../api/contracts";

export default function DeleteMonitorDialog({ row, busy, onDismiss, onDelete, onDisable }: {
  row: MonitorRow;
  busy: boolean;
  onDismiss: () => void;
  onDelete: () => void;
  onDisable: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);

  // Close as part of unmount so the page can restore focus in its layout effect.
  useLayoutEffect(() => {
    const element = dialog.current;
    element?.showModal();
    cancel.current?.focus();
    return () => element?.close();
  }, []);

  return (
    <dialog className="delete-dialog" ref={dialog} role="alertdialog" aria-modal="true"
      aria-labelledby="delete-monitor-title" aria-describedby="delete-monitor-description" aria-busy={busy}
      onCancel={(event) => { event.preventDefault(); onDismiss(); }}
      onKeyDown={(event) => {
        if (event.key !== "Tab") return;
        const buttons = event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)");
        const first = buttons[0];
        const last = buttons[buttons.length - 1];
        const edge = event.shiftKey ? first : last;
        if (document.activeElement === edge) {
          event.preventDefault();
          (event.shiftKey ? last : first)?.focus();
        }
      }}>
      <h2 id="delete-monitor-title">Delete {row.name}?</h2>
      <p id="delete-monitor-description">Deletion permanently removes this monitor, its checks, and its incidents.
        Disabling the monitor retains its history.</p>
      {busy && <p role="status">Waiting for the server…</p>}
      <div className="section-actions">
        <button ref={cancel} type="button" className="button button-secondary" onClick={onDismiss}>
          {busy ? "Close" : "Cancel"}
        </button>
        {row.isActive && <button type="button" className="button button-secondary" disabled={busy}
          onClick={onDisable}>Disable instead</button>}
        <button type="button" className="button button-danger" disabled={busy} onClick={onDelete}>Delete monitor</button>
      </div>
    </dialog>
  );
}
