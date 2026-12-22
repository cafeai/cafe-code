import type { ThreadId } from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

/** Serialize lifecycle and native publication for a single Cafe thread.
 * Count waiters as well as holders so a waiting command cannot lose its lock. */
export function makeSessionLock() {
  const locks = new Map<ThreadId, { semaphore: Semaphore.Semaphore; users: number }>();
  const locked = <A, E, R>(id: ThreadId, effect: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const entry = locks.get(id) ?? { semaphore: Semaphore.makeUnsafe(1), users: 0 };
        locks.set(id, entry);
        entry.users++;
        return entry;
      }),
      ({ semaphore }) => semaphore.withPermits(1)(effect),
      (entry) =>
        Effect.sync(() => {
          entry.users--;
          if (entry.users === 0) locks.delete(id);
        }),
    );

  return locked;
}
