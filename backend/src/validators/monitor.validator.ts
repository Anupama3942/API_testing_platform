import { HttpMethod, MonitorStatus } from "@prisma/client";
import { z } from "zod";

const monitorUrl = z.string().trim().max(2048).refine((value) => {
  const authority = /^https?:\/\/([^/?#]+)/i.exec(value)?.[1];
  if (!authority || authority.includes("@") || /[\s\\\x00-\x1f\x7f]/u.test(value)) {
    return false;
  }

  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") &&
      !url.username && !url.password;
  } catch {
    return false;
  }
}, "URL must be an absolute HTTP or HTTPS URL without credentials");

const databaseText = z.string().trim().refine(
  (value) => !value.includes("\0"), "Text must not contain a null character"
);

const editableFields = {
  name: databaseText.min(2).max(100),
  url: monitorUrl,
  method: z.enum(HttpMethod),
  interval: z.number().int().min(60).max(3600),
  timeout: z.number().int().min(1000).max(30000),
  expectedStatus: z.number().int().min(200).max(599),
  isActive: z.boolean(),
};

export const createMonitorSchema = z.strictObject({
  ...editableFields,
  method: editableFields.method.default(HttpMethod.GET),
  interval: editableFields.interval.default(60),
  timeout: editableFields.timeout.default(5000),
  expectedStatus: editableFields.expectedStatus.default(200),
  isActive: editableFields.isActive.default(true),
});

export const updateMonitorSchema = z.strictObject(editableFields).partial().refine(
  (body) => Object.values(body).some((value) => value !== undefined),
  "Provide at least one editable field"
);

export const monitorParamsSchema = z.object({ id: z.uuid() });

const queryInteger = z.string().regex(/^\d+$/, "Expected a positive integer")
  .transform(Number);

export const listMonitorsSchema = z.strictObject({
  page: queryInteger.pipe(z.number().int().min(1)).default(1),
  limit: queryInteger.pipe(z.number().int().min(1).max(100)).default(10),
  search: databaseText.max(100).optional(),
  status: z.enum(MonitorStatus).optional(),
  isActive: z.enum(["true", "false"]).transform((value) => value === "true").optional(),
});

export type CreateMonitorInput = z.infer<typeof createMonitorSchema>;
export type UpdateMonitorInput = z.infer<typeof updateMonitorSchema>;
export type ListMonitorsInput = z.infer<typeof listMonitorsSchema>;
