import type { CheckOutcome, Clock, ControlledTransport, Fixture } from "./contracts";

// The runtime transport only receives a canned fixture and HTTP method.
export const simulatedTransport: ControlledTransport = {
  async check(_method, fixture, signal) {
    signal.throwIfAborted();
    if (fixture.kind === "response") return fixture.statusCode;
    if (fixture.kind === "network-failure") throw new Error("Simulated transport failure");
    return new Promise<number>((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  },
};

interface CheckOptions {
  method: "GET" | "HEAD";
  expectedStatus: number;
  timeout: number;
  fixture: Fixture;
}

export async function runCheck(
  transport: ControlledTransport, clock: Clock, options: CheckOptions, cancellation: AbortSignal,
): Promise<CheckOutcome | null> {
  if (cancellation.aborted) return null;
  const deadline = new AbortController();
  const signal = AbortSignal.any([deadline.signal, cancellation]);
  const start = clock.monotonicTime();
  const cancelDeadline = clock.schedule(() => deadline.abort(), options.timeout);
  const timeout: CheckOutcome = { status: "DOWN", statusCode: null, responseTime: null, errorMessage: "TIMEOUT" };
  try {
    signal.throwIfAborted();
    const statusCode = await transport.check(options.method, options.fixture, signal);
    if (cancellation.aborted) return null;
    const elapsed = Math.max(0, clock.monotonicTime() - start);
    if (deadline.signal.aborted || elapsed >= options.timeout) return timeout;
    if (!Number.isInteger(statusCode) || statusCode < 200 || statusCode > 599) throw new Error("Invalid fixture response");
    const responseTime = Math.round(elapsed);
    return statusCode === options.expectedStatus
      ? { status: "UP", statusCode, responseTime, errorMessage: null }
      : { status: "DOWN", statusCode, responseTime, errorMessage: "UNEXPECTED_STATUS" };
  } catch {
    if (cancellation.aborted) return null;
    return deadline.signal.aborted || clock.monotonicTime() - start >= options.timeout
      ? timeout
      : { status: "DOWN", statusCode: null, responseTime: null, errorMessage: "NETWORK_FAILURE" };
  } finally {
    cancelDeadline();
  }
}
