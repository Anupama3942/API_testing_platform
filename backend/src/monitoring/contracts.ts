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

export type CheckResponse = number | { statusCode: number; redirectRefused: true };

export type DispatchTarget = Pick<Candidate, "id" | "userId" | "url" | "method">;

export interface DispatchScope {
  attemptId: string;
  target: DispatchTarget;
  grant: object;
}

export interface DispatchPermit {
  consume(scope: DispatchScope): void;
}

export interface DispatchExecution {
  attemptId: string;
  authorize(scope: DispatchScope, signal: AbortSignal): Promise<DispatchPermit>;
}

export interface CheckExecution {
  enforceDeadline(): void;
  dispatch?: DispatchExecution;
}

export interface CheckTransport<T> {
  check(method: Candidate["method"], target: T, signal: AbortSignal, execution?: CheckExecution): Promise<CheckResponse>;
}

export type ControlledTransport = CheckTransport<Fixture>;

export class DestinationDenied extends Error {
  constructor() { super("DESTINATION_DENIED"); }
}

export type CheckOutcome =
  | { status: "UP"; statusCode: number; responseTime: number; errorMessage: null }
  | { status: "DOWN"; statusCode: number; responseTime: number; errorMessage: "UNEXPECTED_STATUS" | "REDIRECT_REFUSED" }
  | { status: "DOWN"; statusCode: null; responseTime: null; errorMessage: "TIMEOUT" | "NETWORK_FAILURE" };

export type Diagnostic = "DESTINATION_DENIED" | "SCAN_FAILED" | "CHECK_FAILED" |
  "STALE_RESULT" | "PERSISTENCE_UNCONFIRMED" | "SHUTDOWN_DEADLINE" | "SHUTDOWN_UNCONFIRMED" | "DISCONNECT_FAILED";

export type Report = (category: Diagnostic) => void;
