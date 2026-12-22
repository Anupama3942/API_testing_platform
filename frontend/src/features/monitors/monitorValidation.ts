import { monitorFieldNames } from "../../api/contracts";
import type { MonitorFields } from "../../api/contracts";

export interface MonitorDraft {
  name: string;
  url: string;
  method: MonitorFields["method"];
  interval: string;
  timeout: string;
  expectedStatus: string;
  isActive: boolean;
}

export const defaultMonitor: MonitorDraft = {
  name: "", url: "", method: "GET", interval: "60", timeout: "5000", expectedStatus: "200", isActive: true,
};

export const fieldMessages = {
  name: "Enter a name of 2–100 characters.",
  url: "Enter an absolute HTTP or HTTPS URL without credentials, spaces, or backslashes.",
  method: "Choose GET or HEAD.",
  interval: "Enter a whole number from 60 to 3600 seconds.",
  timeout: "Enter a whole number from 1000 to 30000 milliseconds.",
  expectedStatus: "Enter a whole number from 200 to 599.",
  isActive: "Choose whether the monitor is enabled.",
};

type Field = keyof MonitorDraft;
export type FieldErrors = Partial<Record<Field, string>>;

function validUrl(value: string) {
  const authority = /^https?:\/\/([^/?#]+)/i.exec(value)?.[1];
  if (value.length > 2048 || !authority || authority.includes("@") || /[\s\\]/u.test(value) ||
      Array.from(value).some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)) return false;
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password;
  } catch {
    return false;
  }
}

function readInteger(value: string, min: number, max: number) {
  if (!value.trim()) return null;
  const result = Number(value);
  return Number.isInteger(result) && result >= min && result <= max ? result : null;
}

export function validateMonitor(draft: MonitorDraft): { errors: FieldErrors; value?: MonitorFields } {
  const { method, isActive } = draft;
  const name = draft.name.trim();
  const url = draft.url.trim();
  const interval = readInteger(draft.interval, 60, 3600);
  const timeout = readInteger(draft.timeout, 1000, 30000);
  const expectedStatus = readInteger(draft.expectedStatus, 200, 599);
  const errors: FieldErrors = {};
  if (name.length < 2 || name.length > 100 || name.includes("\0")) errors.name = fieldMessages.name;
  if (!validUrl(url)) errors.url = fieldMessages.url;
  if (method !== "GET" && method !== "HEAD") errors.method = fieldMessages.method;
  if (typeof isActive !== "boolean") errors.isActive = fieldMessages.isActive;
  if (interval === null) errors.interval = fieldMessages.interval;
  if (timeout === null) errors.timeout = fieldMessages.timeout;
  if (expectedStatus === null) errors.expectedStatus = fieldMessages.expectedStatus;
  if (Object.keys(errors).length || interval === null || timeout === null || expectedStatus === null) return { errors };
  return { errors, value: { name, url, method, interval, timeout, expectedStatus, isActive } };
}

export function monitorDraft(value: MonitorFields): MonitorDraft {
  return {
    name: value.name, url: value.url, method: value.method, isActive: value.isActive,
    interval: String(value.interval), timeout: String(value.timeout), expectedStatus: String(value.expectedStatus),
  };
}

export function changedFields(current: MonitorFields, next: MonitorFields): Partial<MonitorFields> {
  const patch: Partial<MonitorFields> = {};
  for (const field of monitorFieldNames) {
    if (current[field] !== next[field]) Object.assign(patch, { [field]: next[field] });
  }
  return patch;
}
