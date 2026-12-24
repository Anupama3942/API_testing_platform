import { DestinationDenied } from "./contracts";
import type { CheckOutcome, CheckTransport, Clock, ControlledTransport, DispatchExecution } from "./contracts";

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

interface CheckOptions<T> {
  method: "GET" | "HEAD";
  expectedStatus: number;
  timeout: number;
  target: T;
  dispatch?: DispatchExecution;
}

export async function runCheck<T>(
  transport: CheckTransport<T>, clock: Clock, options: CheckOptions<T>, cancellation: AbortSignal,
): Promise<CheckOutcome | null> {
  if (cancellation.aborted) return null;
  const deadline = new AbortController();
  const signal = AbortSignal.any([deadline.signal, cancellation]);
  const start = clock.monotonicTime();
  const cancelDeadline = clock.schedule(() => deadline.abort(), options.timeout);
  const timeout: CheckOutcome = { status: "DOWN", statusCode: null, responseTime: null, errorMessage: "TIMEOUT" };
  const enforceDeadline = () => {
    if (clock.monotonicTime() - start >= options.timeout) deadline.abort();
    signal.throwIfAborted();
  };
  try {
    enforceDeadline();
    const response = await transport.check(options.method, options.target, signal, {
      enforceDeadline, dispatch: options.dispatch,
    });
    if (cancellation.aborted) return null;
    const elapsed = Math.max(0, clock.monotonicTime() - start);
    if (deadline.signal.aborted || elapsed >= options.timeout) return timeout;
    const statusCode = typeof response === "number" ? response : response.statusCode;
    if (!Number.isInteger(statusCode) || statusCode < 200 || statusCode > 599) throw new Error("Invalid check response");
    const responseTime = Math.round(elapsed);
    if (typeof response !== "number") {
      return { status: "DOWN", statusCode, responseTime, errorMessage: "REDIRECT_REFUSED" };
    }
    return statusCode === options.expectedStatus
      ? { status: "UP", statusCode, responseTime, errorMessage: null }
      : { status: "DOWN", statusCode, responseTime, errorMessage: "UNEXPECTED_STATUS" };
  } catch (error) {
    if (cancellation.aborted) return null;
    if (error instanceof DestinationDenied) throw error;
    return deadline.signal.aborted || clock.monotonicTime() - start >= options.timeout
      ? timeout
      : { status: "DOWN", statusCode: null, responseTime: null, errorMessage: "NETWORK_FAILURE" };
  } finally {
    cancelDeadline();
  }
}
