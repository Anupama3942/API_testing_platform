import assert from "node:assert/strict";
import { test } from "node:test";
import { updateNotificationPreferencesSchema } from "../src/validators/notification-preference.validator";

test("updateNotificationPreferencesSchema accepts single or both boolean flags", () => {
  assert.deepEqual(
    updateNotificationPreferencesSchema.parse({ incidentOpenedEnabled: false }),
    { incidentOpenedEnabled: false },
  );
  assert.deepEqual(
    updateNotificationPreferencesSchema.parse({ incidentResolvedEnabled: true }),
    { incidentResolvedEnabled: true },
  );
  assert.deepEqual(
    updateNotificationPreferencesSchema.parse({
      incidentOpenedEnabled: false,
      incidentResolvedEnabled: true,
    }),
    { incidentOpenedEnabled: false, incidentResolvedEnabled: true },
  );
});

test("updateNotificationPreferencesSchema rejects empty, unknown, and non-boolean inputs", () => {
  for (const invalid of [
    {},
    { userId: "11111111-1111-4111-8111-111111111111", incidentOpenedEnabled: false },
    { incidentOpenedEnabled: true, extra: true },
    { incidentOpenedEnabled: "false" },
    { incidentResolvedEnabled: 0 },
    { incidentOpenedEnabled: null },
    { incidentResolvedEnabled: [] },
    [],
    "invalid",
    null,
  ]) {
    assert.equal(updateNotificationPreferencesSchema.safeParse(invalid).success, false);
  }
});
