import { useEffect, useId, useRef, useState } from "react";
import type { FormEvent } from "react";
import type { MonitorFields } from "../../api/contracts";
import { defaultMonitor, fieldMessages, monitorDraft, validateMonitor } from "./monitorValidation";
import type { FieldErrors, MonitorDraft } from "./monitorValidation";

const numberFields = [
  { name: "interval", label: "Interval (seconds)", min: 60, max: 3600 },
  { name: "timeout", label: "Timeout (milliseconds)", min: 1000, max: 30000 },
  { name: "expectedStatus", label: "Expected HTTP status", min: 200, max: 599 },
] as const;

export default function MonitorForm({ initial, pending, blocked, onCancel, onSave }: {
  initial?: MonitorFields;
  pending: boolean;
  blocked: boolean;
  onCancel: () => void;
  onSave: (value: MonitorFields) => Promise<readonly (keyof MonitorFields)[] | undefined>;
}) {
  const [draft, setDraft] = useState(() => initial ? monitorDraft(initial) : defaultMonitor);
  const [errors, setErrors] = useState<FieldErrors>({});
  const form = useRef<HTMLFormElement>(null);
  const focusField = useRef<string | undefined>(undefined);
  const id = useId();

  useEffect(() => {
    if (pending || !focusField.current) return;
    const field = form.current?.elements.namedItem(focusField.current);
    if (field instanceof HTMLElement) field.focus();
    focusField.current = undefined;
  }, [errors, pending]);

  function change<Field extends keyof MonitorDraft>(field: Field, value: MonitorDraft[Field]) {
    setDraft((previous) => ({ ...previous, [field]: value }));
    setErrors((previous) => ({ ...previous, [field]: undefined }));
  }

  function showErrors(next: FieldErrors) {
    focusField.current = Object.keys(next)[0];
    setErrors(next);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || blocked) return;
    const result = validateMonitor(draft);
    if (!result.value) return showErrors(result.errors);
    setErrors({});
    const serverFields = await onSave(result.value);
    if (!serverFields?.length) return;
    const next: FieldErrors = {};
    for (const key of serverFields) next[key] = fieldMessages[key];
    showErrors(next);
  }

  function fieldProps(field: keyof MonitorDraft) {
    return {
      id: `${id}-${field}`, name: field, "aria-invalid": !!errors[field],
      "aria-describedby": errors[field] ? `${id}-${field}-error` : undefined,
    };
  }

  function fieldError(field: keyof MonitorDraft) {
    return errors[field] && <p className="field-error" id={`${id}-${field}-error`}>{errors[field]}</p>;
  }

  return (
    <form className="monitor-form" ref={form} noValidate aria-busy={pending} onSubmit={(event) => void submit(event)}>
      <fieldset disabled={pending}>
        <div className="field">
          <label htmlFor={`${id}-name`}>Name</label>
          <input {...fieldProps("name")} value={draft.name} required onChange={(e) => change("name", e.target.value)} />
          {fieldError("name")}
        </div>
        <div className="field">
          <label htmlFor={`${id}-url`}>Destination URL</label>
          <input {...fieldProps("url")} type="url" autoComplete="off" spellCheck={false} required value={draft.url}
            aria-describedby={errors.url ? `${id}-url-error ${id}-permission` : `${id}-permission`}
            onChange={(e) => change("url", e.target.value)} />
          <p className="secondary" id={`${id}-permission`}>Configure endpoints you own or have explicit permission to monitor.</p>
          {fieldError("url")}
        </div>
        <div className="monitor-form-grid">
          <div className="field">
            <label htmlFor={`${id}-method`}>HTTP method</label>
            <select {...fieldProps("method")} value={draft.method}
              onChange={(e) => change("method", e.target.value === "HEAD" ? "HEAD" : "GET")}>
              <option>GET</option><option>HEAD</option>
            </select>
            {fieldError("method")}
          </div>
          {numberFields.map(({ name, label, min, max }) => (
            <div className="field" key={name}>
              <label htmlFor={`${id}-${name}`}>{label}</label>
              <input {...fieldProps(name)} type="number" step="1" min={min} max={max} required value={draft[name]}
                onChange={(e) => change(name, e.target.value)} />
              {fieldError(name)}
            </div>
          ))}
        </div>
        <label className="monitor-checkbox">
          <input {...fieldProps("isActive")} type="checkbox" checked={draft.isActive}
            onChange={(e) => change("isActive", e.target.checked)} /> Enabled
        </label>
        {fieldError("isActive")}
      </fieldset>
      <div className="section-actions">
        <button type="submit" className="button button-primary" disabled={pending || blocked}>
          {pending ? "Saving…" : initial ? "Save changes" : "Create monitor"}
        </button>
        <button type="button" className="button button-secondary" onClick={onCancel} disabled={pending}>Cancel</button>
      </div>
    </form>
  );
}
