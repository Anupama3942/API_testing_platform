import { useEffect, useState } from "react";

type HealthResult<T> = { status: "success"; data: T } | { status: "error" };
type HealthState<T> = HealthResult<T> | { status: "loading" };

export function useHealthCheck<T>(url: string) {
  const [attempt, setAttempt] = useState(0);
  const [settled, setSettled] = useState<{
    url: string;
    attempt: number;
    result: HealthResult<T>;
  } | null>(null);

  useEffect(() => {
    const controller = new AbortController();

    async function check() {
      let result: HealthResult<T>;

      try {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]);
        const response = await fetch(url, { signal });

        if (!response.ok) {
          throw new Error("Health check failed");
        }

        const data: T = await response.json();
        result = { status: "success", data };
      } catch {
        result = { status: "error" };
      }

      // Cleanup cancels obsolete requests without showing an error for them.
      if (!controller.signal.aborted) {
        setSettled({ url, attempt, result });
      }
    }

    void check();
    return () => controller.abort();
  }, [url, attempt]);

  const state: HealthState<T> = settled?.url === url && settled.attempt === attempt
    ? settled.result
    : { status: "loading" };

  return { state, retry: () => setAttempt((previous) => previous + 1) };
}
