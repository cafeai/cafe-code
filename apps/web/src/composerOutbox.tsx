import {
  PROVIDER_SEND_TURN_MAX_TOTAL_ATTACHMENT_BYTES,
  type EnvironmentId,
  type ScopedThreadRef,
} from "@cafecode/contracts";
import {
  createContext,
  use,
  useLayoutEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { createChatPaneSharedValue } from "./chatPaneContext";

// Keep only volatile, prepared composer data. An authenticated window can
// leave the Desk for Settings without losing recovery, while pairing, logout,
// permanent deletion and explicit environment removal all retire ownership.
const MAX_ROWS = 64;
// Keep enough space for a full message of File references. The aggregate
// window bound still applies across concurrent chats and retry reservations.
const MAX_IMAGE_BYTES = PROVIDER_SEND_TURN_MAX_TOTAL_ATTACHMENT_BYTES;
interface Entry {
  readonly scope: ScopedThreadRef;
  readonly retire: () => void;
  readonly empty: () => boolean;
  mounted: number;
  retired: boolean;
}
export interface OutboxReservation {
  readonly scope: ScopedThreadRef;
  readonly imageBytes: number;
  readonly release: () => void;
  readonly settled: () => void;
  pending: boolean;
}

const sameScope = (a: ScopedThreadRef, b: ScopedThreadRef) =>
  a.environmentId === b.environmentId && a.threadId === b.threadId;

export function createComposerOutbox() {
  const reservations = new Set<OutboxReservation>();
  const entries = new Map<string, Entry>();
  const pending = (scope: ScopedThreadRef) =>
    [...reservations].some((row) => row.pending && sameScope(row.scope, scope));
  const prune = () => {
    for (const [key, entry] of entries) {
      if (!entry.mounted && entry.empty() && !pending(entry.scope)) {
        entry.retired = true;
        entries.delete(key);
      }
    }
  };
  return {
    entries,
    // Reserve before dispatch, never evict another user's unsent input to
    // make space after failure. A retry exchanges its own exact reservation.
    reserve(scope: ScopedThreadRef, imageBytes: number, replacing?: OutboxReservation) {
      if (!Number.isSafeInteger(imageBytes) || imageBytes < 0) return null;
      if (replacing && (!reservations.has(replacing) || !sameScope(scope, replacing.scope)))
        return null;
      const rows = [...reservations].filter((entry) => entry !== replacing);
      if (
        pending(scope) ||
        rows.length >= MAX_ROWS ||
        rows.reduce((sum, entry) => sum + entry.imageBytes, imageBytes) > MAX_IMAGE_BYTES
      )
        return null;
      const row: OutboxReservation = {
        scope,
        imageBytes,
        pending: true,
        release: () => {
          if (reservations.delete(row)) queueMicrotask(prune);
        },
        settled: () => {
          row.pending = false;
        },
      };
      reservations.add(row);
      return row;
    },
    prune,
    // Scope lifetime belongs to the registry, independent of Desk layout.
    // Let a synchronous React effect replay reclaim its exact entry first.
    mount(entry: Entry, standalone: boolean) {
      entry.mounted += 1;
      return () => {
        entry.mounted -= 1;
        queueMicrotask(() => {
          if (standalone && !entry.mounted && !entry.retired) {
            this.retire(entry.scope.environmentId, entry.scope.threadId);
          } else {
            prune();
          }
        });
      };
    },
    retire(environmentId?: EnvironmentId, threadId?: ScopedThreadRef["threadId"]) {
      const matches = (scope: ScopedThreadRef) =>
        (environmentId === undefined || scope.environmentId === environmentId) &&
        (threadId === undefined || scope.threadId === threadId);
      for (const row of reservations) if (matches(row.scope)) row.release();
      for (const [key, entry] of entries) {
        if (!matches(entry.scope)) continue;
        entries.delete(key);
        entry.retired = true;
        entry.retire();
      }
    },
  };
}

type Registry = ReturnType<typeof createComposerOutbox>;
const OutboxContext = createContext<Registry | null>(null);
const windows = new Set<Registry>();

export function retireComposerOutbox(
  environmentId: EnvironmentId,
  threadId?: ScopedThreadRef["threadId"],
) {
  for (const registry of windows) registry.retire(environmentId, threadId);
}

export function ComposerOutboxProvider({ children }: { children: ReactNode }) {
  const [registry] = useState(createComposerOutbox);
  useLayoutEffect(() => {
    windows.add(registry);
    return () => {
      windows.delete(registry);
      // A development effect replay reattaches this same instance immediately.
      queueMicrotask(() => {
        if (!windows.has(registry)) registry.retire();
      });
    };
  }, [registry]);
  return <OutboxContext value={registry}>{children}</OutboxContext>;
}

/** Independent subscriptions avoid repainting all chats for a single row. */
export function useComposerOutboxState<T>(
  scope: ScopedThreadRef,
  channel: "queue" | "direct",
  create: () => T,
  empty: (value: T) => boolean,
  dispose?: (value: T) => void,
) {
  const [local] = useState(createComposerOutbox);
  const registry = use(OutboxContext) ?? local;
  const key = JSON.stringify([scope.environmentId, scope.threadId, channel]);
  type Channel = Entry & { value: ReturnType<typeof createChatPaneSharedValue<T>> };
  const entry = useMemo(() => {
    const existing = registry.entries.get(key) as Channel | undefined;
    if (existing) return existing;
    const value = createChatPaneSharedValue(create());
    const initial: Channel = {
      value,
      scope,
      mounted: 0,
      retired: false,
      empty: () => empty(value.ref.current),
      retire: () => {
        dispose?.(value.ref.current);
        value.set(create());
      },
    };
    registry.entries.set(key, initial);
    return initial;
  }, [registry, key, scope, create, empty, dispose]);
  useLayoutEffect(() => registry.mount(entry, registry === local), [entry, registry, local]);
  const snapshot = useSyncExternalStore(
    entry.value.subscribe,
    entry.value.snapshot,
    entry.value.snapshot,
  );
  const set = useMemo(
    () => (next: Parameters<typeof entry.value.set>[0]) => {
      if (!entry.retired) entry.value.set(next);
    },
    [entry],
  );
  return [snapshot, set, entry.value.ref, registry, entry] as const;
}
