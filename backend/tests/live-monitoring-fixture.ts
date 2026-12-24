import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { ClientRequest, IncomingMessage } from "node:http";
import type { RequestOptions } from "node:https";
import type { ConnectionOptions, TLSSocket } from "node:tls";
import type { createLiveTransport } from "../src/monitoring/live-transport";
import { deferred } from "./monitoring-test-clock";

export const fixtureAddress = "93.184.215.14";

export function liveFixture(options: {
  answers?: string[]; dnsFailure?: boolean; blockedDns?: boolean; peer?: string; port?: number;
  certificate?: boolean; offline?: boolean; status?: number; malformed?: boolean; stall?: boolean;
  beforeDns?: (signal: AbortSignal) => Promise<void>;
  beforeTls?: () => Promise<void>;
  beforeSend?: () => Promise<void>;
  beforeHeaders?: () => Promise<void>;
} = {}) {
  const sockets: ConnectionOptions[] = [];
  const requests: RequestOptions[] = [];
  const requested = deferred<void>();
  const resolving = deferred<void>();
  const connecting = deferred<void>();
  const closed = deferred<void>();
  let closures = 0;
  let bodiesDiscarded = 0;
  const network: NonNullable<Parameters<typeof createLiveTransport>[1]> = {
    async resolve(hostname, signal) {
      assert.equal(hostname, "api.fixture.example.org");
      resolving.resolve();
      await options.beforeDns?.(signal);
      if (options.blockedDns) {
        await new Promise<void>((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
      }
      if (options.dnsFailure) throw new Error("sensitive resolver detail");
      return options.answers ?? [fixtureAddress];
    },
    connect(settings) {
      sockets.push(settings);
      let destroyed = false;
      const socket = Object.assign(new EventEmitter(), {
        remoteAddress: options.peer ?? settings.host,
        remotePort: options.port ?? 443,
        authorized: options.certificate ?? true,
        alpnProtocol: "http/1.1",
        destroy() {
          if (destroyed) return;
          destroyed = true;
          queueMicrotask(() => { closures++; socket.emit("close"); closed.resolve(); });
        },
      });
      queueMicrotask(() => {
        if (options.offline) socket.emit("error", new Error("sensitive socket details"));
        else {
          socket.emit("connect");
          connecting.resolve();
          void Promise.resolve().then(options.beforeTls).then(
            () => { if (!destroyed) socket.emit("secureConnect"); },
            (error: unknown) => { if (!destroyed) socket.emit("error", error); },
          );
        }
      });
      return socket as unknown as TLSSocket;
    },
    request(settings, respond) {
      requests.push(settings);
      const socket = (settings.createConnection as unknown as () => TLSSocket)();
      const req = Object.assign(new EventEmitter(), {
        destroy: () => socket.destroy(),
        end() {
          requested.resolve();
          void Promise.resolve().then(options.beforeSend).then(async () => {
            req.emit("finish");
            if (options.stall) return;
            await options.beforeHeaders?.();
            respond({
              statusCode: options.malformed ? 700 : options.status ?? 204,
              headers: { location: "https://redirect.fixture.example.org/", "set-cookie": ["fixture-only"] },
              destroy: () => { bodiesDiscarded++; socket.destroy(); },
            } as unknown as IncomingMessage);
          }).catch((error: unknown) => req.emit("error", error));
        },
      });
      socket.once("close", () => req.emit("close"));
      return req as unknown as ClientRequest;
    },
  };
  return { network, sockets, requests, requested, resolving, connecting, closed, get closures() { return closures; },
    get bodiesDiscarded() { return bodiesDiscarded; } };
}
