/**
 * Runs at most `limit` jobs at once. A waiting job starts only while `ready` says so, which lets a
 * file that is out of sight wait. `pump` looks again after that answer changes.
 */
export function createQueue(limit: number) {
  let running = 0;
  const waiting = new Map<() => Promise<unknown>, () => boolean>();
  function pump() {
    for (const [job, ready] of waiting) {
      if (running >= limit) return;
      if (!ready()) continue;
      waiting.delete(job);
      running++;
      void job().finally(() => {
        running--;
        pump();
      });
    }
  }
  return {
    pump,
    /** Returns how to take the job back before it starts. */
    add(job: () => Promise<unknown>, ready: () => boolean): () => void {
      waiting.set(job, ready);
      pump();
      return () => {
        waiting.delete(job);
      };
    },
  };
}
