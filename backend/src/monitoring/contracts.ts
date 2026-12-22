export interface Clock {
  wallTime(): number;
  monotonicTime(): number;
  schedule(callback: () => void, milliseconds: number): () => void;
}

export const systemClock: Clock = {
  wallTime: Date.now,
  monotonicTime: () => performance.now(),
  schedule(callback, milliseconds) {
    const timer = setTimeout(callback, milliseconds);
    return () => clearTimeout(timer);
  },
};

export const MAX_GRANTS = 20;

export interface Candidate {
  id: string;
  userId: string;
  url: string;
  method: "GET" | "HEAD";
  interval: number;
  timeout: number;
  expectedStatus: number;
  updatedAt: Date;
  latestCheck: Date | null;
}

export type Fixture =
  | { kind: "response"; statusCode: number }
  | { kind: "network-failure" }
  | { kind: "timeout" };

export interface ControlledTransport {
  check(method: Candidate["method"], fixture: Fixture, signal: AbortSignal): Promise<number>;
}

export type CheckOutcome =
  | { status: "UP"; statusCode: number; responseTime: number; errorMessage: null }
  | { status: "DOWN"; statusCode: number; responseTime: number; errorMessage: "UNEXPECTED_STATUS" }
  | { status: "DOWN"; statusCode: null; responseTime: null; errorMessage: "TIMEOUT" | "NETWORK_FAILURE" };

export type Diagnostic = "DESTINATION_DENIED" | "SCAN_FAILED" | "CHECK_FAILED" |
  "STALE_RESULT" | "PERSISTENCE_UNCONFIRMED" | "WORKER_CONFIG_INVALID" | "SHUTDOWN_DEADLINE" | "DISCONNECT_FAILED";

export type Report = (category: Diagnostic) => void;
