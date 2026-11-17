/**
 * Runs tasks that share a key one after another, in arrival order; tasks under
 * different keys run side by side. Keeps one agent turn per conversation.
 */
export class KeyedQueue {
  private readonly tails = new Map<string, Promise<void>>();

  /** `queued` is true when the task has to wait behind another one. */
  run<T>(key: string, task: () => Promise<T>): { queued: boolean; result: Promise<T> } {
    const prev = this.tails.get(key);
    // The async wrapper turns a throw before the task's first await into a rejection.
    const start = async (): Promise<T> => task();
    const result = prev ? prev.then(task) : start();
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    this.tails.set(key, tail);
    void tail.then(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key);
    });
    return { queued: prev !== undefined, result };
  }
}
