import { CheckSource, CheckStatus } from "@prisma/client";
import type { SafeCheckErrorCode } from "./analytics.contracts";
import { sanitizeErrorCode } from "./analytics-math";
import {
  CONSECUTIVE_FAILURE_THRESHOLD,
  CONSECUTIVE_RECOVERY_THRESHOLD,
} from "./incident.contracts";
import type { IncidentProvenance } from "./incident.contracts";

const INCIDENT_COPY: Record<
  SafeCheckErrorCode | "DEFAULT",
  { title: string; description: string }
> = {
  UNEXPECTED_STATUS: {
    title: "Monitor returned unexpected HTTP status",
    description: "Consecutive checks reported an HTTP status code outside the expected configuration.",
  },
  REDIRECT_REFUSED: {
    title: "Monitor check refused redirect response",
    description: "Consecutive checks received a redirect response, which is treated as down for security.",
  },
  TIMEOUT: {
    title: "Monitor check timed out",
    description: "Consecutive checks exceeded the configured request timeout deadline.",
  },
  NETWORK_FAILURE: {
    title: "Monitor check failed to connect",
    description: "Consecutive checks encountered a sanitized network or response failure.",
  },
  LEGACY_ERROR: {
    title: "Legacy incident recorded",
    description: "Original diagnostic text is redacted to avoid exposing sensitive values.",
  },
  DEFAULT: {
    title: "Monitor check failures detected",
    description: "Consecutive checks reported failed outcomes.",
  },
};

export interface CheckRecordSnapshot {
  id: string;
  status: CheckStatus;
  source: CheckSource;
  errorMessage: string | null;
  checkedAt: Date;
}

export interface OpenIncidentSnapshot {
  id: string;
  startedAt: Date;
  lastFailedAt: Date | null;
  openedByCheckId: string | null;
  lastCheckId: string | null;
  failureCount: number;
  errorCode: string | null;
}

export type IncidentTransitionDecision =
  | { action: "NOOP" }
  | {
      action: "OPEN";
      startedAt: Date;
      lastFailedAt: Date;
      openedByCheckId: string;
      lastCheckId: string;
      failureCount: number;
      errorCode: SafeCheckErrorCode | null;
      title: string;
      description: string;
    }
  | {
      action: "UPDATE_OPEN";
      incidentId: string;
      lastFailedAt: Date;
      lastCheckId: string;
      failureCount: number;
      errorCode: SafeCheckErrorCode | null;
      title: string;
      description: string;
    }
  | {
      action: "RESOLVE";
      incidentId: string;
      resolvedAt: Date;
      resolvedByCheckId: string;
      resolutionReason: "RECOVERED_BY_CHECK";
    };

export function buildIncidentCopy(errorCode: SafeCheckErrorCode | null): {
  title: string;
  description: string;
} {
  if (!errorCode) return INCIDENT_COPY.DEFAULT;
  return INCIDENT_COPY[errorCode] ?? INCIDENT_COPY.DEFAULT;
}

/**
 * Replaces untrusted legacy UNKNOWN incident free text with fixed safe templates
 * so URLs, tokens, or raw error strings can never leak through incident endpoints.
 */
export function sanitizeIncidentDisplayText(input: {
  source: CheckSource;
  errorCode: SafeCheckErrorCode | null;
  title: string;
  description: string | null;
}): { title: string; description: string | null } {
  if (input.source === CheckSource.UNKNOWN) {
    return INCIDENT_COPY.LEGACY_ERROR;
  }
  const copy = buildIncidentCopy(input.errorCode);
  return { title: copy.title, description: copy.description };
}

export function computeIncidentDurationSeconds(
  startedAt: Date,
  resolvedAt: Date | null,
): number | null {
  if (!resolvedAt) return null;
  const elapsedMs = resolvedAt.getTime() - startedAt.getTime();
  if (!Number.isFinite(elapsedMs) || elapsedMs < 0) return null;
  return Math.round(elapsedMs / 1000);
}

export function buildIncidentProvenanceMetadata(source: CheckSource): IncidentProvenance {
  if (source === CheckSource.LIVE) {
    return {
      source,
      provenanceClass: "LIVE_RECORDED",
      eligibleForLiveIncidents: true,
      attestationStatus: "UNATTESTED",
      disclaimer:
        "Incidents derived strictly from source=LIVE checks. Reflects recorded observations only; does not independently attest external outages, continuous uptime, or SLA compliance.",
    };
  }
  if (source === CheckSource.SIMULATED) {
    return {
      source,
      provenanceClass: "SIMULATED_FIXTURE",
      eligibleForLiveIncidents: false,
      attestationStatus: "UNATTESTED",
      disclaimer:
        "Simulated fixture incidents only. SIMULATED checks never open or resolve LIVE incidents and do not represent real availability.",
    };
  }
  return {
    source,
    provenanceClass: "UNKNOWN_LEGACY",
    eligibleForLiveIncidents: false,
    attestationStatus: "UNATTESTED",
    disclaimer:
      "Legacy incidents with unknown provenance. Excluded from LIVE incident state and free-text details are redacted.",
  };
}

