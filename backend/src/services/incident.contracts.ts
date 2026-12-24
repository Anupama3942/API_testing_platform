import type {
  CheckSource,
  IncidentResolutionReason,
  IncidentStatus,
} from "@prisma/client";
import type {
  AnalyticsMonitorProjection,
  CheckProvenanceClass,
  PaginationMeta,
  ProvenanceAttestationStatus,
  ProvenanceCounts,
  SafeCheckErrorCode,
} from "./analytics.contracts";

export const CONSECUTIVE_FAILURE_THRESHOLD = 2;
export const CONSECUTIVE_RECOVERY_THRESHOLD = 2;

export const INCIDENT_PAGINATION = {
  defaultPage: 1,
  defaultLimit: 20,
  maxPage: 500,
  maxLimit: 100,
  maxOffset: 10_000,
} as const;

export interface IncidentProvenance {
  source: CheckSource;
  provenanceClass: CheckProvenanceClass;
  eligibleForLiveIncidents: boolean;
  attestationStatus: ProvenanceAttestationStatus;
  disclaimer: string;
}

export interface IncidentCounts {
  open: number;
  resolved: number;
  total: number;
}

export interface IncidentItem {
  id: string;
  monitorId: string;
  monitor: AnalyticsMonitorProjection;
  source: CheckSource;
  status: IncidentStatus;
  errorCode: SafeCheckErrorCode | null;
  title: string;
  description: string | null;
  failureCount: number;
  startedAt: string;
  lastFailedAt: string | null;
  resolvedAt: string | null;
  durationSeconds: number | null;
  resolutionReason: IncidentResolutionReason | null;
  openedByCheckId: string | null;
  lastCheckId: string | null;
  resolvedByCheckId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface IncidentListData {
  provenance: IncidentProvenance;
  counts: IncidentCounts;
  provenanceCounts: ProvenanceCounts;
  incidents: IncidentItem[];
  pagination: PaginationMeta;
}

export interface IncidentDetailData {
  provenance: IncidentProvenance;
  incident: IncidentItem;
}
