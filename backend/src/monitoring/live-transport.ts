import { Resolver } from "node:dns/promises";
import { request } from "node:https";
import type { RequestOptions } from "node:https";
import type { ClientRequest, IncomingMessage } from "node:http";
import { connect } from "node:tls";
import type { ConnectionOptions, TLSSocket } from "node:tls";
import { DestinationDenied } from "./contracts";
import type { CheckResponse, CheckTransport } from "./contracts";
import { MAX_LIVE_ADDRESSES, publicAddress } from "./live-destination-policy";
import type { LivePolicy, LiveTarget } from "./live-destination-policy";

export interface LiveNetwork {
  resolve(hostname: string, signal: AbortSignal): Promise<readonly string[]>;
  connect(options: ConnectionOptions): TLSSocket;
  request(options: RequestOptions, onResponse: (response: IncomingMessage) => void): ClientRequest;
}

const directNetwork: LiveNetwork = { resolve: resolveAddresses, connect, request };

async function resolveAddresses(hostname: string, signal: AbortSignal): Promise<string[]> {
  signal.throwIfAborted();
  const resolver = new Resolver({ timeout: 1000, tries: 1 });
  const cancel = () => resolver.cancel();
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const absolute = hostname + ".";
    const answers = await Promise.allSettled([resolver.resolve4(absolute), resolver.resolve6(absolute)]);
    signal.throwIfAborted();
    return answers.flatMap((answer) => {
      if (answer.status === "fulfilled") return answer.value;
      if ((answer.reason as NodeJS.ErrnoException | undefined)?.code === "ENODATA") return [];
      throw new DestinationDenied();
    });
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

function peerMatches(socket: TLSSocket, address: string): boolean {
  return socket.remotePort === 443 && publicAddress(socket.remoteAddress ?? "") === address;
}

function verifyTls(socket: TLSSocket, address: string, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    let connected = false;
    socket.once("connect", () => {
      connected = peerMatches(socket, address);
      if (!connected) reject(new DestinationDenied());
    });
    socket.once("secureConnect", () => {
      if (signal.aborted) reject(signal.reason);
      else if (!connected || !peerMatches(socket, address) || socket.authorized !== true ||
          (socket.alpnProtocol && socket.alpnProtocol !== "http/1.1")) reject(new DestinationDenied());
      else resolve();
    });
    const fail = () => reject(signal.aborted ? signal.reason :
      connected ? new DestinationDenied() : new Error("NETWORK_FAILURE"));
    socket.on("error", fail);
    socket.once("close", fail);
  });
}

function beginRequest(network: LiveNetwork, options: RequestOptions) {
  let markSent!: () => void;
  let failSend!: (error: unknown) => void;
  const sent = new Promise<void>((resolve, reject) => { markSent = resolve; failSend = reject; });
  const headers = new Promise<CheckResponse>((resolve, reject) => {
    const fail = () => {
      const error = new Error("NETWORK_FAILURE");
      failSend(error);
      reject(error);
    };
    const req = network.request(options, (response) => {
      const statusCode = response.statusCode;
      if (statusCode === undefined || !Number.isInteger(statusCode) || statusCode < 200 || statusCode > 599) {
        fail();
      } else {
        resolve(statusCode >= 300 && statusCode < 400 ? { statusCode, redirectRefused: true } : statusCode);
      }
      response.destroy();
    });
    req.once("finish", markSent);
    req.on("error", fail);
    req.once("close", fail);
    req.once("information", () => { fail(); req.destroy(); });
    req.once("upgrade", (_response, socket) => { fail(); socket.destroy(); });
    req.end();
  });
  // The database has already acknowledged authorization. A request can fail before its local write finishes.
  void headers.catch(failSend);
  return { sent, headers };
}

export function createLiveTransport(policy: LivePolicy, network: LiveNetwork = directNetwork): CheckTransport<LiveTarget> {
  return {
    async check(method, target, signal, execution) {
      const endpoint = policy.authorize(target);
      if (!endpoint || target.method !== method || !execution?.dispatch) throw new DestinationDenied();
      const { enforceDeadline, dispatch } = execution;
      enforceDeadline();
      let answers: readonly string[];
      try { answers = await network.resolve(endpoint.hostname, signal); }
      catch {
        enforceDeadline();
        throw new DestinationDenied();
      }
      enforceDeadline();
      if (!answers.length || answers.length > MAX_LIVE_ADDRESSES) throw new DestinationDenied();
      const resolved: string[] = [];
      for (const answer of answers) {
        const address = publicAddress(answer);
        if (!address || !endpoint.addresses.includes(address)) throw new DestinationDenied();
        resolved.push(address);
      }

      // Connect directly to one verified address. Use the authorized hostname for SNI and certificate checks.
      enforceDeadline();
      const address = resolved[0];
      const socket = network.connect({
        host: address, port: 443,
        servername: endpoint.hostname, rejectUnauthorized: true, minVersion: "TLSv1.2",
        ALPNProtocols: ["http/1.1"],
      });
      const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
      const abort = () => { socket.destroy(); };
      signal.addEventListener("abort", abort, { once: true });
      try {
        const secure = verifyTls(socket, address, signal);
        if (signal.aborted) abort();
        await secure;
        enforceDeadline();
        const scope = { attemptId: dispatch.attemptId, target, grant: endpoint };
        try {
          if (policy.authorize(target) !== endpoint || socket.destroyed) throw new DestinationDenied();
          const permit = await dispatch.authorize(scope, signal);
          enforceDeadline();
          if (policy.authorize(target) !== endpoint || socket.destroyed || !peerMatches(socket, address)) {
            throw new DestinationDenied();
          }
          // Consume and submit in the same turn, after the database transaction has settled.
          permit.consume(scope);
        } catch {
          throw new DestinationDenied();
        }
        const pending = beginRequest(network, {
          hostname: endpoint.hostname, port: 443, path: endpoint.path, method,
          agent: false, createConnection: () => socket, signal, maxHeaderSize: 8192, insecureHTTPParser: false,
          headers: { Host: endpoint.hostname, Connection: "close" },
        });
        try { await pending.sent; }
        catch { throw new DestinationDenied(); }
        return await pending.headers;
      } finally {
        signal.removeEventListener("abort", abort);
        socket.destroy();
        await closed;
      }
    },
  };
}
