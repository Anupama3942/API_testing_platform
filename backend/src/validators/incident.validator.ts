import { CheckSource, IncidentStatus } from "@prisma/client";
import { z } from "zod";
import { INCIDENT_PAGINATION } from "../services/incident.contracts";

const positiveCanonicalInt = z
  .string()
  .regex(/^[1-9]\d{0,5}$/, "Expected a positive integer")
  .transform(Number);

export const incidentParamsSchema = z.strictObject({
  id: z.uuid(),
});

export const listIncidentsQuerySchema = z
  .strictObject({
    source: z.enum(CheckSource).default(CheckSource.LIVE),
    status: z.enum(IncidentStatus).optional(),
    monitorId: z.uuid().optional(),
    page: positiveCanonicalInt
      .pipe(z.number().int().min(1).max(INCIDENT_PAGINATION.maxPage))
      .default(INCIDENT_PAGINATION.defaultPage),
    limit: positiveCanonicalInt
      .pipe(z.number().int().min(1).max(INCIDENT_PAGINATION.maxLimit))
      .default(INCIDENT_PAGINATION.defaultLimit),
  })
  .refine(
    (query) => (query.page - 1) * query.limit <= INCIDENT_PAGINATION.maxOffset,
    { path: ["page"], message: `Pagination offset must not exceed ${INCIDENT_PAGINATION.maxOffset}` },
  );

export type ListIncidentsQuery = z.infer<typeof listIncidentsQuerySchema>;
