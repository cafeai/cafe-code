import type { StorageAction, StorageActionResult, StorageOverview } from "@cafecode/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  readQuickStorage,
  storageHealth,
  type StorageBridge,
  type StorageHealth,
  type StorageScan,
} from "./storageOverview";

type Snapshot = { overview: StorageOverview; health: StorageHealth };

// Native review IDs are document-scoped and short lived. Keep this UI state
// in the mounted page only, outside query persistence, URLs and chat stores.
// A single synchronous gate also covers double clicks before React commits.
export function useStorageReview(bridge: StorageBridge | undefined) {
  const active = useRef<object | null>(null);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [busy, setBusy] = useState<StorageScan | "action" | null>(null);
  const [result, setResult] = useState<StorageActionResult | null>(null);
  const [scanFailed, setScanFailed] = useState(false);
  const [expired, setExpired] = useState(false);

  const scan = useCallback(
    async (mode: StorageScan) => {
      if (active.current || !bridge?.getStorageOverview) return;
      const owner = {};
      active.current = owner;
      setBusy(mode);
      setResult(null);
      setScanFailed(false);
      // File scans replace the native inventory. Even a failed refresh may
      // have invalidated the old IDs. The old readout remains visible only.
      setExpired(true);
      try {
        const overview = await (mode === "quick"
          ? readQuickStorage(bridge)
          : bridge.getStorageOverview({ scan: mode }));
        if (active.current !== owner) return;
        if (!overview || overview.scan !== mode) {
          setScanFailed(true);
          return;
        }
        setSnapshot({ overview, health: storageHealth(overview) });
        setExpired(false);
      } catch {
        if (active.current === owner) setScanFailed(true);
      } finally {
        if (active.current === owner) {
          active.current = null;
          setBusy(null);
        }
      }
    },
    [bridge],
  );

  useEffect(() => {
    setSnapshot(null);
    setBusy(null);
    setResult(null);
    setScanFailed(false);
    void scan("quick");
    return () => {
      // Ignore a late reply after closing Settings or replacing the bridge.
      active.current = null;
    };
  }, [scan]);

  const apply = async (action: StorageAction) => {
    if (
      active.current ||
      expired ||
      !bridge?.applyStorageAction ||
      !action.reviewId ||
      action.reviewId !== snapshot?.overview.reviewId
    )
      return;
    const owner = {};
    active.current = owner;
    setBusy("action");
    setResult(null);
    try {
      // This only requests native review. The desktop independently checks
      // the current owner and asks for approval before making a change.
      const reply = await bridge.applyStorageAction(action);
      if (active.current !== owner) return;
      if (action.kind !== "reveal" || reply.status !== "done") setResult(reply);
      setExpired(action.kind !== "reveal" || reply.status === "stale");
    } catch {
      if (active.current !== owner) return;
      // Never replay an action whose result may have been lost.
      setExpired(true);
      setResult({ status: "failed", count: 0, bytes: 0 });
    } finally {
      if (active.current === owner) {
        active.current = null;
        setBusy(null);
      }
    }
  };

  return {
    snapshot,
    scan,
    busy,
    apply,
    scanFailed,
    result,
    disabled: !bridge?.applyStorageAction || !snapshot?.overview.reviewId || !!busy || expired,
  };
}
