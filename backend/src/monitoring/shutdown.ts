import type { Clock, Report } from "./contracts";

interface Cleanup {
  stopWorker(): Promise<void>;
  closeHttp(): Promise<void>;
  forceHttp(): void;
  disconnect(): Promise<void>;
  report: Report;
}

function within(task: Promise<boolean>, clock: Clock, milliseconds: number): Promise<boolean> {
  return new Promise((resolve) => {
    const cancel = clock.schedule(() => resolve(false), milliseconds);
    void task.then((result) => { cancel(); resolve(result); });
  });
}

/** Resolves true when all cleanup finished within its budget. */
export function createShutdown(cleanup: Cleanup, clock: Clock): () => Promise<boolean> {
  let stopping: Promise<boolean> | undefined;
  return () => {
    stopping ??= Promise.resolve().then(async () => {
      // Stop admissions before asking the HTTP server to stop accepting traffic.
      const worker = Promise.resolve().then(() => cleanup.stopWorker());
      const http = Promise.resolve().then(() => cleanup.closeHttp());
      const drained = await within(
        Promise.allSettled([worker, http]).then((results) => results.every((result) => result.status === "fulfilled")),
        clock, 5000,
      );
      if (!drained) {
        cleanup.forceHttp();
        cleanup.report("SHUTDOWN_DEADLINE");
        return false;
      }
      const disconnected = await within(
        Promise.resolve().then(() => cleanup.disconnect()).then(() => true, () => false), clock, 2000,
      );
      if (!disconnected) cleanup.report("DISCONNECT_FAILED");
      return disconnected;
    });
    return stopping;
  };
}
