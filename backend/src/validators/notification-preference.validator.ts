import { z } from "zod";

export const updateNotificationPreferencesSchema = z
  .strictObject({
    incidentOpenedEnabled: z.boolean().optional(),
    incidentResolvedEnabled: z.boolean().optional(),
  })
  .refine(
    (value) =>
      value.incidentOpenedEnabled !== undefined ||
      value.incidentResolvedEnabled !== undefined,
    {
      message: "At least one preference field is required",
    },
  );

export type UpdateNotificationPreferencesInput = z.infer<
  typeof updateNotificationPreferencesSchema
>;
