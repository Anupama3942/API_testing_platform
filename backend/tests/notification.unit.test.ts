import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { CheckSource, IncidentResolutionReason, NotificationEventType } from "@prisma/client";
import {
  buildNotificationCopy,
  buildNotificationProvenance,
} from "../src/services/notification.service";
import {
  listNotificationsQuerySchema,
  notificationParamsSchema,
  unreadCountQuerySchema,
} from "../src/validators/notification.validator";

test("buildNotificationCopy produces sanitized, provenance-distinct messages", () => {
  const liveOpen = buildNotificationCopy({
    eventType: NotificationEventType.INCIDENT_OPENED,
    source: CheckSource.LIVE,
    errorCode: "TIMEOUT",
  });
  assert.equal(liveOpen.title, "Incident opened");
  assert.match(liveOpen.message, /timeout/i);
  assert.doesNotMatch(liveOpen.message, /https?:\/\//i);

  const simOpen = buildNotificationCopy({
    eventType: NotificationEventType.INCIDENT_OPENED,
    source: CheckSource.SIMULATED,
    errorCode: "UNEXPECTED_STATUS",
  });
  assert.match(simOpen.title, /^Simulated:/);
  assert.match(simOpen.message, /not a real outage/i);

  const configReset = buildNotificationCopy({
    eventType: NotificationEventType.INCIDENT_RESOLVED,
    source: CheckSource.LIVE,
    errorCode: "TIMEOUT",
    resolutionReason: IncidentResolutionReason.CONFIG_RESET,
  });
  assert.equal(configReset.title, "Incident resolved");
  assert.match(configReset.message, /configuration change/i);

  const unknown = buildNotificationCopy({
    eventType: NotificationEventType.INCIDENT_OPENED,
    source: CheckSource.UNKNOWN,
    errorCode: "LEGACY_ERROR",
  });
  assert.match(unknown.title, /Legacy/i);
  assert.match(unknown.message, /redacted/i);
});

test("buildNotificationProvenance separates LIVE from SIMULATED and UNKNOWN without attestation", () => {
  const live = buildNotificationProvenance(CheckSource.LIVE);
  assert.equal(live.eligibleForLiveAlerts, true);
  assert.equal(live.attestationStatus, "UNATTESTED");
  assert.equal(live.provenanceClass, "LIVE_RECORDED");

  const sim = buildNotificationProvenance(CheckSource.SIMULATED);
  assert.equal(sim.eligibleForLiveAlerts, false);
  assert.equal(sim.attestationStatus, "UNATTESTED");
  assert.equal(sim.provenanceClass, "SIMULATED_FIXTURE");

  const unknown = buildNotificationProvenance(CheckSource.UNKNOWN);
  assert.equal(unknown.eligibleForLiveAlerts, false);
  assert.equal(unknown.attestationStatus, "UNATTESTED");
  assert.equal(unknown.provenanceClass, "UNKNOWN_LEGACY");
});

test("notification validators enforce strict bounds and reject unknown keys", () => {
  assert.deepEqual(listNotificationsQuerySchema.parse({}), { page: 1, limit: 20 });
  assert.deepEqual(
    listNotificationsQuerySchema.parse({
      source: "SIMULATED",
      eventType: "INCIDENT_OPENED",
      unreadOnly: "true",
      page: "2",
      limit: "10",
    }),
    {
      source: CheckSource.SIMULATED,
      eventType: NotificationEventType.INCIDENT_OPENED,
      unreadOnly: true,
      page: 2,
      limit: 10,
    },
  );
  assert.equal(listNotificationsQuerySchema.safeParse({ source: "ALL" }).success, false);
  assert.equal(listNotificationsQuerySchema.safeParse({ page: "500", limit: "100" }).success, false);
  assert.equal(listNotificationsQuerySchema.safeParse({ userId: randomUUID() }).success, false);
  assert.equal(listNotificationsQuerySchema.safeParse({ unreadOnly: "yes" }).success, false);
  assert.equal(unreadCountQuerySchema.safeParse({ source: "BAD" }).success, false);
  assert.equal(notificationParamsSchema.safeParse({ id: "not-a-uuid" }).success, false);
  assert.equal(notificationParamsSchema.safeParse({ id: randomUUID() }).success, true);
});
