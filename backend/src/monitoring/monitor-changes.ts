/** Serializes short database sections for one monitor within the API process. */
export class MonitorChanges {
  private readonly tails = new Map<string, Promise<void>>();
  private readonly checks = new Map<string, Set<AbortController>>();

  async exclusive<T>(id: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(id) ?? Promise.resolve();
    let unlock!: () => void;
    const tail = new Promise<void>((resolve) => { unlock = resolve; });
    this.tails.set(id, tail);
    await previous;
    try {
      return await operation();
    } finally {
      unlock();
      if (this.tails.get(id) === tail) this.tails.delete(id);
    }
  }

  track(id: string, controller: AbortController): () => void {
    const active = this.checks.get(id) ?? new Set<AbortController>();
    active.add(controller);
    this.checks.set(id, active);
    return () => {
      active.delete(controller);
      if (active.size === 0) this.checks.delete(id);
    };
  }

  invalidate(id: string): void {
    for (const controller of this.checks.get(id) ?? []) controller.abort();
  }
}

export const monitorChanges = new MonitorChanges();
