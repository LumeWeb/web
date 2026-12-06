/**
 * A permit pool for destination commits.
 *
 * A commit holds a slab of shard buffers while it runs, so the limit is memory:
 * a caller that starts more work than there are permits waits for one. Nothing
 * is refused or dropped, and the order of waiting is the order of asking.
 */

/**
 * Runs work under the limit the caller supplies.
 *
 * The limit is read on every acquisition, so a caller may tighten or raise it
 * between commits.
 */
export function createWritePool(
  limit: () => number,
): <T>(work: () => Promise<T>) => Promise<T> {
  let running = 0;
  const waiting: (() => void)[] = [];
  return async function permit<T>(work: () => Promise<T>): Promise<T> {
    const raw = limit();
    // `running < NaN` is false for every caller, so a bad limit would park the
    // first permit forever instead of failing the call that supplied it.
    if (!Number.isFinite(raw))
      throw new Error(
        `A write pool limit must be a finite number, got ${String(raw)}`,
      );
    const permits = Math.max(1, Math.floor(raw));
    // The permit is taken before the wait: a caller that arrives while a waiter
    // is still resuming finds the permit held rather than free, so it waits its
    // turn.
    if (running < permits) running++;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      return await work();
    } finally {
      // The freed permit passes to the caller that asked first, still held: the
      // counter moves only when nobody is waiting for it.
      const next = waiting.shift();
      if (next) next();
      else running--;
    }
  };
}
