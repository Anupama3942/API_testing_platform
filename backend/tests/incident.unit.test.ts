import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { CheckSource, CheckStatus } from "@prisma/client";
import {
  buildIncidentProvenanceMetadata,
  computeIncidentDurationSeconds,
  decideIncidentTransition,
  sanitizeIncidentDisplayText,
} from "../src/services/incident-lifecycle";
import type { CheckRecordSnapshot } from "../src/services/incident-lifecycle";
import {
  incidentParamsSchema,
  listIncidentsQuerySchema,
} from "../src/validators/incident.validator";

const t0 = new Date("2026-12-24T10:00:00.000Z");
const at = (seconds: number) => new Date(t0.getTime() + seconds * 1000);

function check(
  status: CheckStatus,
  offsetSeconds: number,
  source: CheckSource = CheckSource.LIVE,
  errorMessage: string | null = status === CheckStatus.DOWN ? "TIMEOUT" : null,
  id = randomUUID(),
): CheckRecordSnapshot {
  return { id, status, source, errorMessage, checkedAt: at(offsetSeconds) };
}

test("single transient DOWN check does not open an incident", () => {
  const d1 = check(CheckStatus.DOWN, 60);
  const up0 = check(CheckStatus.UP, 0);
  const decision = decideIncidentTransition({
    currentCheck: d1,
    recentChecks: [d1, up0],
    openIncident: null,
    configResetAt: null,
    latestResolvedAt: null,
  });
  assert.deepEqual(decision, { action: "NOOP" });
});

test("two consecutive qualifying DOWN checks open one incident", () => {
  const d1 = check(CheckStatus.DOWN, 0, CheckSource.LIVE, "TIMEOUT");
  const d2 = check(CheckStatus.DOWN, 60, CheckSource.LIVE, "UNEXPECTED_STATUS");
  const decision = decideIncidentTransition({
    currentCheck: d2,
    recentChecks: [d2, d1],
    openIncident: null,
    configResetAt: null,
    latestResolvedAt: null,
  });
  assert.equal(decision.action, "OPEN");
  if (decision.action === "OPEN") {
    assert.equal(decision.startedAt.getTime(), d1.checkedAt.getTime());
    assert.equal(decision.lastFailedAt.getTime(), d2.checkedAt.getTime());
    assert.equal(decision.openedByCheckId, d1.id);
    assert.equal(decision.lastCheckId, d2.id);
    assert.equal(decision.failureCount, 2);
    assert.equal(decision.errorCode, "UNEXPECTED_STATUS");
  }
});

test("subsequent DOWN increments OPEN incident; one UP keeps it OPEN; two UPs resolve it", () => {
  const d1 = check(CheckStatus.DOWN, 0);
  const d2 = check(CheckStatus.DOWN, 60);
  const open = {
    id: randomUUID(),
    startedAt: d1.checkedAt,
    lastFailedAt: d2.checkedAt,
    openedByCheckId: d1.id,
    lastCheckId: d2.id,
    failureCount: 2,
    errorCode: "TIMEOUT",
  };

  const d3 = check(CheckStatus.DOWN, 120, CheckSource.LIVE, "NETWORK_FAILURE");
  const update = decideIncidentTransition({
    currentCheck: d3,
    recentChecks: [d3, d2],
    openIncident: open,
    configResetAt: null,
    latestResolvedAt: null,
  });
  assert.equal(update.action, "UPDATE_OPEN");
  if (update.action === "UPDATE_OPEN") {
    assert.equal(update.failureCount, 3);
    assert.equal(update.errorCode, "NETWORK_FAILURE");
  }

  const u1 = check(CheckStatus.UP, 180);
  const stayOpen = decideIncidentTransition({
    currentCheck: u1,
    recentChecks: [u1, d3],
    openIncident: { ...open, lastFailedAt: d3.checkedAt, lastCheckId: d3.id, failureCount: 3 },
    configResetAt: null,
    latestResolvedAt: null,
  });
  assert.deepEqual(stayOpen, { action: "NOOP" });

  const u2 = check(CheckStatus.UP, 240);
  const resolve = decideIncidentTransition({
    currentCheck: u2,
    recentChecks: [u2, u1],
    openIncident: { ...open, lastFailedAt: d3.checkedAt, lastCheckId: d3.id, failureCount: 3 },
    configResetAt: null,
    latestResolvedAt: null,
  });
  assert.deepEqual(resolve, {
    action: "RESOLVE",
    incidentId: open.id,
    resolvedAt: u2.checkedAt,
    resolvedByCheckId: u2.id,
    resolutionReason: "RECOVERED_BY_CHECK",
  });
});

