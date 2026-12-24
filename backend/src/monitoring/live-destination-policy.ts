import { BlockList, isIP, SocketAddress } from "node:net";
import { z } from "zod";
import { MAX_GRANTS } from "./contracts";
import type { DispatchTarget } from "./contracts";
import { grantFields } from "./destination-policy";
import type { DestinationPolicy } from "./destination-policy";

export const MAX_LIVE_ADDRESSES = 16;
export const LIVE_TIMEOUT_MS = 5_000;

// Conservatively deny IANA special-purpose space and Azure's platform virtual IP.
const blocked = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.31.196.0", 24], ["192.52.193.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16],
  ["192.175.48.0", 24], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24],
  ["224.0.0.0", 4], ["240.0.0.0", 4], ["168.63.129.16", 32],
] as const) blocked.addSubnet(network, prefix, "ipv4");
for (const [network, prefix] of [
  ["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["2620:4f:8000::", 48], ["3fff::", 20],
] as const) blocked.addSubnet(network, prefix, "ipv6");
const globalUnicast = new BlockList();
globalUnicast.addSubnet("2000::", 3, "ipv6");

export function publicAddress(value: string): string | null {
  if (value.includes("%")) return null;
  const version = isIP(value);
  if (version === 4) return blocked.check(value, "ipv4") ? null : value;
  if (version !== 6 || !globalUnicast.check(value, "ipv6") || blocked.check(value, "ipv6")) return null;
  return new SocketAddress({ address: value, family: "ipv6" }).address;
}

function endpointUrl(value: string): URL | null {
  if (/[^\x21-\x7e]|[\\@#?%]/.test(value)) return null;
  try {
    const url = new URL(value);
    const dnsName = /^(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+[a-z](?:[a-z\d-]{0,61}[a-z\d])?$/;
    const specialName = /(?:^|\.)(?:localhost|local|internal|test|invalid|example|onion|arpa)$/;
    return url.href === value && url.protocol === "https:" && !url.port && !url.username && !url.password &&
      !isIP(url.hostname) && url.hostname.length <= 253 && dnsName.test(url.hostname) && !specialName.test(url.hostname) &&
      /^\/[a-z\d._~/-]*$/i.test(url.pathname) && !url.pathname.includes("//") ? url : null;
  } catch {
    return null;
  }
}

export type LiveTarget = DispatchTarget;
interface LiveEndpoint {
  readonly hostname: string;
  readonly path: string;
  readonly addresses: readonly string[];
}

export interface LivePolicy extends DestinationPolicy<LiveTarget> {
  authorize(target: LiveTarget): LiveEndpoint | null;
}

const liveGrant = z.strictObject({
  ...grantFields,
  addresses: z.array(z.string().max(45)).min(1).max(MAX_LIVE_ADDRESSES),
});

export function readLivePolicy(environment: NodeJS.ProcessEnv): LivePolicy | null {
  // An operator must also install the default-deny egress policy outside the process.
  if (environment.MONITORING_LIVE_EGRESS !== "restricted" ||
      Object.entries(environment).some(([name, value]) =>
        !!value && (/^(?:HTTP|HTTPS|ALL)_PROXY$/i.test(name) ||
          (name === "NODE_USE_ENV_PROXY" && value !== "0") ||
          (name === "NODE_TLS_REJECT_UNAUTHORIZED" && value === "0") ||
          (name === "NODE_OPTIONS" && value.includes("--use-env-proxy"))))) return null;
  const input = environment.MONITORING_LIVE_GRANTS_JSON ?? "";
  if (input.length > 80_000) return null;
  let value: unknown;
  try { value = JSON.parse(input); }
  catch { return null; }
  const parsed = z.array(liveGrant).min(1).max(MAX_GRANTS).safeParse(value);
  if (!parsed.success) return null;

  const grants = new Map<string, { userId: string; url: string; method: LiveTarget["method"]; endpoint: LiveEndpoint }>();
  for (const grant of parsed.data) {
    const url = endpointUrl(grant.url);
    if (!url || grants.has(grant.monitorId)) return null;
    const addresses: string[] = [];
    for (const raw of grant.addresses) {
      const address = publicAddress(raw);
      if (!address || addresses.includes(address)) return null;
      addresses.push(address);
    }
    const endpoint = Object.freeze({ hostname: url.hostname, path: url.pathname, addresses: Object.freeze(addresses) });
    grants.set(grant.monitorId, { userId: grant.userId, url: grant.url, method: grant.method, endpoint });
  }
  function authorize({ id, userId, url, method }: LiveTarget): LiveEndpoint | null {
    const grant = grants.get(id);
    if (!grant || grant.userId !== userId || grant.url !== url || grant.method !== method) return null;
    return grant.endpoint;
  }
  return {
    monitorIds: Object.freeze([...grants.keys()]),
    authorize,
    approve({ id, userId, url, method }) {
      const target = { id, userId, url, method };
      const endpoint = authorize(target);
      return endpoint ? { destination: endpoint.hostname, target } : null;
    },
  };
}