/**
 * Pure, deterministic incident transition evaluator.
 * - Opens an incident after 2 consecutive qualifying DOWN checks for the same (monitor, source).
 * - Resolves an OPEN incident after 2 consecutive qualifying UP checks for the same (monitor, source).
 * - Ignores UNKNOWN checks, stale checks, duplicate checks, and checks predating configResetAt.
 */
export function decideIncidentTransition(input: {
  currentCheck: CheckRecordSnapshot;
  recentChecks: readonly CheckRecordSnapshot[];
  openIncident: OpenIncidentSnapshot | null;
  configResetAt: Date | null;
  latestResolvedAt: Date | null;
}): IncidentTransitionDecision {
  const { currentCheck, openIncident, configResetAt, latestResolvedAt } = input;

  if (currentCheck.source === CheckSource.UNKNOWN) {
    return { action: "NOOP" };
  }

  // Filter strictly to checks matching the source and strictly after any config reset boundary.
  const qualifying = input.recentChecks.filter((check) => {
    if (check.source !== currentCheck.source) return false;
    if (configResetAt && check.checkedAt.getTime() <= configResetAt.getTime()) return false;
    return true;
  });

  if (qualifying.length === 0 || qualifying[0].id !== currentCheck.id) {
    return { action: "NOOP" };
  }

  const errorCode = sanitizeErrorCode(currentCheck.errorMessage);
  const copy = buildIncidentCopy(errorCode);

  if (openIncident) {
    // Reject duplicate check IDs and stale checks older than current incident bounds.
    if (
      currentCheck.id === openIncident.openedByCheckId ||
      currentCheck.id === openIncident.lastCheckId
    ) {
      return { action: "NOOP" };
    }
    if (currentCheck.checkedAt.getTime() < openIncident.startedAt.getTime()) {
      return { action: "NOOP" };
    }
    if (
      openIncident.lastFailedAt &&
      currentCheck.checkedAt.getTime() < openIncident.lastFailedAt.getTime()
    ) {
      return { action: "NOOP" };
    }

    if (currentCheck.status === CheckStatus.DOWN) {
      return {
        action: "UPDATE_OPEN",
        incidentId: openIncident.id,
        lastFailedAt: currentCheck.checkedAt,
        lastCheckId: currentCheck.id,
        failureCount: openIncident.failureCount + 1,
        errorCode,
        title: copy.title,
        description: copy.description,
      };
    }

    // Require 2 consecutive qualifying UP checks (after the incident started) to resolve.
    const upStreak = qualifying.slice(0, CONSECUTIVE_RECOVERY_THRESHOLD);
    if (
      upStreak.length === CONSECUTIVE_RECOVERY_THRESHOLD &&
      upStreak.every(
        (check) =>
          check.status === CheckStatus.UP &&
          check.checkedAt.getTime() >= openIncident.startedAt.getTime(),
      ) &&
      upStreak[0].id !== upStreak[1].id
    ) {
      return {
        action: "RESOLVE",
        incidentId: openIncident.id,
        resolvedAt: currentCheck.checkedAt,
        resolvedByCheckId: currentCheck.id,
        resolutionReason: "RECOVERED_BY_CHECK",
      };
    }

    return { action: "NOOP" };
  }

  // No OPEN incident: only consecutive DOWN checks strictly after the last resolved incident qualify.
  if (currentCheck.status !== CheckStatus.DOWN) {
    return { action: "NOOP" };
  }

  const sinceResolution = latestResolvedAt
    ? qualifying.filter((check) => check.checkedAt.getTime() > latestResolvedAt.getTime())
    : qualifying;

  const downStreak = sinceResolution.slice(0, CONSECUTIVE_FAILURE_THRESHOLD);
  if (
    downStreak.length === CONSECUTIVE_FAILURE_THRESHOLD &&
    downStreak.every((check) => check.status === CheckStatus.DOWN) &&
    downStreak[0].id !== downStreak[1].id
  ) {
    const oldest = downStreak[downStreak.length - 1];
    return {
      action: "OPEN",
      startedAt: oldest.checkedAt,
      lastFailedAt: currentCheck.checkedAt,
      openedByCheckId: oldest.id,
      lastCheckId: currentCheck.id,
      failureCount: CONSECUTIVE_FAILURE_THRESHOLD,
      errorCode,
      title: copy.title,
      description: copy.description,
    };
  }

  return { action: "NOOP" };
}
