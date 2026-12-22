import { useEffect, useState } from "react";

type RequestResult<T> = { status: "success"; data: T } | { status: "error" };
type Loader<T> = (signal: AbortSignal) => Promise<T>;

export function useRequest<T>(load: Loader<T>) {
  const [attempt, setAttempt] = useState(0);
  const [settled, setSettled] = useState<{
    load: Loader<T>;
    attempt: number;
    result: RequestResult<T>;
  } | null>(null);

  useEffect(() => {
    const controller = new AbortController();

    async function check() {
      let result: RequestResult<T>;

      try {
        result = { status: "success", data: await load(controller.signal) };
      } catch {
        result = { status: "error" };
      }

      // Cleanup cancels obsolete requests without showing an error for them.
      if (!controller.signal.aborted) {
        setSettled({ load, attempt, result });
      }
    }

    void check();
    return () => controller.abort();
  }, [load, attempt]);

  const state: RequestResult<T> | { status: "loading" } =
    settled?.load === load && settled.attempt === attempt
    ? settled.result
    : { status: "loading" };

  return { state, retry: () => setAttempt((previous) => previous + 1) };
}
