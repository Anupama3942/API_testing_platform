import type { Clock, Report } from "./contracts";

interface Cleanup {
  stopMutations(): void;
  stopWorker(): Promise<void>;
  closeHttp(): Promise<void>;
  confirmTransactions(): Promise<boolean>;
  forceHttp(): void;
  disconnect(): Promise<void>;
  report: Report;
}

function within(task: Promise<boolean>, clock: Clock, milliseconds: number): Promise<boolean | undefined> {
  return new Promise((resolve) => {
    const cancel = clock.schedule(() => resolve(undefined), milliseconds);
    void task.then(
      (result) => { cancel(); resolve(result); },
      () => { cancel(); resolve(false); },
    );
  });
}

/** Resolves true when all cleanup finished within its budget. */
export function createShutdown(cleanup: Cleanup, clock: Clock): () => Promise<boolean> {
  let stopping: Promise<boolean> | undefined;
  return () => {
    stopping ??= Promise.resolve().then(async () => {
      // Stop admissions before asking the HTTP server to stop accepting traffic.
      cleanup.stopMutations();
      const worker = Promise.resolve().then(() => cleanup.stopWorker());
      const http = Promise.resolve().then(() => cleanup.closeHttp());
      const drained = await within(
        Promise.allSettled([worker, http]).then((results) => {
          if (results.some((result) => result.status === "rejected")) return false;
          return cleanup.confirmTransactions();
        }),
        clock, 5000,
      );
      if (!drained) {
        cleanup.forceHttp();
        if (drained === undefined) cleanup.report("SHUTDOWN_DEADLINE");
        cleanup.report("SHUTDOWN_UNCONFIRMED");
        return false;
      }
      const disconnected = await within(
        Promise.resolve().then(() => cleanup.disconnect()).then(() => true, () => false), clock, 2000,
      );
      if (!disconnected) cleanup.report("DISCONNECT_FAILED");
      return disconnected === true;
    });
    return stopping;
  };
}
