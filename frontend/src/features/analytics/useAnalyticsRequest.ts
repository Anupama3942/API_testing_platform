import { useCallback, useEffect, useState } from "react";

type RequestResult<T> =
  | { status: "success"; data: T }
  | { status: "error"; error: unknown };

type Loader<T> = (signal: AbortSignal) => Promise<T>;

/**
 * Mirrors `useRequest` cancellation and stale-response guards while keeping the
 * underlying error so analytics views can distinguish 404 and 503 responses.
 */
export function useAnalyticsRequest<T>(load: Loader<T> | null) {
  const [attempt, setAttempt] = useState(0);
  const [settled, setSettled] = useState<{
    load: Loader<T>;
    attempt: number;
    result: RequestResult<T>;
  } | null>(null);

  useEffect(() => {
    if (!load) return;
    const controller = new AbortController();

    async function run() {
      let result: RequestResult<T>;
      try {
        result = { status: "success", data: await load!(controller.signal) };
      } catch (error: unknown) {
        result = { status: "error", error };
      }
      if (!controller.signal.aborted) {
        setSettled({ load: load!, attempt, result });
      }
    }

    void run();
    return () => controller.abort();
  }, [load, attempt]);

  const state: RequestResult<T> | { status: "loading" } | { status: "idle" } =
    load === null
      ? { status: "idle" }
      : settled?.load === load && settled.attempt === attempt
        ? settled.result
        : { status: "loading" };

  const retry = useCallback(() => {
    setAttempt((previous) => previous + 1);
  }, []);

  return { state, retry };
}
