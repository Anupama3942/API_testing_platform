import { z } from "zod";
import { MAX_GRANTS } from "./contracts";
import type { Candidate, Fixture } from "./contracts";

export const grantFields = {
  monitorId: z.uuid().transform((value) => value.toLowerCase()),
  userId: z.uuid().transform((value) => value.toLowerCase()),
  url: z.string().max(2048),
  method: z.enum(["GET", "HEAD"]),
};

const grantSchema = z.strictObject({
  ...grantFields,
  fixture: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("response"), statusCode: z.number().int().min(200).max(599) }),
    z.strictObject({ kind: z.literal("network-failure") }),
    z.strictObject({ kind: z.literal("timeout") }),
  ]),
});

// This phase recognizes reserved synthetic names only and performs no DNS resolution.
function fixtureUrl(value: string): URL | null {
  if (/[\s\\#?]/u.test(value) || Array.from(value).some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) return null;
  try {
    const url = new URL(value);
    return url.href === value && url.protocol === "https:" && !url.port && !url.username && !url.password &&
      url.hostname.length <= 253 && /^(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+test$/.test(url.hostname) ? url : null;
  } catch {
    return null;
  }
}

export interface Approval<T = Fixture> {
  destination: string;
  target: T;
}

export interface DestinationPolicy<T = Fixture> {
  readonly monitorIds: readonly string[];
  approve(candidate: Candidate): Approval<T> | null;
}

export function readDestinationPolicy(input: string): DestinationPolicy | null {
  let value: unknown;
  try { value = JSON.parse(input); }
  catch { return null; }

  const parsed = z.array(grantSchema).min(1).max(MAX_GRANTS).safeParse(value);
  if (!parsed.success) return null;

  const grants = new Map<string, z.infer<typeof grantSchema> & { destination: string }>();
  for (const grant of parsed.data) {
    const url = fixtureUrl(grant.url);
    if (!url || grants.has(grant.monitorId)) return null;
    grants.set(grant.monitorId, { ...grant, destination: url.origin });
  }

  return {
    monitorIds: Object.freeze([...grants.keys()]),
    approve(candidate) {
      const grant = grants.get(candidate.id);
      if (grant?.userId !== candidate.userId || grant.url !== candidate.url || grant.method !== candidate.method) return null;
      return { destination: grant.destination, target: { ...grant.fixture } };
    },
  };
}
