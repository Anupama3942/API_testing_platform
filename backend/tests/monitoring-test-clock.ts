import { systemClock } from "../src/monitoring/contracts";
import type { Clock } from "../src/monitoring/contracts";

export function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

export async function waitForEvent<T>(
  event: Promise<T>, description: string, milliseconds = 2000, clock: Clock = systemClock,
): Promise<T> {
  let cancel = () => {};
  try {
    const deadline = new Promise<never>((_resolve, reject) => {
      cancel = clock.schedule(() => reject(new Error(`Timed out waiting for ${description}`)), milliseconds);
    });
    return await Promise.race([event, deadline]);
  } finally {
    cancel();
  }
}

export class TestClock implements Clock {
  private elapsed = 0;
  private readonly timers = new Map<() => void, number>();
  constructor(private readonly epoch = 1_800_000_000_000) {}

  wallTime = () => this.epoch + this.elapsed;
  monotonicTime = () => this.elapsed;

  schedule(callback: () => void, milliseconds: number): () => void {
    this.timers.set(callback, this.elapsed + milliseconds);
    return () => { this.timers.delete(callback); };
  }

  advance(milliseconds: number): void {
    const until = this.elapsed + milliseconds;
    for (;;) {
      const next = [...this.timers].sort((left, right) => left[1] - right[1])[0];
      if (!next || next[1] > until) break;
      this.elapsed = next[1];
      this.timers.delete(next[0]);
      next[0]();
    }
    this.elapsed = until;
  }
}

export const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
