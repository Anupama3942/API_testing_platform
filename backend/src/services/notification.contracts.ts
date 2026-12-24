import type {
  CheckSource,
  IncidentStatus,
  NotificationEventType,
} from "@prisma/client";
import type {
  AnalyticsMonitorProjection,
  CheckProvenanceClass,
  PaginationMeta,
  ProvenanceAttestationStatus,
  ProvenanceCounts,
  SafeCheckErrorCode,
} from "./analytics.contracts";

export const NOTIFICATION_PAGINATION = {
  defaultPage: 1,
  defaultLimit: 20,
  maxPage: 500,
  maxLimit: 100,
  maxOffset: 10_000,
} as const;

export interface NotificationProvenance {
  source: CheckSource;
  provenanceClass: CheckProvenanceClass;
  eligibleForLiveAlerts: boolean;
  attestationStatus: ProvenanceAttestationStatus;
  disclaimer: string;
}

export interface NotificationIncidentSummary {
  id: string;
  status: IncidentStatus;
  errorCode: SafeCheckErrorCode | null;
  startedAt: string;
  resolvedAt: string | null;
  monitor: AnalyticsMonitorProjection;
}

export interface NotificationItem {
  id: string;
  incidentId: string;
  eventType: NotificationEventType;
  source: CheckSource;
  provenance: NotificationProvenance;
  title: string;
  message: string;
  isRead: boolean;
  readAt: string | null;
  createdAt: string;
  incident: NotificationIncidentSummary;
}

export interface NotificationUnreadData {
  unreadCount: number;
  unreadBySource: ProvenanceCounts;
}

export interface NotificationListData extends NotificationUnreadData {
  notifications: NotificationItem[];
  pagination: PaginationMeta;
}
