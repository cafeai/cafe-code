import { useCallback, useRef, useState } from "react";

/**
 * Per-key busy state, so a second click cannot start a second command for the
 * same row, account or chat while the first is unresolved.
 *
 * The ref is the synchronous admission guard; the state only re-renders the
 * affected buttons. Do not admit work from inside a state updater instead:
 * React may defer an updater until the next render when the component already
 * has pending work. The command is then skipped, and the late updater marks the
 * key busy with nothing left to clear it.
 */
export function useBusyKeys<Key extends string>() {
  const pendingRef = useRef(new Set<Key>());
  const [busyKeys, setBusyKeys] = useState<ReadonlySet<Key>>(() => new Set());
  const run = useCallback(async (key: Key, action: () => Promise<void>) => {
    if (pendingRef.current.has(key)) return;
    pendingRef.current.add(key);
    setBusyKeys(new Set(pendingRef.current));
    try {
      await action();
    } finally {
      pendingRef.current.delete(key);
      setBusyKeys(new Set(pendingRef.current));
    }
  }, []);
  return { busyKeys, run };
}