test("duplicate, stale, UNKNOWN, and pre-config-reset checks produce NOOP", () => {
  const d1 = check(CheckStatus.DOWN, 0);
  const d2 = check(CheckStatus.DOWN, 60);
  const open = {
    id: randomUUID(),
    startedAt: d1.checkedAt,
    lastFailedAt: d2.checkedAt,
    openedByCheckId: d1.id,
    lastCheckId: d2.id,
    failureCount: 2,
    errorCode: "TIMEOUT",
  };

  // Duplicate check ID
  assert.deepEqual(
    decideIncidentTransition({
      currentCheck: d2,
      recentChecks: [d2, d1],
      openIncident: open,
      configResetAt: null,
      latestResolvedAt: null,
    }),
    { action: "NOOP" },
  );

  // Stale check (newer check exists at recentChecks[0])
  const stale = check(CheckStatus.DOWN, 30);
  assert.deepEqual(
    decideIncidentTransition({
      currentCheck: stale,
      recentChecks: [d2, stale],
      openIncident: open,
      configResetAt: null,
      latestResolvedAt: null,
    }),
    { action: "NOOP" },
  );

  // UNKNOWN source ignored
  const uDown1 = check(CheckStatus.DOWN, 0, CheckSource.UNKNOWN);
  const uDown2 = check(CheckStatus.DOWN, 60, CheckSource.UNKNOWN);
  assert.deepEqual(
    decideIncidentTransition({
      currentCheck: uDown2,
      recentChecks: [uDown2, uDown1],
      openIncident: null,
      configResetAt: null,
      latestResolvedAt: null,
    }),
    { action: "NOOP" },
  );

  // Config reset between d1 and d2 breaks streak
  assert.deepEqual(
    decideIncidentTransition({
      currentCheck: d2,
      recentChecks: [d2, d1],
      openIncident: null,
      configResetAt: at(30),
      latestResolvedAt: null,
    }),
    { action: "NOOP" },
  );

  // Prior resolved incident boundary prevents reusing pre-resolution DOWN
  assert.deepEqual(
    decideIncidentTransition({
      currentCheck: d2,
      recentChecks: [d2, d1],
      openIncident: null,
      configResetAt: null,
      latestResolvedAt: at(30),
    }),
    { action: "NOOP" },
  );
});

test("provenance isolation, legacy redaction, duration math, and strict query validation", () => {
  const sim = check(CheckStatus.DOWN, 0, CheckSource.SIMULATED);
  const live = check(CheckStatus.DOWN, 60, CheckSource.LIVE);
  assert.deepEqual(
    decideIncidentTransition({
      currentCheck: live,
      recentChecks: [live, sim],
      openIncident: null,
      configResetAt: null,
      latestResolvedAt: null,
    }),
    { action: "NOOP" },
  );

  const redacted = sanitizeIncidentDisplayText({
    source: CheckSource.UNKNOWN,
    errorCode: "LEGACY_ERROR",
    title: "Failed https://secret.internal?token=abc",
    description: "Bearer super-secret",
  });
  assert.ok(!redacted.title.includes("secret.internal"));
  assert.ok(!(redacted.description ?? "").includes("super-secret"));

  assert.equal(computeIncidentDurationSeconds(t0, null), null);
  assert.equal(computeIncidentDurationSeconds(t0, at(125)), 125);
  assert.equal(computeIncidentDurationSeconds(at(125), t0), null);

  assert.equal(buildIncidentProvenanceMetadata(CheckSource.LIVE).attestationStatus, "UNATTESTED");
  assert.equal(buildIncidentProvenanceMetadata(CheckSource.LIVE).eligibleForLiveIncidents, true);
  assert.equal(buildIncidentProvenanceMetadata(CheckSource.SIMULATED).eligibleForLiveIncidents, false);
  assert.equal(buildIncidentProvenanceMetadata(CheckSource.UNKNOWN).eligibleForLiveIncidents, false);

  const parsed = listIncidentsQuerySchema.parse({});
  assert.deepEqual(parsed, { source: CheckSource.LIVE, page: 1, limit: 20 });
  assert.equal(listIncidentsQuerySchema.safeParse({ source: "ALL" }).success, false);
  assert.equal(listIncidentsQuerySchema.safeParse({ page: "500", limit: "100" }).success, false);
  assert.equal(listIncidentsQuerySchema.safeParse({ userId: randomUUID() }).success, false);
  assert.equal(incidentParamsSchema.safeParse({ id: "not-a-uuid" }).success, false);
});
